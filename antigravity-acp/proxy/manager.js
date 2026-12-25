/**
 * Unified plugin proxy orchestrator combining:
 * - LocalProxyGateway (fixed loopback entry point enabling zero-restart hot switching)
 * - IsolatedMihomoSidecar (lazy-started dedicated Clash node core for `clash_isolated` mode)
 * - Live Clash shared port (HTTP mixed-port / SOCKS5 socks-port), custom HTTP/HTTPS/SOCKS5 upstream,
 *   direct mode, and legacy `auto` fallback.
 */
import { getClashState } from '../doctor/clash.js'
import { buildProxyLoginCommand, discoverActiveProxy, readSystemProxy } from '../doctor/env.js'
import { LocalProxyGateway, maskProxyUrl, parseUpstreamUrl, probeProxyProtocol } from './gateway.js'
import { IsolatedMihomoSidecar } from './mihomo-sidecar.js'

export const PROXY_MODE_LABELS = {
  clash_isolated: '插件独享节点',
  clash_shared: '借用后台 Clash',
  custom: '自定义独立代理',
  direct: '强制直连',
  auto: '自动检测',
}

const CLASH_CACHE_TTL_MS = 3000
const AUTO_DISCOVER_CACHE_TTL_MS = 3000
const DEFAULT_SIDECAR_FAIL_COOLDOWN_MS = 5000

function resolveMainClashEndpoint(mainClash) {
  if (!mainClash?.available) return null
  const mixedPort = Number(mainClash.mixedPort || 0) || 0
  if (mixedPort > 0) {
    return {
      mode: 'http',
      protocol: 'http',
      host: '127.0.0.1',
      port: mixedPort,
      url: `http://127.0.0.1:${mixedPort}`,
    }
  }
  const socksPort = Number(mainClash.socksPort || 0) || 0
  if (socksPort > 0) {
    return {
      mode: 'socks5',
      protocol: 'socks5',
      host: '127.0.0.1',
      port: socksPort,
      url: `socks5://127.0.0.1:${socksPort}`,
    }
  }
  return null
}

export class ProxyManager {
  constructor({ getProxyConfig, getDoctorConfig, getRoute = null, logger = null, deps = {} } = {}) {
    this.getProxyConfig = typeof getProxyConfig === 'function'
      ? getProxyConfig
      : () => ({ mode: 'auto', customUrl: '', isolated: { node: '', nodePriority: [], disabledNodes: ['DIRECT', 'REJECT'], mihomoBinary: '', clashConfigPath: '' } })
    this.getDoctorConfig = typeof getDoctorConfig === 'function'
      ? getDoctorConfig
      : () => ({ enabled: true, proxyUrl: '', clash: { enabled: true, group: 'PROXY', nodePriority: [], disabledNodes: ['DIRECT', 'REJECT'], controllerUrl: '', secret: '' } })
    this.getRoute = typeof getRoute === 'function' ? getRoute : () => null
    this.logger = logger
    this.deps = deps
    this.sidecar = deps.sidecar ?? new IsolatedMihomoSidecar({ logger })
    this.gateway = new LocalProxyGateway({
      resolveUpstream: () => this.resolveUpstream(),
      requireAuth: deps.requireGatewayAuth !== false,
      logger,
    })
    this.clashCache = { at: 0, state: null }
    this.clashInFlight = null
    this.autoDiscoverCache = { at: 0, value: null }
    this.autoDiscoverInFlight = null
    this.sidecarStartInFlight = null
    this.cacheGeneration = 0
    this.sidecarCooldownMs = typeof deps.sidecarCooldownMs === 'number' ? deps.sidecarCooldownMs : DEFAULT_SIDECAR_FAIL_COOLDOWN_MS
    this.sidecarCooldownUntil = 0
    this.sidecarLastFailError = ''
    this.applyChain = Promise.resolve()
    this.closing = null
    this.lastAppliedIsolated = null
    this.lastFallbackWarning = ''
    this.lastResolved = null
  }

  invalidateCache() {
    this.cacheGeneration += 1
    this.clashCache = { at: 0, state: null }
    this.clashInFlight = null
    this.autoDiscoverCache = { at: 0, value: null }
    this.autoDiscoverInFlight = null
    this.clearSidecarCooldown()
  }

  clearSidecarCooldown() {
    this.sidecarCooldownUntil = 0
    this.sidecarLastFailError = ''
  }

  #isSidecarRunning() {
    if (typeof this.sidecar?.isRunning === 'function') return Boolean(this.sidecar.isRunning())
    if (typeof this.sidecar?.getStatus === 'function') return Boolean(this.sidecar.getStatus()?.running)
    return Boolean(this.sidecar?.running)
  }

  async ensureGateway() {
    if (this.closing) throw new Error('本地代理已关闭')
    return this.gateway.start()
  }

  /** Return the fixed loopback gateway URL (with auth token) to inject into agy.exe & CLI calls. */
  async getGatewayUrl() {
    const info = await this.ensureGateway()
    return info.authUrl
  }

  async #readMainClash({ bypassCache = false } = {}) {
    if (!bypassCache && this.clashCache.state && Date.now() - this.clashCache.at < CLASH_CACHE_TTL_MS) {
      return this.clashCache.state
    }
    if (!bypassCache && this.clashInFlight) {
      return this.clashInFlight
    }
    const readClash = this.deps.getClashState ?? getClashState
    const docCfg = this.getDoctorConfig()
    const gen = this.cacheGeneration
    const task = Promise.resolve()
      .then(() => readClash(docCfg?.clash || {}))
      .catch(() => ({
        available: false, mixedPort: 0, socksPort: 0, proxyProtocol: '', tunEnabled: false, groups: [], nodes: [], activeNode: null, group: 'PROXY',
      }))
      .then((state) => {
        if (this.cacheGeneration === gen) {
          this.clashCache = { at: Date.now(), state }
        }
        return state
      })
    if (!bypassCache) {
      const wrapped = task.finally(() => {
        if (this.clashInFlight === wrapped) this.clashInFlight = null
      })
      this.clashInFlight = wrapped
      return wrapped
    }
    return task
  }

  async #discoverAutoUpstream({ mainClash, docCfg, bypassCache = false }) {
    if (!bypassCache && this.autoDiscoverCache.value && Date.now() - this.autoDiscoverCache.at < AUTO_DISCOVER_CACHE_TTL_MS) {
      return this.autoDiscoverCache.value
    }
    if (!bypassCache && this.autoDiscoverInFlight) {
      return this.autoDiscoverInFlight
    }
    const findProxy = this.deps.discoverActiveProxy ?? discoverActiveProxy
    const sysReader = this.deps.readSystemProxy ?? readSystemProxy
    const gen = this.cacheGeneration
    const task = Promise.resolve()
      .then(() => findProxy({
        clashState: mainClash,
        route: this.getRoute(),
        doctorCfg: docCfg,
        readSystemProxyFn: sysReader,
      }))
      .then((discovered) => {
        if (this.cacheGeneration === gen) {
          this.autoDiscoverCache = { at: Date.now(), value: discovered }
        }
        return discovered
      })
    if (!bypassCache) {
      const wrapped = task.finally(() => {
        if (this.autoDiscoverInFlight === wrapped) this.autoDiscoverInFlight = null
      })
      this.autoDiscoverInFlight = wrapped
      return wrapped
    }
    return task
  }

  async #ensureSidecarWithCooldown(opts, { bypassCooldown = false } = {}) {
    if (this.closing) throw new Error('本地代理已关闭')
    if (!bypassCooldown && !this.#isSidecarRunning() && this.sidecarCooldownUntil > Date.now()) {
      return { ok: false, cooldown: true, error: this.sidecarLastFailError || '插件独享代理内核启动失败（冷却中）' }
    }
    if (this.sidecarStartInFlight) {
      return this.sidecarStartInFlight
    }
    const run = Promise.resolve()
      .then(() => {
        if (this.closing) throw new Error('本地代理已关闭')
        return this.sidecar.ensureStarted(opts)
      })
      .then((started) => {
        if (started?.ok && started.port > 0) {
          this.clearSidecarCooldown()
        } else {
          this.sidecarLastFailError = started?.error || '插件独享代理内核启动失败'
          if (this.sidecarCooldownMs > 0) {
            this.sidecarCooldownUntil = Date.now() + this.sidecarCooldownMs
          }
        }
        return started
      })
    const wrapped = run.finally(() => {
      if (this.sidecarStartInFlight === wrapped) this.sidecarStartInFlight = null
    })
    this.sidecarStartInFlight = wrapped
    return wrapped
  }

  /** Resolve the currently active upstream target dynamically (used by gateway per-request & Doctor). */
  async resolveUpstream({ bypassCache = false, bypassSidecarCooldown = false, proxyConfigOverride = null } = {}) {
    if (this.closing) throw new Error('本地代理已关闭')
    const pCfg = proxyConfigOverride ?? this.getProxyConfig()
    const docCfg = this.getDoctorConfig()
    const mode = pCfg?.mode || 'auto'

    let result
    if (mode === 'direct') {
      result = {
        mode: 'direct',
        configMode: 'direct',
        upstreamUrl: '',
        maskedUrl: '',
        host: '',
        port: 0,
        label: '直连（不走代理）',
        source: 'direct',
        warning: '',
        isolatedFromSystemProxy: true,
        fallbackUsed: false,
      }
    } else if (mode === 'custom') {
      const parsed = parseUpstreamUrl(pCfg.customUrl || '')
      if (!parsed.ok) {
        result = {
          mode: 'error',
          configMode: 'custom',
          upstreamUrl: '',
          maskedUrl: '',
          host: '',
          port: 0,
          label: '自定义代理配置无效',
          source: 'custom',
          error: parsed.error,
          warning: '',
          isolatedFromSystemProxy: true,
          fallbackUsed: false,
        }
      } else {
        result = {
          mode: parsed.protocol === 'socks5' ? 'socks5' : parsed.protocol,
          configMode: 'custom',
          upstreamUrl: parsed.url,
          maskedUrl: parsed.maskedUrl,
          host: parsed.host,
          port: parsed.port,
          label: `自定义代理 ${parsed.maskedUrl}`,
          source: 'custom',
          warning: '',
          isolatedFromSystemProxy: true,
          fallbackUsed: false,
        }
      }
    } else if (mode === 'clash_isolated') {
      const iso = pCfg.isolated || {}
      const started = await this.#ensureSidecarWithCooldown({
        mihomoBinary: iso.mihomoBinary,
        clashConfigPath: iso.clashConfigPath,
        preferredNode: iso.node,
        nodePriority: iso.nodePriority?.length ? iso.nodePriority : docCfg?.clash?.nodePriority,
        disabledNodes: Array.isArray(iso.disabledNodes) ? iso.disabledNodes : docCfg?.clash?.disabledNodes,
      }, { bypassCooldown: bypassSidecarCooldown })
      if (started?.ok && started.port > 0) {
        const url = `http://127.0.0.1:${started.port}`
        result = {
          mode: 'http',
          configMode: 'clash_isolated',
          upstreamUrl: url,
          maskedUrl: url,
          host: '127.0.0.1',
          port: started.port,
          activeNode: started.activeNode || null,
          label: `独享节点 ${started.activeNode || `:${started.port}`}`,
          source: 'clash_isolated',
          warning: '',
          isolatedFromSystemProxy: true,
          fallbackUsed: false,
        }
      } else {
        // Graceful degradation to live Clash shared port when isolated core is unavailable
        const mainClash = await this.#readMainClash({ bypassCache })
        const mainEp = resolveMainClashEndpoint(mainClash)
        if (mainEp) {
          const fallbackWarning = `独享代理内核暂不可用（${started?.error || '启动失败'}），已自动降级借用后台 Clash :${mainEp.port}`
          result = {
            mode: mainEp.mode,
            configMode: 'clash_isolated',
            upstreamUrl: mainEp.url,
            maskedUrl: mainEp.url,
            host: mainEp.host,
            port: mainEp.port,
            activeNode: mainClash.activeNode || null,
            label: `降级借用 Clash :${mainEp.port}`,
            source: 'clash_shared_fallback',
            warning: fallbackWarning,
            isolatedFromSystemProxy: true,
            fallbackUsed: true,
          }
        } else {
          result = {
            mode: 'error',
            configMode: 'clash_isolated',
            upstreamUrl: '',
            maskedUrl: '',
            host: '',
            port: 0,
            label: '插件独享内核未就绪',
            source: 'clash_isolated',
            error: started?.error || '插件独享代理内核启动失败',
            warning: '',
            isolatedFromSystemProxy: true,
            fallbackUsed: false,
          }
        }
      }
    } else if (mode === 'clash_shared') {
      const mainClash = await this.#readMainClash({ bypassCache })
      const mainEp = resolveMainClashEndpoint(mainClash)
      if (mainEp) {
        const directModeWarn = String(mainClash.mode || '').toLowerCase() === 'direct'
          ? '后台 Clash 当前处于直连（direct）模式，借用端口时 Google 请求会被直连放行；请将 Clash 切回规则/全局模式，或改用「插件独享节点」'
          : ''
        result = {
          mode: mainEp.mode,
          configMode: 'clash_shared',
          upstreamUrl: mainEp.url,
          maskedUrl: mainEp.url,
          host: mainEp.host,
          port: mainEp.port,
          activeNode: mainClash.activeNode || null,
          label: `借用 Clash :${mainEp.port}${mainClash.activeNode ? ` (${mainClash.activeNode})` : ''}`,
          source: 'clash',
          warning: directModeWarn,
          isolatedFromSystemProxy: true,
          fallbackUsed: false,
        }
      } else if (mainClash?.available && mainClash.tunEnabled) {
        result = {
          mode: 'direct',
          configMode: 'clash_shared',
          upstreamUrl: '',
          maskedUrl: '',
          host: '',
          port: 0,
          label: `Clash TUN 直通${mainClash.activeNode ? ` (${mainClash.activeNode})` : ''}`,
          source: 'clash_tun',
          tunDirect: true,
          warning: '',
          isolatedFromSystemProxy: false,
          fallbackUsed: false,
        }
      } else {
        result = {
          mode: 'error',
          configMode: 'clash_shared',
          upstreamUrl: '',
          maskedUrl: '',
          host: '',
          port: 0,
          label: '未检测到运行中的 Clash',
          source: 'clash',
          error: mainClash?.error || '未检测到运行中的 Clash / Mihomo 端口（请先打开 Clash，或切换到「插件独享节点」）',
          warning: '',
          isolatedFromSystemProxy: true,
          fallbackUsed: false,
        }
      }
    } else {
      // Backward-compatible `auto` mode
      const mainClash = await this.#readMainClash({ bypassCache })
      const discovered = await this.#discoverAutoUpstream({ mainClash, docCfg, bypassCache })
      if (discovered.tunDirect) {
        result = {
          mode: 'direct',
          configMode: 'auto',
          upstreamUrl: '',
          maskedUrl: '',
          host: '',
          port: 0,
          label: 'Clash TUN 直通',
          source: 'clash_tun',
          tunDirect: true,
          warning: '',
          warnings: discovered.warnings,
          isolatedFromSystemProxy: false,
          fallbackUsed: false,
        }
      } else if (discovered.url) {
        const parsed = parseUpstreamUrl(discovered.url)
        const resolvedMode = parsed.ok
          ? (parsed.protocol === 'socks5' ? 'socks5' : parsed.protocol === 'https' ? 'https' : 'http')
          : 'http'
        result = {
          mode: resolvedMode,
          configMode: 'auto',
          upstreamUrl: parsed.ok ? parsed.url : discovered.url,
          maskedUrl: parsed.ok ? parsed.maskedUrl : maskProxyUrl(discovered.url),
          host: parsed.ok ? parsed.host : (discovered.host || ''),
          port: parsed.ok ? parsed.port : (discovered.port || 0),
          activeNode: discovered.source === 'clash' ? (mainClash?.activeNode || null) : null,
          label: discovered.source === 'clash'
            ? `自动借用 Clash :${discovered.port}${mainClash?.activeNode ? ` (${mainClash.activeNode})` : ''}`
            : `自动代理 ${maskProxyUrl(discovered.url)}`,
          source: discovered.source,
          warning: '',
          warnings: discovered.warnings,
          isolatedFromSystemProxy: discovered.source !== 'system',
          fallbackUsed: false,
        }
      } else {
        result = {
          mode: 'direct',
          configMode: 'auto',
          upstreamUrl: '',
          maskedUrl: '',
          host: '',
          port: 0,
          label: '未检测到代理（尝试直连）',
          source: 'none',
          warning: '',
          warnings: discovered.warnings,
          isolatedFromSystemProxy: true,
          fallbackUsed: false,
        }
      }
    }

    if (this.closing) throw new Error('本地代理已关闭')
    this.lastResolved = result
    this.lastFallbackWarning = result.fallbackUsed ? (result.warning || '') : ''
    return result
  }

  /** Apply updated proxy config serially with zero-restart tunnel switch. */
  applyConfig(nextProxyCfg = null) {
    const run = this.applyChain.then(() => this.#applyConfigInternal(nextProxyCfg))
    this.applyChain = run.catch(() => {})
    return run
  }

  async #applyConfigInternal(nextProxyCfg = null) {
    if (this.closing) throw new Error('本地代理已关闭')
    const cfg = nextProxyCfg ?? this.getProxyConfig()
    this.invalidateCache()
    this.clearSidecarCooldown()

    if (cfg?.mode !== 'clash_isolated') {
      await this.sidecar.stop()
      this.lastAppliedIsolated = null
    } else {
      const iso = cfg.isolated || {}
      const docCfg = this.getDoctorConfig()
      const nextBin = String(iso.mihomoBinary || '').trim()
      const nextCfgPath = String(iso.clashConfigPath || '').trim()
      const nextNode = String(iso.node || '').trim()
      const prev = this.lastAppliedIsolated
      const st = typeof this.sidecar.getStatus === 'function' ? (this.sidecar.getStatus() || {}) : {}
      const running = this.#isSidecarRunning()

      if (running) {
        const binChanged = Boolean((prev && nextBin !== prev.mihomoBinary) || (nextBin && st.binaryPath && nextBin !== st.binaryPath))
        const cfgChanged = Boolean((prev && nextCfgPath !== prev.clashConfigPath) || (nextCfgPath && st.sourceYamlPath && nextCfgPath !== st.sourceYamlPath))
        const nodeChanged = Boolean(nextNode && nextNode !== (st.activeNode || ''))

        if (binChanged) {
          await this.sidecar.stop()
        } else if (cfgChanged && typeof this.sidecar.syncConfig === 'function') {
          await this.sidecar.syncConfig({
            force: true,
            mihomoBinary: iso.mihomoBinary,
            clashConfigPath: iso.clashConfigPath,
            preferredNode: iso.node,
            nodePriority: iso.nodePriority?.length ? iso.nodePriority : docCfg?.clash?.nodePriority,
            disabledNodes: Array.isArray(iso.disabledNodes) ? iso.disabledNodes : docCfg?.clash?.disabledNodes,
          })
        } else if (nodeChanged && typeof this.sidecar.selectNode === 'function') {
          await this.sidecar.selectNode(nextNode)
        }
      }
      this.lastAppliedIsolated = {
        mihomoBinary: nextBin,
        clashConfigPath: nextCfgPath,
        node: nextNode,
      }
    }

    const resolved = await this.resolveUpstream({
      bypassCache: true,
      bypassSidecarCooldown: true,
      proxyConfigOverride: nextProxyCfg,
    })
    this.gateway.resetActiveTunnels(`mode=${cfg?.mode || 'auto'}`)
    return resolved
  }

  /** Return active Clash state from the right controller (isolated sidecar vs main Clash). */
  async getActiveClashState({ group = '' } = {}) {
    if (this.closing) throw new Error('本地代理已关闭')
    const pCfg = this.getProxyConfig()
    if (pCfg?.mode === 'clash_isolated') {
      const iso = pCfg.isolated || {}
      const docCfg = this.getDoctorConfig()
      const started = await this.#ensureSidecarWithCooldown({
        mihomoBinary: iso.mihomoBinary,
        clashConfigPath: iso.clashConfigPath,
        preferredNode: iso.node,
        nodePriority: iso.nodePriority?.length ? iso.nodePriority : docCfg?.clash?.nodePriority,
        disabledNodes: Array.isArray(iso.disabledNodes) ? iso.disabledNodes : docCfg?.clash?.disabledNodes,
      })
      if (started?.ok) {
        return this.sidecar.getClashState()
      }
      // Fallback view to main Clash when isolated sidecar cannot start
      const main = await this.#readMainClash({ bypassCache: true })
      return { ...main, isolatedFallback: true, isolatedError: started?.error }
    }
    const readClash = this.deps.getClashState ?? getClashState
    const docCfg = this.getDoctorConfig()
    const clashCfg = { ...(docCfg?.clash || {}), ...(group ? { group } : {}) }
    return readClash(clashCfg)
  }

  async syncIsolatedNodes({ force = true } = {}) {
    if (this.closing) throw new Error('本地代理已关闭')
    this.clearSidecarCooldown()
    const pCfg = this.getProxyConfig()
    const iso = pCfg?.isolated || {}
    const docCfg = this.getDoctorConfig()
    const res = await this.sidecar.syncConfig({
      force,
      mihomoBinary: iso.mihomoBinary,
      clashConfigPath: iso.clashConfigPath,
      preferredNode: iso.node,
      nodePriority: iso.nodePriority?.length ? iso.nodePriority : docCfg?.clash?.nodePriority,
      disabledNodes: Array.isArray(iso.disabledNodes) ? iso.disabledNodes : docCfg?.clash?.disabledNodes,
    })
    if (res.ok && res.reloaded) {
      this.gateway.resetActiveTunnels('sidecar-sync')
    }
    return res
  }

  /** Test an arbitrary custom proxy URL (protocol check + optional Google probe via gateway). */
  async testCustomProxy(rawUrl, { probeHostFn = null } = {}) {
    const protoCheck = await probeProxyProtocol(rawUrl)
    if (!protoCheck.ok) return protoCheck
    if (typeof probeHostFn === 'function') {
      const reach = await probeHostFn(rawUrl)
      return { ...protoCheck, ...reach }
    }
    return protoCheck
  }

  /** Build a copy-ready `agy login` command routed through the plugin proxy when system proxy is off. */
  async getLoginCommand({ baseCommand = 'agy login', platform = process.platform } = {}) {
    const resolved = await this.resolveUpstream()
    if (!resolved || resolved.mode === 'direct' || resolved.mode === 'error') {
      return buildProxyLoginCommand('', { platform, baseCommand })
    }
    if (resolved.mode === 'http' && resolved.upstreamUrl) {
      const parsedHttp = parseUpstreamUrl(resolved.upstreamUrl)
      if (!parsedHttp.ok || !parsedHttp.hasAuth) {
        return buildProxyLoginCommand(resolved.upstreamUrl, { platform, baseCommand })
      }
    }
    // For SOCKS5/HTTPS upstream, route terminal agy login through our HTTP gateway
    const gwUrl = await this.getGatewayUrl()
    return buildProxyLoginCommand(gwUrl, { platform, baseCommand })
  }

  async getStatusSnapshot() {
    const pCfg = this.getProxyConfig()
    const sysReader = this.deps.readSystemProxy ?? readSystemProxy
    const [sysProxyUrl, resolved] = await Promise.all([
      sysReader({ bypassCache: true }).catch(() => ''),
      this.resolveUpstream({ bypassCache: true }),
    ])
    const rawCustomUrl = pCfg?.customUrl || ''
    const parsedCustom = rawCustomUrl ? parseUpstreamUrl(rawCustomUrl) : null
    const maskedCustomUrl = rawCustomUrl ? maskProxyUrl(rawCustomUrl) : ''
    return {
      mode: pCfg?.mode || 'auto',
      modeLabel: PROXY_MODE_LABELS[pCfg?.mode || 'auto'] ?? (pCfg?.mode || 'auto'),
      customUrl: maskedCustomUrl,
      customMaskedUrl: maskedCustomUrl,
      hasCustomAuth: Boolean(parsedCustom?.ok && parsedCustom.hasAuth),
      isolated: pCfg?.isolated || {},
      systemProxy: {
        enabled: Boolean(sysProxyUrl),
        url: sysProxyUrl ? maskProxyUrl(sysProxyUrl) : '',
      },
      gateway: this.gateway.getMetrics(),
      sidecar: this.sidecar.getStatus(),
      effective: {
        mode: resolved.mode,
        source: resolved.source,
        label: resolved.label,
        host: resolved.host || '',
        port: resolved.port || 0,
        upstreamMaskedUrl: resolved.maskedUrl || '',
        activeNode: resolved.activeNode || null,
        isolatedFromSystemProxy: Boolean(resolved.isolatedFromSystemProxy),
        fallbackUsed: Boolean(resolved.fallbackUsed),
        warning: resolved.warning || '',
        error: resolved.error || '',
      },
    }
  }

  close() {
    if (this.closing) return this.closing
    this.invalidateCache()
    this.closing = Promise.allSettled([
      this.sidecar.stop(), this.gateway.close(), this.gateway.startingPromise,
      this.applyChain, this.sidecarStartInFlight, this.sidecar.syncPromise,
    ]).then(async () => {
      if (this.#isSidecarRunning()) await this.sidecar.stop()
      this.lastResolved = null
      this.lastAppliedIsolated = null
    })
    return this.closing
  }
}
