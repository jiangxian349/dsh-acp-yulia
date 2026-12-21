/**
 * Auto-diagnosis and auto-repair orchestrator for dsh-acp-yulia.
 *
 * Design principles:
 * - Zero background polling: automatic runs happen ONLY after an actual chat turn fails
 *   (or when the user manually triggers Check / Repair from Settings or the tool).
 * - Strict bottom-up pipeline: L1 (local infra & proxy port) -> L2 (Google endpoint reachability
 *   + Clash priority failover) -> L3 (agy auth status, hint-only) -> L4 (ACP front process).
 * - Single-flight lock, node quarantine, switch budget, and cooldown prevent repair storms.
 */
import { doctorConfig, proxyConfig, routes, saveDoctorConfig, saveProxyConfig } from '../deployment.js'
import { invalidateQuotaCache } from '../quota.js'
import { maskProxyUrl, probeProxyProtocol } from '../proxy/gateway.js'
import { checkAgyAuth, resolveAgyBinary } from './auth.js'
import {
  buildFailoverOrder,
  checkLocalPortListening,
  closeGoogleConnections,
  failoverClashNode,
  getClashState,
  probeGoogleDirect,
  probeGoogleViaProxy,
  probeGoogleViaProxyUrl,
  selectClashNode,
  testClashNode,
} from './clash.js'
import { discoverActiveProxy, isLocalRoute, isMockAcpCommand } from './env.js'

const SESSION_LOST_PATTERN = /session not found|unknown session|no such session|trajectory not found/i
const FRONT_STALE_PATTERN = /starting worker|fork\/exec .*\.old\b|no such file or directory.*\/agy|CreateProcess.*\.old\b|cannot find the file specified.*agy/i

const QUARANTINE_TTL_MS = 5 * 60_000
const SWITCH_WINDOW_MS = 2 * 60_000
const MAX_SWITCHES_PER_WINDOW = 3
const UNRECOVERABLE_COOLDOWN_MS = 10_000
const STALL_NODE_MEMORY_MS = 3 * 60_000
const SLOW_STALL_PROBE_MS = 3_000
const MAX_HISTORY = 20

/** Decide whether a turn error warrants running the auto-diagnosis/repair pipeline. */
export function classifyRepairableError(error) {
  const message = error instanceof Error ? error.message : String(error ?? '')
  const text = message.toLowerCase()
  const rpcCode = error?.rpcCode

  // Non-repairable or already handled cleanly by index.js core recovery:
  if (error?.code === 'EMPTY_RESPONSE' || error?.emptyAuxiliaryResponse) {
    return { repairable: false, category: 'empty_response', message }
  }
  if (message === 'aborted' || text.includes('abort')) {
    return { repairable: false, category: 'aborted', message }
  }
  if (rpcCode === -32002 || SESSION_LOST_PATTERN.test(message)) {
    return { repairable: false, category: 'session_lost', message }
  }
  if (FRONT_STALE_PATTERN.test(message)) {
    return { repairable: false, category: 'front_stale', message }
  }
  if (rpcCode === -32602 || /invalid params|invalid_argument|\b400\b|bad request/i.test(message)) {
    return { repairable: false, category: 'invalid_params', message }
  }
  if (/resource_exhausted|quota|rate[\s_-]?limit|too many requests|\b429\b|model_capacity_exhausted|too many concurrent antigravity sessions/i.test(message)) {
    return { repairable: false, category: 'quota', message }
  }
  if (/context[_\s-]?length|context[_\s-]?window|maximum context|too many tokens|prompt is too long|payload too large|\b413\b/i.test(message)) {
    return { repairable: false, category: 'context_window', message }
  }
  if (/content_filter|prohibited_content|safety\s*(?:filter|block|policy)|policy violation/i.test(message)) {
    return { repairable: false, category: 'content_refused', message }
  }
  if (/unknown model|model not found|not found for api version/i.test(message)) {
    return { repairable: false, category: 'unknown_model', message }
  }

  // Repairable / diagnosable failure buckets:
  if (rpcCode === -32000 || /authentication required|unauthenticated|unauthorized|\b401\b|invalid_grant|not signed in|not logged in|token expired/i.test(message)) {
    return { repairable: true, category: 'auth', message }
  }
  if (/\b403\b|permission_denied|forbidden|unsupported region|location is not supported|not available in your country/i.test(message)) {
    return { repairable: true, category: 'region_blocked', message }
  }
  if (Boolean(error?.stall) || /timed? ?out|timeout|no activity for|first-response stall|context deadline|deadline[_\s-]?exceeded|\b408\b|\b504\b/i.test(message)) {
    return {
      repairable: true,
      category: 'timeout',
      stall: Boolean(error?.stall || /first-response stall|no activity for/i.test(message)),
      message,
    }
  }
  if (/exited|epipe|broken pipe|econnreset|econnrefused|ehostunreach|enetunreach|enotfound|eai_again|no such host|socket|ssh|eof|fetch failed|proxyconnect|socks|proxy|tls|handshake|cert_|certificate|err_ssl|eproto|connection closed|connection reset|stream closed|stream terminated|unexpected end|write after end|\b502\b|\b503\b|bad gateway|service unavailable|acp process|reverse tunnel|cannot reach|network/i.test(message)) {
    return { repairable: true, category: 'transport', message }
  }
  if (rpcCode === -32603 || /\b500\b|\binternal\b|\bunavailable\b|internal error|internal server error|upstream|rpc error/i.test(message)) {
    return { repairable: true, category: 'upstream', message }
  }
  // Any remaining unexpected turn failure still gets one diagnostic pass so hidden proxy/auth/process issues are caught immediately.
  return { repairable: true, category: 'unknown', message }
}

function log(ctx, message) {
  try { ctx?.logger?.info?.(`[antigravity-doctor] ${message}`) } catch { /* ignore */ }
}

const PROXY_SOURCE_LABELS = {
  clash_isolated: '插件独享节点（独立内核）',
  clash_shared_fallback: '降级借用后台 Clash',
  custom: '自定义独立代理',
  direct: '强制直连',
  gateway: '插件本地中转网关',
  clash: 'Clash 自动匹配',
  config: '插件配置',
  env: '环境变量',
  system: '系统代理',
  command: '启动命令',
  clash_tun: 'Clash TUN 模式',
  probed: '本地端口自动探测',
  none: '未检测到',
}

export class Doctor {
  constructor(ctx, runtimes = [], deps = {}) {
    this.ctx = ctx
    this.runtimes = runtimes
    this.deps = deps
    this.proxyManager = deps.proxyManager ?? null
    this.inFlight = null
    this.lastReport = null
    this.history = []
    /** nodeName -> epochMs until quarantine expires */
    this.quarantined = new Map()
    /** timestamps of recent automatic Clash node switches */
    this.switchTimestamps = []
    this.lastUnrecoverable = null
    /** tracks recent stall repair on the same Clash node to trigger proactive failover on repeat stalls */
    this.lastStallOnNode = null
  }

  getConfig() {
    return this.deps.getConfig ? this.deps.getConfig() : doctorConfig()
  }

  saveConfig(patch) {
    const saved = this.deps.saveConfig ? this.deps.saveConfig(patch) : saveDoctorConfig(patch)
    // When in clash_isolated mode, mirror nodePriority/disabledNodes edits into proxy.isolated
    if (patch?.clash && (patch.clash.nodePriority !== undefined || patch.clash.disabledNodes !== undefined)) {
      const pCfg = this.getProxyConfig()
      if (pCfg.mode === 'clash_isolated') {
        this.saveProxyConfig({
          isolated: {
            ...(patch.clash.nodePriority !== undefined ? { nodePriority: patch.clash.nodePriority } : {}),
            ...(patch.clash.disabledNodes !== undefined ? { disabledNodes: patch.clash.disabledNodes } : {}),
          },
        })
      }
    }
    return saved
  }

  getProxyConfig() {
    return this.deps.getProxyConfig ? this.deps.getProxyConfig() : proxyConfig()
  }

  saveProxyConfig(patch) {
    return this.deps.saveProxyConfig ? this.deps.saveProxyConfig(patch) : saveProxyConfig(patch)
  }

  /** Save plugin standalone proxy settings and hot-switch active tunnels without restarting agy. */
  async saveProxySettings(patch = {}) {
    const saved = this.saveProxyConfig(patch)
    let applied = null
    if (this.proxyManager) {
      applied = await this.proxyManager.applyConfig(saved)
    }
    invalidateQuotaCache()
    const status = await this.getStatus()
    return {
      ok: true,
      proxyConfig: saved,
      applied,
      proxySettings: status.proxySettings ?? null,
      clash: status.clash,
      proxy: status.proxy,
    }
  }

  /** Validate protocol (HTTP vs SOCKS5 mismatch) and probe Google reachability for a custom proxy URL. */
  async testProxySettings({ url = '', timeoutMs = 6000 } = {}) {
    const targetUrl = String(url || this.getProxyConfig().customUrl || '').trim()
    if (!targetUrl) return { ok: false, error: '请先输入代理地址（例如 http://127.0.0.1:7897 或 socks5://127.0.0.1:10808）' }
    const protoCheck = await probeProxyProtocol(targetUrl, { timeoutMs: Math.min(timeoutMs, 3000) })
    if (!protoCheck.ok) {
      return { ok: false, mismatch: Boolean(protoCheck.mismatch), detectedProtocol: protoCheck.detectedProtocol || null, error: protoCheck.error }
    }
    const runUrlProbe = this.deps.probeGoogleViaProxyUrl ?? probeGoogleViaProxyUrl
    const reach = await runUrlProbe(targetUrl, timeoutMs)
    return {
      ok: Boolean(reach.ok),
      mismatch: false,
      protocol: protoCheck.protocol,
      maskedUrl: maskProxyUrl(targetUrl),
      cloudcode: reach.cloudcode ?? null,
      oauth2: reach.oauth2 ?? null,
      error: reach.ok ? null : (reach.error || '经该代理无法连通 Google 接口'),
    }
  }

  /** Sync nodes from the user's Clash YAML into the isolated sidecar without restarting agy. */
  async syncIsolatedProxy({ force = true } = {}) {
    if (!this.proxyManager) return { ok: false, error: '独立代理管理器未启用' }
    const res = await this.proxyManager.syncIsolatedNodes({ force })
    if (res.ok && res.activeNode) {
      this.saveProxyConfig({ isolated: { node: res.activeNode } })
    }
    invalidateQuotaCache()
    const status = await this.getStatus()
    return { ...res, clash: status.clash, proxySettings: status.proxySettings ?? null }
  }

  async #readActiveClash(cfg, group = '') {
    if (this.proxyManager && !this.deps.getClashState) {
      return this.proxyManager.getActiveClashState({ group })
    }
    const readClash = this.deps.getClashState ?? getClashState
    return readClash({ ...cfg.clash, ...(group ? { group } : {}) })
  }

  #effectivePriorityLists(cfg, clash) {
    const pCfg = this.getProxyConfig()
    if (clash?.isolated || pCfg.mode === 'clash_isolated') {
      return {
        nodePriority: pCfg.isolated?.nodePriority?.length ? pCfg.isolated.nodePriority : (cfg.clash?.nodePriority ?? []),
        disabledNodes: pCfg.isolated?.disabledNodes !== undefined ? pCfg.isolated.disabledNodes : (cfg.clash?.disabledNodes ?? ['DIRECT', 'REJECT']),
      }
    }
    return {
      nodePriority: cfg.clash?.nodePriority ?? [],
      disabledNodes: cfg.clash?.disabledNodes ?? ['DIRECT', 'REJECT'],
    }
  }

  primaryRuntime(preferred = null) {
    return preferred ?? this.runtimes[0] ?? null
  }

  #canAutoSwitch(now = Date.now()) {
    this.switchTimestamps = this.switchTimestamps.filter((ts) => now - ts < SWITCH_WINDOW_MS)
    return this.switchTimestamps.length < MAX_SWITCHES_PER_WINDOW
  }

  #recordSwitch(now = Date.now()) {
    this.switchTimestamps.push(now)
  }

  #quarantineNode(nodeName, now = Date.now()) {
    if (!nodeName) return
    this.quarantined.set(nodeName, now + QUARANTINE_TTL_MS)
  }

  #pushHistory(report) {
    const entry = {
      at: report.at,
      mode: report.mode,
      trigger: report.trigger,
      ok: report.ok,
      repaired: report.repaired,
      rootCause: report.rootCause,
      summary: report.summary,
      actions: report.actions,
    }
    this.history.unshift(entry)
    if (this.history.length > MAX_HISTORY) this.history.length = MAX_HISTORY
  }

  /** Fast status snapshot for the Settings panel (no slow external probes). */
  async getStatus() {
    const cfg = this.getConfig()
    const findProxy = this.deps.discoverActiveProxy ?? discoverActiveProxy
    const clash = await this.#readActiveClash(cfg)
    const proxySettings = this.proxyManager ? await this.proxyManager.getStatusSnapshot() : null
    const runtimeSnapshots = this.runtimes.map((rt) => rt.statusSnapshot?.() ?? {})
    const primary = runtimeSnapshots[0] ?? null
    const allRoutes = routes()
    const proxy = proxySettings
      ? {
        url: proxySettings.effective.upstreamMaskedUrl || '',
        host: proxySettings.sidecar.running ? '127.0.0.1' : (clash.mixedPort ? '127.0.0.1' : ''),
        port: proxySettings.mode === 'clash_isolated' && proxySettings.sidecar.running ? proxySettings.sidecar.port : (clash.mixedPort || 0),
        source: proxySettings.effective.source || proxySettings.mode,
        tunDirect: proxySettings.effective.source === 'clash_tun',
        warnings: proxySettings.effective.warning ? [proxySettings.effective.warning] : [],
      }
      : await findProxy({
        clashState: clash,
        route: this.runtimes[0]?.route ?? allRoutes[0],
        doctorCfg: cfg,
        acpCommand: primary?.acpCommand ?? process.env.DSH_AGY_ACP_COMMAND ?? '',
        probeFallbackPorts: !isMockAcpCommand(primary?.acpCommand ?? process.env.DSH_AGY_ACP_COMMAND),
      })
    const models = runtimeSnapshots.length > 0
      ? runtimeSnapshots.flatMap((snap) => (Array.isArray(snap.models) ? snap.models : []).map((m) => ({
        provider: snap.provider,
        providerName: snap.providerName,
        id: m.id,
        name: m.name,
        efforts: Array.isArray(m.efforts) ? m.efforts : [],
        effortLabels: m.effortLabels ?? {},
        defaultEffort: m.defaultEffort,
      })))
      : allRoutes.flatMap((route) => (Array.isArray(route.models) ? route.models : []).map((m) => ({
        provider: route.provider,
        providerName: route.providerName,
        id: m.id,
        name: m.name,
        efforts: Array.isArray(m.efforts) ? m.efforts : [],
        effortLabels: m.effortLabels ?? {},
        defaultEffort: m.defaultEffort,
      })))

    const lists = this.#effectivePriorityLists(cfg, clash)
    const orderedNames = clash.available
      ? buildFailoverOrder({
        allNodes: clash.nodes.map((n) => n.name),
        nodePriority: lists.nodePriority,
        disabledNodes: [],
        currentNode: '',
      }).orderedEnabled
      : []

    return {
      ok: true,
      config: cfg,
      proxyConfig: this.getProxyConfig(),
      proxySettings,
      clash: {
        available: clash.available,
        isolated: Boolean(clash.isolated),
        isolatedFallback: Boolean(clash.isolatedFallback),
        isolatedError: clash.isolatedError || null,
        error: clash.error,
        transport: clash.transport,
        version: clash.version,
        mixedPort: clash.mixedPort,
        mode: clash.mode,
        tunEnabled: clash.tunEnabled,
        groups: clash.groups,
        group: clash.group,
        activeNode: clash.activeNode,
        nodes: clash.nodes,
        orderedNames,
        disabledNodes: lists.disabledNodes,
      },
      proxy: {
        url: proxy.url,
        host: proxy.host,
        port: proxy.port,
        source: proxy.source,
        sourceLabel: PROXY_SOURCE_LABELS[proxy.source] ?? proxy.source,
        tunDirect: proxy.tunDirect,
        warnings: proxy.warnings,
      },
      runtime: primary,
      runtimes: runtimeSnapshots,
      models,
      modelsMeta: primary?.modelsMeta ?? null,
      lastReport: this.lastReport,
      history: this.history,
    }
  }

  /** Test delay of all (or selected) nodes in the active Clash group against Google endpoints. */
  async testClashNodes({ group = '', nodes: targetNodes = null, timeoutMs = 5000 } = {}) {
    const cfg = this.getConfig()
    const runNodeTest = this.deps.testClashNode ?? testClashNode
    const clash = await this.#readActiveClash(cfg, group)
    if (!clash.available || !clash.controller) {
      return { ok: false, error: clash.error || '未检测到 Clash 控制器', results: [] }
    }
    const lists = this.#effectivePriorityLists(cfg, clash)
    const disabled = new Set(lists.disabledNodes ?? ['DIRECT', 'REJECT'])
    const list = Array.isArray(targetNodes) && targetNodes.length > 0
      ? targetNodes
      : clash.nodes.filter((n) => !n.isSpecial && !disabled.has(n.name)).map((n) => n.name)

    const results = await Promise.all(list.map((name) => runNodeTest(clash.controller, name, { timeoutMs })))
    return {
      ok: true,
      group: clash.group,
      activeNode: clash.activeNode,
      results,
    }
  }

  /** Manually select a Clash node and drop stale Google connections. */
  async selectClashNodeManually({ group = '', node } = {}) {
    if (!node) return { ok: false, error: '未指定节点名称' }
    const cfg = this.getConfig()
    const runSelect = this.deps.selectClashNode ?? selectClashNode
    const runClose = this.deps.closeGoogleConnections ?? closeGoogleConnections
    const clash = await this.#readActiveClash(cfg, group)
    if (!clash.available || !clash.controller) {
      return { ok: false, error: clash.error || '未检测到 Clash 控制器' }
    }
    const oldNode = clash.activeNode || ''
    const sel = await runSelect(clash.controller, clash.group, node)
    if (!sel.ok) return { ok: false, error: sel.error || '切换节点失败' }
    const closed = await runClose(clash.controller, { oldNode })
    if (clash.isolated) {
      this.saveProxyConfig({ isolated: { node } })
    }
    this.proxyManager?.gateway?.resetActiveTunnels?.(`select-node:${node}`)
    invalidateQuotaCache()
    return {
      ok: true,
      isolated: Boolean(clash.isolated),
      group: clash.group,
      from: oldNode,
      to: node,
      closedConnections: closed.closedCount ?? 0,
    }
  }

  /**
   * Fast synchronous pre-check used by Runtime.stream() to decide whether to display
   * a live auto-diagnosis status notice before invoking onTurnFailure().
   */
  willHandleTurnFailure(error, runtime = null) {
    if (process.env.DSH_AGY_DOCTOR === '0') return false
    const cfg = this.getConfig()
    if (!cfg.enabled) return false
    const rt = this.primaryRuntime(runtime)
    const snap = rt?.statusSnapshot?.() ?? {}
    const hasInjectedDeps = Object.keys(this.deps).some((k) => k !== 'proxyManager')
    if (!hasInjectedDeps && process.env.DSH_AGY_DOCTOR !== '1' && isMockAcpCommand(snap.acpCommand ?? process.env.DSH_AGY_ACP_COMMAND)) {
      return false
    }
    return classifyRepairableError(error).repairable
  }

  /**
   * Called automatically ONLY when a real chat turn fails in Runtime.stream().
   * Deduplicates concurrent failures via single-flight and respects cooldowns.
   */
  async onTurnFailure(error, runtime = null) {
    if (process.env.DSH_AGY_DOCTOR === '0') return null
    const cfg = this.getConfig()
    if (!cfg.enabled) return null

    const rt = this.primaryRuntime(runtime)
    const snap = rt?.statusSnapshot?.() ?? {}
    const hasInjectedDeps = Object.keys(this.deps).some((k) => k !== 'proxyManager')
    if (!hasInjectedDeps && process.env.DSH_AGY_DOCTOR !== '1' && isMockAcpCommand(snap.acpCommand ?? process.env.DSH_AGY_ACP_COMMAND)) {
      return null
    }

    const classified = classifyRepairableError(error)
    if (!classified.repairable) return null

    const now = Date.now()
    if (this.lastUnrecoverable && this.lastUnrecoverable.category === classified.category && now - this.lastUnrecoverable.at < UNRECOVERABLE_COOLDOWN_MS) {
      return { ...this.lastUnrecoverable.report, cached: true }
    }

    if (this.inFlight) return this.inFlight
    this.inFlight = this.diagnose({
      repair: true,
      triggerError: error,
      triggerCategory: classified.category,
      runtime: rt,
    }).finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  /** Run the layered L1 -> L2 -> L3 -> L4 diagnostic (and optional repair) pipeline. */
  async diagnose({ repair = false, triggerError = null, triggerCategory = '', runtime = null } = {}) {
    const cfg = this.getConfig()
    const rt = this.primaryRuntime(runtime)
    const fallbackRoute = routes()[0]
    const snap = rt?.statusSnapshot?.() ?? {
      mode: isLocalRoute(fallbackRoute) ? 'local' : 'ssh',
      acpCommand: process.env.DSH_AGY_ACP_COMMAND || undefined,
      mcpPort: 0,
      linkAlive: false,
      agentVersion: null,
      streamingConversations: 0,
    }
    const isLocalMode = snap.mode === 'local'
    const acpCommand = snap.acpCommand ?? process.env.DSH_AGY_ACP_COMMAND ?? ''

    const findProxy = this.deps.discoverActiveProxy ?? discoverActiveProxy
    const checkPort = this.deps.checkLocalPortListening ?? checkLocalPortListening
    const probeGoogle = this.deps.probeGoogleViaProxy ?? probeGoogleViaProxy
    const probeGoogleUrl = this.deps.probeGoogleViaProxyUrl ?? probeGoogleViaProxyUrl
    const probeDirect = this.deps.probeGoogleDirect ?? probeGoogleDirect
    const runFailover = this.deps.failoverClashNode ?? failoverClashNode
    const runAuthCheck = this.deps.checkAgyAuth ?? checkAgyAuth

    const report = {
      at: new Date().toISOString(),
      mode: repair ? 'repair' : 'check',
      trigger: triggerError ? (triggerError instanceof Error ? triggerError.message : String(triggerError)).slice(0, 200) : 'manual',
      ok: false,
      repaired: false,
      retryRecommended: false,
      rootCause: 'unknown',
      summary: '',
      userHint: '',
      actions: [],
      warnings: [],
      layers: {
        l1_infra: { status: 'pending', label: '本地代理与 MCP 桥', detail: '' },
        l2_network: { status: 'pending', label: 'Google AI 接口连通性', detail: '' },
        l3_auth: { status: 'pending', label: 'agy 登录状态', detail: '' },
        l4_process: { status: 'pending', label: 'ACP 通道进程', detail: '' },
      },
      clash: null,
      auth: null,
    }

    // ==================== L1: Local Infra (MCP Bridge + Clash / Proxy Port) ====================
    let clash = await this.#readActiveClash(cfg)
    const pCfg = this.getProxyConfig()
    let resolvedPm = this.proxyManager ? await this.proxyManager.resolveUpstream({ bypassCache: true }) : null
    const buildProxyFromResolved = (pm) => ({
      url: pm.upstreamUrl || '',
      maskedUrl: pm.maskedUrl || '',
      host: pm.host || '127.0.0.1',
      port: pm.port || 0,
      protocol: pm.mode === 'socks5' ? 'socks5' : (pm.mode === 'https' ? 'https' : 'http'),
      source: pm.source || pCfg.mode,
      tunDirect: Boolean(pm.tunDirect),
      autoDirect: pm.mode === 'direct' && !pm.tunDirect && pCfg.mode !== 'direct',
      directMode: pCfg.mode === 'direct',
      error: pm.error || '',
      warnings: [
        ...(Array.isArray(pm.warnings) ? pm.warnings : []),
        ...(pm.warning ? [pm.warning] : []),
      ],
    })
    let proxy = resolvedPm
      ? buildProxyFromResolved(resolvedPm)
      : await findProxy({
        clashState: clash,
        route: rt?.route ?? fallbackRoute,
        doctorCfg: cfg,
        acpCommand,
        probeFallbackPorts: !Object.keys(this.deps).some((k) => k !== 'proxyManager') && !isMockAcpCommand(acpCommand),
      })
    let proxyUrl = proxy.url
    let proxyHost = proxy.host || '127.0.0.1'
    let proxyPort = proxy.port

    const checkL1Port = async () => {
      if (proxy.error) return { ok: false, error: proxy.error }
      if (proxy.tunDirect || proxy.directMode || proxy.autoDirect) {
        return { ok: true, tunDirect: Boolean(proxy.tunDirect), direct: Boolean(proxy.directMode || proxy.autoDirect) }
      }
      if (pCfg.mode === 'custom' && proxyUrl) {
        const proto = await probeProxyProtocol(proxyUrl, { timeoutMs: 3000 })
        return proto.ok ? { ok: true, protocol: proto.protocol } : { ok: false, error: proto.error, mismatch: proto.mismatch }
      }
      if (proxyPort > 0) return checkPort(proxyPort, proxyHost)
      return { ok: false, error: '未检测到本地代理端口' }
    }

    let portStatus = await checkL1Port()
    // If the isolated Mihomo sidecar died or stopped listening, attempt one clean rebuild during repair.
    if (repair && isLocalMode && pCfg.mode === 'clash_isolated' && !portStatus.ok && this.proxyManager && typeof this.proxyManager.syncIsolatedNodes === 'function') {
      const synced = await this.proxyManager.syncIsolatedNodes({ force: true }).catch(() => ({ ok: false }))
      if (synced?.ok) {
        clash = await this.#readActiveClash(cfg)
        resolvedPm = await this.proxyManager.resolveUpstream({ bypassCache: true })
        if (resolvedPm) {
          proxy = buildProxyFromResolved(resolvedPm)
          proxyUrl = proxy.url
          proxyHost = proxy.host || '127.0.0.1'
          proxyPort = proxy.port
        }
        portStatus = await checkL1Port()
        if (portStatus.ok) {
          report.repaired = true
          report.actions.push('已自动重启并恢复插件独享代理内核')
        }
      }
    }

    report.clash = {
      available: clash.available,
      isolated: Boolean(clash.isolated),
      version: clash.version ?? null,
      group: clash.group,
      activeNode: clash.activeNode,
      mixedPort: clash.mixedPort,
      error: clash.error,
    }

    const proxySourceLabel = PROXY_SOURCE_LABELS[proxy.source] ?? proxy.source
    for (const w of proxy.warnings ?? []) report.warnings.push(w)
    report.proxy = { url: proxy.maskedUrl ?? maskProxyUrl(proxyUrl), host: proxyHost, port: proxyPort, source: proxy.source, tunDirect: proxy.tunDirect }

    const mcpOk = !rt || (typeof snap.mcpPort === 'number' && snap.mcpPort > 0)
    if (isLocalMode) {
      if (portStatus.ok) {
        const proxyDesc = proxy.directMode
          ? '强制直连（不走代理）'
          : proxy.tunDirect
            ? `Clash TUN 直通（${clash.activeNode || '未选节点'}）`
            : proxy.autoDirect
              ? '直连模式（未检测到本地代理）'
              : clash.isolated
                ? `插件独享内核 ${proxyHost}:${proxyPort}（节点：${clash.activeNode || '未选节点'}，不依赖系统代理）`
                : `代理 ${proxyHost}:${proxyPort}（${clash.available ? `Clash ${clash.activeNode || '未选节点'}` : proxySourceLabel}）`
        report.layers.l1_infra = {
          status: 'ok',
          label: '本地代理与 MCP 桥',
          detail: `${proxyDesc} 正常；MCP 端口 ${snap.mcpPort || '-'}`,
        }
      } else {
        report.layers.l1_infra = {
          status: 'error',
          label: '本地代理与 MCP 桥',
          detail: portStatus.mismatch
            ? portStatus.error
            : proxy.error
              ? proxy.error
              : proxyPort > 0
                ? `本地代理端口 ${proxyHost}:${proxyPort} 未监听（${portStatus.error}），请确认代理客户端已启动`
                : '未检测到本地代理端口（Clash 未运行且系统代理 / HTTP_PROXY 均未开启）',
        }
        report.rootCause = 'proxy_down'
        report.summary = report.layers.l1_infra.detail
        report.userHint = `【自动诊断】${report.layers.l1_infra.detail}`
        report.layers.l2_network = { status: 'skipped', label: 'Google AI 接口连通性', detail: '本地代理未就绪，已跳过' }
        report.layers.l3_auth = { status: 'skipped', label: 'agy 登录状态', detail: '本地代理未就绪，已跳过' }
        report.layers.l4_process = { status: snap.linkAlive ? 'ok' : 'warn', label: 'ACP 通道进程', detail: snap.linkAlive ? `运行中 (${snap.agentVersion || '版本未知'})` : '未启动或已退出' }
        this.#finalize(report)
        return report
      }
    } else {
      report.layers.l1_infra = {
        status: mcpOk ? 'ok' : 'warn',
        label: '本地代理与 MCP 桥',
        detail: `SSH 远端模式；本机 MCP 端口 ${snap.mcpPort || '-'}`,
      }
    }

    // ==================== L2: Proxy Outbound & Google Endpoints ====================
    let networkOk = !isLocalMode
    let switchedNode = null
    let failoverTried = false
    let pendingRepeatStallNode = ''

    const attemptClashFailover = async (reasonLabel) => {
      if (failoverTried) return null
      failoverTried = true
      if (pCfg.mode === 'custom' || pCfg.mode === 'direct') return null
      if (!repair || !cfg.clash.enabled) return null
      if (!clash.available) {
        report.warnings.push('Clash 控制器不可用，无法自动切换节点')
        return null
      }
      if (!this.#canAutoSwitch()) {
        report.warnings.push(`2 分钟内已自动切换节点达到上限（${MAX_SWITCHES_PER_WINDOW} 次），暂停继续切换以防抖动`)
        return null
      }
      this.#quarantineNode(clash.activeNode)
      const lists = this.#effectivePriorityLists(cfg, clash)
      const effectiveClashCfg = { ...cfg.clash, nodePriority: lists.nodePriority, disabledNodes: lists.disabledNodes }
      const forwardedDeps = {
        ...(this.deps.testClashNode ? { testClashNode: this.deps.testClashNode } : {}),
        ...(this.deps.selectClashNode ? { selectClashNode: this.deps.selectClashNode } : {}),
        ...(this.deps.closeGoogleConnections ? { closeGoogleConnections: this.deps.closeGoogleConnections } : {}),
        ...(this.deps.probeGoogleViaProxy ? { probeGoogleViaProxy: this.deps.probeGoogleViaProxy } : {}),
        ...(this.deps.probeGoogleDirect ? { probeGoogleDirect: this.deps.probeGoogleDirect } : {}),
        ...(this.deps.clashDeps ?? {}),
      }
      const switched = await runFailover({
        clashCfg: effectiveClashCfg,
        state: clash,
        currentNode: clash.activeNode || '',
        quarantinedMap: this.quarantined,
        deps: forwardedDeps,
      })
      if (switched.switched) {
        this.#recordSwitch()
        switchedNode = switched
        report.repaired = true
        report.clash.activeNode = switched.to
        if (clash.isolated) {
          this.saveProxyConfig({ isolated: { node: switched.to } })
        }
        this.proxyManager?.gateway?.resetActiveTunnels?.(`failover:${switched.to}`)
        const scopeLabel = clash.isolated ? '插件独享节点' : 'Clash 节点'
        report.actions.push(`${scopeLabel}从「${switched.from || '未知'}」按优先级切换至「${switched.to}」（${switched.delayMs}ms，清理 ${switched.closedConnections} 条旧 Google 连接；原因：${reasonLabel}）`)
        log(this.ctx, `switched Clash node ${switched.from} -> ${switched.to} (${switched.delayMs}ms)`)
        return switched
      }
      report.actions.push(`尝试按优先级切换 Clash 节点失败：${switched.error || switched.reason}`)
      return switched
    }

    if (isLocalMode) {
      const lists = this.#effectivePriorityLists(cfg, clash)
      const disabledSet = new Set(lists.disabledNodes ?? ['DIRECT', 'REJECT'])
      const activeIsDisabled = Boolean(pCfg.mode !== 'custom' && pCfg.mode !== 'direct' && clash.available && cfg.clash.enabled && clash.activeNode && disabledSet.has(clash.activeNode))
      if (activeIsDisabled && repair) {
        const failover = await attemptClashFailover(`当前节点「${clash.activeNode}」位于已屏蔽列表`)
        if (failover?.switched) {
          networkOk = true
          report.layers.l2_network = {
            status: 'ok',
            label: 'Google AI 接口连通性',
            detail: `已从屏蔽节点「${failover.from}」切换至「${failover.to}」（${failover.delayMs}ms），Google 接口已连通`,
          }
        }
      }
      if (!networkOk && triggerCategory === 'region_blocked' && repair && pCfg.mode !== 'custom' && pCfg.mode !== 'direct' && clash.available && cfg.clash.enabled) {
        const failover = await attemptClashFailover(`当前节点「${clash.activeNode || '未知'}」触发 403/地区受限`)
        if (failover?.switched) {
          networkOk = true
          this.lastStallOnNode = null
          report.layers.l2_network = {
            status: 'ok',
            label: 'Google AI 接口连通性',
            detail: `因 403/地区受限已从「${failover.from}」切换至「${failover.to}」（${failover.delayMs}ms），Google 接口已连通`,
          }
        }
      }
      if (!networkOk) {
        const hasProxyAuth = Boolean(proxyUrl && /\/\/[^/@\s]+@/.test(proxyUrl))
        const useUrlProbe = Boolean(proxyUrl && (proxy.protocol === 'socks5' || proxy.protocol === 'https' || hasProxyAuth || pCfg.mode === 'custom'))
        const probe = (proxy.tunDirect || proxy.directMode || proxy.autoDirect)
          ? await probeDirect()
          : (useUrlProbe
            ? await probeGoogleUrl(proxyUrl, 6000)
            : (proxyHost === '127.0.0.1' ? await probeGoogle(proxyPort) : await probeGoogle(proxyPort, 6000, proxyHost)))
        if (probe.ok) {
          networkOk = true
          if (activeIsDisabled && !repair) {
            report.warnings.push(`当前 Clash 节点「${clash.activeNode}」位于已屏蔽列表，建议点击「诊断并修复」切回优先级节点`)
          }
          const maxProbeMs = Math.max(Number(probe.cloudcode?.elapsedMs ?? 0), Number(probe.oauth2?.elapsedMs ?? 0))
          const repeatStall = Boolean(
            triggerCategory === 'timeout'
            && clash.activeNode
            && this.lastStallOnNode?.node === clash.activeNode
            && (Date.now() - this.lastStallOnNode.at) < STALL_NODE_MEMORY_MS,
          )
          let stallFailover = null
          if (repair && triggerCategory === 'timeout' && pCfg.mode !== 'custom' && pCfg.mode !== 'direct' && clash.available && cfg.clash.enabled && clash.activeNode) {
            if (maxProbeMs >= SLOW_STALL_PROBE_MS) {
              stallFailover = await attemptClashFailover(`当前节点延迟过高（${maxProbeMs}ms）`)
              if (stallFailover?.switched) this.lastStallOnNode = null
            } else if (repeatStall) {
              // Defer repeat-stall failover until after L3 confirms agy login is valid, so real logouts never trigger pointless node switches.
              pendingRepeatStallNode = clash.activeNode
            } else {
              this.lastStallOnNode = { node: clash.activeNode, at: Date.now() }
            }
          }
          report.layers.l2_network = stallFailover?.switched
            ? {
              status: 'ok',
              label: 'Google AI 接口连通性',
              detail: `检测到持续卡死/高延迟，已从「${stallFailover.from}」切换至「${stallFailover.to}」（${stallFailover.delayMs}ms）`,
            }
            : {
              status: 'ok',
              label: 'Google AI 接口连通性',
              detail: `cloudcode ${probe.cloudcode.elapsedMs}ms / oauth2 ${probe.oauth2.elapsedMs}ms（当前节点：${clash.activeNode || '代理直连'}）`,
            }
        } else {
          const failover = await attemptClashFailover(probe.error || 'Google 接口不可达')
        if (failover?.switched) {
          networkOk = true
          report.layers.l2_network = {
            status: 'ok',
            label: 'Google AI 接口连通性',
            detail: `已从「${failover.from}」切换至「${failover.to}」（${failover.delayMs}ms），Google 接口已恢复连通`,
          }
        } else {
          networkOk = false
          const triedNames = (failover?.tried ?? []).map((t) => `${t.node}(${t.error})`).join('、')
          report.layers.l2_network = {
            status: 'error',
            label: 'Google AI 接口连通性',
            detail: failover?.reason === 'all_nodes_failed'
              ? `当前节点「${clash.activeNode}」与全部 ${failover.tried.length} 个备用节点均不可达：${triedNames}`
              : `经当前节点「${clash.activeNode || proxyPort}」无法连通 Google 接口：${probe.error}`,
          }
          report.rootCause = failover?.reason === 'all_nodes_failed' ? 'proxy_all_failed' : 'proxy_unreachable'
          report.layers.l3_auth = { status: 'skipped', label: 'agy 登录状态', detail: '代理网络未通，已跳过登录校验以避免误判' }
          report.layers.l4_process = { status: snap.linkAlive ? 'ok' : 'warn', label: 'ACP 通道进程', detail: snap.linkAlive ? `运行中 (${snap.agentVersion || '版本未知'})` : '未启动或已退出' }
          report.summary = report.layers.l2_network.detail
          report.userHint = `【自动诊断】${report.layers.l2_network.detail}。请检查本机网络或在「设置 → Antigravity 订阅」中调整 Clash 节点优先级。`
          this.lastUnrecoverable = { at: Date.now(), category: triggerCategory, report }
          this.#finalize(report)
          return report
        }
        }
      }
    } else {
      report.layers.l2_network = {
        status: 'ok',
        label: 'Google AI 接口连通性',
        detail: '远端 SSH 主机直连 Google（本机无需本地代理检测）',
      }
    }

    // ==================== L3: agy Authentication (Hint-Only, Never Auto-Pop Browser) ====================
    let authOk = true
    if (isLocalMode && networkOk) {
      const configuredAgy = rt?.route?.agyBinary ?? fallbackRoute?.agyBinary ?? ''
      const agyBinary = resolveAgyBinary({ acpCommand, configured: configuredAgy })
      const authProxyUrl = (this.proxyManager && proxy.protocol === 'socks5')
        ? await this.proxyManager.getGatewayUrl()
        : proxyUrl
      let auth = await runAuthCheck({ agyBinary, proxyUrl: authProxyUrl })
      // If agy login --status hit a transient network/EOF error on oauth2, try Clash failover once!
      if (auth.status === 'network_error' && repair && !failoverTried) {
        const failover = await attemptClashFailover(`OAuth 校验网络中断：${auth.message}`)
        if (failover?.switched) {
          auth = await runAuthCheck({ agyBinary, proxyUrl: authProxyUrl })
          report.layers.l2_network = {
            status: 'ok',
            label: 'Google AI 接口连通性',
            detail: `OAuth 校验遇节点波动，已自动从「${failover.from}」切换至「${failover.to}」（${failover.delayMs}ms）`,
          }
        }
      }
      report.auth = auth
      if (auth.status === 'signed_in') {
        authOk = true
        report.layers.l3_auth = {
          status: 'ok',
          label: 'agy 登录状态',
          detail: auth.email ? `已登录（${auth.email}）` : '已登录',
        }
        if (triggerCategory === 'auth') {
          report.actions.push('agy 登录态实际有效，本次认证报错属于网络/进程波动导致的假掉线')
        }
        if (pendingRepeatStallNode && repair && !failoverTried) {
          const stallFailover = await attemptClashFailover(`节点「${pendingRepeatStallNode}」连续无响应卡死`)
          if (stallFailover?.switched) {
            this.lastStallOnNode = null
            report.layers.l2_network = {
              status: 'ok',
              label: 'Google AI 接口连通性',
              detail: `检测到节点连续无响应卡死，已从「${stallFailover.from}」切换至「${stallFailover.to}」（${stallFailover.delayMs}ms）`,
            }
          }
        }
      } else if (auth.status === 'logged_out') {
        authOk = false
        const baseLoginCmd = auth.loginCommand || 'agy login'
        const loginCmd = this.proxyManager
          ? await this.proxyManager.getLoginCommand({ baseCommand: baseLoginCmd })
          : baseLoginCmd
        report.layers.l3_auth = {
          status: 'error',
          label: 'agy 登录状态',
          detail: '登录状态已失效（需要手动重新登录）',
          loginCommand: loginCmd,
        }
        report.rootCause = 'auth_required'
        report.summary = 'agy 命令行登录状态已失效'
        report.userHint = `【自动诊断】当前代理与 Google 接口正常，但检测到 agy 命令行登录状态已失效。请在终端运行 \`${loginCmd}\` 完成重新登录后再重试对话。`
        report.layers.l4_process = { status: snap.linkAlive ? 'ok' : 'warn', label: 'ACP 通道进程', detail: snap.linkAlive ? `运行中 (${snap.agentVersion || '版本未知'})` : '未启动或已退出' }
        this.lastUnrecoverable = { at: Date.now(), category: triggerCategory, report }
        this.#finalize(report)
        return report
      } else if (auth.status === 'network_error') {
        authOk = false
        report.layers.l3_auth = {
          status: 'warn',
          label: 'agy 登录状态',
          detail: `校验 OAuth 时遇网络中断（并非掉登录）：${auth.message.slice(0, 120)}`,
        }
        report.rootCause = 'oauth_network_error'
      } else {
        authOk = false
        report.layers.l3_auth = {
          status: 'warn',
          label: 'agy 登录状态',
          detail: auth.message.slice(0, 140),
        }
        report.rootCause = auth.status
      }
    } else if (!isLocalMode) {
      report.layers.l3_auth = {
        status: 'ok',
        label: 'agy 登录状态',
        detail: '由远端 SSH 主机上的 agy 进程维护',
      }
    }

    // ==================== L4: ACP Process & Channel ====================
    const linkAlive = Boolean(snap.linkAlive)
    const shouldRestartFront = Boolean(
      repair && rt && typeof rt.restartFront === 'function' && (
        !linkAlive
        || triggerCategory === 'transport'
        || triggerCategory === 'timeout'
        || triggerCategory === 'auth'
        || triggerCategory === 'region_blocked'
        || triggerCategory === 'upstream'
        || (triggerCategory === 'unknown' && (snap.streamingConversations ?? 0) <= 1)
        || (switchedNode !== null && (snap.streamingConversations ?? 0) <= 1)
      ),
    )

    // Flush any half-open local gateway tunnels and stale Google sockets in Clash before restarting ACP.
    if (repair && (shouldRestartFront || triggerCategory === 'timeout' || triggerCategory === 'transport' || triggerCategory === 'upstream')) {
      this.proxyManager?.gateway?.resetActiveTunnels?.(`doctor-repair:${triggerCategory || 'manual'}`)
      if (!switchedNode && isLocalMode && clash.available && clash.controller && (clash.controller.transport || this.deps.closeGoogleConnections)) {
        const runClose = this.deps.closeGoogleConnections ?? closeGoogleConnections
        const closed = await runClose(clash.controller, { oldNode: clash.activeNode || '' }).catch(() => ({ closedCount: 0 }))
        if ((closed?.closedCount ?? 0) > 0) {
          report.repaired = true
          report.actions.push(`已清理 ${closed.closedCount} 条卡死的旧 Google 连接`)
        }
      }
    }

    if (shouldRestartFront) {
      try {
        await rt.restartFront(`doctor repair (${triggerCategory || 'manual'})`)
        report.repaired = true
        report.actions.push('已重启本地 ACP 通道进程并清理旧进程树')
        const after = rt.statusSnapshot?.() ?? snap
        report.layers.l4_process = {
          status: after.linkAlive ? 'ok' : 'error',
          label: 'ACP 通道进程',
          detail: after.linkAlive ? `已重启就绪（agy ${after.agentVersion || '版本未知'}）` : '重启后仍未存活',
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        report.layers.l4_process = {
          status: 'error',
          label: 'ACP 通道进程',
          detail: `重启 ACP 进程失败：${msg.slice(0, 140)}`,
        }
        report.rootCause = 'acp_restart_failed'
        report.summary = report.layers.l4_process.detail
        report.userHint = `【自动诊断】网络与登录正常，但重启 ACP 进程失败：${msg.slice(0, 140)}`
        this.#finalize(report)
        return report
      }
    } else {
      report.layers.l4_process = {
        status: linkAlive ? 'ok' : 'warn',
        label: 'ACP 通道进程',
        detail: linkAlive
          ? `运行正常（agy ${snap.agentVersion || '版本未知'}，活跃会话 ${snap.activeConversations ?? 0}）`
          : 'ACP 进程当前未启动（首次发言时将自动拉起）',
      }
    }

    report.ok = networkOk && authOk && report.layers.l4_process.status !== 'error'
    if (report.repaired && report.ok) {
      invalidateQuotaCache()
      if (typeof rt?.refreshModels === 'function') {
        void rt.refreshModels({ force: true, reason: 'doctor-repair' }).catch(() => {})
      }
      report.rootCause = switchedNode ? 'proxy_node_recovered' : 'acp_process_recovered'
      report.retryRecommended = true
      report.summary = report.actions.join('；')
      report.userHint = `【自动修复已完成】${report.summary}。`
      this.lastUnrecoverable = null
    } else if (report.ok) {
      report.rootCause = 'healthy'
      report.summary = '全部 4 层链路检测通过（代理、Google 接口、agy 登录、ACP 进程均正常）'
      report.userHint = triggerError ? '【自动诊断】当前代理、Google 接口与 agy 登录态均正常，可能是远端瞬时抖动，请重试一次。' : ''
      this.lastUnrecoverable = null
    } else {
      report.summary = report.layers.l3_auth.detail || report.layers.l2_network.detail || '检测发现异常'
      report.userHint = `【自动诊断】${report.summary}`
    }

    this.#finalize(report)
    return report
  }

  /** Force-refresh dynamic upstream model & thinking-level catalogs across all runtimes. */
  async refreshModels() {
    const results = []
    let anyChanged = false
    let anyOk = false
    for (const rt of this.runtimes) {
      if (typeof rt?.refreshModels !== 'function') continue
      const res = await rt.refreshModels({ force: true, reason: 'doctor-manual' })
      results.push({
        id: rt.route?.id,
        provider: rt.route?.provider,
        providerName: rt.route?.providerName,
        ok: Boolean(res?.ok),
        changed: Boolean(res?.changed),
        error: res?.error ?? null,
        meta: res?.meta ?? rt.catalog?.summary?.() ?? null,
        count: Array.isArray(res?.models) ? res.models.length : 0,
      })
      if (res?.ok) anyOk = true
      if (res?.changed) anyChanged = true
    }
    if (anyChanged) invalidateQuotaCache()
    const snapshots = this.runtimes.map((rt) => rt.statusSnapshot?.() ?? {})
    const models = snapshots.flatMap((snap) => (Array.isArray(snap.models) ? snap.models : []).map((m) => ({
      provider: snap.provider,
      providerName: snap.providerName,
      id: m.id,
      name: m.name,
      efforts: Array.isArray(m.efforts) ? m.efforts : [],
      effortLabels: m.effortLabels ?? {},
      defaultEffort: m.defaultEffort,
    })))
    const firstError = results.find((r) => !r.ok)?.error ?? null
    return {
      ok: results.length === 0 ? true : anyOk,
      changed: anyChanged,
      error: anyOk ? null : firstError,
      models,
      modelsMeta: snapshots[0]?.modelsMeta ?? null,
      results,
    }
  }

  #finalize(report) {
    this.lastReport = report
    this.#pushHistory(report)
  }
}

async function readJsonBody(request) {
  try {
    const text = await request.text()
    if (!text) return {}
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** Register Settings HTTP API endpoints + matching agent tool on DSH host. */
export function applyDoctor(ctx, doctor) {
  if (typeof ctx.inject !== 'function' || typeof ctx.effect !== 'function') return

  ctx.inject(['connection'], (scoped) => {
    const connection = scoped.connection ?? scoped.get?.('connection')
    if (typeof connection?.fetch?.register !== 'function') return

    const routesDef = [
      {
        path: '/api/agy-doctor/status',
        handler: async () => doctor.getStatus(),
      },
      {
        path: '/api/agy-doctor/check',
        handler: async () => doctor.diagnose({ repair: false }),
      },
      {
        path: '/api/agy-doctor/repair',
        handler: async () => doctor.diagnose({ repair: true }),
      },
      {
        path: '/api/agy-doctor/config',
        handler: async (body) => {
          const saved = doctor.saveConfig(body)
          return { ok: true, config: saved }
        },
      },
      {
        path: '/api/agy-doctor/clash/select',
        handler: async (body) => doctor.selectClashNodeManually({ group: body.group, node: body.node }),
      },
      {
        path: '/api/agy-doctor/clash/test',
        handler: async (body) => doctor.testClashNodes({ group: body.group, nodes: body.nodes, timeoutMs: body.timeoutMs }),
      },
      {
        path: '/api/agy-doctor/models/refresh',
        handler: async () => doctor.refreshModels(),
      },
      {
        path: '/api/agy-doctor/proxy',
        handler: async (body) => doctor.saveProxySettings(body),
      },
      {
        path: '/api/agy-doctor/proxy/test',
        handler: async (body) => doctor.testProxySettings(body),
      },
      {
        path: '/api/agy-doctor/proxy/sync',
        handler: async (body) => doctor.syncIsolatedProxy({ force: body?.force !== false }),
      },
    ]

    for (const def of routesDef) {
      scoped.effect(() => connection.fetch.register({
        path: def.path,
        methods: ['POST'],
        requestBody: 'buffered',
        async fetch(request) {
          try {
            const body = await readJsonBody(request)
            const result = await def.handler(body)
            return Response.json(result)
          } catch (error) {
            return Response.json(
              { ok: false, error: error instanceof Error ? error.message : String(error) },
              { status: 500 },
            )
          }
        },
      }))
    }
  })

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.effect(() => {
      let dispose
      try {
        dispose = ctx.tools.register({
          name: 'antigravity_doctor',
          description: 'Diagnose and repair Antigravity ACP connectivity (Clash Verge proxy node priority failover, Google API reachability, agy login status, ACP front process).',
          parameters: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                enum: ['status', 'check', 'repair', 'test_clash', 'select_node', 'set_priority', 'refresh_models', 'set_proxy', 'test_proxy', 'sync_proxy'],
                description: 'Operation to perform: status, check, repair, test_clash, select_node, set_priority, refresh_models, set_proxy (switch plugin standalone proxy mode/URL), test_proxy (probe custom proxy URL & protocol), sync_proxy (reload Clash nodes into isolated sidecar).',
              },
              proxyMode: { type: 'string', enum: ['auto', 'clash_isolated', 'clash_shared', 'custom', 'direct'], description: 'Plugin standalone proxy mode for set_proxy.' },
              customUrl: { type: 'string', description: 'Custom proxy URL (http:// or socks5://) for set_proxy or test_proxy.' },
              group: { type: 'string', description: 'Optional Clash proxy group name (default PROXY).' },
              node: { type: 'string', description: 'Node name for select_node.' },
              nodePriority: {
                type: 'array',
                items: { type: 'string' },
                description: 'Ordered Clash node names for set_priority.',
              },
              disabledNodes: {
                type: 'array',
                items: { type: 'string' },
                description: 'Disabled node names excluded from automatic failover.',
              },
            },
            required: ['action'],
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
            render(_args, value) { return [{ type: 'text', text: value.text }] },
          },
          isConcurrencySafe() { return false },
          async execute(args) {
            const action = args?.action || 'status'
            let result
            if (action === 'status') result = await doctor.getStatus()
            else if (action === 'check') result = await doctor.diagnose({ repair: false })
            else if (action === 'repair') result = await doctor.diagnose({ repair: true })
            else if (action === 'refresh_models') result = await doctor.refreshModels()
            else if (action === 'set_proxy') {
              result = await doctor.saveProxySettings({
                ...(args.proxyMode ? { mode: args.proxyMode } : {}),
                ...(args.customUrl !== undefined ? { customUrl: args.customUrl } : {}),
                ...(args.node ? { isolated: { node: args.node } } : {}),
              })
            }
            else if (action === 'test_proxy') result = await doctor.testProxySettings({ url: args.customUrl })
            else if (action === 'sync_proxy') result = await doctor.syncIsolatedProxy({ force: true })
            else if (action === 'test_clash') result = await doctor.testClashNodes({ group: args.group })
            else if (action === 'select_node') result = await doctor.selectClashNodeManually({ group: args.group, node: args.node })
            else if (action === 'set_priority') {
              result = {
                ok: true,
                config: doctor.saveConfig({
                  clash: {
                    ...(args.group ? { group: args.group } : {}),
                    ...(Array.isArray(args.nodePriority) ? { nodePriority: args.nodePriority } : {}),
                    ...(Array.isArray(args.disabledNodes) ? { disabledNodes: args.disabledNodes } : {}),
                  },
                }),
              }
            } else {
              throw new Error(`【诊断参数无效】不支持的操作类型：${action}。原因：传入了未定义的 action 值。修复方法：请改用 status、check、repair、test_clash、select_node、set_priority 或 refresh_models。`)
            }
            return { text: JSON.stringify(result, null, 2) }
          },
        })
      } catch (error) {
        log(ctx, `antigravity_doctor tool registration skipped: ${error instanceof Error ? error.message : error}`)
      }
      return () => { try { dispose?.() } catch { /* already gone */ } }
    })
  }
}
