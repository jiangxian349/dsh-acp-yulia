// Local, bounded diagnostics. Never retain an incoming message, error, RPC id,
// URL or arbitrary text. Only event constants and the fields below can leave
// the process, including when a malformed configuration is being diagnosed.
import { readFileSync } from 'node:fs'
import { engine } from './native.js'

const LIMIT = 256
const eventNames = new Set([
  'turn.start', 'turn.firstOutput', 'turn.error', 'turn.cancelled', 'turn.interrupted', 'turn.complete',
  'tool.handoff', 'tool.results', 'settings.complete', 'settings.error', 'diagnosis.complete',
  'turn.retry', 'tool.dispatch', 'session.new', 'session.resumed', 'session.compacted',
  'session.acquired', 'session.lost', 'acp.restart', 'acp.start', 'acp.startFailed',
  'acp.ready', 'acp.spawnError', 'acp.exit', 'acp.bootRetry',
])
const codes = new Set([
  'ABORTED', 'CONTENT_REFUSED', 'CONTEXT_WINDOW_EXCEEDED', 'INVALID_CREDENTIAL',
  'INVALID_REQUEST', 'INVALID_RESPONSE', 'METHOD_NOT_FOUND', 'RATE_LIMIT', 'SERVER',
  'TIMEOUT', 'TRANSPORT', 'UNKNOWN_MODEL', 'EMPTY_RESPONSE', 'ENOENT', 'EPIPE',
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EACCES', 'EADDRINUSE',
])
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined
const known = (value, choices) => choices.includes(value) ? value : undefined
const codeOf = value => codes.has(value) ? value : value == null ? undefined : 'UNKNOWN'
const stamp = value => {
  const time = typeof value === 'string' ? Date.parse(value) : value
  return time > 0 && Number.isSafeInteger(time) && time < 8.64e15 ? new Date(time).toISOString() : undefined
}
const versionOf = value => typeof value === 'string' && /^v?\d{1,5}(?:\.\d{1,5}){1,3}(?:-rc\.\d{1,5})?$/.test(value) ? value : undefined
const layer = item => known(item?.status, ['ok', 'error', 'warn', 'pending', 'skipped'])
const count = list => Array.isArray(list) ? list.length : undefined

export class BridgeLog {
  started = Date.now()
  #events = []
  #written = 0
  #next = 0

  // Event names are static call-site literals. Whitelist even numeric metadata
  // by key, so adding fields to the runtime cannot silently extend the export.
  note(event, fields = {}) {
    if (!eventNames.has(event)) return
    const item = { at: Date.now(), event }
    for (const key of Object.keys(fields)) {
      const value = fields[key]
      if (key === 'code') item.code = codeOf(value)
      else if (key === 'purpose') item.purpose = known(value, ['main', 'compaction', 'title', 'summary']) ?? 'other'
      else if (key === 'action') item.action = known(value, [
        'select', 'sync', 'save', 'priority', 'policy', 'context', 'repair', 'diagnose',
        'measure', 'measureAll', 'testCustom', 'test', 'proxy', 'config', 'refresh', 'check',
      ])
      else if (['turn', 'elapsedMs', 'count', 'pending', 'messages', 'tools', 'budget', 'exitCode', 'attempt'].includes(key)) {
        item[key] = number(value)
      } else if (['ok', 'reused', 'switched', 'output', 'repaired', 'eof', 'deferred'].includes(key) && typeof value === 'boolean') {
        item[key] = value
      }
    }
    this.#events[this.#written++ % LIMIT] = item
  }

  turn(options) {
    const turn = ++this.#next
    const started = Date.now()
    let finished = false
    this.note('turn.start', { turn, purpose: options.purpose ?? 'main',
      messages: count(options.messages), tools: count(options.tools) })
    return {
      turn,
      step: (event, fields) => this.note(event, { turn, elapsedMs: Date.now() - started, ...fields }),
      finish: (kind, code) => {
        if (finished) return
        finished = true
        const event = kind === 'error' ? 'turn.error' : kind === 'aborted' ? 'turn.cancelled' :
          kind === 'tool-calls' ? 'tool.handoff' : kind === 'closed' ? 'turn.interrupted' : 'turn.complete'
        this.note(event, { turn, elapsedMs: Date.now() - started, code })
      },
    }
  }

  snapshot() {
    const first = this.#written % LIMIT
    const records = this.#written <= LIMIT ? this.#events : this.#events.slice(first).concat(this.#events.slice(0, first))
    return {
      since: stamp(this.started), omitted: Math.max(0, this.#written - LIMIT),
      events: records.map(item => ({ ...item, at: stamp(item.at) })),
    }
  }
}

function network(manager, mode) {
  let metrics, core, incomplete
  const resolved = manager?.lastResolved
  try { metrics = manager?.gateway?.getMetrics?.() } catch { incomplete = true }
  try { core = manager?.sidecar?.getStatus?.() } catch { incomplete = true }
  return {
    incomplete,
    mode: known(mode, ['auto', 'inherit', 'clash_isolated', 'clash_shared', 'custom', 'direct']),
    fallback: !!resolved?.fallbackUsed, nodeSelected: !!resolved?.activeNode,
    routeError: resolved?.mode === 'error', coreRunning: !!core?.running, coreVersion: versionOf(core?.version),
    listening: !!metrics?.listening, tunnels: number(metrics?.activeTunnels),
    requests: number(metrics?.totalRequests), failed: number(metrics?.failedRequests),
    lastSuccess: stamp(metrics?.lastSuccessAt), lastError: stamp(metrics?.lastErrorAt),
  }
}

// The host protects this exact route in the same way as the settings routes.
// It never requests model data, tests the network, repairs or changes settings.
export function logRoute(source) {
  const headers = { 'Cache-Control': 'no-store' }
  return {
    path: '/api/agy-doctor/logs', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return Response.json({ ok: false }, { status: 415, headers })
      }
      try {
        let version
        try { version = versionOf(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version) }
        catch { /* An unavailable manifest must not prevent exporting the bridge log. */ }
        const report = {
          schema: 1, plugin: 'dsh-acp-yulia', version, engine, capturedAt: new Date().toISOString(),
          platform: process.platform, arch: process.arch, node: process.versions.node,
          electron: versionOf(process.versions.electron), hostUptimeSec: Math.floor(process.uptime()),
          ...details(source),
        }
        return Response.json({ ok: true, report }, { headers })
      } catch {
        return Response.json({ ok: false }, { status: 500, headers })
      }
    },
  }
}

function diagnosis(report) {
  if (!report) return undefined
  return {
    at: stamp(report.at), ok: report.ok === true, repaired: report.repaired === true,
    automatic: report.trigger !== 'manual', mode: known(report.mode, ['check', 'repair']),
    cause: known(report.rootCause, ['healthy', 'aborted', 'proxy_down', 'region_blocked', 'proxy_all_failed',
      'proxy_unreachable', 'auth_required', 'oauth_network_error', 'acp_restart_failed', 'proxy_node_recovered',
      'acp_process_recovered', 'missing', 'expired', 'unknown']),
    actions: count(report.actions), proxy: layer(report.layers?.l1_infra), network: layer(report.layers?.l2_network),
    login: layer(report.layers?.l3_auth), process: layer(report.layers?.l4_process),
  }
}

function details(doctor) {
  let config, proxy
  try { config = doctor.getConfig() } catch { /* still export when a local file is damaged */ }
  try { proxy = doctor.getProxyConfig() } catch { /* keep the in-memory event history */ }
  return {
    settings: {
      available: !!config && !!proxy, autoRepair: config?.enabled === true,
      autoFailover: config?.clash?.enabled === true, firstResponseSec: number(config?.stallTimeoutSec),
    },
    network: {
      ...network(doctor.proxyManager, proxy?.mode),
      quarantinedNodes: doctor.quarantined.size, recentSwitches: doctor.switchTimestamps.length,
    },
    diagnosing: !!(doctor.inFlightCheck || doctor.inFlightRepair),
    diagnosis: diagnosis(doctor.lastReport), history: doctor.history.slice(0, 30).map(diagnosis),
    bridges: doctor.runtimes.slice(0, 16).map((runtime, index) => {
      const sessions = [...runtime.conversations.values()]
      const link = runtime.link
      return {
        route: index + 1, mode: runtime.isLocal ? 'local' : 'ssh', connected: !!link?.alive,
        agentVersion: versionOf(link?.agentVersion), models: runtime.catalog.list().length,
        refreshing: !!runtime.modelsRefreshInFlight, readingUsage: !!runtime.usageProbeInFlight,
        restarting: !!runtime.frontRestartInFlight, pendingRpc: number(link?.pending?.size),
        mcpListening: !!runtime.server?.listening, mcpStarting: !!runtime.bridgeStarting,
        tunnelVerified: runtime.isLocal ? undefined : !!runtime.tunnelVerified,
        sessions: sessions.length, active: sessions.filter(session => session.streaming).length,
        pendingTools: sessions.reduce((n, session) => n + session.openCalls.size, 0),
        ...runtime.events.snapshot(),
      }
    }),
    omittedRoutes: Math.max(0, doctor.runtimes.length - 16),
    ...doctor.events.snapshot(),
  }
}
