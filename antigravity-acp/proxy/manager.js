/**
 * Unified plugin proxy orchestrator combining:
 * - LocalProxyGateway (fixed loopback entry point enabling zero-restart hot switching)
 * - IsolatedMihomoSidecar (lazy-started dedicated Clash node core for `clash_isolated` mode)
 * - Live Clash shared port, custom HTTP/SOCKS5 upstream, direct mode, and legacy `auto` fallback.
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
    this.lastFallbackWarning = ''
    this.lastResolved = null
  }

  invalidateCache() {
    this.clashCache = { at: 0, state: null }
  }

  async ensureGateway() {
    return this.gateway.start()
  }

  /** Return the fixed loopback gateway URL (with auth token) to inject into agy.exe & CLI calls. */
  async getGatewayUrl() {
    const info = await this.ensureGateway()
    return info.authUrl
  }

  async #readMainClash({ bypassCache = false } = {}) {
    const now = Date.now()
    if (!bypassCache && this.clashCache.state && now - this.clashCache.at < CLASH_CACHE_TTL_MS) {
      return this.clashCache.state
    }
    const readClash = this.deps.getClashState ?? getClashState
    const docCfg = this.getDoctorConfig()
    const state = await readClash(docCfg?.clash || {}).catch(() => ({
      available: false, mixedPort: 0, tunEnabled: false, groups: [], nodes: [], activeNode: null, group: 'PROXY',
    }))
    this.clashCache = { at: now, state }
    return state
  }

  /** Resolve the currently active upstream target dynamically (used by gateway per-request & Doctor). */
  async resolveUpstream({ bypassCache = false } = {}) {
    const pCfg = this.getProxyConfig()
    const docCfg = this.getDoctorConfig()
    const mode = pCfg?.mode || 'auto'
    this.lastFallbackWarning = ''

    let result
    if (mode === 'direct') {
      result = {
        mode: 'direct',
        configMode: 'direct',
        upstreamUrl: '',
        maskedUrl: '',
        label: '直连（不走代理）',
        source: 'direct',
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
          label: '自定义代理配置无效',
          source: 'custom',
          error: parsed.error,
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
          isolatedFromSystemProxy: true,
          fallbackUsed: false,
        }
      }
    } else if (mode === 'clash_isolated') {
      const iso = pCfg.isolated || {}
      const started = await this.sidecar.ensureStarted({
        mihomoBinary: iso.mihomoBinary,
        clashConfigPath: iso.clashConfigPath,
        preferredNode: iso.node,
        nodePriority: iso.nodePriority?.length ? iso.nodePriority : docCfg?.clash?.nodePriority,
        disabledNodes: Array.isArray(iso.disabledNodes) ? iso.disabledNodes : docCfg?.clash?.disabledNodes,
      })
      if (started.ok && started.port > 0) {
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
          isolatedFromSystemProxy: true,
          fallbackUsed: false,
        }
      } else {
        // Graceful degradation to live Clash shared port when isolated core is unavailable
        const mainClash = await this.#readMainClash({ bypassCache })
        if (mainClash?.available && mainClash.mixedPort > 0) {
          const url = `http://127.0.0.1:${mainClash.mixedPort}`
          this.lastFallbackWarning = `独享代理内核暂不可用（${started.error}），已自动降级借用后台 Clash :${mainClash.mixedPort}`
          result = {
            mode: 'http',
            configMode: 'clash_isolated',
            upstreamUrl: url,
            maskedUrl: url,
            host: '127.0.0.1',
            port: mainClash.mixedPort,
            activeNode: mainClash.activeNode || null,
            label: `降级借用 Clash :${mainClash.mixedPort}`,
            source: 'clash_shared_fallback',
            warning: this.lastFallbackWarning,
            isolatedFromSystemProxy: true,
            fallbackUsed: true,
          }
        } else {
          result = {
            mode: 'error',
            configMode: 'clash_isolated',
            upstreamUrl: '',
            maskedUrl: '',
            label: '插件独享内核未就绪',
            source: 'clash_isolated',
            error: started.error || '插件独享代理内核启动失败',
            isolatedFromSystemProxy: true,
            fallbackUsed: false,
          }
        }
      }
    } else if (mode === 'clash_shared') {
      const mainClash = await this.#readMainClash({ bypassCache })
      if (mainClash?.available && mainClash.mixedPort > 0) {
        const url = `http://127.0.0.1:${mainClash.mixedPort}`
        const directModeWarn = String(mainClash.mode || '').toLowerCase() === 'direct'
          ? '后台 Clash 当前处于直连（direct）模式，借用端口时 Google 请求会被直连放行；请将 Clash 切回规则/全局模式，或改用「插件独享节点」'
          : ''
        result = {
          mode: 'http',
          configMode: 'clash_shared',
          upstreamUrl: url,
          maskedUrl: url,
          host: '127.0.0.1',
          port: mainClash.mixedPort,
          activeNode: mainClash.activeNode || null,
          label: `借用 Clash :${mainClash.mixedPort}${mainClash.activeNode ? ` (${mainClash.activeNode})` : ''}`,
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
          label: `Clash TUN 直通${mainClash.activeNode ? ` (${mainClash.activeNode})` : ''}`,
          source: 'clash_tun',
          tunDirect: true,
          isolatedFromSystemProxy: false,
          fallbackUsed: false,
        }
      } else {
        result = {
          mode: 'error',
          configMode: 'clash_shared',
          upstreamUrl: '',
          maskedUrl: '',
          label: '未检测到运行中的 Clash',
          source: 'clash',
          error: mainClash?.error || '未检测到运行中的 Clash / Mihomo 端口（请先打开 Clash，或切换到「插件独享节点」）',
          isolatedFromSystemProxy: true,
          fallbackUsed: false,
        }
      }
    } else {
      // Backward-compatible `auto` mode
      const mainClash = await this.#readMainClash({ bypassCache })
      const findProxy = this.deps.discoverActiveProxy ?? discoverActiveProxy
      const sysReader = this.deps.readSystemProxy ?? readSystemProxy
      const discovered = await findProxy({
        clashState: mainClash,
        route: this.getRoute(),
        doctorCfg: docCfg,
        readSystemProxyFn: sysReader,
      })
      if (discovered.tunDirect) {
        result = {
          mode: 'direct',
          configMode: 'auto',
          upstreamUrl: '',
          maskedUrl: '',
          label: 'Clash TUN 直通',
          source: 'clash_tun',
          tunDirect: true,
          warnings: discovered.warnings,
          isolatedFromSystemProxy: false,
          fallbackUsed: false,
        }
      } else if (discovered.url) {
        const parsed = parseUpstreamUrl(discovered.url)
        result = {
          mode: parsed.ok && parsed.protocol === 'socks5' ? 'socks5' : 'http',
          configMode: 'auto',
          upstreamUrl: parsed.ok ? parsed.url : discovered.url,
          maskedUrl: parsed.ok ? parsed.maskedUrl : maskProxyUrl(discovered.url),
          host: discovered.host,
          port: discovered.port,
          activeNode: discovered.source === 'clash' ? (mainClash?.activeNode || null) : null,
          label: discovered.source === 'clash'
            ? `自动借用 Clash :${discovered.port}${mainClash?.activeNode ? ` (${mainClash.activeNode})` : ''}`
            : `自动代理 ${maskProxyUrl(discovered.url)}`,
          source: discovered.source,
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
          label: '未检测到代理（尝试直连）',
          source: 'none',
          warnings: discovered.warnings,
          isolatedFromSystemProxy: true,
          fallbackUsed: false,
        }
      }
    }

    this.lastResolved = result
    return result
  }

  /** Apply updated proxy config immediately with zero-restart tunnel switch. */
  async applyConfig(nextProxyCfg = null) {
    const cfg = nextProxyCfg ?? this.getProxyConfig()
    this.invalidateCache()
    if (cfg?.mode !== 'clash_isolated') {
      await this.sidecar.stop()
    }
    const resolved = await this.resolveUpstream({ bypassCache: true })
    this.gateway.resetActiveTunnels(`mode=${cfg?.mode || 'auto'}`)
    return resolved
  }

  /** Return active Clash state from the right controller (isolated sidecar vs main Clash). */
  async getActiveClashState({ group = '' } = {}) {
    const pCfg = this.getProxyConfig()
    if (pCfg?.mode === 'clash_isolated') {
      const iso = pCfg.isolated || {}
      const docCfg = this.getDoctorConfig()
      const started = await this.sidecar.ensureStarted({
        mihomoBinary: iso.mihomoBinary,
        clashConfigPath: iso.clashConfigPath,
        preferredNode: iso.node,
        nodePriority: iso.nodePriority?.length ? iso.nodePriority : docCfg?.clash?.nodePriority,
        disabledNodes: Array.isArray(iso.disabledNodes) ? iso.disabledNodes : docCfg?.clash?.disabledNodes,
      })
      if (started.ok) {
        return this.sidecar.getClashState()
      }
      // Fallback view to main Clash when isolated sidecar cannot start
      const main = await this.#readMainClash({ bypassCache: true })
      return { ...main, isolatedFallback: true, isolatedError: started.error }
    }
    const readClash = this.deps.getClashState ?? getClashState
    const docCfg = this.getDoctorConfig()
    const clashCfg = { ...(docCfg?.clash || {}), ...(group ? { group } : {}) }
    return readClash(clashCfg)
  }

  async syncIsolatedNodes({ force = true } = {}) {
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
      return buildProxyLoginCommand(resolved.upstreamUrl, { platform, baseCommand })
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
    return {
      mode: pCfg?.mode || 'auto',
      modeLabel: PROXY_MODE_LABELS[pCfg?.mode || 'auto'] ?? (pCfg?.mode || 'auto'),
      customUrl: pCfg?.customUrl || '',
      customMaskedUrl: pCfg?.customUrl ? maskProxyUrl(pCfg.customUrl) : '',
      isolated: pCfg?.isolated || {},
      systemProxy: {
        enabled: Boolean(sysProxyUrl),
        url: sysProxyUrl || '',
      },
      gateway: this.gateway.getMetrics(),
      sidecar: this.sidecar.getStatus(),
      effective: {
        mode: resolved.mode,
        source: resolved.source,
        label: resolved.label,
        upstreamMaskedUrl: resolved.maskedUrl || '',
        activeNode: resolved.activeNode || null,
        isolatedFromSystemProxy: Boolean(resolved.isolatedFromSystemProxy),
        fallbackUsed: Boolean(resolved.fallbackUsed),
        warning: resolved.warning || this.lastFallbackWarning || '',
        error: resolved.error || '',
      },
    }
  }

  async close() {
    await Promise.allSettled([
      this.sidecar.stop(),
      this.gateway.close(),
    ])
  }
}
