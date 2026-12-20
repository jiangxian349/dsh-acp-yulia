/**
 * Auto-diagnosis and auto-repair orchestrator for dsh-antigravity-acp.
 *
 * Design principles:
 * - Zero background polling: automatic runs happen ONLY after an actual chat turn fails
 *   (or when the user manually triggers Check / Repair from Settings or the tool).
 * - Strict bottom-up pipeline: L1 (local infra & proxy port) -> L2 (Google endpoint reachability
 *   + Clash priority failover) -> L3 (agy auth status, hint-only) -> L4 (ACP front process).
 * - Single-flight lock, node quarantine, switch budget, and cooldown prevent repair storms.
 */
import { doctorConfig, routes, saveDoctorConfig } from '../deployment.js'
import { invalidateQuotaCache } from '../quota.js'
import { checkAgyAuth, resolveAgyBinary } from './auth.js'
import {
  buildFailoverOrder,
  checkLocalPortListening,
  closeGoogleConnections,
  failoverClashNode,
  getClashState,
  probeGoogleDirect,
  probeGoogleViaProxy,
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
const MAX_HISTORY = 20

/** Decide whether a turn error warrants running the auto-diagnosis/repair pipeline. */
export function classifyRepairableError(error) {
  const message = error instanceof Error ? error.message : String(error ?? '')
  const text = message.toLowerCase()
  const rpcCode = error?.rpcCode

  // Non-repairable or already handled cleanly by index.js core recovery:
  if (message === 'aborted' || text.includes('abort')) {
    return { repairable: false, category: 'aborted', message }
  }
  if (rpcCode === -32002 || SESSION_LOST_PATTERN.test(message)) {
    return { repairable: false, category: 'session_lost', message }
  }
  if (FRONT_STALE_PATTERN.test(message)) {
    return { repairable: false, category: 'front_stale', message }
  }
  if (rpcCode === -32602 || text.includes('invalid params')) {
    return { repairable: false, category: 'invalid_params', message }
  }
  if (text.includes('resource_exhausted') || text.includes('quota') || text.includes('too many concurrent antigravity sessions')) {
    return { repairable: false, category: 'quota', message }
  }

  // Repairable / diagnosable failure buckets:
  if (rpcCode === -32000 || /authentication required|unauthorized|\b401\b|invalid_grant|not signed in/i.test(message)) {
    return { repairable: true, category: 'auth', message }
  }
  if (/timed? ?out|timeout|no activity for|context deadline/i.test(message)) {
    return { repairable: true, category: 'timeout', message }
  }
  if (/exited|epipe|econnreset|econnrefused|ehostunreach|enetunreach|socket|ssh|eof|fetch failed|proxyconnect|tls|handshake|\b502\b|\b503\b|\b504\b|acp process|reverse tunnel|cannot reach/i.test(message)) {
    return { repairable: true, category: 'transport', message }
  }
  return { repairable: false, category: 'other', message }
}

function log(ctx, message) {
  try { ctx?.logger?.info?.(`[antigravity-doctor] ${message}`) } catch { /* ignore */ }
}

const PROXY_SOURCE_LABELS = {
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
    this.inFlight = null
    this.lastReport = null
    this.history = []
    /** nodeName -> epochMs until quarantine expires */
    this.quarantined = new Map()
    /** timestamps of recent automatic Clash node switches */
    this.switchTimestamps = []
    this.lastUnrecoverable = null
  }

  getConfig() {
    return this.deps.getConfig ? this.deps.getConfig() : doctorConfig()
  }

  saveConfig(patch) {
    return this.deps.saveConfig ? this.deps.saveConfig(patch) : saveDoctorConfig(patch)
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
    const readClash = this.deps.getClashState ?? getClashState
    const findProxy = this.deps.discoverActiveProxy ?? discoverActiveProxy
    const clash = await readClash(cfg.clash)
    const runtimeSnapshots = this.runtimes.map((rt) => rt.statusSnapshot?.() ?? {})
    const primary = runtimeSnapshots[0] ?? null
    const allRoutes = routes()
    const proxy = await findProxy({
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

    const orderedNames = clash.available
      ? buildFailoverOrder({
        allNodes: clash.nodes.map((n) => n.name),
        nodePriority: cfg.clash.nodePriority,
        disabledNodes: [],
        currentNode: '',
      }).orderedEnabled
      : []

    return {
      ok: true,
      config: cfg,
      clash: {
        available: clash.available,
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
    const clashCfg = { ...cfg.clash, ...(group ? { group } : {}) }
    const readClash = this.deps.getClashState ?? getClashState
    const runNodeTest = this.deps.testClashNode ?? testClashNode
    const clash = await readClash(clashCfg)
    if (!clash.available || !clash.controller) {
      return { ok: false, error: clash.error || '未检测到 Clash 控制器', results: [] }
    }
    const disabled = new Set(clashCfg.disabledNodes ?? ['DIRECT', 'REJECT'])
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
    const clashCfg = { ...cfg.clash, ...(group ? { group } : {}) }
    const readClash = this.deps.getClashState ?? getClashState
    const runSelect = this.deps.selectClashNode ?? selectClashNode
    const runClose = this.deps.closeGoogleConnections ?? closeGoogleConnections
    const clash = await readClash(clashCfg)
    if (!clash.available || !clash.controller) {
      return { ok: false, error: clash.error || '未检测到 Clash 控制器' }
    }
    const oldNode = clash.activeNode || ''
    const sel = await runSelect(clash.controller, clash.group, node)
    if (!sel.ok) return { ok: false, error: sel.error || '切换节点失败' }
    const closed = await runClose(clash.controller, { oldNode })
    invalidateQuotaCache()
    return {
      ok: true,
      group: clash.group,
      from: oldNode,
      to: node,
      closedConnections: closed.closedCount ?? 0,
    }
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
    const hasInjectedDeps = Object.keys(this.deps).length > 0
    if (!hasInjectedDeps && process.env.DSH_AGY_DOCTOR !== '1' && isMockAcpCommand(snap.acpCommand ?? process.env.DSH_AGY_ACP_COMMAND)) {
      return null
    }

    const classified = classifyRepairableError(error)
    if (!classified.repairable) return null

    const now = Date.now()
    if (this.lastUnrecoverable && now - this.lastUnrecoverable.at < UNRECOVERABLE_COOLDOWN_MS) {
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

    const readClash = this.deps.getClashState ?? getClashState
    const findProxy = this.deps.discoverActiveProxy ?? discoverActiveProxy
    const checkPort = this.deps.checkLocalPortListening ?? checkLocalPortListening
    const probeGoogle = this.deps.probeGoogleViaProxy ?? probeGoogleViaProxy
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
    const clash = await readClash(cfg.clash)
    report.clash = {
      available: clash.available,
      version: clash.version ?? null,
      group: clash.group,
      activeNode: clash.activeNode,
      mixedPort: clash.mixedPort,
      error: clash.error,
    }

    const proxy = await findProxy({
      clashState: clash,
      route: rt?.route ?? fallbackRoute,
      doctorCfg: cfg,
      acpCommand,
      probeFallbackPorts: Object.keys(this.deps).length === 0 && !isMockAcpCommand(acpCommand),
    })
    const proxyUrl = proxy.url
    const proxyHost = proxy.host || '127.0.0.1'
    const proxyPort = proxy.port
    const proxySourceLabel = PROXY_SOURCE_LABELS[proxy.source] ?? proxy.source
    for (const w of proxy.warnings ?? []) report.warnings.push(w)
    report.proxy = { url: proxyUrl, host: proxyHost, port: proxyPort, source: proxy.source, tunDirect: proxy.tunDirect }

    let portStatus = { ok: false, error: '未检测到本地代理端口' }
    if (proxy.tunDirect) {
      portStatus = { ok: true, tunDirect: true }
    } else if (proxyPort > 0) {
      portStatus = await checkPort(proxyPort, proxyHost)
    }

    const mcpOk = !rt || (typeof snap.mcpPort === 'number' && snap.mcpPort > 0)
    if (isLocalMode) {
      if (portStatus.ok) {
        const proxyDesc = proxy.tunDirect
          ? `Clash TUN 直通（${clash.activeNode || '未选节点'}）`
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
          detail: proxyPort > 0
            ? `本地代理端口 ${proxyHost}:${proxyPort} 未监听（${portStatus.error}），请确认代理客户端已启动`
            : '未检测到本地代理端口（Clash 未运行且系统代理 / HTTP_PROXY 均未开启）',
        }
        report.rootCause = 'proxy_down'
        report.summary = report.layers.l1_infra.detail
        report.userHint = `【自动诊断】${report.layers.l1_infra.detail}`
        report.layers.l2_network = { status: 'skipped', label: 'Google AI 接口连通性', detail: '本地代理未就绪，已跳过' }
        report.layers.l3_auth = { status: 'skipped', label: 'agy 登录状态', detail: '本地代理未就绪，已跳过' }
        report.layers.l4_process = { status: snap.linkAlive ? 'ok' : 'warn', label: 'ACP 通道进程', detail: snap.linkAlive ? `运行中 (${snap.agentVersion || 'unknown'})` : '未启动或已退出' }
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

    const attemptClashFailover = async (reasonLabel) => {
      if (failoverTried) return null
      failoverTried = true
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
      const switched = await runFailover({
        clashCfg: cfg.clash,
        state: clash,
        currentNode: clash.activeNode || '',
        quarantinedMap: this.quarantined,
        deps: this.deps.clashDeps ?? {},
      })
      if (switched.switched) {
        this.#recordSwitch()
        switchedNode = switched
        report.repaired = true
        report.clash.activeNode = switched.to
        report.actions.push(`Clash 节点从「${switched.from || '未知'}」按优先级切换至「${switched.to}」（${switched.delayMs}ms，清理 ${switched.closedConnections} 条旧 Google 连接；原因：${reasonLabel}）`)
        log(this.ctx, `switched Clash node ${switched.from} -> ${switched.to} (${switched.delayMs}ms)`)
        return switched
      }
      report.actions.push(`尝试按优先级切换 Clash 节点失败：${switched.error || switched.reason}`)
      return switched
    }

    if (isLocalMode) {
      const disabledSet = new Set(cfg.clash?.disabledNodes ?? ['DIRECT', 'REJECT'])
      const activeIsDisabled = Boolean(clash.available && cfg.clash.enabled && clash.activeNode && disabledSet.has(clash.activeNode))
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
      if (!networkOk) {
        const probe = proxy.tunDirect
          ? await probeDirect()
          : (proxyHost === '127.0.0.1' ? await probeGoogle(proxyPort) : await probeGoogle(proxyPort, 6000, proxyHost))
        if (probe.ok) {
          networkOk = true
          if (activeIsDisabled && !repair) {
            report.warnings.push(`当前 Clash 节点「${clash.activeNode}」位于已屏蔽列表，建议点击「诊断并修复」切回优先级节点`)
          }
          report.layers.l2_network = {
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
          report.layers.l4_process = { status: snap.linkAlive ? 'ok' : 'warn', label: 'ACP 通道进程', detail: snap.linkAlive ? `运行中 (${snap.agentVersion || 'unknown'})` : '未启动或已退出' }
          report.summary = report.layers.l2_network.detail
          report.userHint = `【自动诊断】${report.layers.l2_network.detail}。请检查本机网络或在「设置 → Antigravity 订阅」中调整 Clash 节点优先级。`
          this.lastUnrecoverable = { at: Date.now(), report }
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
      const agyBinary = resolveAgyBinary(acpCommand)
      let auth = await runAuthCheck({ agyBinary, proxyUrl })
      // If agy login --status hit a transient network/EOF error on oauth2, try Clash failover once!
      if (auth.status === 'network_error' && repair && !failoverTried) {
        const failover = await attemptClashFailover(`OAuth 校验网络中断：${auth.message}`)
        if (failover?.switched) {
          auth = await runAuthCheck({ agyBinary, proxyUrl })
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
      } else if (auth.status === 'logged_out') {
        authOk = false
        report.layers.l3_auth = {
          status: 'error',
          label: 'agy 登录状态',
          detail: '登录状态已失效（需要手动重新登录）',
          loginCommand: auth.loginCommand || 'agy login',
        }
        report.rootCause = 'auth_required'
        report.summary = 'agy 命令行登录状态已失效'
        report.userHint = `【自动诊断】当前代理与 Google 接口正常，但检测到 agy 命令行登录状态已失效。请在终端运行 \`${auth.loginCommand || 'agy login'}\` 完成重新登录后再重试对话。`
        report.layers.l4_process = { status: snap.linkAlive ? 'ok' : 'warn', label: 'ACP 通道进程', detail: snap.linkAlive ? `运行中 (${snap.agentVersion || 'unknown'})` : '未启动或已退出' }
        this.lastUnrecoverable = { at: Date.now(), report }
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
        || (switchedNode !== null && (snap.streamingConversations ?? 0) <= 1)
      ),
    )

    if (shouldRestartFront) {
      try {
        await rt.restartFront(`doctor repair (${triggerCategory || 'manual'})`)
        report.repaired = true
        report.actions.push('已重启本地 ACP 通道进程并清理旧进程树')
        const after = rt.statusSnapshot?.() ?? snap
        report.layers.l4_process = {
          status: after.linkAlive ? 'ok' : 'error',
          label: 'ACP 通道进程',
          detail: after.linkAlive ? `已重启就绪（agy ${after.agentVersion || 'unknown'}）` : '重启后仍未存活',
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
          ? `运行正常（agy ${snap.agentVersion || 'unknown'}，活跃会话 ${snap.activeConversations ?? 0}）`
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
                enum: ['status', 'check', 'repair', 'test_clash', 'select_node', 'set_priority', 'refresh_models'],
                description: 'Operation to perform: status (fast snapshot), check (L1-L4 read-only diagnosis), repair (auto failover & restart), test_clash (probe Google endpoints per node), select_node (switch active Clash node), set_priority (save ordered Clash node priority), refresh_models (dynamically probe latest upstream models and per-model thinking efforts).',
              },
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
              throw new Error(`unknown action: ${action}`)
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
