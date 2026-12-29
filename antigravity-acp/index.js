/**
 * Gemini (AI Pro) as a first-class DSH model, spoken to through the official
 * Antigravity ACP server (`agy acp`) on a remote host you configure.
 *
 * Google only ever sees the official client. This process speaks JSON-RPC over
 * an SSH stdio channel and exposes DSH tools as a loopback MCP server that the
 * remote client reaches through a reverse tunnel. Tool execution, approval,
 * and rendering stay inside DSH: an MCP call parks until the next model step
 * brings the tool result back.
 *
 * Concurrency model (v2):
 *   - one ACP front per route, with a separate worker per conversation;
 *   - one shared MCP bridge server + one shared reverse tunnel, addressed by a
 *     tenant that is stable for the conversation's whole life (a rotating
 *     tenant used to 401 in-flight tool calls);
 *   - a bounded number of live ACP sessions, idle ones evicted LRU-first.
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import { PENDING_LIMIT, RpcReader, writeRpc } from './transport.js'
import {
  AWAIT_TOOL, MAX_TOOL_RETRIES, MAX_TOOL_ARGUMENT_UNITS, READY_TOOL_BYTES, MAX_MCP_BYTES,
  MAX_MCP_BATCH, rejectMcpSize, closeMcpStream, mcpClosed, describeToolRequest, toolError,
  relayNotice, READY_OVERFLOW, toolReplyBytes, RecentToolResults,
} from './mcp.js'
import {
  observeUsage, emitUsage, normalizeRawUsage, toDshUsageChunk,
} from './usage.js'
import { MessageFence } from './fence.js'
import { createHash, hash, randomBytes, timingSafeEqual } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { engine, native } from './native.js'
import { BridgeLog } from './diagnostics.js'
import { blockHashOf, captureHistory, historyEntries, isHistory } from './history.js'
import { DEFAULT_STALL_TIMEOUT_SEC, deployment, doctorConfig, proxyConfig, requireSsh, routes, toolsConfig } from './deployment.js'
import { getClashState } from './doctor/clash.js'
import { buildLocalAgySpawnSpec, defaultAgyHome, discoverActiveProxy, isLocalRoute, isMockAcpCommand, resolveAgyBinary } from './doctor/env.js'
import { applyDoctor, Doctor } from './doctor/index.js'
import { formatChatFailure, formatEmptyTurnMessage } from './errors.js'
import { discoverModelsViaAcp, discoverModelsViaCli, formatEffortLabel, ModelCatalog, parseAcpConfigOptions, probeModelsOnSession } from './models-catalog.js'
import { ProxyManager } from './proxy/manager.js'
import { applyQuota, invalidateQuotaCache } from './quota.js'
import {
  buildBridgeAgentMarkdown,
  buildCompactToolInventory,
  buildSystemPreamble,
  buildToolRules,
  classifyToolUpdate,
  compactTranscriptMessages,
  dedupeDeltaContextMessages,
  DEFAULT_TOOL_DESC_MAX,
  formatAttachmentHint,
  formatNativeToolProgress,
  formatToolSummary,
  isAllowedBuiltinTool,
  nativeToolPhase,
  progressArgs,
  progressText,
  resolveAllowedBuiltins,
  sanitizeSchema,
  truncateToolDescription,
} from './tools-policy.js'

export const inject = ['llm', 'credentials', 'connection', 'tools']

/**
 * Terminate a child process and, on Windows, its entire descendant tree.
 * Spawning `sh -c ...` on Windows creates `sh.exe -> bash.exe -> agy.exe -> workers`;
 * plain `child.kill('SIGTERM')` only terminates `sh.exe` and leaks the real `agy.exe`
 * front and worker processes forever.
 */
function killProcessTree(child) {
  if (!child || child.exitCode != null) return
  if (process.platform === 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
      const sysTaskkill = join(systemRoot, 'System32', 'taskkill.exe')
      const taskkillBin = existsSync(sysTaskkill) ? sysTaskkill : 'taskkill'
      const killer = execFile(taskkillBin, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
      killer.unref?.()
    } catch { /* fall through */ }
  }
  try { child.kill('SIGTERM') } catch { /* already gone */ }
}

/** Server name agy prefixes onto our MCP tools; anything else is one of agy's own tools. */
const MCP_SERVER = 'dsh'
function currentToolsPolicy() {
  const cfg = toolsConfig()
  const allowedBuiltins = new Set(resolveAllowedBuiltins({ configured: cfg.allowedBuiltins }))
  const envMax = Number(process.env.DSH_AGY_TOOL_DESC_MAX)
  const descriptionMaxChars = (Number.isFinite(envMax) && envMax > 0)
    ? Math.max(256, Math.floor(envMax))
    : (cfg.descriptionMaxChars || DEFAULT_TOOL_DESC_MAX)
  const showNativeProgress = process.env.DSH_AGY_NATIVE_PROGRESS !== '0' && cfg.showNativeProgress !== false
  const dedupeContext = process.env.DSH_AGY_DEDUPE_CONTEXT !== '0' && cfg.dedupeContext !== false
  return { allowedBuiltins, descriptionMaxChars, showNativeProgress, dedupeContext }
}
const INITIAL_TOOLS_POLICY = currentToolsPolicy()
/** Whitelisted Antigravity built-in tools (single source of truth shared with `dsh-bridge.md`). */
const ALLOWED_BUILTIN_TOOLS = INITIAL_TOOLS_POLICY.allowedBuiltins
/** Maximum characters forwarded per MCP tool description (preserves full PTC `run_code` docs). */
const TOOL_DESC_MAX = INITIAL_TOOLS_POLICY.descriptionMaxChars
/** Emit live progress lines into the reasoning stream while whitelisted native tools run. */
const SHOW_NATIVE_PROGRESS = INITIAL_TOOLS_POLICY.showNativeProgress
/** Deduplicate identical/superseded `<system-reminder>` & runtime-context snapshots across turns/replays. */
const DEDUPE_CONTEXT = INITIAL_TOOLS_POLICY.dedupeContext
/** Corrective rules sent only when retrying an empty turn after a disallowed built-in tool call. */
const TOOL_RULES = buildToolRules({ allowedTools: [...ALLOWED_BUILTIN_TOOLS] })
function parsePositiveInt(value) {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}
// agy 1.5.21+ reports raw model capacity (1,048,576 for Gemini, 1,000,000 for Claude)
// via `usage_update.size`, while agy's internal auto-compaction checkpointer runs at
// ~512,000 for Gemini models. Default Gemini models to a 512,000 ceiling out of the box
// so DSH preempts agy's hidden internal compaction on every machine (zero env config),
// while keeping explicit user overrides (`contextWindows`, `contextWindow`, or
// `DSH_AGY_CONTEXT_WINDOW`) authoritative.
const DEFAULT_CONTEXT_WINDOW = 1_048_576
export const DEFAULT_GEMINI_CONTEXT_WINDOW = 512_000
const EXPLICIT_CONTEXT_WINDOW = parsePositiveInt(process.env.DSH_AGY_CONTEXT_WINDOW)
/** Automatic long-decode continuations when the agent stops on `max_tokens`. */
const MAX_CONTINUATIONS = Number(process.env.DSH_AGY_CONTINUATIONS ?? 3)
const CONTINUE_PROMPT = 'Continue exactly where your previous output stopped. Do not repeat any earlier text.'
/** In-band instruction used when a rebuilt prompt would otherwise carry no user text. */
const EMPTY_INPUT_CONTINUATION = 'Continue the task from the latest tool results above.'
/** Fallback tool: invokes any harness tool by name, including ones not declared. */
const CALL_TOOL = 'dsh_call_tool'
/** Set to 0 to simulate an upstream that stopped honouring the undocumented `_meta`. */
const META_SYSTEM_PROMPT = process.env.DSH_AGY_META_SYSTEM_PROMPT !== '0'
/**
 * Experimental rollback (2026-12-21): deliver the main DSH system prompt through
 * the legacy `_meta.antigravity.systemPrompt.append` path again, as v5.5.18 did.
 * Create `<cache>/main-prompt-meta` or set DSH_AGY_MAIN_PROMPT_DELIVERY=meta to
 * enable; remove the marker or set the env to `inband` to return to the v5.9.0
 * in-band path. Kept opt-in so the default stays unchanged during the experiment.
 */
const MAIN_PROMPT_META_MARKER = join(homedir(), '.dsh', 'cache', 'antigravity-acp', 'main-prompt-meta')
/** Evaluated per handshake so toggling the marker takes effect without another module reload. */
function mainPromptViaMeta() {
  const delivery = String(process.env.DSH_AGY_MAIN_PROMPT_DELIVERY || (existsSync(MAIN_PROMPT_META_MARKER) ? 'meta' : 'inband')).trim().toLowerCase()
  return META_SYSTEM_PROMPT && delivery === 'meta'
}
/** Warm the ACP front at load so the first real turn does not pay process startup. */
const WARMUP = process.env.DSH_AGY_WARMUP !== '0'
/** Dynamically discover upstream models & per-model thinking efforts from agy (0 = pin static config). */
const DYNAMIC_MODELS = process.env.DSH_AGY_DYNAMIC_MODELS !== '0'
/** Revalidate cached upstream models in the background once older than this TTL. */
const MODELS_TTL_MS = Number(process.env.DSH_AGY_MODELS_TTL_MS ?? 300_000)
/** Timeout for one live ACP model discovery probe. */
const MODELS_DISCOVERY_TIMEOUT_MS = Number(process.env.DSH_AGY_MODELS_TIMEOUT_MS ?? 15_000)
/** Opt-in flag allowing mock ACP test runners to exercise live startup/read catalog probes. */
const MOCK_CATALOG_PROBE = process.env.DSH_AGY_MOCK_CATALOG === '1'
const PARK_SETTLE_MS = (() => {
  const envVal = Number(process.env.DSH_AGY_PARK_SETTLE_MS)
  if (Number.isFinite(envVal) && envVal >= 10) return Math.round(envVal)
  return 80
})()
/**
 * agy caps a single MCP call at 180s and Gemini's implicit cache has an idle TTL,
 * so a long tool answers with a still-running notice before either bites.
 */
const RELAY_AFTER_MS = Number(process.env.DSH_AGY_RELAY_AFTER_MS ?? 85_000)

/**
 * A turn that never comes back used to hang forever: `session/prompt` was issued
 * with no timer. A hard ceiling turns a silent stall into an explicit error.
 * Set DSH_AGY_PROMPT_TIMEOUT_MS=0 to disable.
 */
const PROMPT_TIMEOUT_MS = Number(process.env.DSH_AGY_PROMPT_TIMEOUT_MS ?? 0)
/**
 * A flat per-prompt deadline is wrong in both directions: it kills a healthy
 * agentic turn that is still working, and it takes minutes to notice a dead one.
 * The watchdog resets on every inbound update instead, with a much longer budget
 * while a parked tool call is outstanding (the agent is waiting on us, not lost).
 */
const IDLE_TIMEOUT_MS = Number(process.env.DSH_AGY_IDLE_TIMEOUT_MS ?? 180_000)
const WORK_IDLE_TIMEOUT_MS = Number(process.env.DSH_AGY_WORK_IDLE_TIMEOUT_MS ?? 3_600_000)
const WATCHDOG_TICK_MS = Number(process.env.DSH_AGY_WATCHDOG_TICK_MS ?? 2_000)
const INIT_TIMEOUT_MS = Number(process.env.DSH_AGY_INIT_TIMEOUT_MS ?? 25_000)
const SESSION_NEW_TIMEOUT_MS = Number(process.env.DSH_AGY_SESSION_NEW_TIMEOUT_MS ?? 30_000)
const SESSION_RESUME_TIMEOUT_MS = Number(process.env.DSH_AGY_SESSION_RESUME_TIMEOUT_MS ?? 30_000)
const CONFIG_TIMEOUT_MS = Number(process.env.DSH_AGY_CONFIG_TIMEOUT_MS ?? 25_000)
/** Close an ACP session that has been idle this long, freeing the remote process. */
const IDLE_MS = Number(process.env.DSH_AGY_IDLE_MS ?? 120_000)
/**
 * ACP does not stop the agent from emitting updates after the prompt response
 * ("session updates are not limited to active prompt turns"), and the
 * notification carries no prompt id. acpx solves this with a quiet drain before
 * the next prompt; we do the same, so a late tail lands in the closing turn.
 */
const QUIET_MS = Number(process.env.DSH_AGY_QUIET_MS ?? 250)
const QUIET_MAX_MS = Number(process.env.DSH_AGY_QUIET_MAX_MS ?? 2_000)
/** How often the idle sweep runs. */
const SWEEP_MS = Number(process.env.DSH_AGY_SWEEP_MS ?? 60_000)
/**
 * Beyond this many live ACP sessions, idle ones are evicted before a new one opens.
 * Each ACP session keeps its own worker, and `agy` does not reap those workers;
 * only `session/close` does. Size the cap to the remote host. The idle TTL is
 * what gives that memory back.
 */
const MAX_SOFT_SESSIONS = parsePositiveInt(process.env.DSH_AGY_MAX_SESSIONS) ?? 3
/** Past this, a new conversation is refused instead of piling onto the host. */
const MAX_HARD_SESSIONS = parsePositiveInt(process.env.DSH_AGY_MAX_SESSIONS_HARD) ?? 4
/**
 * ACP gives sessions a stable id and a `session/resume` method that reconnects to
 * an existing session WITHOUT replaying history. Persisting that id means a new
 * process (idle eviction, app restart, crash) can pick up where it left off
 * instead of re-feeding a 120k-character transcript.
 */
const RESUME = process.env.DSH_AGY_RESUME !== '0'
/**
 * A tool call that comes back unknown means the agent is holding a tool list this
 * harness never offered: agy freezes the MCP declaration set when the session is
 * created and never re-reads it, so a session built during a bad handshake stays
 * tool-less for its whole life. Rebuilding it costs one replay, which beats every
 * later turn failing the same way — so allow a small, fixed number per conversation.
 */
const SESSION_REPAIRS = Number(process.env.DSH_AGY_SESSION_REPAIRS ?? 2)
/**
 * The host answering `session/prompt` like this means the session it names no
 * longer exists: its worker was killed (host guard, OOM), the front restarted, or
 * an idle sweep closed it. Prompting the same id again cannot succeed, and the
 * conversation would otherwise keep it forever — ensureSession trusts a bound id
 * and never re-handshakes — so every retry spends itself on a dead session. Treat
 * it like a front exit for this one conversation: drop the id, rebuild next time.
 */
// agy 1.5.20 rejects sessions created by other apps/builds; 1.5.15 reports a
// missing id as JSON-RPC -32002 and the wording can be "trajectory not found".
const SESSION_LOST = /session not found|unknown session|no such session|trajectory not found/i
/**
 * agy updates itself in place. A front started before the update keeps running the
 * renamed/deleted binary, so the moment it must fork a worker (a new session, or a
 * model/effort change that restarts the session's worker) it fails with
 * `fork/exec …/agy.<ts>.old: no such file or directory`. The front is alive but
 * useless: replace it and retry instead of reporting the turn as failed.
 */
const FRONT_STALE = /starting worker|fork\/exec .*\.old\b|no such file or directory.*\/agy|CreateProcess.*\.old\b|cannot find the file specified.*agy/i
/**
 * A remote port is a shared name on someone else's machine. When an earlier DSH
 * process died without tearing its forward down, sshd can still be holding that
 * port, and a new `-R` then either fails to bind or binds next to the dead
 * listener — which answers every probe with silence. The port is invisible to
 * the user, so move to another one instead of failing the turn.
 */
const TUNNEL_PORTS = Number(process.env.DSH_AGY_TUNNEL_PORTS ?? 5)
/**
 * Attempts allowed per route per window. A forward that keeps failing used to
 * retry as fast as its callers asked: one incident produced 1336 failed binds in
 * fifteen minutes, and on a small host that flood is what took the machine down.
 * The budget turns "retry forever" into "stop and say so".
 */
const TUNNEL_SPAWNS = Number(process.env.DSH_AGY_TUNNEL_SPAWNS ?? 20)
const TUNNEL_SPAWN_WINDOW_MS = 10 * 60_000
/** How long shutdown waits for `session/close` to reach the remote before tearing the link down. */
const SHUTDOWN_GRACE_MS = 1_500
/** How long a fresh forward gets before it counts as unreachable. */
const TUNNEL_VERIFY_MS = 15_000
/** A retry on another port does not deserve the full window. */
const TUNNEL_VERIFY_RETRY_MS = 6_000
/** sshd's own words when the requested remote port is already taken. */
const REMOTE_PORT_TAKEN = /remote port forwarding failed|Address already in use|cannot listen to port/i
/**
 * ssh could not get a session at all. That is the host or the network refusing
 * us, not a port problem, so moving ports would only make the failure slower.
 */
const SSH_UNREACHABLE = /Connection timed out|banner exchange|Connection refused|No route to host|Could not resolve hostname|Permission denied|Host key verification failed|Connection reset/i
/** How a frozen remote tool list surfaces: the name was never dispatvable there. */
const UNKNOWN_TOOL_TEXT = /unknown tool|not a known tool|no such tool|unrecognized tool|tool [^.\n]{0,40}not found/i
const CWD = process.env.DSH_AGY_CWD || ''
const SESSION_STORE = process.env.DSH_AGY_SESSION_STORE || join(homedir(), '.dsh', 'cache', 'antigravity-acp', 'sessions.json')
/**
 * One instance for every route. Two stores on one file each hold their own copy
 * and rewrite the whole file, so a save from one route silently dropped the
 * other route's entries — and with them the ACP session ids used for resume.
 */
let sharedStore
/**
 * Replay budget in BYTES, not characters. An unpatched `agy` truncates a single
 * USER_INPUT at 64,000 * 3 = 192,000 bytes, so a char-based 120k budget can be
 * 360KB of UTF-8 for Chinese text and get silently tail-truncated.
 */
const REPLAY_BUDGET_BYTES = Number(process.env.DSH_AGY_REPLAY_BYTES ?? 160_000)
/** Reserve room for the newest request while keeping system instructions in the same safe in-band envelope. */
const MIN_HISTORY_PROMPT_BYTES = Math.min(16_000, Math.max(1_000, Math.floor(REPLAY_BUDGET_BYTES / 4)))
/** Never send an unlimited system prompt through `_meta`; large upstream system blobs trigger EOF/429. */
const INBAND_SYSTEM_BUDGET_BYTES = Math.max(1_000, Math.min(120_000, REPLAY_BUDGET_BYTES - MIN_HISTORY_PROMPT_BYTES))
/** How many past user messages may re-supply image blocks when replaying a transcript. */
const MAX_TRANSCRIPT_IMAGES = 3
/** ACP client identity sent in `initialize`. */
const CLIENT_NAME = deployment.clientName
/** Bridge agent name when a route does not set one. */
const AGENT_NAME = 'dsh-bridge'
/** Where MCP screenshot tools are expected to write (the mcp-playwright `cwd`). */
const SCREENSHOT_DIR = deployment.screenshotDir
/**
 * Fallback system preamble when `--agent dsh-bridge` is not active; when the
 * bridge agent is active, its `.md` body already supplies these exact rules.
 */
const SYSTEM_PREAMBLE = buildSystemPreamble({
  allowedTools: [...ALLOWED_BUILTIN_TOOLS],
  screenshotDir: SCREENSHOT_DIR,
})
/** Debug hook: run a local stand-in instead of `ssh … agy acp`. Test only. */
const ACP_COMMAND = process.env.DSH_AGY_ACP_COMMAND || ''
/** Debug hook: skip the reverse tunnel when the MCP peer is local. Test only. */
const NO_TUNNEL = process.env.DSH_AGY_NO_TUNNEL === '1'

export { sanitizeSchema, normalizeRawUsage, toDshUsageChunk }

const sshOptions = (route) => [
  '-i', route.sshKey,
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=12',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=3',
  '-o', 'TCPKeepAlive=yes',
]

function log(ctx, message) {
  try { ctx.logger?.info?.(`[antigravity-acp] ${message}`) } catch { /* ignore */ }
}

/**
 * Metadata-only trace, written only while the marker file exists.
 * Never records prompt or answer text: kinds, lengths, tool names, stop reasons.
 */
const DIAG_MARKER = join(homedir(), '.dsh', 'cache', 'antigravity-acp', 'diag-on')
const DIAG_LOG = join(homedir(), '.dsh', 'cache', 'antigravity-acp', 'diag.jsonl')
// Cache only an absent marker. Disabling a live trace takes effect on the
// very next write. A normal stream should not stat a file for every token.
let diagAbsentUntil = 0
function diag(event, fields = {}) {
  try {
    const now = Date.now()
    if (now < diagAbsentUntil) return
    if (!existsSync(DIAG_MARKER)) {
      diagAbsentUntil = now + 250
      return
    }
    appendFileSync(DIAG_LOG, JSON.stringify({ at: new Date().toISOString(), event, ...fields }) + '\n')
  } catch { /* diagnostics never break a turn */ }
}

/** Tiny persisted map: conversation key -> the ACP session it is bound to. */
function abortError() {
  const err = new Error('aborted')
  err.code = 'ABORTED'
  return err
}

function raceAbort(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {})
    return Promise.reject(abortError())
  }
  let onAbort
  const abortPromise = new Promise((_, reject) => {
    onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const safeWork = Promise.resolve(promise)
  return Promise.race([safeWork, abortPromise]).finally(() => {
    signal.removeEventListener('abort', onAbort)
    if (signal.aborted) safeWork.catch(() => {})
  })
}

function isEphemeralPurpose(purpose) {
  return Boolean(purpose && purpose !== 'main')
}

const LEGACY_EPHEMERAL_STORE_SUFFIX = /:(?:compaction|session-title|timeline-report|open-skydive|title|summary|auxiliary|subtask|background-title)(?::[0-9a-f]{6})?$/i
function isLegacyEphemeralStoreKey(key) {
  return LEGACY_EPHEMERAL_STORE_SUFFIX.test(String(key ?? ''))
}

class SessionStore {
  constructor(path) {
    this.path = path
    this.entries = {}
    this.saveTimer = undefined
    try {
      const raw = readFileSync(path, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        let pruned = false
        for (const [k, v] of Object.entries(parsed)) {
          if (isLegacyEphemeralStoreKey(k)) { pruned = true; continue }
          this.entries[k] = v
        }
        if (pruned) this.#scheduleSave()
      }
    } catch { this.entries = {} }
  }

  get(key) { return this.entries[key] }

  set(key, value) {
    if (isLegacyEphemeralStoreKey(key)) return
    this.entries[key] = { ...value, savedAt: new Date().toISOString() }
    this.#scheduleSave()
  }

  delete(key) {
    if (this.entries[key] === undefined) return
    delete this.entries[key]
    this.#scheduleSave()
  }

  #scheduleSave() {
    clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => this.save(), 250)
    this.saveTimer.unref?.()
  }

  save() {
    clearTimeout(this.saveTimer)
    this.saveTimer = undefined
    let tmp
    let renamed = false
    try {
      for (const key of Object.keys(this.entries)) {
        if (isLegacyEphemeralStoreKey(key)) delete this.entries[key]
      }
      const maxEntries = Number(process.env.DSH_AGY_SESSION_STORE_MAX ?? 120)
      const keys = Object.keys(this.entries)
      if (Number.isFinite(maxEntries) && maxEntries > 0 && keys.length > maxEntries) {
        keys
          .sort((a, b) => String(this.entries[a]?.savedAt ?? '').localeCompare(String(this.entries[b]?.savedAt ?? '')))
          .slice(0, keys.length - maxEntries)
          .forEach((key) => { delete this.entries[key] })
      }
      mkdirSync(join(this.path, '..'), { recursive: true })
      const suffix = randomBytes(4).toString('hex')
      tmp = `${this.path}.${process.pid}.${suffix}.tmp`
      writeFileSync(tmp, JSON.stringify(this.entries), 'utf8')
      renameSync(tmp, this.path)
      renamed = true
    } catch { /* a cache file must never break a turn */ } finally {
      if (tmp && !renamed) {
        try { unlinkSync(tmp) } catch { /* ignore cleanup error */ }
      }
    }
  }
}

function textOf(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('')
}

/** Join multi-block system messages with paragraph breaks (matching DSH's own serializer). */
function systemTextOf(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0)
    .map((block) => block.text)
    .join('\n\n')
    .trim()
}

/**
 * Extract the canonical session system prompt from both `options.system` (one-shot
 * callers) and leading `role: 'system'` messages (DSH Agent Loop).
 *
 * DSH's Agent Loop puts the main system prompt in leading `role: 'system'` messages,
 * while one-shot helpers pass `options.system`. Extract the leading blocks so the
 * replay renderer can keep their beginning (Timeline/memory/tool rules) in-band
 * instead of letting `tailByBytes` discard the head of an oversized transcript.
 * They deliberately do NOT go into `_meta.antigravity.systemPrompt.append`: agy
 * 1.6.1 accepts tiny append values but fails large ones with EOF/HTTP 429.
 */
export function extractSessionSystemPrompt(optionsSystem = '', messages = []) {
  const parts = []
  const opt = String(optionsSystem ?? '').trim()
  if (opt) parts.push(opt)
  const list = Array.isArray(messages) ? messages : []
  let leadingCount = 0
  while (leadingCount < list.length && list[leadingCount]?.role === 'system') {
    const body = systemTextOf(list[leadingCount])
    if (body) parts.push(body)
    leadingCount += 1
  }
  return {
    system: parts.join('\n\n'),
    leadingCount,
    restMessages: list.slice(leadingCount),
  }
}

function toolCallIdOf(message) {
  return message?.toolCallId || message?.source?.callId || ''
}

function safeEqual(left, right) {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** True when a tool result says the harness does not know the name it was handed. */
function unknownToolReply(content) {
  const blocks = Array.isArray(content) ? content : []
  return blocks.some((block) => (
    block?.type === 'text' && typeof block.text === 'string' && UNKNOWN_TOOL_TEXT.test(block.text)
  ))
}

/**
 * agy names our tools `mcp_<server>_<tool>`, but a tenant-qualified or bare
 * variant can show up depending on the client build. Accept all of them.
 */
function normalizeToolName(raw, known = undefined) {
  const name = String(raw ?? '')
  if (name === AWAIT_TOOL || name === CALL_TOOL) return name
  if (name.startsWith(`mcp_${MCP_SERVER}_`)) {
    const rest = name.slice(`mcp_${MCP_SERVER}_`.length)
    return rest === AWAIT_TOOL.replace(/^dsh_/, '') ? AWAIT_TOOL : rest
  }
  if (name.startsWith('mcp_')) {
    const cut = name.indexOf('_', 4)
    if (cut > 0) return name.slice(cut + 1)
  }
  if (name.startsWith('dsh_')) {
    const stripped = name.slice(4)
    if (!known || known.size === 0 || known.has(stripped)) return stripped
  }
  return name
}

/**
 * The name the model is shown for a harness tool.
 *
 * It must be the tool's declared name exactly. Prefixing produced a third spelling
 * (`mcp_dsh_mcp__ddg-search__search`) that no model reproduces; in practice the
 * agent emitted `ddg-search__search`, the bridge could not match it, and every MCP
 * server — search, fetch, github, context7, playwright — was silently unreachable.
 */
function exposedName(name) {
  return String(name ?? '')
}

/**
 * Map a name the model actually emitted onto a registered harness tool.
 *
 * Precedence: the exact declared name, then the legacy `mcp_dsh_` spelling, then
 * an unambiguous suffix match (models drop the `mcp__<server>__` namespace). An
 * ambiguous or genuinely unknown name is returned unchanged so the harness still
 * reports it instead of dispatching to a lookalike.
 */
function resolveToolName(raw, known, lookup = undefined) {
  const name = String(raw ?? '')
  // Never dispatch a replacement-character alias for an invalid RPC string.
  if (lookup && name.isWellFormed()) return lookup.resolve(name)
  if (name === '') return name
  if (!known || known.size === 0) return normalizeToolName(name)
  if (known.has(name)) return name
  const direct = normalizeToolName(name, known)
  if (known.has(direct)) return direct
  const matches = []
  for (const candidate of known) {
    if (candidate.endsWith(`__${name}`) || candidate.endsWith(`_${name}`)) matches.push(candidate)
  }
  return matches.length === 1 ? matches[0] : direct
}

// Cold, retired and disconnected sessions have no authority to grant a new
// permission. In particular, an update can arrive after the prompt response
// but before its success handler has retired the turn.
function permissionOutcome(conversation, params) {
  const options = Array.isArray(params?.options) ? params.options : []
  const valid = option => typeof option?.optionId === 'string' && option.optionId.length > 0
  const pick = kind => options.find(option => valid(option) && option.kind === kind)
  const tool = params?.toolCall
  const live = conversation?.activeTurn != null && !conversation.disposed && !conversation.failed &&
    conversation.sessionId != null && conversation.sessionId === params?.sessionId &&
    conversation.promptEnded !== conversation.generation && conversation.confirmedPrompt !== conversation.generation
  let choice
  if (live && isAllowedBuiltinTool(tool, ALLOWED_BUILTIN_TOOLS)) choice = pick('allow_once') ?? pick('allow')
  if (!choice) {
    choice = pick('reject_once') ?? pick('reject')
    if (live && conversation.refusals.length < 64) conversation.refusals.push('permission denied')
    diag('permission.request', { optionCount: options.length })
  }
  return choice ? { outcome: 'selected', optionId: choice.optionId } : { outcome: 'cancelled' }
}

function sessionAvailable(link, id, owner) {
  if (typeof id !== 'string' || id.length > 4096 || !id.trim()) return false
  const bound = link.listeners?.get(id)
  const pending = link.resuming?.get(id)
  return (!bound || bound === owner) && (!pending || pending === owner)
}

/** One JSON-RPC peer over `ssh … agy acp`; the reverse tunnel is owned by Runtime. */
class Link {
  constructor(ctx, runtime) {
    this.ctx = ctx
    this.runtime = runtime
    /** sessionId -> conversation, so notifications route to the owning session. */
    this.listeners = new Map()
    this.resuming = new Map()
    /** Short-lived buffer for early session/update frames arriving in the same chunk as session/new. */
    this.bufferedUpdates = new Map()
    /** Agent version, used to gate workarounds for behaviour upstream fixed. */
    this.agentVersion = undefined
    this.child = undefined
    this.bufferedChars = 0
    this.pending = new Map()
    this.nextId = 0
    this.ready = undefined
    this.stderr = ''
    this.closed = false
    /** Bumped per child process, so a late exit cannot fail a newer turn. */
    this.epoch = 0
  }

  get alive() {
    return this.child !== undefined && this.child.exitCode == null
  }

  start() {
    if (this.closed || this.runtime?.stopping) return Promise.reject(new Error('ACP link was stopped'))
    if (this.ready) return this.ready
    // A rejected `ready` used to stick forever, bricking every later turn.
    this.runtime?.events?.note('acp.start')
    const ready = this.#start().catch((error) => {
      this.runtime?.events?.note('acp.startFailed', { code: error?.code })
      if (this.ready !== ready) throw error
      this.ready = undefined
      // initialize failed after the process was spawned: drop it, or the next
      // attempt adds a second `agy` and leaves this one running on the host.
      if (this.child && this.child.exitCode == null) {
        killProcessTree(this.child)
      }
      throw error
    })
    this.ready = ready
    return ready
  }

  async #start() {
    this.reader?.close()
    clearTimeout(this.exitTimer)
    this.stderr = ''
    this.#clearBufferedUpdates()
    // A replaced front must answer its in-flight calls: dropping the promises left
    // a turn waiting forever on a process that no longer exists.
    if (this.pending.size > 0) {
      const error = new Error('ACP process was replaced before the call completed')
      for (const pending of this.pending.values()) pending.reject(error)
      this.pending.clear()
    }
    const previous = this.child
    const epoch = ++this.epoch
    // A new front must replace the old one. Overwriting `this.child` without
    // killing it is how a host ends up with several `agy acp` processes, each
    // holding ~170 MB, after a tunnel rotation or a failed handshake.
    if (previous && previous.exitCode == null) {
      killProcessTree(previous)
    }
    // One front process for every session. `--process-per-session` gives each ACP
    // session an isolated worker inside it, so concurrent DSH sessions no longer
    // need a separate agy process and SSH channel each.
    const flags = [
      '--process-per-session',
      '--dangerously-skip-permissions',
      '--disable-telemetry',
      ...(this.runtime?.home ? ['--gemini-dir', this.runtime.home, '--app-data-dir', 'agy'] : []),
      ...(this.runtime?.agent ? ['--agent', this.runtime.agent] : []),
    ].map((part) => (part === this.runtime?.home || part === this.runtime?.agent ? `"${part}"` : part)).join(' ')
    const route = this.runtime?.route ?? {}
    if (this.runtime?.isLocal || ACP_COMMAND) {
      let proxyUrl = ''
      let proxyDisplayUrl = ''
      let proxySource = 'none'
      if (!isMockAcpCommand(ACP_COMMAND)) {
        try {
          if (this.runtime?.proxyManager) {
            proxyUrl = await this.runtime.proxyManager.getGatewayUrl()
            proxyDisplayUrl = this.runtime.proxyManager.gateway.getMaskedUrl()
            proxySource = 'gateway'
          } else {
            const cfg = doctorConfig()
            const clash = await getClashState(cfg.clash).catch(() => null)
            const proxy = await discoverActiveProxy({
              clashState: clash,
              route,
              doctorCfg: cfg,
              acpCommand: ACP_COMMAND,
            })
            proxyUrl = proxy.url || ''
            proxyDisplayUrl = proxyUrl
            proxySource = proxy.source || 'none'
          }
        } catch { /* fallback to process env */ }
      }
      if (this.closed || epoch !== this.epoch || this.runtime?.stopping) throw new Error('ACP link was stopped')
      const spec = buildLocalAgySpawnSpec({
        route,
        acpCommand: ACP_COMMAND,
        proxyUrl,
        allowedTools: [...ALLOWED_BUILTIN_TOOLS],
        screenshotDir: SCREENSHOT_DIR,
      })
      this.launchKind = spec.launchKind
      this.agyBinary = spec.agyBinary
      this.agyHome = spec.agyHome
      this.proxyUrl = proxyUrl
      this.proxyDisplayUrl = proxyDisplayUrl || proxyUrl
      this.proxySource = proxySource
      log(this.ctx, `spawning local ACP (${spec.launchKind}): ${spec.command}${this.proxyDisplayUrl ? ` via ${this.proxyDisplayUrl} [${proxySource}]` : ''}`)
      this.child = spawn(spec.command, spec.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: spec.env,
        windowsHide: true,
        windowsVerbatimArguments: Boolean(spec.windowsVerbatimArguments),
      })
    } else {
      this.launchKind = 'ssh'
      requireSsh(route)
      this.child = spawn('ssh', [...sshOptions(route), '-T', route.sshHost, '--',
        `export PATH="$HOME/.local/bin:$PATH"; exec agy acp ${flags}`],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    }
    const reader = this.reader = new RpcReader('acp', (message, size) => this.#onMessage(message, size))
    const failTransport = (error) => {
      if (epoch !== this.epoch || this.closed || !this.child) return
      killProcessTree(this.child)
      this.#onExit('transport', epoch, error)
    }
    this.child.stderr.setEncoding('utf8')
    this.child.stdin?.on('error', failTransport)
    this.child.stdout.on('error', failTransport)
    this.child.stderr.on('error', failTransport)
    this.child.on('error', (error) => this.#onSpawnError(error, epoch))
    this.child.stdout.on('data', (chunk) => {
      if (epoch !== this.epoch || this.closed) return
      try { reader.push(chunk) } catch (error) { failTransport(error) }
    })
    this.child.stdout.once('end', () => {
      if (epoch !== this.epoch || this.closed || !this.child) return
      try { reader.end() } catch (error) { failTransport(error); return }
      if (this.child?.exitCode == null) killProcessTree(this.child)
      this.#onExit(this.child?.exitCode, epoch)
    })
    this.child.stderr.on('data', (chunk) => {
      if (epoch === this.epoch && !this.closed) this.stderr = (this.stderr + chunk).slice(-2000)
    })
    this.child.once('exit', (code) => {
      if (epoch !== this.epoch || this.closed || !this.child) return
      // Drain the final stdout read even when the exit event comes first.
      this.exitTimer = setTimeout(() => this.#onExit(code, epoch), 1000).unref()
    })
    const init = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: CLIENT_NAME, version: '4.0.0' },
    }, INIT_TIMEOUT_MS)
    const info = init?.agentInfo
    this.agentVersion = info?.version
    this.runtime?.events?.note('acp.ready')
    log(this.ctx, `ACP ready: ${info?.name ?? 'unknown'} ${info?.version ?? ''} (sessions: ${this.listeners.size})`)
    return init
  }

  #failAllPending(error) {
    if (this.pending.size === 0) return
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
  }

  #clearBufferedUpdates() {
    this.resuming.clear()
    for (const bucket of this.bufferedUpdates.values()) clearTimeout(bucket.timer)
    this.bufferedUpdates.clear()
    this.bufferedChars = 0
  }

  #onSpawnError(spawnError, epoch) {
    if (epoch !== this.epoch || this.closed || !this.child) return
    clearTimeout(this.exitTimer)
    this.reader?.close()
    this.runtime?.events?.note('acp.spawnError', { code: spawnError?.code })
    const msg = spawnError instanceof Error ? spawnError.message : String(spawnError)
    const hint = spawnError?.code === 'ENOENT'
      ? `（未找到可执行文件：${this.agyBinary || 'agy'}，请确认 Antigravity CLI 已安装）`
      : ''
    const error = new Error(`agy acp failed to start: ${msg}${hint}`)
    this.#failAllPending(error)
    this.#clearBufferedUpdates()
    this.child = undefined
    this.ready = undefined
    for (const conversation of this.listeners.values()) conversation.fail?.(error)
    this.listeners.clear()
    log(this.ctx, `ACP spawn error: ${msg}`)
  }

  #onExit(code, epoch, cause) {
    if (epoch !== this.epoch || this.closed || !this.child) return
    clearTimeout(this.exitTimer)
    this.reader?.close()
    this.runtime?.events?.note('acp.exit', { exitCode: code, pending: this.pending.size, count: this.listeners.size, code: cause?.code })
    const error = cause ?? new Error(`agy acp exited (${code ?? 'signal'}); ${this.stderr.slice(-400)}`)
    this.#failAllPending(error)
    this.#clearBufferedUpdates()
    this.child = undefined
    this.ready = undefined
    // One front process serves them all: every session on it dies with it.
    for (const conversation of this.listeners.values()) {
      if (!cause && conversation.detachCompleted?.()) continue
      conversation.fail?.(error)
    }
    log(this.ctx, `ACP exited (${code ?? 'signal'}) with ${this.listeners.size} session(s) attached`)
    this.listeners.clear()
  }

  /** Attach a conversation so its session's notifications route to it. */
  register(sessionId, conversation) {
    if (!sessionAvailable(this, sessionId, conversation)) throw new Error('Invalid or duplicate ACP session ID')
    this.listeners.set(sessionId, conversation)
    const buffered = this.bufferedUpdates.get(sessionId)
    if (buffered) {
      clearTimeout(buffered.timer)
      this.bufferedUpdates.delete(sessionId)
      this.bufferedChars -= buffered.chars
      for (const update of buffered.items) {
        try { conversation.onUpdate(update) } catch { /* ignore */ }
      }
    }
  }

  unregister(sessionId, owner) {
    if (sessionId === undefined || (owner && this.listeners.get(sessionId) !== owner)) return false
    return this.listeners.delete(sessionId)
  }

  #onMessage(message, size) {
    if (message.method && message.id !== undefined) this.#onRequest(message)
    else if (message.method) this.#onNotification(message, size)
    else if (message.id !== undefined && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id)
      this.pending.delete(message.id)
      if (message.error) {
        const error = new Error(message.error.message || 'ACP error')
        error.rpcCode = message.error.code
        pending.reject(error)
      } else pending.resolve(message.result)
    }
  }

  #onNotification(message, size) {
    if (message.method !== 'session/update') return
    const sessionId = message.params?.sessionId
    const update = message.params?.update ?? {}
    const conversation = this.listeners.get(sessionId)
    if (conversation !== undefined) {
      try { conversation.onUpdate(update) } catch {
        // Never take down the other sessions on the shared front for one
        // malformed notification. No payload is included in diagnostics.
        if (conversation.activeTurn != null) conversation.stopOverflow?.('Invalid ACP session update')
      }
      return
    }
    if (sessionId !== undefined && sessionId !== null && String(sessionId) !== '') {
      // Unknown sessions may race a session/new reply. Bound both the number
      // of expiry timers and retained bytes, including very long session IDs.
      if (this.bufferedChars + size > 2 * 1024 * 1024) return
      let bucket = this.bufferedUpdates.get(sessionId)
      if (!bucket) {
        if (this.bufferedUpdates.size >= 128) return
        const timer = setTimeout(() => {
          const expired = this.bufferedUpdates.get(sessionId)
          if (!expired) return
          this.bufferedUpdates.delete(sessionId)
          this.bufferedChars -= expired.chars
          for (let i = 0; i < expired.items.length; i += 1) {
            diag('update.unrouted', { sessionId })
          }
        }, 250)
        timer.unref?.()
        bucket = { items: [], timer, chars: 0 }
        this.bufferedUpdates.set(sessionId, bucket)
      }
      if (bucket.items.length < 32) {
        this.bufferedChars += size
        bucket.chars += size
        bucket.items.push(update)
      }
      return
    }
    diag('update.unrouted', { sessionId })
  }

  #onRequest(message) {
    if (message.method === 'session/request_permission') {
      const conversation = this.listeners.get(message.params?.sessionId)
      this.#reply(message.id, { outcome: permissionOutcome(conversation, message.params) })
      return
    }
    const target = this.listeners.get(message.params?.sessionId)
    if (target?.activeTurn != null && target.refusals.length < 64) target.refusals.push('unsupported request')
    diag('request.unsupported', { method: typeof message.method === 'string' ? message.method.slice(0, 80) : '' })
    this.#reply(message.id, undefined, { code: -32601, message: `${message.method} is not supported` })
  }

  #reply(id, result, error) {
    const payload = error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result }
    const stdin = this.child?.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded) return
    try {
      writeRpc(stdin, JSON.stringify(payload), (writeErr) => {
        if (writeErr) log(this.ctx, `ACP reply write error: ${writeErr.message}`)
      })
    } catch (writeErr) {
      log(this.ctx, `ACP reply write error: ${writeErr instanceof Error ? writeErr.message : writeErr}`)
    }
  }

  request(method, params, timeoutMs = 180_000, onResult = undefined) {
    const stdin = this.child?.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded) return Promise.reject(new Error('ACP process is not running'))
    if (this.pending.size >= PENDING_LIMIT) return Promise.reject(new Error('ACP has too many pending requests'))
    const id = `c${++this.nextId}`
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`ACP ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs) : undefined
      const entry = {
        resolve: (value) => {
          clearTimeout(timer)
          // Record receipt before EOF can run in the same tick as the reply.
          try { onResult?.(value) } catch (error) { reject(error); return }
          resolve(value)
        },
        reject: (error) => { clearTimeout(timer); reject(error) },
      }
      this.pending.set(id, entry)
      const failWrite = (writeErr) => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        const msg = writeErr instanceof Error ? writeErr.message : String(writeErr)
        entry.reject(new Error(`ACP ${method} write failed: ${msg}`))
      }
      try {
        writeRpc(stdin, JSON.stringify({ jsonrpc: '2.0', id, method, params }), (writeErr) => {
          if (writeErr) failWrite(writeErr)
        })
      } catch (writeErr) {
        failWrite(writeErr)
      }
    })
  }

  notify(method, params) {
    const stdin = this.child?.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded) return
    try { writeRpc(stdin, JSON.stringify({ jsonrpc: '2.0', method, params }), () => {}) } catch { /* dead peer */ }
  }

  stop(reason = 'ACP link was stopped') {
    this.closed = true
    this.epoch++
    clearTimeout(this.exitTimer)
    this.reader?.close()
    this.stderr = ''
    this.#failAllPending(new Error(reason))
    this.#clearBufferedUpdates()
    this.listeners.clear()
    killProcessTree(this.child)
    this.child = undefined
    this.ready = undefined
  }
}

const MAX_OUTPUT_UNITS = 64 * 1024 * 1024
const chunkUnits = chunk => chunk.text?.length ?? chunk.block?.text?.length ?? 0

class Conversation {
  constructor(key, { ephemeral = false } = {}) {
    this.key = key
    this.ephemeral = Boolean(ephemeral)
    this.reclaiming = false
    this.hasMcpServer = true
    // Stable for the conversation's whole life: rotating these used to 401
    // tool calls that were already in flight on the remote side.
    this.tenant = randomBytes(8).toString('hex')
    this.secret = randomBytes(24).toString('hex')
    this.sessionId = undefined
    this.tools = []
    /** Harness tool names for the current turn, used to un-abbreviate calls. */
    this.toolNames = new Set()
    this.toolLookup = undefined
    this.toolKey = ''
    this.advertisedInventoryKey = undefined
    this.declared = undefined
    this.system = undefined
    this.model = undefined
    this.effort = undefined
    this.baseline = []
    this.generation = 0
    /**
     * Fence id for the turn that is currently allowed to deliver events. Every
     * queued event carries it, and the consumer drops events from an older one.
     * Without this, the tail the agent keeps emitting after a prompt's response
     * is read by the NEXT turn and shown as that turn's answer — which is exactly
     * the "every reply is one turn late" bug.
     */
    this.epoch = 0
    /**
     * The turn a chunk may be attributed to. Codex stamps every event with
     * `turn_context.sub_id` at emission and refuses mutations for a dead one;
     * ACP only gives us a sessionId, so the bridge records which prompt is in
     * flight and treats anything arriving after its terminal stopReason as inert.
     */
    this.activeTurn = undefined
    this.messageFence = new MessageFence()
    this.watchdog = undefined
    /** True once the model emits actual turn activity (thought/text/tool) for the active prompt/step. */
    this.receivedActivity = false
    /** First-response silence budget (ms) before automatically triggering diagnosis & repair; 0 disables. */
    this.stallTimeoutMs = DEFAULT_STALL_TIMEOUT_SEC * 1000
    /** Epoch of the front process this session is bound to. */
    this.linkEpoch = undefined
    this.openCalls = new Map()
    this.awaiters = new Map()
    this.ready = new Map()
    this.readyBytes = 0
    this.turn = undefined
    this.queue = []
    this.queueHead = 0
    this.queuedText = 0
    this.waiter = undefined
    this.text = undefined
    this.reasoning = undefined
    this.reasoningChars = 0
    /** Accumulated visible assistant text for the active step, used to catch soft upstream error banners. */
    this.stepText = ''
    this.index = 0
    this.failed = undefined
    /** A tool result proved this session's remote tool list is stale; rebuild next turn. */
    this.needsRepair = false
    /** Why the rebuild was asked for, kept for the log line. */
    this.repairReason = undefined
    /** Rebuilds spent on this conversation, so a broken route cannot loop forever. */
    this.repairAttempts = 0
    /** agy built-in tool calls seen during the current step, for diagnostics. */
    this.builtinCalls = []
    /** Built-in tools this bridge refused during the current step. */
    this.refusals = []
    /** Per-turn progress phase tracking for whitelisted native tool calls (toolCallId -> 'start'|'done'). */
    this.nativeToolStates = new Map()
    /** Per-turn tool_call metadata cache (toolCallId -> identity/args/title) for partial tool_call_update frames. */
    this.toolCallMeta = new Map()
    /** Delayed foreground-collision retry timer, cleared on turn cancel/begin/restart. */
    this.collisionTimer = undefined
    /** Latest delivered hashes of superseding context snapshots (session-context / skill-catalog / runtime-context). */
    this.lastSnapshots = new Map()
    /** Tool fingerprint last served via MCP `tools/list`, for live `notifications/tools/list_changed` hot-reload. */
    this.mcpToolsSyncedKey = ''
    /** Tool fingerprint for which we already emitted `notifications/tools/list_changed`. */
    this.mcpToolsNotifiedKey = ''
    /** Number of mid-session MCP tool hot-reloads completed in this conversation. */
    this.mcpToolsRefreshes = 0
    this.usageMeter = native ? new native.AcpUsage() : null
    /** Latest live single-step context occupancy (`usage_update.used`) reported by agy. */
    this.lastUsageUsed = undefined
    /** Latest cumulative turn usage (`usage_update._meta.antigravity.turnUsage`) in the active prompt. */
    this.latestTurnUsage = undefined
    /** Cumulative turn usage already emitted to DSH across earlier tool steps of the active prompt. */
    this.emittedTurnUsage = undefined
    /** Initial `usage_update.size` seen before `configure()` identifies this session's active model. */
    this.pendingReportedWindow = undefined
    /** Initial server-selected model from `session/new` / `session/resume`, if advertised. */
    this.initialServerModel = undefined
    /** Outstanding session/prompt, so a cancel can be awaited before the next turn. */
    this.inflight = undefined
    /** JSON-RPC id -> request digest and bounded reply for retry deduplication. */
    this.recent = new RecentToolResults()
    /** JSON-RPC id -> parked call, so a retry can join the call already running. */
    this.openByRequest = new Map()
    this.pendingToolRequests = 0
    this.pendingToolUnits = 0
    /** Last agent messageId, used as the real block boundary instead of guessing. */
    this.lastMessageId = undefined
    this.streaming = false
    /** Each request owns one reservation, including requests waiting on the same key. */
    this.reservations = 0
    this.interruptedSession = undefined
    this.lastUsed = Date.now()
    /** Assigned by the runtime: one shared front process serves every session. */
    this.link = undefined
  }

  get busy() {
    // `opening` covers the window between conversationFor() and the first chunk:
    // without it another request could reclaim this session before it ever runs.
    return this.reservations > 0 || this.streaming || this.openCalls.size > 0 || this.awaiters.size > 0 || this.ready.size > 0
  }

  requestPrompt(prompt, stallTimeoutMs) {
    const { generation, epoch, sessionId } = this
    if (this.disposed) throw abortError()
    this.confirmedPrompt = undefined
    this.promptEnded = undefined
    this.activeTurn = epoch
    this.lastUpdateAt = Date.now()
    this.receivedActivity = false
    this.startWatchdog(epoch, { stallTimeoutMs })
    const request = this.link.request('session/prompt', { sessionId, prompt }, PROMPT_TIMEOUT_MS, result => {
      if (this.generation === generation && this.activeTurn === epoch) {
        this.promptEnded = generation
        if (result?.stopReason === 'end_turn') this.confirmedPrompt = generation
      }
    })
    this.trackInflight(request)
    return request
  }

  finishPrompt(result, generation) {
    this.closeBlocks()
    if (this.generation !== generation) return // An oversized final block stopped the turn.
    this.stopWatchdog()
    this.push({ kind: 'done', result, epoch: this.epoch })
    this.activeTurn = undefined
    this.retireTurnMessages()
  }

  detachCompleted() {
    // EOF can arrive while the consumer is paused at block-start, or even
    // before the resolved prompt's microtask runs. Keep only a confirmed
    // final response. Never detach a partially executed tool exchange.
    if (this.disposed || !this.streaming || this.confirmedPrompt !== this.generation || this.failed ||
        this.openCalls.size || this.awaiters.size || this.ready.size) return false
    this.stopWatchdog()
    this.sessionId = undefined
    this.linkEpoch = undefined
    this.recent.clear()
    return true
  }

  fail(error) {
    // The transport rejects its prompt promises before notifying listeners.
    // Fence their microtasks before they can enqueue a second terminal event.
    this.generation++
    this.stopWatchdog()
    this.clearQueue()
    this.activeTurn = undefined
    this.retireTurnMessages()
    clearTimeout(this.collisionTimer)
    this.collisionTimer = undefined
    this.failed = error
    if (this.sessionId != null && (this.openCalls.size || this.awaiters.size || this.ready.size)) {
      // The next result belongs to a dead MCP exchange. Rebuild from DSH's
      // transcript instead of resuming the half-finished provider prompt.
      this.interruptedSession = this.sessionId
      this.discardInterruptedSession?.(this.sessionId)
    }
    this.settleStaleCalls('ACP disconnected before tool execution completed.')
    this.recent.clear()
    this.sessionId = undefined
    this.linkEpoch = undefined
    this.lastMessageId = undefined
    this.baseline = []
    this.resetBlocks()
    this.resetPromptUsage()
    const waiter = this.waiter
    this.waiter = undefined
    waiter?.reject(error)
  }

  push(event) {
    let stamped = event
    if (stamped.epoch === undefined) {
      if (this.activeTurn === undefined) return
      stamped = { ...stamped, epoch: this.activeTurn }
    }
    if (this.waiter) {
      const waiter = this.waiter
      this.waiter = undefined
      waiter.resolve(stamped)
    } else {
      if (stamped.kind === 'chunks') {
        for (const chunk of stamped.chunks) this.queuedText += chunkUnits(chunk)
      }
      if ((this.queue.length - this.queueHead + 1) * 512 + this.queuedText > MAX_OUTPUT_UNITS) {
        this.stopOverflow('ACP output queue limit exceeded')
      } else this.queue.push(stamped)
    }
  }

  stopOverflow(message) {
    const waiter = this.waiter
    this.waiter = undefined
    this.cancelTurn()
    this.resetBlocks()
    const event = { kind: 'error', epoch: this.epoch, error: new Error(message) }
    if (waiter) waiter.resolve(event)
    else this.queue.push(event)
  }

  clearQueue() {
    this.queue.length = 0
    this.queueHead = 0
    this.queuedText = 0
  }

  #dequeue() {
    const event = this.queue[this.queueHead]
    this.queue[this.queueHead++] = undefined
    if (this.queueHead === this.queue.length) this.clearQueue()
    else {
      if (event.kind === 'chunks') {
        for (const chunk of event.chunks) this.queuedText -= chunkUnits(chunk)
      }
      if (this.queueHead >= 1024 && this.queueHead * 2 >= this.queue.length) {
        this.queue = this.queue.slice(this.queueHead)
        this.queueHead = 0
      }
    }
    return event
  }

  next(signal) {
    if (signal?.aborted || this.disposed) return Promise.reject(abortError())
    if (this.failed) return Promise.reject(this.failed)
    // Drop anything left over from a previous turn before handing out this one.
    while (this.queueHead < this.queue.length) {
      const event = this.#dequeue()
      if (event.epoch === this.epoch) return Promise.resolve(event)
      diag('turn.stale-dropped', { epoch: event.epoch, current: this.epoch, kind: event.kind })
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.waiter = undefined
        reject(new Error('aborted'))
      }
      if (signal?.aborted) { onAbort(); return }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiter = {
        resolve: (value) => { signal?.removeEventListener('abort', onAbort); resolve(value) },
        reject: (error) => { signal?.removeEventListener('abort', onAbort); reject(error) },
      }
    })
  }

  resetBlocks() {
    this.stepUnits = 0
    this.text = { index: null, text: '' }
    this.reasoning = { index: null, text: '' }
    this.reasoningChars = 0
    this.stepText = ''
    this.nativeToolStates = new Map()
    this.toolCallMeta = new Map()
  }

  resetPromptUsage() {
    this.usageMeter?.reset()
    this.lastUsageUsed = undefined
    this.latestTurnUsage = undefined
    this.emittedTurnUsage = undefined
  }

  /** Compute the DSH usage chunk for the current step (delta against earlier steps of this prompt). */
  takeStepUsage(finalUsage = undefined) {
    if (this.usageMeter) return emitUsage(this.usageMeter, this.lastUsageUsed, finalUsage)
    const source = finalUsage ?? this.latestTurnUsage
    if (!source) return undefined
    const normalized = normalizeRawUsage(source)
    const chunk = toDshUsageChunk(normalized, {
      prevCumulative: this.emittedTurnUsage,
      usedCeiling: this.lastUsageUsed,
    })
    if (normalized) this.emittedTurnUsage = normalized
    return chunk
  }

  #open(buf, kind, chunks) {
    if (buf.index !== null) return
    buf.index = this.index++
    buf.text = ''
    chunks.push({ type: 'block-start', index: buf.index, blockType: kind })
  }

  #delta(buf, kind, delta, { synthetic = false } = {}) {
    // Even a fast consumer can leave a growing block behind until its final
    // snapshot. Limit aggregate text per step independently of queue length.
    if (this.activeTurn === undefined) return
    if (this.stepUnits + delta.length > MAX_OUTPUT_UNITS) {
      this.stopOverflow('ACP active output limit exceeded')
      return
    }
    this.stepUnits += delta.length
    const chunks = []
    this.#open(buf, kind, chunks)
    buf.text += delta
    if (kind === 'reasoning' && !synthetic) this.reasoningChars += delta.length
    if (kind === 'text' && !synthetic && this.stepText.length < 4096) {
      this.stepText += delta.slice(0, 4096 - this.stepText.length)
    }
    chunks.push(kind === 'text'
      ? { type: 'text-delta', index: buf.index, text: delta }
      : { type: 'reasoning-delta', index: buf.index, text: delta })
    if (chunks.length > 0) this.push({ kind: 'chunks', chunks })
  }

  #close(buf, kind) {
    if (!buf || buf.index === null) return
    const block = kind === 'text' ? { type: 'text', text: buf.text } : { type: 'reasoning', text: buf.text }
    this.push({ kind: 'chunks', chunks: [{ type: 'block-end', index: buf.index, block }] })
    buf.index = null
    buf.text = ''
  }

  closeBlocks() {
    if (!this.text) this.resetBlocks()
    this.#close(this.reasoning, 'reasoning')
    this.#close(this.text, 'text')
  }

  onUpdate(update) {
    const kind0 = update?.sessionUpdate
    if (typeof kind0 !== 'string' || this.disposed) return
    if (this.promptEnded === this.generation && kind0 !== 'config_option_update') return
    if ((kind0 === 'agent_message_chunk' || kind0 === 'agent_thought_chunk') &&
        update.content?.type === 'text' && typeof update.content.text !== 'string') return
    // Ignore retired IDs before touching watchdog time, quota or block state.
    const ownerId = update?.messageId ?? update?.message_id
    if (!this.messageFence.accept(ownerId, this.activeTurn !== undefined)) {
      diag('update.retired')
      return
    }
    if (kind0 !== 'config_option_update') {
      this.lastUpdateAt = Date.now()
    }
    // agy reports live context occupancy as `usage_update {used, size, _meta.antigravity.turnUsage}`.
    // Track single-step `used` and cumulative `turnUsage` so multi-step tool turns emit
    // per-step deltas instead of feeding the cumulative multi-call total into DSH's context meter.
    if (update?.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      try { this.onConfigOptions?.(update.configOptions) } catch { /* ignore */ }
    }
    if (update?.sessionUpdate === 'usage_update') {
      const used = Number(update.used)
      if (Number.isFinite(used) && used >= 0) {
        this.lastUsageUsed = Math.round(used)
      }
      const turnUsage = update?._meta?.antigravity?.turnUsage
      if (this.usageMeter) observeUsage(this.usageMeter, turnUsage)
      else if (turnUsage && typeof turnUsage === 'object') {
        const parsedTurnUsage = normalizeRawUsage(turnUsage)
        if (parsedTurnUsage) this.latestTurnUsage = parsedTurnUsage
      }
      const size = Number(update.size)
      if (Number.isFinite(size) && size > 0 && this.route !== undefined) {
        // Only bind a reported size to a model once configure() has confirmed `this.model`;
        // initial session/new notifications may belong to the server's default model.
        if (this.model) {
          if (!this.route.reportedContextWindows) this.route.reportedContextWindows = {}
          if (this.route.reportedContextWindows[this.model] !== size) {
            this.route.reportedContextWindows[this.model] = size
            this.route.reportedContextWindow = size
            diag('context.size', { model: this.model, used: update.used, size })
          }
        } else {
          this.pendingReportedWindow = size
        }
      }
    }
    // Post-terminal straggler: the agent finished this turn but keeps dribbling.
    // Codex flips its mailbox to NextTurn here so the tail never extends an
    // answer. Drop it rather than letting the next turn adopt it.
    if (this.activeTurn === undefined) {
      diag('update.inert', { kind: update?.sessionUpdate })
      return
    }
    if (Date.now() >= diagAbsentUntil) {
      const content = update?.content
      diag('update', {
        kind: update?.sessionUpdate,
        contentType: content?.type,
        textLength: typeof content?.text === 'string' ? content.text.length : undefined,
        status: update?.status,
        mcpServer: update?.mcpServerName,
        mcpTool: update?.mcpToolName,
      })
    }
    if (!this.text) this.resetBlocks()
    // ACP can attach a stable messageId to streamed chunks. A changed id is a hard
    // message boundary, which is more reliable than inferring one from the chunk kind.
    const messageId = update.messageId ?? update.message_id
    if (messageId !== undefined && messageId !== this.lastMessageId) {
      if (this.lastMessageId !== undefined) { this.#close(this.reasoning, 'reasoning'); this.#close(this.text, 'text') }
      this.lastMessageId = messageId
    }
    const kind = update.sessionUpdate
    const content = update.content
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      this.receivedActivity = true
      const rawCallId = update.toolCallId ?? update.id
      if (rawCallId != null && typeof rawCallId !== 'string' && !Number.isSafeInteger(rawCallId)) return
      if (typeof rawCallId === 'string' && rawCallId.length > 4096) return
      const callId = String(rawCallId ?? '').trim()
      const cached = callId ? this.toolCallMeta.get(callId) : undefined
      const rawInfo = classifyToolUpdate(update, { mcpServer: MCP_SERVER, allowedTools: ALLOWED_BUILTIN_TOOLS })
      const hasExplicitToolName = Boolean(update?.toolName || update?.mcpToolName || update?.name || update?.mcpServerName)
      const info = (!hasExplicitToolName && cached)
        ? {
            isMcp: cached.isMcp,
            isAllowedBuiltin: cached.isAllowedBuiltin,
            canonicalName: cached.canonicalName,
            displayName: cached.displayName || rawInfo.displayName,
          }
        : rawInfo
      const ownArgs = (update?.args && typeof update.args === 'object' ? update.args : null)
        ?? (update?.rawInput && typeof update.rawInput === 'object' ? update.rawInput : null)
      const mergedArgs = progressArgs(info.canonicalName, ownArgs) ?? cached?.args
      const mergedTitle = progressText(update.title)?.trim() || cached?.title
      const mergedUpdate = { args: mergedArgs, title: mergedTitle, locations: update.locations }
      if (callId && (kind === 'tool_call' || !cached || hasExplicitToolName || ownArgs)) {
        if (!cached && this.toolCallMeta.size >= 512) this.toolCallMeta.delete(this.toolCallMeta.keys().next().value)
        this.toolCallMeta.set(callId, {
          isMcp: info.isMcp,
          isAllowedBuiltin: info.isAllowedBuiltin,
          canonicalName: info.canonicalName,
          displayName: progressText(info.displayName),
          args: mergedArgs,
          title: mergedTitle,
        })
      }
      if (!info.isMcp && !info.isAllowedBuiltin) {
        if (this.builtinCalls.length < 64) this.builtinCalls.push(`${progressText(info.displayName)}[${progressText(update.status,32) ?? '?'}]`)
      } else if (SHOW_NATIVE_PROGRESS && !info.isMcp && info.isAllowedBuiltin) {
        const phase = nativeToolPhase(update.status, kind)
        if (phase) {
          const callKey = callId || `${info.canonicalName}:${mergedTitle ?? ''}`
          const prev = this.nativeToolStates.get(callKey)
          const shouldEmit = (phase === 'start' && !prev) || (phase !== 'start' && prev !== 'done')
          if (shouldEmit) {
            if (!prev && this.nativeToolStates.size >= 512) this.nativeToolStates.delete(this.nativeToolStates.keys().next().value)
            this.nativeToolStates.set(callKey, phase === 'start' ? 'start' : 'done')
            const line = formatNativeToolProgress(mergedUpdate, { canonicalName: info.canonicalName, phase })
            if (line) {
              this.#close(this.text, 'text')
              const prefix = this.reasoning.text && !this.reasoning.text.endsWith('\n') ? '\n' : ''
              this.#delta(this.reasoning, 'reasoning', `${prefix}${line}\n`, { synthetic: true })
              diag('native-tool.progress', { tool: info.canonicalName, phase })
            }
          }
        }
      }
    }
    if ((kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') && content?.type === 'text' && content.text) {
      // a cancelled turn leaks these; showing them as an answer is worse than nothing
      const leaked = content.text.trim()
      if (leaked === 'context canceled' || leaked === 'The request was cancelled by the client.') {
        diag('update.cancel-leak')
        return
      }
      this.receivedActivity = true
      const target = kind === 'agent_thought_chunk' ? 'reasoning' : 'text'
      if (target === 'reasoning') this.#close(this.text, 'text')
      else this.#close(this.reasoning, 'reasoning')
      this.#delta(this[target], target, content.text)
    }
  }

  #reserveToolRequest(call, units, respond) {
    // Count pending tool calls, collectors and all of their SSE retries.
    // Completed but uncollected relay results still occupy a slot.
    if (this.pendingToolRequests + this.ready.size >= PENDING_LIMIT) {
      respond(toolError('Too many pending MCP requests. Wait for existing tool results.'))
      return false
    }
    if (this.pendingToolUnits + units > MAX_TOOL_ARGUMENT_UNITS) {
      respond(toolError('Pending MCP tool arguments exceed the session limit.'))
      return false
    }
    this.pendingToolRequests++
    this.pendingToolUnits += units
    call.reservedUnits = (call.reservedUnits ?? 0) + units
    return true
  }

  onTool(name, args, respond, requestId) {
    if (this.activeTurn === undefined || this.promptEnded === this.generation || this.disposed) {
      respond({ content: [{ type: 'text', text: 'Turn is no longer active.' }], isError: true })
      return
    }
    this.lastUpdateAt = Date.now()
    this.receivedActivity = true
    if (requestId !== undefined && typeof requestId !== 'string' && !Number.isFinite(requestId)) {
      respond(toolError('Invalid MCP request id.'))
      return
    }
    let request
    try { request = describeToolRequest(name, args, requestId) } catch {
      respond(toolError('Invalid MCP tool arguments.'))
      return
    }
    const { requestKey, units } = request
    if (units > MAX_TOOL_ARGUMENT_UNITS) {
      respond(toolError('MCP tool arguments exceed the session limit.'))
      return
    }
    if (requestId !== undefined) {
      // Keep arbitrarily long string ids out of retained state. Numeric ids
      // (including zero) remain distinct from the same digits sent as a string.
      if (typeof requestId === 'string') requestId = hash('sha256', JSON.stringify(requestId), 'hex')
      const cached = this.recent.get(requestId)
      const open = this.openByRequest.get(requestId)
      if ((cached || open) && (cached ?? open).requestKey !== requestKey) {
        respond(toolError('MCP request id was reused for a different tool or arguments.'))
        return
      }
      if (cached) {
        respond(cached.payload ?? toolError('This request already completed. Its result expired. Do not run the tool again.'))
        return
      }
      if (open) {
        if (open.relayed) { respond(relayNotice(open.id)); return }
        // Each responder owns an SSE connection. Broken clients can retry
        // indefinitely while a slow filesystem or approval dialog is open.
        if (open.extraResponders.length >= MAX_TOOL_RETRIES) {
          respond(toolError('This request is already running. Wait for its existing reply. Do not call the tool again.'))
        } else if (this.#reserveToolRequest(open, units, respond)) {
          open.extraResponders.push(respond)
        }
        return
      }
    }
    let normalized = resolveToolName(name, this.toolNames, this.toolLookup)
    if (normalized === CALL_TOOL) {
      const target = String(args?.name ?? '')
      const inner = args?.arguments !== null && typeof args?.arguments === 'object' ? args.arguments : {}
      if (target === '' || target === CALL_TOOL) {
        respond({ content: [{ type: 'text', text: 'dsh_call_tool needs the name of a harness tool.' }], isError: true })
        return
      }
      normalized = resolveToolName(target, this.toolNames, this.toolLookup)
      args = inner
    }
    if (normalized === AWAIT_TOOL) {
      const id = String(args?.call_id ?? '').trim()
      const ready = this.ready.get(id)
      if (ready) {
        this.ready.delete(id)
        if (ready !== READY_OVERFLOW) this.readyBytes -= toolReplyBytes(ready)
        if (requestId !== undefined) this.recent.remember(requestId, requestKey, ready)
        respond(ready)
        return
      }
      if (!id || !this.openCalls.has(id)) {
        respond({
          content: [{ type: 'text', text: `Unknown or already completed call_id: ${id || '(empty)'}. Do not wait on it again.` }],
          isError: true,
        })
        return
      }
      const list = this.awaiters.get(id) ?? []
      if (list.length >= MAX_TOOL_RETRIES) {
        respond(toolError('This call already has pending result collectors. Wait for an existing reply.'))
        return
      }
      const waiterEntry = { respond, requestId, requestKey, extraResponders: [], timer: undefined, settled: false }
      if (!this.#reserveToolRequest(waiterEntry, units, respond)) return
      if (requestId !== undefined) this.openByRequest.set(requestId, waiterEntry)
      const relayTimer = setTimeout(() => {
        if (waiterEntry.settled) return
        waiterEntry.settled = true
        const arr = this.awaiters.get(id)
        if (arr) {
          const remaining = arr.filter((entry) => entry !== waiterEntry)
          if (remaining.length > 0) this.awaiters.set(id, remaining)
          else this.awaiters.delete(id)
        }
        this.#finishRequest(waiterEntry, relayNotice(id))
      }, RELAY_AFTER_MS)
      relayTimer.unref?.()
      waiterEntry.timer = relayTimer
      list.push(waiterEntry)
      this.awaiters.set(id, list)
      return
    }
    const id = `call_${randomBytes(6).toString('hex')}`
    const call = { id, name: normalized, args, respond, requestId, requestKey, extraResponders: [], relayed: false }
    if (!this.#reserveToolRequest(call, units, respond)) return
    this.openCalls.set(id, call)
    if (requestId !== undefined) this.openByRequest.set(requestId, call)
    const timer = setTimeout(() => {
      if (!this.openCalls.has(id) || call.relayed) return
      call.relayed = true
      call.respond = undefined
      const notice = relayNotice(id)
      const retries = call.extraResponders.splice(0)
      this.pendingToolRequests -= retries.length
      this.pendingToolUnits -= call.reservedUnits - units
      call.reservedUnits = units
      try { respond(notice) } catch { /* gone */ }
      for (const extra of retries) { try { extra(notice) } catch { /* gone */ } }
    }, RELAY_AFTER_MS)
    timer.unref?.()
    call.timer = timer
    this.#scheduleSettle()
  }

  #scheduleSettle() {
    clearTimeout(this.settle)
    this.settle = setTimeout(() => {
      if (!this.streaming) return
      // Relaying releases the provider's HTTP wait, not the obligation to
      // dispatch the tool. A burst of calls may postpone this settle timer.
      const fresh = [...this.openCalls.values()].filter(call => !call.announced)
      if (fresh.length === 0) return
      for (const call of fresh) call.announced = true
      this.closeBlocks()
      this.push({ kind: 'tools', calls: fresh })
    }, PARK_SETTLE_MS)
    this.settle.unref?.()
  }

  #finishRequest(call, payload) {
    if (call.reservedUnits !== undefined) {
      this.pendingToolRequests -= 1 + call.extraResponders.length
      this.pendingToolUnits -= call.reservedUnits
      call.reservedUnits = undefined
    }
    if (call.requestId !== undefined) {
      this.openByRequest.delete(call.requestId)
      this.recent.remember(call.requestId, call.requestKey, payload)
    }
    // A disconnected SSE listener cannot strand the other retries or cause
    // re-execution. Commit the result before invoking any of the callbacks.
    try { if (call.respond && !call.relayed) call.respond(payload) } catch { /* gone */ }
    for (const extra of call.extraResponders ?? []) { try { extra(payload) } catch { /* gone */ } }
  }

  deliverResults(results) {
    for (const result of results) {
      const call = this.openCalls.get(result.id)
      if (!call) continue
      clearTimeout(call.timer)
      const payload = { content: result.content, isError: result.isError }
      // A reply that says the name is unknown proves the session's frozen tool
      // list never carried it. Flag it here — the turn already has results in
      // flight — and let the next real turn rebuild the session once.
      if (payload.isError === true && !this.needsRepair && unknownToolReply(payload.content)) {
        this.needsRepair = true
        this.repairReason = `unknown tool ${call.name}`
        diag('session.repair-queued', { key: this.key, tool: call.name })
      }
      this.openCalls.delete(result.id)
      const waiters = this.awaiters.get(result.id)
      if (waiters?.length) {
        this.awaiters.delete(result.id)
        for (const waiter of waiters) {
          if (waiter.settled) continue
          waiter.settled = true
          clearTimeout(waiter.timer)
          this.#finishRequest(waiter, payload)
        }
      } else if (!call.respond || call.relayed) {
        const bytes = toolReplyBytes(payload)
        if (this.readyBytes + bytes > READY_TOOL_BYTES) {
          this.ready.set(result.id, READY_OVERFLOW)
        } else {
          this.ready.set(result.id, payload)
          this.readyBytes += bytes
        }
      }
      this.#finishRequest(call, payload)
    }
    // Tool results are now back with agy: reset the silence clock so a long local tool
    // never causes an immediate false timeout, while a post-tool hang still triggers auto-diagnosis.
    this.lastUpdateAt = Date.now()
    if (this.openCalls.size === 0 && this.awaiters.size === 0) {
      this.receivedActivity = false
    } else if ([...this.openCalls.values()].some(call => !call.announced)) {
      this.#scheduleSettle()
    }
  }

  /**
   * Close every tool call that has no result yet with a synthetic result on the
   * SAME id. Codex `ensure_call_outputs_present` and Cline's message builder do
   * this; without it the next provider request is rejected for an unanswered
   * tool call.
   */
  settleStaleCalls(reason) {
    clearTimeout(this.settle)
    this.settle = undefined
    for (const call of this.openCalls.values()) {
      clearTimeout(call.timer)
      this.#finishRequest(call, toolError(reason))
    }
    for (const [, waiters] of this.awaiters) {
      for (const waiter of waiters) {
        if (waiter.settled) continue
        waiter.settled = true
        clearTimeout(waiter.timer)
        this.#finishRequest(waiter, toolError(reason))
      }
    }
    this.openCalls.clear()
    this.awaiters.clear()
    this.ready.clear()
    this.readyBytes = 0
    this.openByRequest.clear()
    this.pendingToolRequests = 0
    this.pendingToolUnits = 0
  }

  /**
   * Cancel the turn the way ACP intends: send `session/cancel`, close every
   * dangling tool call with a synthetic result on its own id, bump the
   * generation so the late `stopReason: cancelled` frame is ignored, and KEEP
   * the process and the session. Killing the child (what this used to do) throw
   * away the agent's memory and skip the mandated cancelled response.
   */
  cancelTurn() {
    this.stopWatchdog()
    clearTimeout(this.settle)
    clearTimeout(this.collisionTimer)
    this.collisionTimer = undefined
    this.activeTurn = undefined
    this.retireTurnMessages()
    this.settleStaleCalls('Tool execution was interrupted before a result was produced.')
    this.clearQueue()
    this.waiter?.reject(abortError())
    this.waiter = undefined
    this.generation += 1
    this.lastMessageId = undefined
    if (this.sessionId !== undefined) this.link.notify('session/cancel', { sessionId: this.sessionId })
    this.failed = undefined
  }

  /**
   * Start a turn: never let two prompts be in flight on one ACP session, and make
   * every event buffered from the previous turn unreachable.
   */
  async beginTurn(signal = undefined) {
    if (this.disposed) throw abortError()
    clearTimeout(this.settle)
    clearTimeout(this.collisionTimer)
    this.collisionTimer = undefined
    this.activeTurn = undefined
    if (this.inflight) {
      // The agent is still finishing the previous turn. Ask it to stop, then unblock
      // any parked MCP calls so it unwinds promptly without leaking stale openCalls.
      if (this.sessionId !== undefined) this.link.notify('session/cancel', { sessionId: this.sessionId })
      this.settleStaleCalls('Tool execution was superseded by a new turn.')
      await this.quiesce(6_000, signal)
    }
    this.settleStaleCalls('Tool execution was superseded by a new turn.')
    if (this.epoch > 0) await this.drainQuiet(signal)
    this.epoch += 1
    this.generation += 1
    this.activeTurn = undefined
    this.retireTurnMessages()
    // Drop only what provably belongs to a retired turn; a blanket clear could
    // eat the first events of a turn that starts before a straggler lands.
    const current = this.queue.slice(this.queueHead).filter(event => event.epoch === this.epoch)
    this.clearQueue()
    this.waiter?.reject(abortError())
    this.waiter = undefined
    for (const event of current) this.push(event)
    this.index = 0
    this.resetBlocks()
    this.resetPromptUsage()
    this.lastMessageId = undefined
    diag('turn.begin', { epoch: this.epoch })
    return this.epoch
  }

  /**
   * Wait until the agent stops dribbling. Whatever it emits in this window is
   * charged to the turn that just ended, never to the one about to start.
   */
  async drainQuiet(signal = undefined) {
    if (QUIET_MS <= 0) return
    // Agents from 1.5.1 on no longer emit updates after the prompt reply.
    if (agentAtLeast(this.link?.agentVersion, 1, 5, 1)) return
    const deadline = Date.now() + QUIET_MAX_MS
    while (Date.now() < deadline) {
      if (signal?.aborted) throw abortError()
      const quietFor = Date.now() - (this.lastUpdateAt ?? 0)
      if (quietFor >= QUIET_MS) return
      let timer
      await raceAbort(new Promise((resolve) => { timer = setTimeout(resolve, Math.min(50, QUIET_MS - quietFor)) }), signal).finally(() => clearTimeout(timer))
    }
  }

  /** 
   * Fail a turn that has gone silent, without a blanket deadline: every inbound
   * update pushes the deadline out, and while a parked call is outstanding the
   * agent is waiting on the harness, so the long budget applies.
   */
  startWatchdog(epoch, { stallTimeoutMs = undefined } = {}) {
    this.stopWatchdog()
    if (stallTimeoutMs !== undefined) this.stallTimeoutMs = stallTimeoutMs
    const tick = () => {
      if (this.epoch !== epoch || this.activeTurn !== epoch) { this.stopWatchdog(); return }
      // No point waiting out the silence budget on a process that is already gone.
      if (this.link?.alive === false) {
        this.stopWatchdog()
        diag('turn.link-dead')
        this.push({ kind: 'error', error: new Error('ACP process exited while the turn was running'), epoch })
        return
      }
      const hasParkedWork = this.openCalls.size > 0 || this.awaiters.size > 0
      const hasActiveNativeTool = this.nativeToolStates && [...this.nativeToolStates.values()].includes('start')
      let limit
      let isFirstResponseStall = false
      if (hasParkedWork) {
        limit = WORK_IDLE_TIMEOUT_MS
      } else if (!this.receivedActivity && this.stallTimeoutMs > 0) {
        limit = IDLE_TIMEOUT_MS > 0 ? Math.min(this.stallTimeoutMs, IDLE_TIMEOUT_MS) : this.stallTimeoutMs
        isFirstResponseStall = limit === this.stallTimeoutMs
      } else if (hasActiveNativeTool) {
        limit = Math.max(IDLE_TIMEOUT_MS, 180_000)
      } else {
        limit = IDLE_TIMEOUT_MS
      }
      const silentFor = Date.now() - (this.lastUpdateAt ?? Date.now())
      if (silentFor < limit) return
      this.stopWatchdog()
      const seconds = Math.max(1, Math.round(limit / 1000))
      diag('turn.silent', { seconds, parked: this.openCalls.size, firstResponse: isFirstResponseStall })
      if (this.sessionId !== undefined) this.link.notify('session/cancel', { sessionId: this.sessionId })
      const err = new Error(
        isFirstResponseStall
          ? `ACP turn produced no activity for ${seconds}s (first-response stall)`
          : `ACP turn produced no activity for ${seconds}s`,
      )
      err.stall = true
      err.firstResponse = isFirstResponseStall
      err.silentSeconds = seconds
      this.push({ kind: 'error', error: err, epoch })
    }
    this.watchdog = setInterval(tick, WATCHDOG_TICK_MS)
    this.watchdog.unref?.()
  }

  stopWatchdog() {
    if (this.watchdog !== undefined) { clearInterval(this.watchdog); this.watchdog = undefined }
  }

  /** Remember which message ids belonged to the turn that just ended. */
  retireTurnMessages() {
    this.messageFence.retire()
  }

  /** Remember the outstanding prompt so a cancel can be awaited before the next turn. */
  trackInflight(promise) {
    const tracked = promise.then(() => {}, () => {}).then(() => {
      if (this.inflight === tracked) this.inflight = undefined
    })
    this.inflight = tracked
    return tracked
  }

  /** Wait for an interrupted turn to settle, so the next prompt is not racing it. */
  async quiesce(timeoutMs = 8_000, signal = undefined) {
    if (!this.inflight) return
    let timer
    const wait = Promise.race([
      this.inflight.catch(() => {}),
      new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); timer.unref?.() }),
    ])
    try {
      await raceAbort(wait, signal)
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Free the session properly: `session/close` is idempotent and does not discard
   * the stored conversation, so the next turn can resume it without replaying.
   */
  async close() {
    const sessionId = this.sessionId
    this.cancelTurn()
    // The reader may currently be suspended at a yield with no waiter.
    // A later next() must never start another wait after a permanent close.
    this.disposed = true
    this.resetBlocks()
    this.resetPromptUsage()
    if (sessionId !== undefined && this.link?.alive) {
      try { await this.link.request('session/close', { sessionId }, 5_000) } catch { /* best effort */ }
    }
    // The process is shared: detach this session, never kill the front.
    this.link?.unregister(sessionId, this)
    this.sessionId = undefined
    this.baseline = []
  }
}

function hashText(text) {
  const raw = String(text ?? '')
  return raw ? createHash('sha256').update(raw).digest('hex').slice(0, 16) : ''
}

export function toolFingerprint(tools) {
  const normalized = (tools ?? []).map((tool) => ({
    name: String(tool?.name ?? ''),
    description: truncateToolDescription(tool?.description || tool?.name || '', TOOL_DESC_MAX),
    parameters: sanitizeSchema(tool?.parameters ?? { type: 'object', properties: {} }),
  }))
  return hashText(JSON.stringify(normalized))
}

function fingerprint(tools) {
  return toolFingerprint(tools)
}

export function isCompactionCheckpointMessage(message) {
  if (message?.role !== 'user') return false
  if (message.source?.kind === 'compact-checkpoint') return true
  const text = textOf(message)
  return text.includes('<compacted-summary>') && text.includes('</compacted-summary>')
}

function snapshotOf(messages) {
  return (messages ?? []).map((message) => {
    const isCheckpoint = isCompactionCheckpointMessage(message)
    const text = textOf(message)
    const blockHash = blockHashOf(message.content)
    return {
      role: message.role,
      id: message.id ?? '',
      call: toolCallIdOf(message),
      textHash: hashText(text),
      n: Array.isArray(message.content) ? message.content.length : 0,
      // Empty is significant: only older session files omit the field.
      blockHash,
      ...(message.role === 'system' ? { hash: hashText(systemTextOf(message)) } : {}),
      ...(isCheckpoint ? { checkpoint: String(message.source?.compactionId || hashText(text)) } : {}),
    }
  })
}

function snapshotTextMatches(prev, curr, rawMessage) {
  // A pre-Rust session has no blockHash. Preserve the old resume contract.
  if (prev.blockHash !== undefined && prev.blockHash !== curr.blockHash) return false
  if (prev.textHash !== undefined) return prev.textHash === curr.textHash
  // Backward compatibility with legacy sessions.json entries storing plaintext `text`.
  if (prev.text !== undefined) return prev.text === textOf(rawMessage).slice(0, 160)
  return curr.textHash === ''
}

/** True when `previous` is a message-for-message prefix of `messages`. */
function samePrefix(previous, messages, history) {
  if (!isHistory(previous) || messages.length < previous.length) return false
  if (previous.length === 0) return true
  const comparison = history?.compare(previous)
  if (comparison) return comparison.prefix
  previous = historyEntries(previous)
  const current = snapshotOf(messages)
  for (let index = 0; index < previous.length; index += 1) {
    const prev = previous[index]
    const curr = current[index]
    if (!prev || !curr) return false
    if (
      curr.role !== prev.role ||
      (curr.id ?? '') !== (prev.id ?? '') ||
      (curr.call ?? '') !== (prev.call ?? '') ||
      (curr.n ?? 0) !== (prev.n ?? 0) ||
      (curr.hash ?? '') !== (prev.hash ?? '') ||
      (curr.checkpoint ?? '') !== (prev.checkpoint ?? '') ||
      !snapshotTextMatches(prev, curr, messages[index])
    ) return false
  }
  return true
}

/**
 * True when DSH rewrote or compacted the non-system conversation history since `baseline`
 * (for example, between tool steps in `agent/pre-step`). Unlike a system-prompt refresh,
 * history compaction shrinks or replaces earlier messages and MUST rebuild the stateful ACP
 * session so `agy` drops its bloated pre-compaction context instead of reporting the old
 * 400K+ occupancy and triggering back-to-back compaction loops.
 */
export function hasHistoryCompaction(baseline, messages, history = undefined) {
  if (!isHistory(baseline) || baseline.length === 0) return false
  const comparison = (native && history === undefined ? captureHistory(messages) : history)?.compare(baseline)
  if (comparison) return comparison.compacted
  const prevNonSys = historyEntries(baseline).filter((entry) => entry?.role !== 'system')
  const currMsgsNonSys = (messages ?? []).filter((entry) => entry?.role !== 'system')
  const currNonSys = snapshotOf(currMsgsNonSys)
  if (prevNonSys.length > 0) {
    if (currNonSys.length < prevNonSys.length) return true
    for (let index = 0; index < prevNonSys.length; index += 1) {
      const prev = prevNonSys[index]
      const curr = currNonSys[index]
      if (!prev || !curr) return true
      if (
        curr.role !== prev.role ||
        (curr.call ?? '') !== (prev.call ?? '') ||
        !snapshotTextMatches(prev, curr, currMsgsNonSys[index]) ||
        (curr.checkpoint ?? '') !== (prev.checkpoint ?? '')
      ) return true
    }
  }
  const prevCheckpoints = new Set(prevNonSys.map((entry) => entry.checkpoint).filter(Boolean))
  for (const entry of currNonSys) {
    if (entry.checkpoint && !prevCheckpoints.has(entry.checkpoint)) return true
  }
  return false
}

function toolResultIndices(messages, wanted) {
  const seen = new Set()
  const found = []
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (message.role !== 'tool') continue
    const id = toolCallIdOf(message)
    if (!wanted.has(id)) continue
    if (seen.has(id)) return null
    seen.add(id)
    found.push(i)
  }
  return !found.length || seen.size === wanted.size ? found : null
}

function continuationResults(messages, conversation, history = null, status = undefined) {
  if (conversation.openCalls.size === 0) return undefined
  const wanted = new Set()
  for (const [id, call] of conversation.openCalls) {
    if (call.announced) wanted.add(id)
  }
  if (wanted.size === 0) return undefined
  const found = history ? history.resultIndices(wanted) : toolResultIndices(messages, wanted)
  if (found == null) {
    if (status) status.invalid = true
    return undefined
  }
  return found.length ? found.map(index => messages[index]) : undefined
}

/** Keep the newest bytes of `text`, never splitting a UTF-8 sequence. */
function tailByBytes(text, maxBytes) {
  if (!(maxBytes > 0)) return ''
  if (text.length <= maxBytes && Buffer.byteLength(text) <= maxBytes) return text
  // A byte budget never needs more UTF-16 units. Include one spare unit to
  // keep a surrogate straddling the slice outside the selected UTF-8 range.
  const bytes = Buffer.from(text.slice(-Math.floor(maxBytes) - 1))
  let start = bytes.length - Math.floor(maxBytes)
  while ((bytes[start] & 0xc0) === 0x80) start++
  return bytes.toString('utf8', start)
}

/** Keep the oldest bytes of `text`, never splitting a UTF-8 sequence or surrogate pair. */
function headByBytes(text, maxBytes) {
  if (!(maxBytes > 0)) return ''
  if (text.length <= maxBytes && Buffer.byteLength(text) <= maxBytes) return text
  let end = Math.floor(maxBytes)
  const bytes = Buffer.from(text.slice(0, end + 1))
  while ((bytes[end] & 0xc0) === 0x80) end--
  return bytes.toString('utf8', 0, end)
}

/** Keep both head (initial goals/checkpoints) and tail (latest turns) when compacting oversized input. */
function headTailByBytes(text, maxBytes, headRatio = 0.25) {
  const value = String(text ?? '')
  if (value.length <= maxBytes && Buffer.byteLength(value) <= maxBytes) return value
  const marker = '\n\n[... middle conversation omitted to fit compaction budget; beginning and most recent turns preserved ...]\n\n'
  const markerBytes = Buffer.byteLength(marker)
  if (maxBytes <= markerBytes + 200) return tailByBytes(value, maxBytes)
  const room = maxBytes - markerBytes
  const headBudget = Math.max(100, Math.floor(room * headRatio))
  const tailBudget = Math.max(100, room - headBudget)
  return headByBytes(value, headBudget) + marker + tailByBytes(value, tailBudget)
}

/**
 * Fit a system prompt inside the safe in-band request budget without losing the
 * leading planning/memory rules. Oversized SDK dumps keep their beginning and
 * ending with an explicit omission marker instead of being sent whole.
 */
export function fitInbandSystemPrompt(text, maxBytes = INBAND_SYSTEM_BUDGET_BYTES) {
  const value = String(text ?? '')
  if (value.length <= maxBytes && Buffer.byteLength(value) <= maxBytes) return value
  const marker = '\n\n[DSH system instructions trimmed for upstream size limits: middle section omitted; beginning and ending preserved.]\n\n'
  const room = maxBytes - Buffer.byteLength(marker)
  const head = room <= 100 ? maxBytes : Math.floor(room * 0.8)
  const tail = room <= 100 ? 0 : room - head
  if (native && Number.isSafeInteger(maxBytes) && maxBytes > 0 && maxBytes <= 0xffff_ffff) {
    // Pass just the two candidate windows, plus a spare surrogate at each edge.
    const [left, right] = native.acpSystemBounds(value.slice(0, head + 1),
      tail ? value.slice(-tail - 1) : '', head, tail)
    const prefix = value.slice(0, left).toWellFormed()
    return tail ? prefix + marker + (right ? value.slice(-right).toWellFormed() : '') : prefix
  }
  if (room <= 100) return headByBytes(value, maxBytes)
  return headByBytes(value, head) + marker + tailByBytes(value, tail)
}

async function blocksFromContent(content, attachments, { isLocal = true } = {}) {
  const blocks = []
  for (const block of content ?? []) {
    if (block?.type === 'text' && block.text) blocks.push({ type: 'text', text: block.text })
    else if (block?.type === 'image' && !block.offloaded && attachments?.readImage) {
      try {
        const stored = await attachments.readImage(block.attachment)
        const bytes = stored?.bytes ?? stored?.data ?? stored?.content
        const mediaType = stored?.mediaType ?? stored?.ref?.mediaType ?? block.attachment?.mediaType ?? 'image/png'
        if (bytes) blocks.push({ type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: mediaType })
      } catch (error) {
        blocks.push({ type: 'text', text: `[image unreadable: ${error instanceof Error ? error.message : error}]` })
      }
    } else if (block?.type === 'image') blocks.push({ type: 'text', text: '[image omitted]' })
    else if (block?.type === 'file') {
      // ACP prompt blocks carry text and images only, so a file never travels as
      // bytes. Hand the model its local path instead: the harness stored the
      // upload, and the model can open it with bash/read (unzip, python-pptx, …).
      // Built-in tools do not exist here, so a bare name would be a dead end.
      const name = block.attachment?.name ?? ''
      const mediaType = block.attachment?.mediaType ?? ''
      let hostPath
      try { hostPath = attachments?.fileHostPath?.(block.attachment) } catch { hostPath = undefined }
      blocks.push({ type: 'text', text: formatAttachmentHint({ name, hostPath, mediaType, allowedTools: ALLOWED_BUILTIN_TOOLS, isLocal }) })
    }
  }
  return blocks
}

/**
 * DSH appends several role-`user` blocks to every turn that are NOT the user's
 * request: the runtime-context snapshot, the skill catalogue, the
 * referenced-session snapshot, the turn timings and model-switch notes.
 *
 * Forwarding "the newest user message" therefore handed agy the envelope, and it
 * answered "已收到技能目录与运行环境更新，请问有什么可以帮您？" instead of the
 * question. Only a message that survives these markers is a request; the rest is
 * context that must keep riding along.
 */
const INJECTED_USER_PREFIXES = [
  'Current runtime context.',
  'Time sampled while preparing turn',
  '<system-reminder>',
  '## Referenced sessions',
  '[model changed:',
  'This is an automatically generated checkpoint',
]

function isInjectedUserMessage(message) {
  const text = textOf(message).trim()
  if (text === '') {
    // An image-only or file-only message is still the user's request.
    return !(message?.content ?? []).some((block) => block?.type === 'image' || block?.type === 'file')
  }
  return INJECTED_USER_PREFIXES.some((prefix) => text.startsWith(prefix))
}

/**
 * DSH injects a per-turn sampling timestamp `<system-reminder>` before user turns,
 * while `agy acp` already appends local time in `<ADDITIONAL_METADATA>`. Drop only
 * standalone turn-timestamp reminders so other `<system-reminder>` context stays intact.
 */
function isTurnTimestampReminder(message) {
  if ((message?.content ?? []).some((block) => block?.type === 'image' || block?.type === 'file')) return false
  const text = textOf(message).trim()
  if (text.startsWith('Time sampled while preparing turn')) return true
  if (/^<system-reminder>\s*Time sampled while preparing turn[\s\S]*<\/system-reminder>$/.test(text)) {
    return text.indexOf('</system-reminder>') === text.length - '</system-reminder>'.length
  }
  return false
}

/** The newest user message that actually carries a request, if any. */
function latestUserRequest(messages, scope = messages) {
  for (const list of [scope, messages]) {
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const message = list[index]
      if (message?.role === 'user' && !isInjectedUserMessage(message) && !isCompactionCheckpointMessage(message)) return message
    }
  }
  return undefined
}

/**
 * Replay the whole conversation as one text turn. Images from the most recent
 * user/tool turns and file attachment paths from recent user turns ride along.
 */
function hasMediaContent(message) {
  return (message?.content ?? []).some((block) => block?.type === 'image' || block?.type === 'file')
}

function planDelta(fresh, dedupe, lastSnapshots) {
  const systems = fresh.filter(message => message?.role === 'system')
    .map(systemTextOf).filter(Boolean).map(text => `[system]\n${text}`)
  const users = fresh.filter(message => message?.role === 'user' && !isTurnTimestampReminder(message))
  const requests = users.filter(message => !isInjectedUserMessage(message))
  const context = users.filter(isInjectedUserMessage)
  const filtered = dedupe
    ? dedupeDeltaContextMessages(context, lastSnapshots, {
        getText: textOf, hasMedia: hasMediaContent, hashFn: hashText, mutateSnapshots: false,
      })
    : { kept: context, dropped: 0, nextSnapshots: new Map() }
  return { systems, requests, contexts: filtered.kept, snapshots: filtered.nextSnapshots, dropped: filtered.dropped }
}

function renderTranscriptText(messages, { dedupe, snapshotOut, maxBytes, preserveHead }) {
  let source = messages
  if (dedupe) {
    const compacted = compactTranscriptMessages(messages, {
      getText: textOf,
      isInjected: isInjectedUserMessage,
      isTimestamp: isTurnTimestampReminder,
      hasMedia: hasMediaContent,
      hashFn: hashText,
    })
    source = compacted.kept
    if (snapshotOut) {
      snapshotOut.clear()
      for (const [cat, digest] of compacted.latestSnapshots) snapshotOut.set(cat, digest)
    }
    if (compacted.dropped > 0) diag('transcript.compact', { dropped: compacted.dropped })
  }
  const lines = []
  for (const message of source) {
    if (message.role === 'user' && isTurnTimestampReminder(message)) continue
    const body = message.role === 'system' ? systemTextOf(message) : textOf(message).trim()
    // Old transcripts may still carry a base64 payload the agent pasted before
    // the guard existed; replaying it re-teaches the wrong behaviour.
    if (message.role === 'tool') lines.push(`[tool ${toolCallIdOf(message)}]\n${sanitizeToolText(body)}`)
    else if (message.role === 'assistant') {
      const toolCalls = (Array.isArray(message.content) ? message.content : []).filter((b) => b?.type === 'tool-call')
      const callSummary = toolCalls.length > 0
        ? toolCalls.map((tc) => `[tool-call ${tc.name || 'tool'} (${tc.id || ''})]`).join('\n')
        : ''
      const combined = [body, callSummary].filter(Boolean).join('\n')
      if (combined) lines.push(`[assistant]\n${combined}`)
    }
    else if (body) lines.push(`[${message.role}]\n${body}`)
  }
  const tailMessage = source.findLast((m) => !(m.role === 'user' && isTurnTimestampReminder(m)))
  const lastUser = latestUserRequest(messages)
  const newest = lastUser ? textOf(lastUser).trim().slice(0, 120) : ''
  const joined = lines.join('\n\n')
  const body = preserveHead ? headTailByBytes(joined, maxBytes, 0.25) : tailByBytes(joined, maxBytes)
  // After a replay the model sees many turns at once and happily answers the most
  // interesting one. State which message is the actual request.
  let footer = ''
  if (tailMessage?.role === 'tool') {
    footer = '\n\n[The transcript above is compacted/replayed context ending with the latest tool result(s). Continue the task directly from those tool results without repeating completed steps.]'
  } else if (newest) {
    footer = `\n\n[The transcript above is context. Answer ONLY the newest user message: "${newest}"]`
  } else if (messages.some(isCompactionCheckpointMessage)) {
    footer = '\n\n[The transcript above contains a compacted checkpoint and recent context. Continue the task directly without acknowledging the checkpoint.]'
  }
  return (body || '(empty)') + footer
}

async function renderTranscript(messages, attachments, {
  dedupe = DEDUPE_CONTEXT, snapshotOut = null, maxBytes = REPLAY_BUDGET_BYTES, preserveHead = false,
  isLocal = true, history = null, from = 0,
} = {}) {
  const replay = history?.replay(from, dedupe, maxBytes, preserveHead, SCREENSHOT_DIR, MAX_TRANSCRIPT_IMAGES)
  if (replay && dedupe) {
    snapshotOut?.clear()
    for (const [cat, digest] of replay.snapshots) snapshotOut?.set(cat, digest)
    if (replay.dropped > 0) diag('transcript.compact', { dropped: replay.dropped })
  }
  const text = replay?.text ?? renderTranscriptText(messages, { dedupe, snapshotOut, maxBytes, preserveHead })
  const blocks = [{ type: 'text', text }]
  // Preserve file attachments from recent user turns carrying file blocks so injected reminders never push them out.
  const recentFileMessages = replay ? replay.files.map(i => messages[i]) : messages
    .filter((message) => message.role === 'user' && (message.content ?? []).some((block) => block?.type === 'file'))
    .slice(-MAX_TRANSCRIPT_IMAGES)
  const fileExtras = []
  for (const message of recentFileMessages) {
    const files = (message.content ?? []).filter((block) => block?.type === 'file')
    if (files.length === 0) continue
    fileExtras.push(...await blocksFromContent(files, attachments, { isLocal }))
  }
  const textExtras = fileExtras.filter((block) => block.type === 'text')
  if (textExtras.length > 0) blocks.push(...textExtras)
  // Preserve recent images from both user messages and tool results.
  const recentImageMessages = replay ? replay.images.map(i => messages[i]) : messages
    .filter((message) => (message.role === 'user' || message.role === 'tool') && (message.content ?? []).some((block) => block?.type === 'image' && !block.offloaded))
    .slice(-MAX_TRANSCRIPT_IMAGES)
  const images = []
  for (const message of recentImageMessages) {
    const extra = (message.content ?? []).filter((block) => block?.type === 'image' && !block.offloaded)
    if (extra.length === 0) continue
    images.push(...await blocksFromContent(extra, attachments, { isLocal }))
  }
  const imageBlocks = images.filter((block) => block.type === 'image').slice(-MAX_TRANSCRIPT_IMAGES)
  if (imageBlocks.length > 0) blocks.push(...imageBlocks)
  return blocks
}

/**
 * Another model may answer while this ACP session is deselected. The agent never
 * saw those turns, so the history is no longer a pure extension of what it holds;
 * Codex and OpenCode restart the provider session and resend the full input
 * instead of pasting a recap into a live one.
 */
const REPLAY_FOREIGN_TURNS = process.env.DSH_AGY_REPLAY_FOREIGN_TURNS !== '0'

function hasForeignTurn(messages, from, provider) {
  if (!REPLAY_FOREIGN_TURNS) return false
  for (let i = from; i < messages.length; i++) {
    const message = messages[i]
    if (message?.role === 'assistant' && message.source?.provider !== undefined &&
        message.source.provider !== provider) return true
  }
  return false
}

/** A base64 blob long enough that it can only be a file payload, not prose. */
const BASE64_RUN = /[A-Za-z0-9+/]{2000,}={0,2}/
const DATA_URI = /data:image\/[a-z0-9.+-]+;base64,/i

/**
 * Stop a binary payload from reaching the agent as text.
 *
 * A screenshot tool that returns base64 tempts the agent to paste the blob into
 * its reply "to show the image" — the UI renders that as a wall of characters,
 * not a picture, and 50 KB of base64 in the history poisons every later turn.
 * Withholding the payload and naming the one thing that does render (a markdown
 * reference to an absolute file path) makes the wrong move fail immediately and
 * visibly instead of looking like success.
 */
const DATA_URI_GLOBAL = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{200,}/gi
const BASE64_RUN_GLOBAL = /[A-Za-z0-9+/]{2000,}={0,2}/g

export function sanitizeToolText(text) {
  const value = String(text ?? '')
  if (value.length < 2000) return value
  if (native && value.isWellFormed()) return native.acpSanitizeToolText(value, SCREENSHOT_DIR) ?? value
  const uri = DATA_URI.test(value)
  const run = BASE64_RUN.exec(value)
  if (!uri && !run) return value
  const notice = (size) => [
    `[binary payload withheld: ${size} characters of base64 image data were removed, because a reply cannot display them]`,
    'To show an image, write it to a file and reference that absolute path:',
    `  await page.screenshot({ path: '${SCREENSHOT_DIR}/page.png' })`,
    `then put ![what the image shows](${SCREENSHOT_DIR}/page.png) in the reply.`,
  ].join('\n')
  const stripped = value
    .replace(DATA_URI_GLOBAL, (m) => notice(m.length))
    .replace(BASE64_RUN_GLOBAL, (m) => notice(m.length))
  // If the entire payload was essentially a bare base64/data-URI blob, return the concise notice.
  const withoutNotices = stripped.replace(/\[binary payload withheld:[\s\S]*?in the reply\./g, '').trim()
  if (withoutNotices.length < 24) {
    return notice(uri ? value.length : run[0].length)
  }
  return stripped
}

async function mcpContentOf(message, attachments) {
  const content = []
  for (const block of message.content ?? []) {
    if (block?.type === 'text') {
      content.push({ type: 'text', text: sanitizeToolText(block.text ?? '') })
    } else if (block?.type === 'image' && !block.offloaded && attachments?.readImage) {
      try {
        const stored = await attachments.readImage(block.attachment)
        const bytes = stored?.bytes ?? stored?.data ?? stored?.content
        const mediaType = stored?.mediaType ?? stored?.ref?.mediaType ?? block.attachment?.mediaType ?? 'image/png'
        if (bytes) content.push({ type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType: mediaType })
      } catch (error) {
        content.push({ type: 'text', text: `[image unreadable: ${error instanceof Error ? error.message : error}]` })
      }
    } else if (block?.type === 'image') {
      content.push({ type: 'text', text: '[image omitted]' })
    }
  }
  if (content.length === 0) content.push({ type: 'text', text: textOf(message) || '(empty tool result)' })
  return { id: toolCallIdOf(message), content, isError: message.isError === true }
}

/**
 * Classify a failure so DSH's retry layer can decide whether to back off. The
 * reference implementation maps to the same buckets.
 */
export function mapFailure(error, context = {}) {
  return formatChatFailure(error, context)
}

/**
 * Official changelog 1.5.1: `session/update` notifications no longer arrive after
 * the prompt reply, which is the exact leak the quiet drain exists to absorb. Keep
 * the drain only for older agents so current ones do not pay the latency.
 */
function agentAtLeast(version, major, minor, patch) {
  const parts = String(version ?? '').split('.').map((part) => Number.parseInt(part, 10))
  if (parts.length < 2 || parts.some((part) => Number.isNaN(part))) return false
  const [a = 0, b = 0, c = 0] = parts
  if (a !== major) return a > major
  if (b !== minor) return b > minor
  return c >= patch
}

function finishReason(stop) {
  if (stop === 'max_tokens' || stop === 'max_token') return { kind: 'max-tokens' }
  if (stop === 'cancelled' || stop === 'canceled') return { kind: 'aborted', failure: formatChatFailure(new Error('cancelled')) }
  return { kind: 'stop' }
}

/** True when `modelId` belongs to the Gemini model family (e.g. `gemini-4-neon`, `gemini-helium`). */
export function isGeminiModel(modelId) {
  const key = String(modelId || '').trim()
  return /(?:^|[\s/_-])gemini(?=$|[\s/_-]|[0-9])/i.test(key)
}

/**
 * Resolve the effective context window exposed to DSH for a route/model.
 *
 * Precedence:
 * 1. Explicit user override (`route.configuredContextWindows[model]` >
 *    `route.configuredContextWindow` > `DSH_AGY_CONTEXT_WINDOW`) — authoritative
 *    ceiling (clamps downward if the agent reports a smaller true capacity, and
 *    allows power users to opt a Gemini model above 512K explicitly).
 * 2. Built-in Gemini default (`DEFAULT_GEMINI_CONTEXT_WINDOW = 512_000`) — keeps
 *    DSH ahead of agy's internal ~512K auto-compaction checkpointer out of the box
 *    on every machine without requiring env vars, while clamping downward if agy
 *    reports an even smaller window.
 * 3. Non-Gemini models (e.g. Claude) — adopt `usage_update.size` when reported,
 *    otherwise fall back to `DEFAULT_CONTEXT_WINDOW` (1,048,576).
 */
export function resolveContextWindow(route, modelId, options = {}) {
  const explicitEnv = Object.hasOwn(options, 'explicitEnv') ? options.explicitEnv : EXPLICIT_CONTEXT_WINDOW
  const explicitModel = String(modelId || '').trim()
  const key = explicitModel || String(route?.modelId || '').trim()
  const explicit = parsePositiveInt(route?.configuredContextWindows?.[key])
    ?? parsePositiveInt(route?.configuredContextWindow)
    ?? parsePositiveInt(explicitEnv)
  const reported = explicitModel
    ? (parsePositiveInt(route?.reportedContextWindows?.[key]) ?? parsePositiveInt(route?.contextWindows?.[key]))
    : (parsePositiveInt(route?.reportedContextWindows?.[key])
      ?? parsePositiveInt(route?.reportedContextWindow)
      ?? parsePositiveInt(route?.contextWindows?.[key])
      ?? parsePositiveInt(route?.contextWindow))
  if (explicit !== undefined) {
    return reported !== undefined ? Math.min(explicit, reported) : explicit
  }
  if (isGeminiModel(key)) {
    return reported !== undefined ? Math.min(DEFAULT_GEMINI_CONTEXT_WINDOW, reported) : DEFAULT_GEMINI_CONTEXT_WINDOW
  }
  return reported ?? DEFAULT_CONTEXT_WINDOW
}

const SOFT_ERROR_CODES = /\b(?:RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED|PERMISSION_DENIED|UNAUTHENTICATED|INVALID_ARGUMENT|OVERLOADED|MODEL_CAPACITY_EXHAUSTED|QUOTA_EXHAUSTED|RATE_LIMIT_EXCEEDED|CONTEXT_LENGTH_EXCEEDED|TOKEN_LIMIT)\b/i
const SOFT_ERROR_HTTP = /\b(?:code\s*(?:401|403|413|429|500|502|503|504)|HTTP\s*(?:401|403|413|429|500|502|503|504))\b/i
const SOFT_ERROR_STARTERS = [
  '⚠', '❌', '✖',
  'resource_exhausted', 'model_capacity_exhausted', 'quota_exhausted', 'rate_limit_exceeded',
  'unavailable', 'internal', 'deadline_exceeded', 'unauthenticated', 'permission_denied',
  'context_length_exceeded', 'api error', 'upstream error', 'http error', 'request error',
  'api failed', 'upstream failed', 'http failed', 'request failed',
  'error:', 'error：', 'failed:', 'failed：',
  'you have exhausted', 'quota exceeded', 'authentication required', 'not signed in',
]
function couldStartSoftError(text) {
  const s = String(text ?? '').trimStart().toLowerCase()
  if (!s) return true
  return SOFT_ERROR_STARTERS.some((prefix) => s.startsWith(prefix) || prefix.startsWith(s))
}

/**
 * Detect when agy finished a turn with `stopReason: end_turn` whose entire visible
 * output is just a short upstream error banner (e.g. `⚠ RESOURCE_EXHAUSTED (code 429)`).
 * Turning these into real stream errors prevents DSH compaction from committing an
 * error banner as a durable `compaction/summary` over hundreds of conversation turns.
 */
export function detectSoftErrorText(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed || trimmed.length > 600) return null
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0)
  if (lines.length === 0 || lines.length > 8) return null
  const first = lines[0].trim()
  const looksLikeWarningBanner = /^[⚠❌✖]/u.test(first) && (SOFT_ERROR_CODES.test(trimmed) || SOFT_ERROR_HTTP.test(trimmed) || /quota|capacity|rate\s*limit|too many requests|authentication required|not signed in/i.test(trimmed))
  const looksLikeBareApiError = /^(?:(?:API|Upstream|HTTP|Request)\s+)?(?:Error|failed)\s*[:：]?\s*(?:RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED|MODEL_CAPACITY_EXHAUSTED|QUOTA_EXHAUSTED|RATE_LIMIT_EXCEEDED|UNAUTHENTICATED|PERMISSION_DENIED|CONTEXT_LENGTH_EXCEEDED|(?:status\s*code\s*)?(?:401|403|413|429|50[0234])\b|Too Many Requests|You have exhausted|Quota exceeded)/i.test(first)
  const looksLikeBareStatusCode = /^(?:RESOURCE_EXHAUSTED|MODEL_CAPACITY_EXHAUSTED|QUOTA_EXHAUSTED|RATE_LIMIT_EXCEEDED|UNAVAILABLE|DEADLINE_EXCEEDED|UNAUTHENTICATED|PERMISSION_DENIED|CONTEXT_LENGTH_EXCEEDED)\s*(?:\(\s*code\s*\d+\s*\)|[:：])/i.test(first)
  const looksLikeBareBannerLine = lines.length <= 3 && /^(?:You have exhausted your capacity|Quota exceeded for|Authentication required\.?|Not signed in\.?(?:\s*Please run agy login)?)/i.test(first)
  if (!looksLikeWarningBanner && !looksLikeBareApiError && !looksLikeBareStatusCode && !looksLikeBareBannerLine) return null
  const lower = trimmed.toLowerCase()
  const code = lower.includes('resource_exhausted') || lower.includes('quota') ? 'QUOTA'
    : lower.includes('429') || lower.includes('rate_limit') ? 'RATE_LIMIT'
      : 'UPSTREAM_ERROR'
  return { code, message: trimmed }
}

class Runtime {
  constructor(ctx, route) {
    this.ctx = ctx
    this.route = route
    this.events = new BridgeLog()
    this.conversations = new Map()
    this.tenants = new Map()
    this.locks = new Map()
    this.server = undefined
    this.port = undefined
    /** The port the remote host dials; see TUNNEL_PORTS for why it can move. */
    this.remotePort = route.remotePort || route.mcpPort
    this.tunnel = undefined
    this.tunnelStderr = ''
    this.probeStderr = ''
    this.tunnelAttempts = 0
    this.tunnelRestart = undefined
    /** Spawn timestamps inside the current budget window. */
    this.spawns = []
    /** True only while the remote host can actually reach this route's MCP port. */
    this.tunnelVerified = false
    this.tunnelSpawned = undefined
    this.attachments = undefined
    this.sweeper = undefined
    this.ready = undefined
    this.stopping = false
    /** Shared `agy acp` front process. */
    this.link = undefined
    /** Isolated `--gemini-dir` and bridge agent on the remote host. */
    this.isLocal = isLocalRoute(route)
    this.deferBridge = this.isLocal && !route.mcpPort
    this.bridgeStarting = null
    this.home = route.home
    this.agent = route.agent || AGENT_NAME
    this.prepared = undefined
    const seedModels = Array.isArray(route.configuredModels) && route.configuredModels.length > 0
      ? route.configuredModels
      : (route.modelId ? [{ id: route.modelId, name: route.modelName || route.modelId }] : [])
    this.catalog = new ModelCatalog({
      routeKey: `${route.id}:${route.provider}`,
      staticModels: Boolean(route.staticModels || !DYNAMIC_MODELS),
      seedModels,
      persist: !isMockAcpCommand() || Boolean(process.env.DSH_AGY_MODELS_CACHE_FILE),
      onChanged: (diff) => this.#onModelsChanged(diff),
    })
    this.modelsRefreshInFlight = undefined
    this.usageProbeInFlight = undefined
    this.frontRestartInFlight = undefined
  }

  get store() {
    return sharedStore ??= new SessionStore(SESSION_STORE)
  }

  #onModelsChanged(diff) {
    const parts = []
    if (diff.added.length > 0) parts.push(`+${diff.added.join(',')}`)
    if (diff.removed.length > 0) parts.push(`-${diff.removed.join(',')}`)
    if (diff.updated.length > 0) parts.push(`~${diff.updated.join(',')}`)
    log(this.ctx, `${this.route.provider}: model catalog updated (${this.catalog.list().length} models${parts.length ? `; ${parts.join(' ')}` : ''})`)
    diag('models.updated', { provider: this.route.provider, count: this.catalog.list().length, ...diff })
    try { this.ctx?.emit?.('llm/models-updated', this.route.provider) } catch { /* ignore */ }
  }

  #probeWorkspace() {
    if (this.isLocal) {
      const candidate = this.link?.agyHome || homedir()
      return existsSync(candidate) ? candidate : homedir()
    }
    return this.workspace()
  }

  /** Discover latest upstream models & per-model thinking efforts (single-flight). */
  async refreshModels({ force = false, reason = 'manual', timeoutMs = MODELS_DISCOVERY_TIMEOUT_MS } = {}) {
    if (this.catalog.staticModels) {
      return { ok: true, models: this.catalog.list(), meta: this.catalog.summary(), changed: false }
    }
    if (this.modelsRefreshInFlight) {
      if (!force) return this.modelsRefreshInFlight
      // Wait for the in-flight probe rather than stacking concurrent probe sessions.
      return this.modelsRefreshInFlight
    }
    const run = (async () => {
      try {
        if (this.ready) {
          try { await this.ready } catch { /* link/local CLI may still work */ }
        }
        if (this.stopping) throw new Error('ACP runtime was stopped')
        if (!this.link) this.link = new Link(this.ctx, this)
        await this.#prepareRemoteHome()
        await this.link.start()
        const acpResult = await discoverModelsViaAcp(this.link, {
          cwd: this.#probeWorkspace(),
          probeEfforts: true,
          timeoutMs,
        })
        if (acpResult && acpResult.models.length > 0) {
          const diff = this.catalog.applySnapshot(acpResult.models, {
            source: acpResult.source,
            fetchedAt: acpResult.fetchedAt,
            agentVersion: acpResult.agentVersion,
            modes: acpResult.modes,
            tier: acpResult.tier,
          })
          return { ok: true, models: this.catalog.list(), meta: this.catalog.summary(), changed: diff.changed, diff }
        }
        // Fallback for older local agy builds whose ACP session/new omits model listing.
        if (this.isLocal && !isMockAcpCommand()) {
          const agyBinary = this.link?.agyBinary || resolveAgyBinary({ configured: this.route.agyBinary })
          const proxyUrl = this.link?.proxyUrl || (this.proxyManager ? await this.proxyManager.getGatewayUrl().catch(() => '') : '')
          const agyHome = this.link?.agyHome || defaultAgyHome(this.route)
          const cliResult = await discoverModelsViaCli({
            agyBinary,
            proxyUrl,
            agyHome,
            timeoutMs: Math.max(timeoutMs, 25_000),
          })
          if (cliResult && cliResult.models.length > 0) {
            const diff = this.catalog.applySnapshot(cliResult.models, {
              source: cliResult.source,
              fetchedAt: cliResult.fetchedAt,
              agentVersion: this.link?.agentVersion ?? null,
            })
            return { ok: true, models: this.catalog.list(), meta: this.catalog.summary(), changed: diff.changed, diff }
          }
        }
        return { ok: true, models: this.catalog.list(), meta: this.catalog.summary(), changed: false }
      } catch (error) {
        this.catalog.recordError(error)
        log(this.ctx, `${this.route.provider}: dynamic model discovery (${reason}) failed: ${error instanceof Error ? error.message : error}`)
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          models: this.catalog.list(),
          meta: this.catalog.summary(),
          changed: false,
        }
      } finally {
        if (this.modelsRefreshInFlight === run) this.modelsRefreshInFlight = undefined
      }
    })()
    this.modelsRefreshInFlight = run
    return run
  }

  /**
   * Query real-time account quota over the isolated `agy acp` Link (`/usage` slash command).
   * Runs inside the isolated `--gemini-dir` + `--include-default-customizations=false` ACP
   * server, avoiding standalone `agy -p /usage` (which loads user MCP servers and flashes
   * console windows on Windows). When `refreshModels: true`, reuses the same probe session
   * to refresh model efforts so manual refresh only opens one ephemeral session.
   */
  async queryLocalUsage({ refreshModels = false, timeoutMs = 20_000, epoch = 0 } = {}) {
    if (this.stopping) return { ok: false, error: 'ACP runtime was stopped' }
    if (this.usageProbeInFlight && this.usageEpoch === epoch) return this.usageProbeInFlight
    this.usageEpoch = epoch
    const run = (async () => {
      let sessionId, listener
      let link
      let modelsRefreshed = false
      let releaseModelLock
      let modelPromise
      if (refreshModels && !this.catalog.staticModels && !this.modelsRefreshInFlight) {
        modelPromise = new Promise((resolve) => { releaseModelLock = resolve })
        this.modelsRefreshInFlight = modelPromise
      }
      try {
        if (this.ready) {
          try { await this.ready } catch { /* link may still start cleanly below */ }
        }
        if (this.stopping) throw new Error('ACP runtime was stopped')
        if (!this.link) this.link = new Link(this.ctx, this)
        link = this.link
        await this.#prepareRemoteHome()
        await link.start()
        const created = await link.request(
          'session/new',
          { cwd: this.#probeWorkspace(), mcpServers: [] },
          timeoutMs,
        )
        if (!sessionAvailable(link, created?.sessionId) || link !== this.link || this.stopping) {
          throw new Error('Invalid or duplicate ACP quota session')
        }
        let text = ''
        let complete = false
        listener = {
          refusals: [],
          onUpdate(update) {
            if (
              update?.sessionUpdate === 'agent_message_chunk'
              && update.content?.type === 'text'
              && typeof update.content.text === 'string'
            ) {
              if (!complete) {
                if (text.length + update.content.text.length > 2 * 1024 * 1024) {
                  complete = true
                  text = ''
                  return
                }
                text += update.content.text
              }
            }
          },
        }
        link.register(created.sessionId, listener)
        sessionId = created.sessionId
        try {
          await link.request(
            'session/prompt',
            { sessionId, prompt: [{ type: 'text', text: '/usage' }] },
            timeoutMs,
          )
          if (complete) throw new Error('ACP quota response too large')
        } finally {
          complete = true
        }

        if (!this.catalog.staticModels && epoch === this.usageEpoch && link === this.link && !this.stopping) {
          if (refreshModels && modelPromise) {
            const probed = await probeModelsOnSession(link, sessionId, created, {
              probeEfforts: true,
              timeoutMs,
            })
            if (probed && probed.models.length > 0 && epoch === this.usageEpoch && !this.stopping && link === this.link) {
              const diff = this.catalog.applySnapshot(probed.models, {
                source: probed.source,
                fetchedAt: probed.fetchedAt,
                agentVersion: probed.agentVersion,
                modes: probed.modes,
                tier: probed.tier,
              })
              modelsRefreshed = true
              releaseModelLock?.({
                ok: true,
                models: this.catalog.list(),
                meta: this.catalog.summary(),
                changed: diff.changed,
                diff,
              })
              releaseModelLock = undefined
            }
          } else {
            this.catalog.ingestAcpSession(created, {
              agentVersion: this.link?.agentVersion,
              isResume: false,
            })
          }
        }

        return { ok: true, text, modelsRefreshed }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          modelsRefreshed,
        }
      } finally {
        if (sessionId && (!link.listeners || link.listeners.get(sessionId) === listener)) {
          try { await link.request('session/close', { sessionId }, 5_000).catch(() => {}) }
          finally { link.unregister(sessionId, listener) }
        }
        if (releaseModelLock) {
          releaseModelLock({
            ok: false,
            models: this.catalog.list(),
            meta: this.catalog.summary(),
            changed: false,
          })
        }
        if (modelPromise && this.modelsRefreshInFlight === modelPromise) {
          this.modelsRefreshInFlight = undefined
        }
        if (this.usageProbeInFlight === run) this.usageProbeInFlight = undefined
      }
    })()
    this.usageProbeInFlight = run
    return run
  }

  /** Keep the original store keys for the first route so existing sessions resume. */
  /**
   * Kill tunnel ssh left behind by an earlier DSH process for this exact route.
   * Only `-N … -R …` children carrying this route's key and host are touched; the
   * ACP front/worker sessions and the quota tunnels do not match the pattern.
   */
  #reapOrphanTunnels() {
    if (NO_TUNNEL || this.isLocal || !this.route.sshHost || !this.route.sshKey) return
    if (process.platform === 'win32') return
    let listing = ''
    try { listing = execFileSync('ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8' }) } catch { return }
    for (const line of listing.split('\n')) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line)
      if (match === null) continue
      const pid = Number(match[1])
      const command = match[2]
      if (pid === process.pid) continue
      if (!command.includes('ssh ') || !command.includes(this.route.sshKey) || !command.includes(this.route.sshHost)) continue
      if (!/\s-N\b/.test(command) || !/\s-R\s/.test(command)) continue
      try {
        process.kill(pid, 'SIGTERM')
        log(this.ctx, `${this.route.provider}: released orphan tunnel ssh ${pid}`)
      } catch { /* already gone */ }
    }
  }

  persistedKey(key) {
    return this.route.id === 'primary' ? key : `${this.route.id}:${key}`
  }

  #getAttachments() {
    if (!this.attachments) {
      try { this.attachments = this.ctx.get?.('attachments') } catch { this.attachments = undefined }
    }
    return this.attachments
  }

  /** Public restart entry point used by auto-diagnosis / repair when replacing a wedged front. */
  async restartFront(reason) {
    return this.#restartFront(reason)
  }

  /** Runtime diagnostic snapshot for the Settings panel & Doctor checks. */
  statusSnapshot() {
    return {
      engine,
      id: this.route.id,
      provider: this.route.provider,
      providerName: this.route.providerName,
      mode: this.isLocal ? 'local' : 'ssh',
      launchKind: this.link?.launchKind ?? (this.isLocal ? (ACP_COMMAND ? 'command-local' : 'native-local') : 'ssh'),
      acpCommand: ACP_COMMAND || undefined,
      agyBinary: this.link?.agyBinary ?? null,
      proxyUrl: this.link?.proxyDisplayUrl ?? this.link?.proxyUrl ?? '',
      proxySource: this.link?.proxySource ?? '',
      mcpPort: this.port ?? this.route.mcpPort,
      mcpDeferred: this.deferBridge && !this.server && !this.stopping,
      remotePort: this.remotePort,
      linkAlive: this.link?.alive ?? false,
      agentVersion: this.link?.agentVersion ?? null,
      activeConversations: this.conversations.size,
      streamingConversations: [...this.conversations.values()].filter((c) => c.streaming).length,
      models: this.catalog.list(),
      modelsMeta: this.catalog.summary(),
    }
  }

  start() {
    this.#getAttachments()
    // A dead tunnel must never brick the provider: the bridge still serves, turns
    // fail per session with a clear error, and the tunnel is retried in the backoff.
    // A previous DSH process that was killed (not shut down) can leave its tunnel
    // ssh running: the child survives as an orphan and keeps holding this route's
    // remote port, so every new forward is refused. Kill those before spawning.
    this.#reapOrphanTunnels()
    this.ready = this.#bootstrap().catch((error) => {
      log(this.ctx, `${this.route.provider} bootstrap incomplete: ${error instanceof Error ? error.message : error}`)
      this.#scheduleTunnelRestart()
      throw error
    })
    // Warm the front only after this route's tunnel answers. Starting agy first
    // makes it sit on a dead MCP port and then answer with no tools at all.
    if (WARMUP) {
      this.ready
        .then(() => !this.stopping && this.link?.start())
        .then(() => {
          if (!this.stopping && !this.catalog.staticModels && (!isMockAcpCommand() || MOCK_CATALOG_PROBE)) {
            void this.refreshModels({ reason: 'startup' }).catch(() => {})
          }
        })
        .catch(() => {})
    }
    void this.ready.then(() => !this.stopping && this.#reportRemote()).catch(() => {})
    return this.ready
  }

  /**
   * Give a remote worker back before the id that names it is forgotten. Every
   * forced rebuild used to drop `sessionId` and start a new session, which left
   * the old ACP session alive inside the same front: its worker kept holding
   * memory with nothing on this side pointing at it.
   */
  async #closeSession(conversation) {
    const sessionId = conversation.sessionId
    if (sessionId === undefined) return
    if (conversation.link?.alive) {
      try { await conversation.link.request('session/close', { sessionId }, 3_000) } catch { /* best effort */ }
    }
    conversation.link?.unregister(sessionId, conversation)
  }

  /**
   * Forget a session the host no longer has, without pretending the front died.
   * A front exit fails every conversation at once; this costs one conversation its
   * ACP session and one replay, and the next attempt takes the normal session/new
   * path instead of prompting an id the agent has thrown away.
   */
  #forgetSession(conversation, why) {
    const lost = conversation.sessionId
    if (lost === undefined) return
    log(this.ctx, `${conversation.key}: ACP session ${lost} is gone host-side (${why}); rebuilding on the next attempt`)
    this.events.note('session.lost')
    diag('session.lost', { key: conversation.key })
    this.store.delete(this.persistedKey(conversation.key))
    // Nothing will answer the tool calls that session had parked. Close them here:
    // a dangling call keeps continuationResults() reporting a continuation, and the
    // next attempt would then fail with "tool results without a session" instead of
    // rebuilding. The id also has to stop routing notifications to this conversation.
    conversation.settleStaleCalls('Tool execution was interrupted before a result was produced.')
    conversation.link?.unregister(lost, conversation)
    conversation.sessionId = undefined
    conversation.toolKey = ''
    conversation.baseline = []
    conversation.recent.clear()
    conversation.lastMessageId = undefined
  }

  /**
   * Replace an ACP front that is running a binary replaced on disk by agy's
   * self-update. Every session lived in that process, so their ids are dropped and
   * the next attempt opens fresh ones on the new front.
   */
  async #restartFront(reason) {
    if (this.stopping) throw new Error('ACP runtime was stopped')
    if (this.frontRestartInFlight) return this.frontRestartInFlight
    const run = this.#doRestartFront(reason).finally(() => {
      if (this.frontRestartInFlight === run) this.frontRestartInFlight = undefined
    })
    this.frontRestartInFlight = run
    return run
  }

  async #doRestartFront(reason) {
    const detail = String(reason).replace(/\s+/g, ' ').slice(0, 160)
    log(this.ctx, `${this.route.provider}: ACP front is running a replaced binary (${detail}); restarting it`)
    this.events.note('acp.restart')
    diag('front.stale')
    const old = this.link
    this.link = undefined
    const restartErr = new Error(`ACP front restarted (${detail})`)
    restartErr.frontRestarted = true
    try { old?.stop(`ACP front restarted: ${detail}`) } catch { /* already gone */ }
    for (const conversation of this.conversations.values()) {
      conversation.fail(restartErr)
      conversation.failed = undefined
      conversation.toolKey = ''
      conversation.model = undefined
      conversation.effort = undefined
      conversation.needsRepair = false
      conversation.repairReason = undefined
      conversation.link = undefined
    }
    // The MCP bridge (this.server) stays up: only the ACP child is replaced, and
    // the conversations keep their tenant/secret, so the new front dials the same
    // URL. Re-running #listen() here would bind the port twice.
    this.link = new Link(this.ctx, this)
    for (const conversation of this.conversations.values()) conversation.link = this.link
    await this.link.start()
    log(this.ctx, `${this.route.provider}: ACP front restarted (${this.link.agentVersion ?? 'unknown version'})`)
    if (!this.stopping && !this.catalog.staticModels && (!isMockAcpCommand() || MOCK_CATALOG_PROBE)) {
      void this.refreshModels({ force: true, reason: 'front-restart' }).catch(() => {})
    }
  }

  async #bootstrap() {
    if (this.stopping) return
    this.link = new Link(this.ctx, this)
    // Discovery and /usage do not use MCP. Fixed ports and reverse SSH
    // tunnels retain their startup contract. Other routes bind on first use.
    if (this.deferBridge) return
    await this.#ensureBridge()
    if (this.stopping) return
    await this.#ensureTunnel()
  }

  /**
   * Record the host's shape once at startup: worker count, available memory and
   * swap. A host with no swap is one reconnect storm away from freezing, and the
   * operator should hear that from the plugin instead of from an outage.
   */
  async #reportRemote() {
    if (NO_TUNNEL || this.isLocal) return
    try {
      requireSsh(this.route)
      const text = await new Promise((resolve) => {
        let out = ''
        const child = spawn('ssh', [...sshOptions(this.route), '-T', this.route.sshHost, '--',
          'free -m; pgrep -fc "[a]gy acp" || echo 0'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
        const timer = setTimeout(() => { try { child.kill('SIGTERM') } catch { /* gone */ } resolve(out) }, 15_000)
        timer.unref?.()
        child.stdout.on('data', (chunk) => { out += chunk.toString() })
        child.on('error', () => { clearTimeout(timer); resolve(out) })
        child.on('exit', () => { clearTimeout(timer); resolve(out) })
      })
      const mem = /^Mem:\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+(\d+)/m.exec(text)?.[1]
      const swap = Number(/^Swap:\s+(\d+)/m.exec(text)?.[1] ?? 0)
      const workers = Number(/(\d+)\s*$/.exec(text.trim())?.[1] ?? 0)
      log(this.ctx, `${this.route.provider} host: ${workers} ACP worker(s), ${mem ?? '?'} MB available, ${swap} MB swap`)
      if (swap === 0) {
        log(this.ctx, `${this.route.provider} host has no swap: one reconnect storm can freeze it. Run scripts/server-guard.sh there, see docs/ops/server.md`)
      } else if (workers > MAX_HARD_SESSIONS * 2) {
        log(this.ctx, `${this.route.provider} host holds ${workers} ACP workers for this client alone; stale ones are reaped by scripts/server-guard.sh`)
      }
    } catch { /* a report never blocks a route */ }
  }

  /**
   * Create the isolated home and the bridge agent on the remote host once.
   * `tools: []` plus `excludeDefaultComponents` removes every built-in tool at the
   * source, instead of relying on prompt rules or editing the user's own settings.
   * The OAuth token is copied so the official CLI stays logged in.
   */
  async #prepareRemoteHome() {
    if (this.isLocal) return undefined
    if (this.prepared) return this.prepared
    this.prepared = (async () => {
      const home = this.home
      const agentDir = `${home}/config/plugins/${this.agent}/agents`
      // Single source of truth shared with local mode (`doctor/env.js` -> `tools-policy.js`).
      const md = buildBridgeAgentMarkdown({
        agentName: this.agent,
        allowedTools: [...currentToolsPolicy().allowedBuiltins],
        screenshotDir: SCREENSHOT_DIR,
      })
      const encode = (text) => Buffer.from(text, 'utf8').toString('base64')
      // Every path uses double quotes so the REMOTE shell expands $HOME; single
      // quotes produced a literal directory named "$HOME" next to the real one.
      const script = [
        `mkdir -p "${agentDir}" "${home}/agy" "${home}/workspace"`,
        `echo '${encode(JSON.stringify({ name: this.agent }, null, 2))}' | base64 -d > "${home}/config/plugins/${this.agent}/plugin.json"`,
        `echo '${encode(md)}' | base64 -d > "${agentDir}/${this.agent}.md"`,
        // Only seed the token when the isolated home has none worth keeping. Two
        // reasons: a source file can be a logged-out stub ({"token":null}), and agy
        // rotates the token it holds — re-copying the official CLI's older copy on
        // every new DSH process races that rotation and can invalidate both.
        `dst="${home}/agy/antigravity-oauth-token"; ok=0; if [ -s "$dst" ] && [ "$(wc -c < "$dst")" -ge 100 ] && ! grep -q '"token":null' "$dst"; then ok=1; fi; if [ "$ok" = 0 ]; then for src in "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" "$HOME/.gemini/antigravity/antigravity-oauth-token"; do if [ -s "$src" ] && [ "$(wc -c < "$src")" -ge 100 ] && ! grep -q '"token":null' "$src"; then cp "$src" "$dst"; chmod 600 "$dst"; break; fi; done; fi`,
        `python3 -c 'import json,sys,pathlib; p=pathlib.Path(sys.argv[1]); d=json.loads(p.read_text()) if p.exists() else {}; d["toolPermission"]="always-proceed"; d.setdefault("agentMode",""); p.write_text(json.dumps(d,indent=2))' "${home}/agy/settings.json"`,
        'echo DSH_PREP_OK',
      ].join('\n')
      requireSsh(this.route)
      const prepResult = await new Promise((resolve) => {
        const child = spawn('ssh', [...sshOptions(this.route), '-T', this.route.sshHost, '--', script], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
        let err = ''
        let settled = false
        const done = (result) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(result)
        }
        const timer = setTimeout(() => {
          killProcessTree(child)
          done({ ok: false, code: -1, err: 'remote home prep timed out after 30s' })
        }, 30_000)
        timer.unref?.()
        child.stderr.on('data', (chunk) => { err = (err + chunk.toString()).slice(-600) })
        child.on('error', (spawnErr) => {
          done({ ok: false, code: -1, err: spawnErr instanceof Error ? spawnErr.message : String(spawnErr) })
        })
        child.on('exit', (code) => {
          done({ ok: code === 0, code, err })
        })
      })
      if (!prepResult.ok) {
        log(this.ctx, `remote home prep exited ${prepResult.code}: ${prepResult.err}`)
        // Allow a future turn to retry prep instead of caching a failed setup forever.
        this.prepared = undefined
        return
      }
      log(this.ctx, `isolated home ready: ${this.home} (agent ${this.agent})`)
    })()
    return this.prepared
  }

  #ensureBridge() {
    if (this.stopping) return Promise.reject(abortError())
    if (this.port && this.server?.listening) return Promise.resolve()
    return this.bridgeStarting ??= this.#listen().finally(() => { this.bridgeStarting = null })
  }

  async #listen() {
    const { createServer } = await import('node:http')
    if (this.stopping) throw abortError()
    const server = createServer((req, res) => { void this.#http(req, res) })
    // Bound incomplete uploads and idle keep-alives. These timeouts do not
    // apply to an active SSE response after the request body has arrived.
    server.requestTimeout = 120_000
    server.headersTimeout = 60_000
    server.keepAliveTimeout = 5_000
    const bind = port => new Promise((resolve, reject) => {
      const failed = error => { server.off('listening', ready); reject(error) }
      const ready = () => { server.off('error', failed); resolve() }
      server.once('error', failed).once('listening', ready)
      server.listen(port, '127.0.0.1')
    })
    try { await bind(this.route.mcpPort) }
    catch (error) {
      // A fixed Windows port may be occupied or in an excluded range.
      if (this.stopping || !this.route.mcpPort || !['EADDRINUSE', 'EACCES'].includes(error?.code)) throw error
      await bind(0)
    }
    if (this.stopping) {
      server.close()
      throw abortError()
    }
    this.server = server
    this.port = server.address().port
    if (NO_TUNNEL || this.isLocal) this.remotePort = this.port
    log(this.ctx, `MCP bridge on 127.0.0.1:${this.port}`)
  }

  /**
   * One tunnel per route. The ssh process being alive is not enough: agy dials
   * the forwarded port from the remote host, and a prompt sent before that dial
   * works is answered with no tools at all.
   *
   * `verify` decides whether to repeat the remote probe. A cached success used
   * to live forever, so a forward that died without killing ssh sailed through
   * the gate and took the turn with it.
   */
  async ensureReachable({ verify = true } = {}) {
    if (NO_TUNNEL || this.isLocal) return
    requireSsh(this.route)
    const alive = this.tunnel !== undefined && this.tunnel.exitCode == null
    if (!alive) {
      await this.#connectVerified()
      return
    }
    if (verify || !this.tunnelVerified) {
      try {
        await this.#verifyTunnel()
      } catch (error) {
        if (this.stopping || error?.transport === true) throw error
        // The ssh process is alive, but the remote side never answered: something
        // else is holding the name, and only a different port escapes it.
        this.#killTunnel()
        this.#rotateRemotePort()
        await this.#connectVerified()
      }
    }
  }

  async #ensureTunnel() {
    await this.ensureReachable({ verify: true })
  }

  /** One spawn at a time: two callers used to leave an orphan ssh holding the port. */
  #tunnelSpawn() {
    if (this.tunnelSpawned !== undefined) return this.tunnelSpawned
    this.tunnelSpawned = this.#spawnTunnel().finally(() => { this.tunnelSpawned = undefined })
    return this.tunnelSpawned
  }

  async #spawnTunnel() {
    const now = Date.now()
    this.spawns = this.spawns.filter((at) => now - at < TUNNEL_SPAWN_WINDOW_MS)
    if (this.spawns.length >= TUNNEL_SPAWNS) {
      const error = new Error(`${this.route.providerName}: ${TUNNEL_SPAWNS} tunnel attempts within ${Math.round(TUNNEL_SPAWN_WINDOW_MS / 60_000)} minutes; holding off. Check the host (see docs/ops/server.md), then restart DSH`)
      error.budget = true
      if (!this.budgetLogged) {
        this.budgetLogged = true
        log(this.ctx, `${this.route.provider}: tunnel attempt budget spent, no further forwards until the window moves`)
      }
      throw error
    }
    // Never overwrite a live forward. The old exit must not be treated as a
    // crash either: #onTunnelExit ignores a child that is no longer this.tunnel.
    this.#killTunnel()
    this.spawns.push(now)
    this.tunnelVerified = false
    this.tunnelStderr = ''
    const child = spawn('ssh', [...sshOptions(this.route), '-o', 'ExitOnForwardFailure=yes', '-N',
      '-R', `127.0.0.1:${this.remotePort}:127.0.0.1:${this.port}`, this.route.sshHost], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    this.tunnel = child
    // stop() may have run while this spawn was in flight, in which case its own
    // teardown already passed: assigning here would leave a connected ssh holding
    // the remote port for good. Discard the child instead of adopting it.
    if (this.stopping) {
      try { child.kill('SIGTERM') } catch { /* already gone */ }
      this.tunnel = undefined
      throw new Error('reverse tunnel discarded: provider is stopping')
    }
    child.stderr.on('data', (chunk) => { this.tunnelStderr = (this.tunnelStderr + chunk.toString()).slice(-2000) })
    child.on('error', (error) => log(this.ctx, `${this.route.provider} reverse tunnel spawn error: ${error instanceof Error ? error.message : error}`))
    child.on('exit', (code) => {
      if (this.tunnel !== child) return
      this.#onTunnelExit(code)
    })
    await new Promise((resolve) => setTimeout(resolve, 700))
    if (this.stopping) {
      try { child.kill('SIGTERM') } catch { /* already gone */ }
      if (this.tunnel === child) this.tunnel = undefined
      throw new Error('reverse tunnel discarded: provider is stopping')
    }
    if (child.exitCode != null) {
      throw new Error(`reverse tunnel failed: ${this.tunnelStderr.slice(-400)}`)
    }
  }

  /**
   * Bring the forward up and prove the remote can reach this bridge, moving to
   * another remote port when the current one is poisoned. Only a port problem is
   * retried: an auth or network failure is reported as-is instead of burning the
   * whole budget on ports that were never the reason.
   */
  async #connectVerified() {
    let lastFailure = ''
    let silent = 0
    for (let attempt = 0; attempt <= TUNNEL_PORTS; attempt += 1) {
      if (attempt > 0) this.#rotateRemotePort()
      try {
        await this.#tunnelSpawn()
      } catch (error) {
        lastFailure = error instanceof Error ? error.message : String(error)
        // A spent budget or a refused session is not a port problem: stop asking.
        if (error?.budget === true || error?.transport === true) throw error
        // sshd refused the bind: that port is taken, and another one may be free.
        // Do not charge this to the spawn budget: a stale forward left by a killed
        // DSH process is environmental, and three rotations used to spend the whole
        // 20-spawn budget and brick the route until a restart.
        if (REMOTE_PORT_TAKEN.test(this.tunnelStderr)) {
          this.spawns.pop()
          continue
        }
        throw error
      }
      try {
        await this.#verifyTunnel({ budgetMs: attempt === 0 ? TUNNEL_VERIFY_MS : TUNNEL_VERIFY_RETRY_MS })
        return
      } catch (error) {
        lastFailure = error instanceof Error ? error.message : String(error)
        if (this.stopping || error?.transport === true) throw error
        silent += 1
      }
    }
    // Every port bound and every port stayed silent. A dead name looks like that
    // once; doing it repeatedly means the host's forward is not relaying at all,
    // which the user fixes on that machine, not here.
    if (silent > 1) {
      throw new Error(`${this.route.providerName}: the host accepted the forward on ${silent} ports but never relayed traffic — its sshd looks unhealthy (restart it, or check the host); ${lastFailure}`)
    }
    throw new Error(lastFailure || `${this.route.providerName} reverse tunnel could not be verified`)
  }

  /**
   * Move to another remote port. Sessions already told the old one, so they are
   * flagged for a rebuild on their next turn rather than silently losing tools.
   */
  #rotateRemotePort() {
    const base = this.route.mcpPort || this.port || 20000
    this.remotePort = 20000 + ((base + randomBytes(2).readUInt16BE(0)) % 40000)
    this.tunnelVerified = false
    log(this.ctx, `${this.route.provider} remote port is taken or stale; trying ${this.remotePort}`)
    for (const conversation of this.conversations.values()) {
      if (conversation.sessionId === undefined) continue
      conversation.needsRepair = true
      conversation.repairReason = `tunnel port ${this.remotePort}`
    }
  }

  async #verifyTunnel({ budgetMs = TUNNEL_VERIFY_MS } = {}) {
    // A fresh host often needs more than a second before the remote port listens.
    // Probing only four times at 400ms reported a live tunnel that was not ready.
    const deadline = Date.now() + budgetMs
    while (Date.now() < deadline) {
      if (this.tunnel?.exitCode != null) {
        throw new Error(`reverse tunnel failed: ${this.tunnelStderr.slice(-400)}`)
      }
      const probed = await this.#probeTunnel()
      if (probed === true) {
        this.tunnelVerified = true
        log(this.ctx, `${this.route.provider} tunnel ready on ${this.remotePort}`)
        return
      }
      if (probed === 'unverifiable') {
        // No python3, curl, or nc on the remote host. Assume the tunnel is up
        // instead of refusing every turn; a broken relay still fails loudly.
        this.tunnelVerified = true
        log(this.ctx, `${this.route.provider} tunnel not verified: the remote host has no python3, curl, or nc`)
        return
      }
      if (probed === 'unreachable') {
        // ssh refused to open a session, so this probe learned nothing about the
        // port. The forward itself may still be fine, and failing the turn here
        // would blame the plugin for the host refusing connections.
        if (this.tunnel?.exitCode == null) {
          this.tunnelVerified = true
          log(this.ctx, `${this.route.provider} could not probe the forward (host refused an SSH session); keeping the live tunnel`)
          return
        }
        const error = new Error(`${this.route.providerName}: cannot open an SSH connection to the host (${this.probeStderr.slice(-200) || 'no detail'})`)
        error.transport = true
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    this.#killTunnel()
    throw new Error(`${this.route.providerName} reverse tunnel is up but the remote host cannot reach the local tool bridge on port ${this.remotePort}`)
  }

  /** Drop the forward now; a restart the exit handler schedules later is a no-op. */
  #killTunnel() {
    const child = this.tunnel
    this.tunnel = undefined
    this.tunnelVerified = false
    try { child?.kill('SIGTERM') } catch { /* already gone */ }
  }

  /** Ask the remote host to open this route's forwarded health URL. */
  #probeTunnel() {
    return new Promise((resolve) => {
      const url = `http://127.0.0.1:${this.remotePort}/health`
      const script = [
        `if command -v python3 >/dev/null 2>&1; then python3 -c 'import urllib.request;urllib.request.urlopen("${url}",timeout=4).read()';`,
        `elif command -v curl >/dev/null 2>&1; then curl -fsS --max-time 4 -o /dev/null "${url}";`,
        `elif command -v nc >/dev/null 2>&1; then nc -z 127.0.0.1 ${this.remotePort};`,
        'else exit 2; fi',
      ].join(' ')
      // A refused session must surface quickly: the caller then keeps the live
      // tunnel instead of spending the whole verify budget on dead connects.
      const child = spawn('ssh', [...sshOptions(this.route), '-o', 'ConnectTimeout=5', '-T', this.route.sshHost, '--', script], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
      let stderr = ''
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-600) })
      this.probeStderr = stderr
      const timer = setTimeout(() => { try { child.kill('SIGTERM') } catch { /* gone */ } resolve(false) }, 12_000)
      child.on('error', () => { clearTimeout(timer); resolve(false) })
      child.on('exit', (code) => {
        clearTimeout(timer)
        this.probeStderr = stderr
        // 255 is ssh's own failure: the probe never ran, so nothing was learned
        // about the port. A transport failure must not look like a dead listener.
        if (code === 255 && SSH_UNREACHABLE.test(stderr)) { resolve('unreachable'); return }
        resolve(code === 0 ? true : code === 2 ? 'unverifiable' : false)
      })
    })
  }

  #onTunnelExit(code) {
    this.tunnel = undefined
    this.tunnelVerified = false
    if (this.stopping) return
    log(this.ctx, `reverse tunnel exited (${code ?? 'signal'}); ${this.tunnelStderr.slice(-300)}`)
    this.#scheduleTunnelRestart()
  }

  #scheduleTunnelRestart() {
    if (this.stopping || NO_TUNNEL || this.isLocal) return
    this.tunnelAttempts += 1
    if (this.tunnelAttempts > 5) {
      log(this.ctx, 'reverse tunnel keeps failing; tool calls will fail until it recovers')
      return
    }
    const delay = Math.min(30_000, 1_000 * 2 ** (this.tunnelAttempts - 1))
    clearTimeout(this.tunnelRestart)
    this.tunnelRestart = setTimeout(() => {
      if (this.stopping) return
      this.#ensureTunnel().then(() => {
        this.tunnelAttempts = 0
        log(this.ctx, 'reverse tunnel restored')
      }, (error) => {
        if (error?.budget === true) {
          log(this.ctx, 'reverse tunnel attempt budget spent; not retrying in the background')
          return
        }
        log(this.ctx, `reverse tunnel restart failed: ${error instanceof Error ? error.message : error}`)
        this.#scheduleTunnelRestart()
      })
    }, delay)
    this.tunnelRestart.unref?.()
  }

  async stop() {
    this.stopping = true
    clearInterval(this.sweeper)
    clearTimeout(this.tunnelRestart)
    // Close the sessions while the transport still exists. `session/close` is the
    // only thing that frees the remote worker, and tearing the link down first —
    // what this used to do — left one behind on every clean quit. Bounded so an
    // unreachable host cannot stall the whole application exit.
    const closing = [...this.conversations.values()].map((conversation) => (
      conversation.close().catch(() => {})
    ))
    if (closing.length > 0) {
      let timer
      const grace = new Promise((resolve) => { timer = setTimeout(resolve, SHUTDOWN_GRACE_MS) })
      timer.unref?.()
      try { await Promise.race([Promise.allSettled(closing), grace]) }
      finally { clearTimeout(timer) }
    }
    this.conversations.clear()
    this.tenants.clear()
    await this.bridgeStarting?.catch(() => {})
    try { this.server?.close() } catch { /* already closed */ }
    try { this.server?.closeAllConnections?.() } catch { /* already closed */ }
    try { this.tunnel?.kill('SIGTERM') } catch { /* already gone */ }
    this.tunnel = undefined
    try { this.link?.stop() } catch { /* already gone */ }
    this.link = undefined
    // The save timer is unref'd, so a session bound moments before exit would
    // otherwise be lost and the next start would replay instead of resuming.
    if (sharedStore?.saveTimer) sharedStore.save()
  }

  /** Drop ACP sessions that have been idle long enough to be worth reclaiming. */
  #sweep() {
    if (!this.conversations.size) {
      clearInterval(this.sweeper)
      this.sweeper = undefined
      return
    }
    const now = Date.now()
    for (const [key, conversation] of this.conversations) {
      if (conversation.busy) { conversation.lastUsed = now; continue }
      if (now - conversation.lastUsed < IDLE_MS) continue
      void this.#reclaim(key, conversation, 'idle')
    }
  }

  /** Close the ACP session (so the agent frees its work) but keep the id for resume. */
  async #reclaim(key, conversation, why) {
    if (conversation.busy || conversation.reclaiming || this.locks.has(key)) return
    if (this.conversations.get(key) !== conversation) return
    conversation.reclaiming = true
    this.conversations.delete(key)
    this.tenants.delete(conversation.tenant)
    try {
      await conversation.close()
    } catch { /* best effort */ } finally {
      conversation.reclaiming = false
    }
    log(this.ctx, `released ${why} ACP session ${key}; it can be resumed without replay`)
    diag('session.released', { key, why })
  }

  #evictIdle(exceptKey) {
    const idle = [...this.conversations.entries()]
      .filter(([key, conversation]) => key !== exceptKey && !conversation.busy)
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed)
    for (const [key, conversation] of idle) {
      // #reclaim deletes synchronously before its first await, so the size is
      // already reduced when it returns.
      void this.#reclaim(key, conversation, 'capped')
      if (this.conversations.size < MAX_SOFT_SESSIONS) return
    }
  }

  async #http(req, res) {
    try {
    const path = (req.url || '').split('?')[0]
    if (req.method === 'GET' && (path === '/health' || path.endsWith('/health'))) {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
      return
    }
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
    const tenant = decodeURIComponent((req.url || '').split('/').filter(Boolean).pop() || '')
    const conversation = this.tenants.get(tenant)
    // The spec's recovery path for a session the server no longer knows is a 404
    // (client re-initializes). Answering 401 makes the client treat it as a bad
    // credential and dead-end in an auth loop.
    if (!conversation) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"unknown session"}'); return }
    const header = req.headers.authorization || ''
    const token = header.startsWith('Bearer ') ? header.slice(7) : ''
    if (!safeEqual(token, conversation.secret)) { res.writeHead(401); res.end(); return }
    if (Number(req.headers['content-length']) > MAX_MCP_BYTES) return rejectMcpSize(req, res)
    const chunks = []
    let bytes = 0
    // Returning early from the normal HTTP iterator would destroy the
    // socket before its 413 response could be sent.
    for await (const chunk of req.iterator?.({ destroyOnReturn: false }) ?? req) {
      if (mcpClosed(res)) return
      const part = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      bytes += part.length
      if (bytes > MAX_MCP_BYTES) return rejectMcpSize(req, res)
      chunks.push(part)
    }
    if (mcpClosed(res) || req.aborted) return
    let body
    try { body = JSON.parse(Buffer.concat(chunks, bytes).toString() || '{}') } catch { res.writeHead(400); res.end(); return }
    const batch = Array.isArray(body)
    const messages = batch ? body : [body]
    if (messages.length > MAX_MCP_BATCH) return rejectMcpSize(req, res)
    if (!messages.length || messages.some(m => !m || typeof m !== 'object' || Array.isArray(m))) {
      res.writeHead(400)
      res.end()
      return
    }
    const replies = []
    const calls = []
    let advertised
    let isInit = false
    for (const message of messages) {
      if (message.id === undefined) continue
      const method = message.method
      if (method === 'initialize') {
        isInit = true
        replies.push({ jsonrpc: '2.0', id: message.id, result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'dsh', version: '2.0.0' },
        } })
      } else if (method === 'tools/list') {
        if (advertised) {
          replies.push({ jsonrpc: '2.0', id: message.id, result: advertised })
          continue
        }
        const currentKey = fingerprint(conversation.tools)
        if (conversation.mcpToolsSyncedKey && conversation.mcpToolsSyncedKey !== currentKey) {
          conversation.mcpToolsRefreshes += 1
          log(this.ctx, `hot-reloaded ${conversation.tools.length} MCP tools for ${conversation.key}`)
          diag('mcp.tools.refreshed', { key: conversation.key, count: conversation.tools.length, refreshes: conversation.mcpToolsRefreshes })
        }
        conversation.mcpToolsSyncedKey = currentKey
        conversation.mcpToolsNotifiedKey = currentKey
        const descMax = currentToolsPolicy().descriptionMaxChars
        const tools = [
          ...conversation.tools.map((tool) => ({
            name: tool.name,
            description: truncateToolDescription(tool.description || tool.name, descMax),
            inputSchema: sanitizeSchema(tool.parameters),
            // Without this the agent discovers tools lazily through built-in
            // helpers; eager registration keeps the harness tools first-class.
            _meta: { 'antigravity/alwaysLoad': true },
          })),
          { name: AWAIT_TOOL, description: 'Collect the result of a harness tool that returned a still-running notice.', inputSchema: { type: 'object', properties: { call_id: { type: 'string' } }, required: ['call_id'] }, _meta: { 'antigravity/alwaysLoad': true } },
          // Declared once so a tool added mid-session is still reachable immediately
          // on the same turn even before MCP list_changed hot-reload completes.
          { name: CALL_TOOL, description: 'Fallback: invoke a harness tool by its exact harness name when it was added mid-session or is not directly declared to you.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, required: ['name'] }, _meta: { 'antigravity/alwaysLoad': true } },
        ]
        advertised = { tools }
        replies.push({ jsonrpc: '2.0', id: message.id, result: advertised })
      } else if (method === 'tools/call') {
        calls.push(message)
      } else if (method === 'ping') replies.push({ jsonrpc: '2.0', id: message.id, result: {} })
      else replies.push({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unsupported' } })
    }
    if (calls.length) {
      // One SSE stream per POST, including mixed batches. Count all replies
      // before dispatch: a cached retry can resolve synchronously.
      const count = replies.length + calls.length
      const reserve = count === 1 ? 0 : [...replies, ...calls].reduce(
        (n, message) => n + Buffer.byteLength(JSON.stringify(message.id)) + 256, 0)
      if (reserve > MAX_MCP_BYTES) return rejectMcpSize(req, res)
      const stream = this.#sseOpen(res, count, reserve, isInit ? conversation.tenant : undefined)
      for (const reply of replies) this.#sseResult(stream, reply)
      for (const { id, params } of calls) {
        if (!stream.response) break
        // Capture only the id, not the request body or original HTTP socket.
        const respond = result => this.#sseResult(stream, { jsonrpc: '2.0', id, result }, conversation)
        conversation.onTool(params?.name, params?.arguments || {}, respond, id)
      }
      return
    }
    if (replies.length === 0) { res.writeHead(202); res.end(); return }
    let payload
    if (batch) {
      const parts = []
      let total = replies.length + 1
      for (const reply of replies) {
        const part = JSON.stringify(reply)
        total += Buffer.byteLength(part)
        if (total > MAX_MCP_BYTES) return rejectMcpSize(req, res)
        parts.push(part)
      }
      payload = '[' + parts.join(',') + ']'
    } else {
      payload = JSON.stringify(replies[0])
    }
    const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
    if (isInit) headers['mcp-session-id'] = conversation.tenant
    res.writeHead(200, headers)
    res.end(payload)
    } catch (error) {
      if (mcpClosed(res) || req.aborted) return
      log(this.ctx, `MCP bridge HTTP error: ${error instanceof Error ? error.message : error}`)
      if (!res.headersSent) {
        try { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"internal bridge error"}') } catch { /* gone */ }
      } else if (!res.writableEnded) {
        try { res.end() } catch { /* gone */ }
      }
    }
  }

  #sseOpen(res, count, reserve, tenant) {
    const stream = { response: res, remaining: count, budget: count === 1 ? Infinity : MAX_MCP_BYTES - reserve }
    const detach = () => closeMcpStream(stream)
    res.once('close', detach)
    res.once('finish', detach)
    res.once('error', detach)
    const headers = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' }
    if (tenant) headers['mcp-session-id'] = tenant
    res.writeHead(200, headers)
    res.write(': open\n\n')
    if (!stream.response) return stream
    stream.ping = setInterval(() => {
      if (mcpClosed(stream.response)) return detach()
      try { stream.response.write(': ping\n\n') } catch { detach() }
    }, 10_000)
    stream.ping.unref?.()
    return stream
  }

  #sseResult(stream, reply, conversation = undefined) {
    const res = stream.response
    if (mcpClosed(res)) return closeMcpStream(stream)
    try {
      this.#writeSseReply(res, stream, reply, conversation)
      if (--stream.remaining === 0) {
        closeMcpStream(stream)
        if (!mcpClosed(res)) res.end()
      }
    } catch {
      closeMcpStream(stream)
      res.destroy?.()
    }
  }

  #writeSseReply(res, stream, reply, conversation) {
    // agy 1.6.0 honors `notifications/tools/list_changed` emitted on a tools/call SSE
    // stream and immediately re-fetches `tools/list`, hot-reloading newly added tools
    // or updated schemas into first-class declarations without rebuilding the session.
    if (conversation) {
      const latestKey = conversation.toolKey || fingerprint(conversation.tools)
      if (
        conversation.mcpToolsSyncedKey &&
        latestKey &&
        conversation.mcpToolsSyncedKey !== latestKey &&
        conversation.mcpToolsNotifiedKey !== latestKey
      ) {
        conversation.mcpToolsNotifiedKey = latestKey
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`)
        diag('mcp.tools.list_changed', { key: conversation.key })
      }
    }
    if (!stream.response || mcpClosed(res)) return
    let frame = `event: message\ndata: ${JSON.stringify(reply)}\n\n`
    const bytes = Buffer.byteLength(frame)
    if (bytes > stream.budget) {
      // Each id has space reserved for one explicit over-budget outcome.
      const error = { code: -32603, message: 'MCP batch response limit exceeded. Do not repeat completed actions.' }
      frame = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: reply.id, error })}\n\n`
    } else {
      stream.budget -= bytes
    }
    res.write(frame)
  }

  async lock(key, signal = undefined) {
    if (this.stopping || signal?.aborted) throw abortError()
    const previous = this.locks.get(key) ?? Promise.resolve()
    let release
    const current = new Promise((resolve) => { release = resolve })
    let released = false
    const unlock = () => {
      if (released) return
      released = true
      release()
    }
    const tail = previous.then(() => current).finally(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key)
    })
    this.locks.set(key, tail)
    try {
      await raceAbort(previous, signal)
      if (this.stopping) throw abortError()
    } catch (err) {
      unlock()
      throw err
    }
    return unlock
  }

  conversationFor(options) {
    const ephemeral = isEphemeralPurpose(options.purpose)
    const baseKey = `${options.sessionId ?? 'none'}:${options.purpose ?? 'main'}`
    let key = baseKey
    if (ephemeral && (!options.sessionId || this.conversations.has(baseKey))) {
      key = `${baseKey}:${randomBytes(3).toString('hex')}`
    }
    let conversation = ephemeral ? undefined : this.conversations.get(key)
    if (conversation) {
      conversation.lastUsed = Date.now()
      conversation.reservations++
      return conversation
    }
    const durableCount = [...this.conversations.values()].filter((c) => !c.ephemeral).length
    const ephemeralCount = this.conversations.size - durableCount
    if (!ephemeral) {
      if (durableCount >= MAX_SOFT_SESSIONS) this.#evictIdle(key)
      const remainingDurable = [...this.conversations.values()].filter((c) => !c.ephemeral).length
      if (remainingDurable >= MAX_HARD_SESSIONS) {
        throw new Error(`too many concurrent Antigravity sessions (${remainingDurable}); wait for one to finish or raise DSH_AGY_MAX_SESSIONS_HARD`)
      }
    } else {
      const maxEphemeral = Math.max(4, MAX_HARD_SESSIONS)
      if (ephemeralCount >= maxEphemeral) {
        throw new Error(`too many concurrent auxiliary Antigravity sessions (${ephemeralCount}); retry shortly`)
      }
    }
    conversation = new Conversation(key, { ephemeral })
    conversation.link = this.link
    conversation.route = this.route
    conversation.onConfigOptions = (configOptions) => {
      this.catalog.ingestConfigOptions(configOptions, { modelId: conversation.model, updateDefaultEffort: false })
    }
    if (!ephemeral) conversation.discardInterruptedSession = id => {
      const persisted = this.persistedKey(key)
      if (this.store.get(persisted)?.sessionId === id) this.store.delete(persisted)
    }
    conversation.reservations++
    this.conversations.set(key, conversation)
    if (!this.sweeper) {
      this.sweeper = setInterval(() => this.#sweep(), SWEEP_MS)
      this.sweeper.unref?.()
    }
    this.tenants.set(conversation.tenant, conversation)
    log(this.ctx, `opened ACP session ${key} (live: ${this.conversations.size})`)
    return conversation
  }

  /**
   * Bind the conversation to an ACP session.
   *
   * Order matters and follows the spec: reuse the live session, else `session/resume`
   * (no history replay — the agent already stores it), else `session/new` and let
   * the caller replay the transcript as a last resort.
   */
  async ensureSession(conversation, tools, { messages = [], history = null, forceNew = false, system = '' } = {}) {
    await this.#prepareRemoteHome()
    const toolKey = fingerprint(tools)
    // The front was replaced since this session was bound: the ACP session still
    // exists agent-side, so drop the stale id and let session/resume re-attach
    // instead of prompting a session the new process has never heard of.
    if (conversation.sessionId !== undefined && conversation.linkEpoch !== conversation.link?.epoch) {
      diag('session.rebind', { key: conversation.key })
      conversation.sessionId = undefined
      conversation.toolKey = ''
      conversation.baseline = []
    }
    if (conversation.sessionId && !conversation.failed) {
      conversation.toolKey = toolKey
      return
    }
    conversation.failed = undefined
    conversation.generation += 1
    conversation.clearQueue()
    conversation.settleStaleCalls('Tool execution was interrupted before a result was produced.')
    conversation.refusals = []
    conversation.lastMessageId = undefined
    // Advertised before session/new or session/resume: agy calls tools/list during the handshake.
    conversation.tools = tools ?? []
    conversation.mcpToolsSyncedKey = ''
    conversation.mcpToolsNotifiedKey = ''
    const attachMcp = !(conversation.ephemeral && (tools ?? []).length === 0)
    if (attachMcp && this.deferBridge && !this.port) await this.#ensureBridge()
    const link = conversation.link
    const generation = conversation.generation
    await link.start()
    const epoch = link.epoch
    const checkFront = (id) => {
      if (this.stopping || conversation.disposed || generation !== conversation.generation ||
          conversation.link !== link || link.epoch !== epoch || link.alive === false) {
        if (id && link.epoch === epoch && link.alive && sessionAvailable(link, id, conversation)) {
          void link.request('session/close', {sessionId: id}, 3_000).catch(() => {})
        }
        throw abortError()
      }
    }
    checkFront()

    const workspace = this.workspace()
    const mcpPort = (NO_TUNNEL || this.isLocal) ? this.port : (this.remotePort || this.port)
    const hasBridgeAgent = (
      conversation.link?.launchKind === 'native-local' ||
      conversation.link?.launchKind === 'ssh' ||
      /--agent\b/.test(ACP_COMMAND)
    )
    const appendSystem = this.#systemPrompt(system, { hasBridgeAgent })
    diag('session.handshake', {
      key: conversation.key,
      promptDelivery: mainPromptViaMeta() ? 'meta' : 'inband',
      appendBytes: Buffer.byteLength(appendSystem),
    })
    const antigravityMeta = {
      forceAllToolsEager: true,
      eagerMcpServers: [MCP_SERVER],
      ...(META_SYSTEM_PROMPT && appendSystem ? { systemPrompt: { append: appendSystem } } : {}),
    }
    const currentSystemHash = hashText(system)
    conversation.hasMcpServer = attachMcp
    const params = {
      cwd: workspace,
      additionalDirectories: [workspace],
      _meta: { antigravity: antigravityMeta },
      mcpServers: attachMcp ? [{
        type: 'http',
        name: 'dsh',
        // Local/NO_TUNNEL agy dials our bound loopback bridge port directly; SSH agy dials the remote forwarded port.
        url: `http://127.0.0.1:${mcpPort}/mcp/${conversation.tenant}`,
        headers: [{ name: 'Authorization', value: `Bearer ${conversation.secret}` }],
      }] : [],
    }

    let saved = RESUME && !forceNew && !conversation.ephemeral ? this.store.get(this.persistedKey(conversation.key)) : undefined
    // A corrupt cache must never resume or close another reader's session.
    if (saved && !sessionAvailable(link, saved.sessionId, conversation)) {
      this.store.delete(this.persistedKey(conversation.key))
      saved = undefined
    }
    // A session recorded against a different tool list cannot be repaired in place:
    // agy reads the MCP declaration set once, when the session is created, and never
    // again. Resuming it replays the same transcript a new session needs, so start
    // clean instead of inheriting a set that no longer matches this harness.
    // agy 1.5.20 hides sessions created by other apps and rejects them on resume
    // with -32002, so a record written by a different agent build is not resumable.
    const upgraded = saved?.sessionId !== undefined && saved.agentVersion !== undefined
      && conversation.link?.agentVersion !== undefined && saved.agentVersion !== conversation.link.agentVersion
    if (upgraded) {
      log(this.ctx, `agent moved ${saved.agentVersion} -> ${conversation.link.agentVersion}; not resuming ${saved.sessionId}`)
      diag('session.migrate', { from: saved.agentVersion, to: conversation.link.agentVersion })
      this.store.delete(this.persistedKey(conversation.key))
    }
    const supportsResumeToolReload = agentAtLeast(conversation.link?.agentVersion, 1, 6, 0)
    const staleTools = !upgraded && !supportsResumeToolReload && saved?.sessionId !== undefined && (saved.toolKey ?? '') !== toolKey
    const staleSystem = !upgraded && saved?.sessionId !== undefined && saved.systemHash !== undefined && saved.systemHash !== currentSystemHash
    if (staleTools || staleSystem) {
      const reason = staleTools ? 'tool-set-changed' : 'system-prompt-changed'
      log(this.ctx, `session ${saved.sessionId} was bound to a different ${staleTools ? 'tool set' : 'system prompt'}; re-handshaking`)
      diag('session.repair', { key: conversation.key, reason })
      if (staleTools) conversation.repairAttempts += 1
      try { await conversation.link.request('session/close', { sessionId: saved.sessionId }, 5_000) } catch { /* already gone */ }
      this.store.delete(this.persistedKey(conversation.key))
    } else if (!upgraded && saved?.sessionId) {
      const stored = isHistory(saved.baseline) ? saved.baseline : []
      // Cold resume has the same history fence as a live turn. An appended
      // checkpoint or foreign answer must not disappear in the delta path.
      const resumable = stored.length === 0 || (
        samePrefix(stored, messages, history) &&
        !hasHistoryCompaction(stored, messages, history) &&
        !hasForeignTurn(messages, stored.length, this.route.provider)
      )
      if (!resumable) {
        log(this.ctx, `history diverged from ${saved.sessionId}; starting a fresh session`)
        try { await conversation.link.request('session/close', { sessionId: saved.sessionId }, 5_000) } catch { /* best effort */ }
        this.store.delete(this.persistedKey(conversation.key))
      } else {
      try {
        link.resuming?.set(saved.sessionId, conversation)
        const resumed = await link.request('session/resume', { sessionId: saved.sessionId, ...params }, SESSION_RESUME_TIMEOUT_MS)
        checkFront(saved.sessionId)
        if (resumed?.sessionId != null && resumed.sessionId !== saved.sessionId) throw new Error('Unexpected ACP session ID')
        this.catalog.ingestAcpSession(resumed, { agentVersion: conversation.link?.agentVersion, isResume: true })
        const resumedOpts = Array.isArray(resumed?.configOptions) ? parseAcpConfigOptions(resumed.configOptions) : null
        conversation.failed = undefined
        link.register(saved.sessionId, conversation)
        conversation.sessionId = saved.sessionId
        conversation.linkEpoch = conversation.link.epoch
        conversation.baseline = stored
        conversation.toolKey = toolKey
        conversation.advertisedInventoryKey = undefined
        conversation.declared = undefined
        // If this resumed session already received the same system prompt via _meta, do not re-send it in-band.
        conversation.system = (META_SYSTEM_PROMPT && system && saved.systemHash === currentSystemHash) ? system : undefined
        conversation.lastSnapshots = new Map(
          Object.entries(saved.snapshotHashes && typeof saved.snapshotHashes === 'object' ? saved.snapshotHashes : {}),
        )
        conversation.model = resumedOpts?.currentModel || undefined
        conversation.effort = resumedOpts?.currentEffort || undefined
        conversation.pendingReportedWindow = undefined
        conversation.initialServerModel = resumedOpts?.currentModel || undefined
        conversation.needsRepair = false
        conversation.repairReason = undefined
        // A different ACP session starts its own tool-call ids, so the dedupe
        // cache from the previous one must not answer for it.
        conversation.recent.clear()
        log(this.ctx, `resumed session ${saved.sessionId} for ${conversation.key} (no replay)`)
        this.events.note('session.resumed')
        diag('session.resume', { key: conversation.key })
        return
      } catch (error) {
        log(this.ctx, `resume failed for ${conversation.key}: ${error instanceof Error ? error.message : error}`)
      } finally {
        if (link.resuming?.get(saved.sessionId) === conversation) link.resuming.delete(saved.sessionId)
      }
      this.store.delete(this.persistedKey(conversation.key))
      }
    }

    conversation.baseline = []
    conversation.toolKey = toolKey
    conversation.mcpToolsSyncedKey = ''
    conversation.mcpToolsNotifiedKey = ''
    checkFront()
    const created = await link.request('session/new', params, SESSION_NEW_TIMEOUT_MS)
    checkFront(created?.sessionId)
    if (!sessionAvailable(link, created?.sessionId, conversation)) throw new Error('Invalid or duplicate ACP session ID')
    this.catalog.ingestAcpSession(created, { agentVersion: conversation.link?.agentVersion, isResume: false })
    const createdOpts = Array.isArray(created?.configOptions) ? parseAcpConfigOptions(created.configOptions) : null
    conversation.failed = undefined
    conversation.messageFence = new MessageFence()
    conversation.interruptedSession = undefined
    link.register(created.sessionId, conversation)
    conversation.sessionId = created.sessionId
    conversation.linkEpoch = conversation.link.epoch
    conversation.advertisedInventoryKey = undefined
    conversation.declared = undefined
    conversation.lastSnapshots = new Map()
    // Record system prompt already delivered via `_meta.antigravity.systemPrompt.append` so Turn 1 does not send it twice.
    conversation.system = (META_SYSTEM_PROMPT && system && system.length > 0) ? system : undefined
    conversation.model = createdOpts?.currentModel || undefined
    conversation.effort = createdOpts?.currentEffort || undefined
    conversation.pendingReportedWindow = undefined
    conversation.initialServerModel = createdOpts?.currentModel || undefined
    conversation.needsRepair = false
    conversation.repairReason = undefined
    // Same reason as the resume path: tool-call ids belong to the session that
    // issued them, and a rebuilt session reuses them from the start.
    conversation.recent.clear()
    if (!conversation.ephemeral) {
      this.store.set(this.persistedKey(conversation.key), {
        sessionId: created.sessionId,
        toolKey,
        baseline: [],
        agentVersion: conversation.link?.agentVersion ?? '',
        systemHash: hashText(conversation.system ?? ''),
        snapshotHashes: {},
      })
    }
    log(this.ctx, `session ${created.sessionId} for ${conversation.key}`)
    this.events.note('session.new')
    diag('session.new', { key: conversation.key })
  }

  /**
   * Describe tool-set changes in-band. The agent's declared tools are frozen at
   * session creation, so this is how it learns that the harness now offers more or
   * fewer tools without paying for a fresh session and a full replay.
   */
  toolDelta(conversation, tools) {
    const list = tools ?? []
    const current = conversation.toolNames
    const declared = conversation.declared ?? new Set()
    if (declared.size === 0) { conversation.declared = current; return '' }
    const added = [...current].filter((name) => !declared.has(name))
    const removed = [...declared].filter((name) => !current.has(name))
    conversation.declared = current
    if (added.length === 0 && removed.length === 0) return ''
    const lines = ['<harness_tool_update>']
    if (added.length > 0) {
      const byName = new Map(list.map((tool) => [tool.name, tool]))
      lines.push(`Newly available harness tools (invoke via ${CALL_TOOL} with { name, arguments }):`)
      for (const name of added) {
        const spec = byName.get(name)
        const summary = spec ? formatToolSummary(spec) : exposedName(name)
        lines.push(`- ${summary}`)
      }
    }
    if (removed.length > 0) lines.push(`No longer available: ${removed.join(', ')}`)
    lines.push('</harness_tool_update>')
    diag('tools.delta', { added: added.length, removed: removed.length })
    return lines.join('\n') + '\n\n'
  }

  /** Every session runs in the isolated, empty workspace. */
  workspace() {
    if (CWD) return CWD
    if (this.isLocal) {
      const base = this.link?.agyHome || defaultAgyHome(this.route)
      const dir = join(base, 'workspace')
      try { mkdirSync(dir, { recursive: true }) } catch { /* best effort */ }
      return existsSync(dir) ? dir : (existsSync(base) ? base : homedir())
    }
    return `${this.home}/workspace`
  }

  /**
   * `_meta` carries the per-session system prompt DSH supplied. When `--agent dsh-bridge`
   * is active, its `.md` body already supplies the static harness rules, so an empty
   * `system` returns `""` instead of duplicating `SYSTEM_PREAMBLE`.
   */
  #systemPrompt(system = '', { hasBridgeAgent = false } = {}) {
    if (system && system.length > 0) return system
    return hasBridgeAgent ? '' : SYSTEM_PREAMBLE
  }

  async configure(conversation, modelId, effort, signal = undefined) {
    const requestedId = String(modelId || this.route.modelId || this.catalog.defaultModelId() || '').trim()
    let entry = this.catalog.get(requestedId)
    // Startup discovery is asynchronous. A first turn arriving before it settles used to
    // send the bare DSH id (e.g. gemini-4-neon) to agy, which only accepts its upstream
    // config-option value and answered `Unknown model ID`. Join the in-flight probe (or
    // start one) before configuring the real session.
    if (!entry.known && !this.catalog.staticModels && (!isMockAcpCommand() || MOCK_CATALOG_PROBE)) {
      await raceAbort(this.refreshModels({ reason: 'configure-cold' }), signal).catch((err) => { if (signal?.aborted) throw err })
      entry = this.catalog.get(requestedId)
    }
    let targetModel = entry.id
    if (!targetModel) return
    let liveParsed = null
    if (conversation.model === targetModel) {
      if (conversation.pendingReportedWindow !== undefined) {
        const pendingSize = conversation.pendingReportedWindow
        if (!this.route.reportedContextWindows) this.route.reportedContextWindows = {}
        if (this.route.reportedContextWindows[targetModel] === undefined) {
          this.route.reportedContextWindows[targetModel] = pendingSize
          this.route.reportedContextWindow = pendingSize
          diag('context.size', { model: targetModel, used: conversation.lastUsageUsed ?? 0, size: pendingSize })
        }
        conversation.pendingReportedWindow = undefined
      }
    } else {
      let res
      try {
        res = await raceAbort(conversation.link.request('session/set_config_option', {
          sessionId: conversation.sessionId,
          configId: 'model',
          value: targetModel,
        }, CONFIG_TIMEOUT_MS), signal)
      } catch (modelErr) {
        if (signal?.aborted) throw modelErr
        const msg = modelErr instanceof Error ? modelErr.message : String(modelErr)
        if (/unknown model|invalid model|model not found/i.test(msg) && !this.catalog.staticModels && (!isMockAcpCommand() || MOCK_CATALOG_PROBE)) {
          await raceAbort(this.refreshModels({ force: true, reason: 'unknown-model' }), signal).catch((err) => { if (signal?.aborted) throw err })
          const retriedEntry = this.catalog.get(requestedId)
          if (retriedEntry.id && retriedEntry.id !== targetModel) {
            targetModel = retriedEntry.id
            res = await raceAbort(conversation.link.request('session/set_config_option', {
              sessionId: conversation.sessionId,
              configId: 'model',
              value: targetModel,
            }, CONFIG_TIMEOUT_MS), signal)
          } else {
            throw modelErr
          }
        } else {
          throw modelErr
        }
      }
      const matchedInitial = !conversation.initialServerModel || conversation.initialServerModel === targetModel
      conversation.model = targetModel
      if (matchedInitial && conversation.pendingReportedWindow !== undefined) {
        const pendingSize = conversation.pendingReportedWindow
        if (!this.route.reportedContextWindows) this.route.reportedContextWindows = {}
        if (this.route.reportedContextWindows[targetModel] === undefined) {
          this.route.reportedContextWindows[targetModel] = pendingSize
          this.route.reportedContextWindow = pendingSize
          diag('context.size', { model: targetModel, used: conversation.lastUsageUsed ?? 0, size: pendingSize })
        }
      }
      conversation.pendingReportedWindow = undefined
      conversation.initialServerModel = undefined
      if (Array.isArray(res?.configOptions)) {
        this.catalog.ingestConfigOptions(res.configOptions, { modelId: targetModel, updateDefaultEffort: true })
        liveParsed = parseAcpConfigOptions(res.configOptions)
        // Switching model resets agy's active thought_level to that model's default.
        conversation.effort = liveParsed.currentEffort
      } else {
        conversation.effort = undefined
      }
    }
    const refreshed = this.catalog.get(targetModel)
    let supported
    if (liveParsed?.hasConfigOptions) {
      supported = liveParsed.hasThoughtLevel ? liveParsed.efforts : (liveParsed.hasModelOption ? [] : refreshed.efforts)
    } else {
      supported = Array.isArray(refreshed.efforts) ? refreshed.efforts : undefined
    }
    if (Array.isArray(supported) && supported.length === 0) {
      conversation.effort = undefined
      return
    }
    let order
    if (Array.isArray(supported)) {
      let level
      if (effort && supported.includes(effort)) {
        level = effort
      } else if (effort === 'max' || effort === 'xhigh') {
        level = supported[supported.length - 1]
      } else {
        level = refreshed.defaultEffort && supported.includes(refreshed.defaultEffort)
          ? refreshed.defaultEffort
          : (supported.includes('medium') ? 'medium' : supported[0])
      }
      if (conversation.effort === level) return
      // Step down the model's own dynamically discovered effort list instead of failing the turn.
      const ladder = [...supported].reverse()
      order = [level, ...ladder.filter((x) => x !== level)]
    } else {
      // Efforts not yet known (e.g. minimal mock ACP before discovery): forward requested effort directly.
      if (!effort || conversation.effort === effort) return
      order = [effort]
    }
    let applied = false
    for (const candidate of order) {
      if (signal?.aborted) throw abortError()
      try {
        const tlRes = await raceAbort(conversation.link.request('session/set_config_option', {
          sessionId: conversation.sessionId,
          configId: 'thought_level',
          value: candidate,
        }, CONFIG_TIMEOUT_MS), signal)
        if (Array.isArray(tlRes?.configOptions)) {
          this.catalog.ingestConfigOptions(tlRes.configOptions, { modelId: targetModel, updateDefaultEffort: false })
        }
        conversation.effort = candidate
        applied = true
        break
      } catch (err) {
        if (signal?.aborted) throw err
        const text = err instanceof Error ? err.message : String(err)
        if (FRONT_STALE.test(text) || SESSION_LOST.test(text) || err?.rpcCode === -32002 || /timed out|not running|write failed|exited|closed|aborted/i.test(text)) {
          throw err
        }
        /* model has no such level */
      }
    }
    if (!applied) conversation.effort = undefined
  }

  #stallTimeoutMs({ isCompaction = false, isContinuation = false, reasoningEffort = '' } = {}) {
    const envRaw = process.env.DSH_AGY_STALL_TIMEOUT_MS
    if (envRaw !== undefined && envRaw !== '') {
      const n = Number(envRaw)
      if (Number.isFinite(n)) return n <= 0 ? 0 : Math.max(250, Math.round(n))
    }
    const cfg = this.doctor?.getConfig?.() ?? doctorConfig()
    const sec = Number(cfg?.stallTimeoutSec ?? DEFAULT_STALL_TIMEOUT_SEC)
    if (!Number.isFinite(sec) || sec <= 0) return 0
    const baseMs = Math.round(sec * 1000)
    const effortKey = String(reasoningEffort || '').trim().toLowerCase()
    const isHighThinking = effortKey === 'high' || effortKey === 'xhigh' || effortKey === 'max'
    if (isCompaction || isContinuation || isHighThinking) {
      return Math.min(IDLE_TIMEOUT_MS, Math.max(90_000, baseMs * 2))
    }
    return baseMs
  }

  async *stream(options) {
    const trace = this.events.turn(options)
    let conversation
    let release
    let priorDiagnosis = null
    let nextBlockIndex = 0
    try {
      if (options.signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: formatChatFailure(new Error('aborted')) } }
        return
      }
      if (this.ready) {
        try {
          await raceAbort(this.ready, options.signal)
        } catch (bootErr) {
          const bootMsg = bootErr instanceof Error ? bootErr.message : String(bootErr)
          if (options.signal?.aborted || bootMsg === 'aborted') {
            yield { type: 'finish', reason: { kind: 'aborted', failure: formatChatFailure(new Error('aborted')) } }
            return
          }
          const canDiagnoseBoot = Boolean(this.doctor && (typeof this.doctor.willHandleTurnFailure !== 'function' || this.doctor.willHandleTurnFailure(bootErr, this)))
          if (canDiagnoseBoot) {
            const diagIdx = nextBlockIndex++
            const startLine = '🔧 通道初始化异常，正在自动运行一次诊断与修复…\n'
            yield { type: 'block-start', index: diagIdx, blockType: 'reasoning' }
            yield { type: 'reasoning-delta', index: diagIdx, text: startLine }
            let bootDiag = null
            try {
              bootDiag = await raceAbort(this.doctor.onTurnFailure(bootErr, this, { signal: options.signal }), options.signal)
            } catch (diagError) {
              log(this.ctx, `doctor failure ignored: ${diagError instanceof Error ? diagError.message : diagError}`)
            }
            priorDiagnosis = bootDiag
            const willRetryBoot = !options.signal?.aborted && Boolean(bootDiag?.retryRecommended)
            const endLine = options.signal?.aborted
              ? '⏹️ 已取消自动诊断与重试。\n'
              : willRetryBoot
                ? `✅ 自动修复完成（${bootDiag.summary || '通道已恢复'}），正在重新建立通道…\n`
                : `⚠️ 自动诊断完成：${bootDiag?.summary || '未能自动恢复，请查看下方错误说明'}\n`
            yield { type: 'reasoning-delta', index: diagIdx, text: endLine }
            yield { type: 'block-end', index: diagIdx, block: { type: 'reasoning', text: startLine + endLine } }
            if (options.signal?.aborted) {
              yield { type: 'finish', reason: { kind: 'aborted', failure: formatChatFailure(new Error('aborted')) } }
              return
            }
            if (willRetryBoot) {
              trace.step('acp.bootRetry')
              this.ready = this.#bootstrap()
              await raceAbort(this.ready, options.signal)
            } else {
              throw bootErr
            }
          } else {
            throw bootErr
          }
        }
      }
      conversation = this.conversationFor(options)
      release = await this.lock(conversation.key, options.signal)
      conversation.lastUsed = Date.now()
      conversation.streaming = true
      trace.step('session.acquired', { reused: conversation.sessionId !== undefined, pending: conversation.openCalls.size })
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let emittedRealOutput = false
        let openBlock = null
        const baselineBeforeAttempt = conversation.baseline
        const snapshotsBeforeAttempt = new Map(conversation.lastSnapshots)
        const storedBeforeAttempt = this.store.get(this.persistedKey(conversation.key))
        const rollback = () => {
          const key = this.persistedKey(conversation.key)
          if (storedBeforeAttempt && storedBeforeAttempt.sessionId === conversation.interruptedSession) {
            this.store.delete(key)
            return
          }
          conversation.baseline = baselineBeforeAttempt
          conversation.lastSnapshots = snapshotsBeforeAttempt
          if (storedBeforeAttempt) this.store.set(key, storedBeforeAttempt)
          else this.store.delete(key)
        }
        try {
          for await (const chunk of this.#streamLocked(conversation, options, { startBlockIndex: nextBlockIndex, forceNewSession: attempt > 0, trace })) {
            if (this.stopping || options.signal?.aborted) throw abortError()
            if (chunk.type === 'finish') trace.finish(chunk.reason.kind, chunk.reason.failure?.code)
            if (chunk.type === 'block-start') {
              if (!emittedRealOutput) trace.step('turn.firstOutput', { attempt: attempt + 1 })
              emittedRealOutput = true
              openBlock = { index: chunk.index, blockType: chunk.blockType, text: '' }
              nextBlockIndex = Math.max(nextBlockIndex, chunk.index + 1)
            } else if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
              emittedRealOutput = true
              if (openBlock && openBlock.index === chunk.index) openBlock.text += chunk.text ?? ''
            } else if (chunk.type === 'tool-call-delta') {
              emittedRealOutput = true
            } else if (chunk.type === 'block-end') {
              emittedRealOutput = true
              if (openBlock && openBlock.index === chunk.index) openBlock = null
              nextBlockIndex = Math.max(nextBlockIndex, chunk.index + 1)
            }
            yield chunk
          }
          return
        } catch (error) {
          if (openBlock) {
            const kind = openBlock.blockType === 'text' ? 'text' : 'reasoning'
            yield { type: 'block-end', index: openBlock.index, block: { type: kind, text: openBlock.text } }
            openBlock = null
          }
          const message = error instanceof Error ? error.message : String(error)
          if (options.signal?.aborted || message === 'aborted') {
            conversation.cancelTurn()
            if (!emittedRealOutput) rollback()
            yield { type: 'finish', reason: { kind: 'aborted', failure: formatChatFailure(new Error('aborted')) } }
            return
          }
          conversation.lastUsed = Date.now()
          // Never leave a failed turn's unsent/unanswered message recorded as the persisted baseline,
          // otherwise either an automatic retry or the user's manual retry would see an empty delta.
          if (!emittedRealOutput) rollback()
          // Run auto-diagnosis & repair ONCE after an actual stall or turn error occurs.
          // Skip doctor when FRONT_STALE already restarted the front (avoid double restart)
          // or when a low-priority background auxiliary call (e.g. session-title) fails.
          let diagnosis = priorDiagnosis
          const skipDoctorForBackground = conversation.ephemeral && options.purpose !== 'compaction'
          if (attempt === 0 && this.doctor && !error?.frontRestarted && !skipDoctorForBackground) {
            const willHandle = typeof this.doctor.willHandleTurnFailure === 'function'
              ? this.doctor.willHandleTurnFailure(error, this)
              : true
            if (willHandle) {
              const diagIdx = nextBlockIndex++
              const isStall = Boolean(error?.stall || /no activity for|first-response stall/i.test(message))
              const silentSecs = Number(error?.silentSeconds) || Number(/no activity for\s*(\d+)s/i.exec(message)?.[1] || 0)
              const startLine = isStall && silentSecs > 0
                ? `⏳ 超过 ${silentSecs} 秒未收到模型响应，正在自动运行一次诊断与修复…\n`
                : (emittedRealOutput
                  ? '🔧 生成中途出现异常，正在自动运行一次诊断与修复…\n'
                  : '🔧 请求出现异常，正在自动运行一次诊断与修复…\n')
              yield { type: 'block-start', index: diagIdx, blockType: 'reasoning' }
              yield { type: 'reasoning-delta', index: diagIdx, text: startLine }
              try {
                diagnosis = await raceAbort(this.doctor.onTurnFailure(error, this, { signal: options.signal }), options.signal)
              } catch (diagError) {
                log(this.ctx, `doctor failure ignored: ${diagError instanceof Error ? diagError.message : diagError}`)
              }
              priorDiagnosis = diagnosis
              const willRetry = !options.signal?.aborted && !emittedRealOutput && Boolean(diagnosis?.retryRecommended)
              const endLine = options.signal?.aborted
                ? '⏹️ 已取消本次自动诊断与重试。\n'
                : willRetry
                  ? `✅ 自动修复完成（${diagnosis.summary || '链路已恢复'}），正在自动重试本次请求…\n`
                  : diagnosis?.repaired
                    ? `✅ 自动修复完成（${diagnosis.summary || '链路已恢复'}），请重新发送消息继续。\n`
                    : diagnosis
                      ? `⚠️ 自动诊断完成：${diagnosis.summary || '未能自动恢复，请查看下方错误说明'}\n`
                      : '⚠️ 未检测到可自动修复项，请查看下方错误说明。\n'
              yield { type: 'reasoning-delta', index: diagIdx, text: endLine }
              yield { type: 'block-end', index: diagIdx, block: { type: 'reasoning', text: startLine + endLine } }
              if (options.signal?.aborted) {
                conversation.cancelTurn()
                yield { type: 'finish', reason: { kind: 'aborted', failure: formatChatFailure(new Error('aborted')) } }
                return
              }
            }
          }
          // If no real model output has been streamed yet and doctor repaired the broken node/process, transparently retry once.
          if (attempt === 0 && !emittedRealOutput && diagnosis?.retryRecommended) {
            log(this.ctx, `${this.route.provider}: auto-repaired (${diagnosis.rootCause}); retrying turn transparently`)
            trace.step('turn.retry', { attempt: attempt + 1 })
            diag('doctor.transparent-retry', { rootCause: diagnosis.rootCause })
            conversation.stopWatchdog()
            conversation.failed = undefined
            await this.#closeSession(conversation)
            this.store.delete(this.persistedKey(conversation.key))
            conversation.sessionId = undefined
            conversation.baseline = []
            continue
          }
          const failure = mapFailure(error, {
            diagnosis,
            retriedAfterRepair: attempt > 0 && Boolean(priorDiagnosis),
            isLocal: this.isLocal,
            model: options.model || this.route.modelId || '',
          })
          trace.finish('error', failure.code)
          diag('turn.failed', { code: failure.code, doctorCause: diagnosis?.rootCause })
          yield { type: 'finish', reason: { kind: 'error', failure } }
          return
        }
      }
    } catch (outerError) {
      const raw = outerError instanceof Error ? outerError.message : String(outerError)
      if (options.signal?.aborted || raw === 'aborted') {
        yield { type: 'finish', reason: { kind: 'aborted', failure: formatChatFailure(new Error('aborted')) } }
        return
      }
      const failure = mapFailure(outerError, {
        diagnosis: priorDiagnosis,
        retriedAfterRepair: Boolean(priorDiagnosis?.retryRecommended),
        isLocal: this.isLocal,
        model: options.model || this.route.modelId || '',
      })
      trace.finish('error', failure.code)
      diag('turn.failed', { code: failure.code, stage: 'setup' })
      yield { type: 'finish', reason: { kind: 'error', failure } }
      return
    } finally {
      trace.finish(options.signal?.aborted ? 'aborted' : 'closed')
      if (conversation) {
        if (release) conversation.streaming = false
        conversation.reservations--
        conversation.lastUsed = Date.now()
        if (conversation.ephemeral) {
          this.conversations.delete(conversation.key)
          this.tenants.delete(conversation.tenant)
          this.store.delete(this.persistedKey(conversation.key))
          await conversation.close().catch(() => {})
        }
      }
      if (release) release()
    }
  }

  async *#streamLocked(conversation, options, { startBlockIndex = 0, forceNewSession = false, trace } = {}) {
    const isAuxiliary = Boolean(options.purpose && options.purpose !== 'main')
    const isCompaction = options.purpose === 'compaction'
    const tools = isCompaction ? [] : (options.tools ?? [])
    const messages = options.messages ?? []
    const liveAtEntry = conversation.sessionId !== undefined
    let history = native ? captureHistory(messages, conversation.baseline) : null
    const historyCompacted = liveAtEntry && hasHistoryCompaction(conversation.baseline, messages, history)
    const resultStatus = {}
    const rawContinued = continuationResults(messages, conversation, history, resultStatus)
    if (resultStatus.invalid) {
      // Never pass duplicate/partial tool results into the fresh-prompt path:
      // a replay could cause already completed actions to be executed again.
      conversation.cancelTurn()
      yield { type: 'finish', reason: { kind: 'error', failure: {
        code: 'INVALID_REQUEST',
        message: '本轮工具结果有重复或缺失，已停止续写。请先核对工具执行记录，避免重复执行已完成的操作。',
      } } }
      return
    }
    const continued = historyCompacted ? undefined : rawContinued
    if (rawContinued) trace.step('tool.results', { count: rawContinued.length })
    if (historyCompacted) trace.step('session.compacted')
    const stallTimeoutMs = this.#stallTimeoutMs({
      isCompaction,
      isContinuation: Boolean(continued),
      reasoningEffort: options.reasoningEffort,
    })
    conversation.stallTimeoutMs = stallTimeoutMs
    if (historyCompacted && rawContinued) {
      log(this.ctx, `${conversation.key}: DSH compacted history mid-turn; rebuilding lightweight ACP session instead of continuing bloated session`)
      diag('session.compacted_rebuild', { key: conversation.key, droppedOpenCalls: conversation.openCalls.size })
    }
    // A new user turn re-probes the tunnel; a tool-result continuation only needs
    // the ssh process to be alive. A 70-step turn must not pay 70 probes.
    await raceAbort(this.ensureReachable({ verify: !continued }), options.signal)
    if (!continued) {
      // Fence the turn first: cancel anything still in flight and make every
      // buffered event from the previous turn unreachable.
      await conversation.beginTurn(options.signal)
      conversation.index = startBlockIndex
      const live = conversation.sessionId !== undefined
      // A changed tool set no longer costs a session rebuild: the declaration list
      // stays frozen (so the agent's implicit prompt cache survives) and the delta
      // is delivered in-band, with `dsh_call_tool` as the escape hatch.
      const prefixOk = live && samePrefix(conversation.baseline, messages, history)
      // Another model spoke while this ACP session was deselected, so the agent
      // never saw those turns. Pasting a recap into the live session leaves two
      // competing histories; Codex and OpenCode both restart the provider session
      // and resend the full input instead.
      const foreignFresh = prefixOk && hasForeignTurn(messages, conversation.baseline.length, this.route.provider)
      let forceNew = Boolean(forceNewSession)
      if (live && (!prefixOk || foreignFresh || historyCompacted)) {
        await this.#closeSession(conversation)
        conversation.sessionId = undefined
        conversation.toolKey = ''
        conversation.baseline = []
        conversation.resetPromptUsage()
        conversation.lastUsedTokens = undefined
        conversation.lastContextSize = undefined
        conversation.advertisedInventoryKey = ''
        conversation.system = ''
        conversation.lastSnapshots.clear()
        conversation.recent.clear()
        forceNew = true
        this.store.delete(this.persistedKey(conversation.key))
      }
      // A tool result said the name was unknown, so this session's frozen list is
      // wrong and every later turn would inherit it. Rebuild once, with the tunnel
      // already verified above, and let the transcript replay teach the new
      // session what the old one knew. The budget keeps a genuinely broken route
      // from rebuilding on every turn.
      if (conversation.needsRepair) {
        const reason = conversation.repairReason ?? 'unknown tool'
        conversation.needsRepair = false
        conversation.repairReason = undefined
        if (live && conversation.repairAttempts < SESSION_REPAIRS) {
          conversation.repairAttempts += 1
          await this.#closeSession(conversation)
          conversation.sessionId = undefined
          conversation.toolKey = ''
          conversation.baseline = []
          forceNew = true
          this.store.delete(this.persistedKey(conversation.key))
          log(this.ctx, `re-handshaking ${conversation.key} after ${reason} (repair ${conversation.repairAttempts}/${SESSION_REPAIRS})`)
          diag('session.repair', { key: conversation.key, reason })
        } else if (live) {
          log(this.ctx, `not re-handshaking ${conversation.key}: ${SESSION_REPAIRS} repairs already spent`)
        }
      }
      // Normal mode sends only a one-shot caller's `options.system` through `_meta`.
      // The opt-in legacy experiment below also sends DSH Agent Loop's main prompt
      // (leading role:system messages) there instead of in-band.
      const optionsSystem = String(options.system ?? '').trim()
      const sessionSystemForMeta = mainPromptViaMeta()
        ? [optionsSystem, extractSessionSystemPrompt('', messages).system].filter(Boolean).join('\n\n')
        : optionsSystem
      try {
        await raceAbort(this.ensureSession(conversation, tools, { messages, history, forceNew, system: sessionSystemForMeta }), options.signal)
        await this.configure(conversation, options.model, options.reasoningEffort, options.signal)
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        // A front that cannot fork workers is dead weight; DSH retries the turn, so
        // replace the front here and let the retry handshake against the new binary.
        if (FRONT_STALE.test(text)) {
          try {
            await this.#restartFront(text)
            if (error && typeof error === 'object') error.frontRestarted = true
          } catch (restartError) {
            log(this.ctx, `${this.route.provider}: front restart failed: ${restartError instanceof Error ? restartError.message : restartError}`)
          }
        }
        throw error
      }
    } else if (!conversation.sessionId) {
      throw new Error('tool results arrived without an Antigravity session')
    } else {
      // Same prompt, new assistant message: keep the epoch, restart the block index.
      conversation.index = startBlockIndex
      // The agent is still working this prompt; keep a supervisor on it across the
      // tool hop, otherwise a dead front goes unnoticed until something else looks.
      conversation.lastUpdateAt = Date.now()
      conversation.receivedActivity = false
      conversation.startWatchdog(conversation.epoch, { stallTimeoutMs })
    }
    conversation.resetBlocks()
    conversation.builtinCalls = []
    conversation.refusals = []

    let emitted = false
    let retried = false
    let collisionRetried = false

    /** Ask the same ACP session for one more turn on the current step. */
    const promptAgain = (prompt) => {
      conversation.resetPromptUsage()
      const generation = conversation.generation
      const epoch = conversation.epoch
      const pending = conversation.requestPrompt(prompt, stallTimeoutMs)
      pending.then((result) => {
        if (conversation.epoch !== epoch || conversation.generation !== generation) return
        conversation.finishPrompt(result, generation)
      }, (error) => {
        if (conversation.epoch !== epoch || conversation.generation !== generation) return
        const text = error instanceof Error ? error.message : String(error)
        if (error?.rpcCode === -32002 || SESSION_LOST.test(text)) this.#forgetSession(conversation, text)
        conversation.stopWatchdog()
        conversation.push({ kind: 'error', error, epoch })
        conversation.activeTurn = undefined
        conversation.retireTurnMessages()
      })
    }

    const dispatchPrompt = (prompt, pendingSnapshots = null) => {
      conversation.resetPromptUsage()
      if (pendingSnapshots && pendingSnapshots.size > 0) {
        for (const [cat, digest] of pendingSnapshots) conversation.lastSnapshots.set(cat, digest)
      }
      conversation.baseline = history?.snapshot() ?? snapshotOf(messages)
      if (!conversation.ephemeral) {
        this.store.set(this.persistedKey(conversation.key), {
          sessionId: conversation.sessionId,
          toolKey: conversation.toolKey,
          baseline: conversation.baseline,
          agentVersion: conversation.link?.agentVersion ?? '',
          systemHash: hashText(conversation.system ?? ''),
          snapshotHashes: Object.fromEntries(conversation.lastSnapshots),
        })
      }
      const generation = conversation.generation
      const epoch = conversation.epoch
      const pending = conversation.requestPrompt(prompt, stallTimeoutMs)
      pending.then((result) => {
        if (conversation.epoch !== epoch || conversation.generation !== generation) return
        conversation.finishPrompt(result, generation)
      }, (error) => {
        if (conversation.epoch !== epoch || conversation.generation !== generation) return
        // The previous cancel may not have unwound agent-side yet: retry the same
        // prompt once rather than surfacing a hard, confusing error.
        const text = error instanceof Error ? error.message : String(error)
        if (!collisionRetried && /foreground turn is already active|Concurrent receive_steps/i.test(text)) {
          collisionRetried = true
          diag('turn.collision-retry')
          conversation.stopWatchdog()
          conversation.activeTurn = undefined
          conversation.retireTurnMessages()
          clearTimeout(conversation.collisionTimer)
          conversation.collisionTimer = setTimeout(() => {
            conversation.collisionTimer = undefined
            if (conversation.epoch !== epoch || conversation.generation !== generation || options.signal?.aborted) return
            try { promptAgain(prompt) } catch { /* turn moved on */ }
          }, 500)
          conversation.collisionTimer.unref?.()
          return
        }
        if (error?.rpcCode === -32002 || SESSION_LOST.test(text)) this.#forgetSession(conversation, text)
        conversation.stopWatchdog()
        conversation.push({ kind: 'error', error, epoch })
        conversation.activeTurn = undefined
        conversation.retireTurnMessages()
      })
    }

    const attachments = this.#getAttachments()
    const hasContinuedImages = Boolean(
      continued &&
      attachments?.readImage &&
      continued.some((message) => (message.content ?? []).some((block) => block?.type === 'image' && !block.offloaded)),
    )
    if (continued && hasContinuedImages) {
      // agy always offloads MCP ImageContent to disk (`[Resource offloaded to .../media_0.jpg]`),
      // so deliver tool-returned images inline through `session/prompt` on the same live ACP
      // session so Gemini actually sees the pixels.
      const callNames = new Map()
      for (const [id, call] of conversation.openCalls) callNames.set(id, call.name)
      const imageBlocks = []
      const textParts = []
      for (const message of continued) {
        const id = toolCallIdOf(message)
        const name = callNames.get(id) ?? 'tool'
        const parts = await blocksFromContent(message.content, attachments, { isLocal: this.isLocal })
        const texts = parts.filter((b) => b.type === 'text').map((b) => sanitizeToolText(b.text)).join('\n')
        const imgs = parts.filter((b) => b.type === 'image')
        textParts.push(`[Tool result: ${name} (${id})]\n${texts || '(no text)'}`)
        imageBlocks.push(...imgs)
      }
      if (imageBlocks.length > 0) {
        await conversation.beginTurn(options.signal)
        conversation.index = Math.max(conversation.index, startBlockIndex)
        const prompt = [
          {
            type: 'text',
            text: [
              'The preceding tool call(s) succeeded. Because MCP tool responses offload images to files, the actual image pixel data is attached inline below so you can inspect it directly.',
              'Ignore any cancellation notice on the preceding tool call step and continue the task using the attached image(s).',
              '',
              ...textParts,
            ].join('\n'),
          },
          ...imageBlocks,
        ]
        dispatchPrompt(prompt)
      } else {
        conversation.deliverResults(await Promise.all(continued.map((message) => mcpContentOf(message, attachments))))
      }
    } else if (continued) {
      conversation.deliverResults(await Promise.all(continued.map((message) => mcpContentOf(message, attachments))))
    } else {
      const optionsSystem = String(options.system ?? '').trim()
      const reusable = samePrefix(conversation.baseline, messages, history) && conversation.baseline.length > 0
      const livePolicy = currentToolsPolicy()
      const pendingSnapshots = new Map()
      let prompt
      if (reusable) {
        const fresh = messages.slice(conversation.baseline.length)
        const plan = history?.delta(conversation.baseline.length, livePolicy.dedupeContext, conversation.lastSnapshots)
        const { systems, requests, contexts, snapshots, dropped } = plan
          ? { ...plan, requests: plan.requests.map(i => fresh[i]), contexts: plan.contexts.map(i => fresh[i]) }
          : planDelta(fresh, livePolicy.dedupeContext, conversation.lastSnapshots)
        for (const [k, v] of snapshots) pendingSnapshots.set(k, v)
        if (dropped > 0) diag('context.dedupe', { key: conversation.key, dropped })
        const blocks = systems.map(text => ({ type: 'text', text }))
        if (requests.length > 0) {
          // Context first, request last: a prompt that ENDED with the skill catalogue
          // or the turn timestamp was answered as "已收到技能目录与运行环境更新…".
          for (const message of [...contexts, ...requests]) blocks.push(...await blocksFromContent(message.content, attachments, { isLocal: this.isLocal }))
        } else {
          // No request in this turn (queued steering, a bare envelope): forward the
          // context and say what to do, instead of asking the agent to answer it.
          for (const message of contexts) blocks.push(...await blocksFromContent(message.content, attachments, { isLocal: this.isLocal }))
          blocks.push({ type: 'text', text: EMPTY_INPUT_CONTINUATION })
        }
        prompt = blocks
      } else {
        // Default: the main DSH system prompt stays in the ordinary user-content envelope.
        // Experimental meta mode already sent it through `_meta` during ensureSession,
        // so omit it from the in-band replay while keeping history budgeted as before.
        const { system: sessionSystem, leadingCount, restMessages } = extractSessionSystemPrompt('', messages)
        const inlineOptions = !mainPromptViaMeta() && optionsSystem && optionsSystem !== conversation.system ? optionsSystem : ''
        const inbandSessionSystem = mainPromptViaMeta() ? '' : sessionSystem
        const inlineSystem = fitInbandSystemPrompt([inlineOptions, inbandSessionSystem].filter(Boolean).join('\n\n'))
        const reservedBytes = Buffer.byteLength(inlineSystem) + 256
        const historyBudget = Math.max(MIN_HISTORY_PROMPT_BYTES, REPLAY_BUDGET_BYTES - reservedBytes)
        prompt = await renderTranscript(restMessages, attachments, {
          history, from: leadingCount,
          dedupe: livePolicy.dedupeContext,
          snapshotOut: pendingSnapshots,
          maxBytes: historyBudget,
          preserveHead: isCompaction,
          isLocal: this.isLocal,
        })
        if (inlineSystem) {
          prompt = [{ type: 'text', text: `[system]\n${inlineSystem}\n\n` }, ...prompt]
          if (inlineOptions) conversation.system = optionsSystem
        }
      }
      // One-shot helper system updates when `_meta` is disabled or the changed value
      // belongs to an already-live/reusable session. Session prompts are handled above.
      if (!mainPromptViaMeta() && optionsSystem && optionsSystem !== conversation.system) {
        prompt = [{ type: 'text', text: `${optionsSystem}\n\n` }, ...prompt]
        conversation.system = optionsSystem
      }
      if (prompt.length === 0) {
        // A rules-only prompt makes the agent answer "understood, what can I help
        // with?"; send a real instruction instead of failing the turn.
        prompt = [{ type: 'text', text: EMPTY_INPUT_CONTINUATION }]
      }
      conversation.tools = tools ?? []
      const names = conversation.tools.map(tool => tool.name)
      const nextNames = new Set(names)
      if (native && (!conversation.toolLookup || nextNames.size !== conversation.toolNames.size ||
          names.some(name => !conversation.toolNames.has(name)))) {
        conversation.toolLookup = names.every(name => typeof name === 'string' && name.isWellFormed())
          ? new native.AcpTools(names) : undefined
      }
      conversation.toolNames = nextNames
      if (!isCompaction) {
        const toolDelta = this.toolDelta(conversation, tools)
        const inventoryKey = [...conversation.toolNames].sort().join('\n')
        if (toolDelta !== '') {
          prompt = [{ type: 'text', text: toolDelta }, ...prompt]
          conversation.advertisedInventoryKey = inventoryKey
        } else if (conversation.advertisedInventoryKey !== inventoryKey) {
          // Inject a compact, newline-delimited inventory only when the session starts,
          // resumes, or changes its tool list — zero repetitive prefix noise on steady turns.
          const exposed = [...conversation.toolNames].map(exposedName)
          exposed.push(AWAIT_TOOL, CALL_TOOL)
          prompt = [{ type: 'text', text: buildCompactToolInventory({ harnessTools: exposed, allowedTools: [...livePolicy.allowedBuiltins] }) }, ...prompt]
          conversation.advertisedInventoryKey = inventoryKey
        }
      }
      dispatchPrompt(prompt, pendingSnapshots)
    }
    history = null // A plain tool-result hop does not advance the committed baseline.
    let continuationBudget = MAX_CONTINUATIONS
    // Hold the very first text block briefly ONLY if its prefix matches a known soft-error
    // banner (e.g. `⚠ UNAVAILABLE`), so normal replies stream with zero added latency while
    // soft upstream errors never flash a duplicate raw English bubble or block transparent retry.
    let bufferedTextChunks = null
    let bufferedText = ''
    const flushBufferedText = () => {
      if (!bufferedTextChunks) return []
      const out = bufferedTextChunks
      bufferedTextChunks = null
      bufferedText = ''
      return out
    }
    while (true) {
      const event = await conversation.next(options.signal)
      if (event.kind === 'chunks') {
        for (const chunk of event.chunks) {
          if (!emitted && bufferedTextChunks === null && chunk.type === 'block-start' && chunk.blockType === 'text') {
            bufferedTextChunks = [chunk]
            bufferedText = ''
            continue
          }
          if (bufferedTextChunks !== null) {
            if (chunk.type === 'text-delta') {
              bufferedTextChunks.push(chunk)
              bufferedText += chunk.text ?? ''
              if (bufferedText.length > 600 || !couldStartSoftError(bufferedText)) {
                for (const c of flushBufferedText()) yield c
              }
              continue
            }
            if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
              bufferedTextChunks.push(chunk)
              if (bufferedText.length > 600 || !couldStartSoftError(bufferedText)) {
                for (const c of flushBufferedText()) {
                  if (c.type === 'block-end' && c.block?.type === 'text' && String(c.block.text ?? '').trim().length > 0) emitted = true
                  yield c
                }
              }
              continue
            }
            for (const c of flushBufferedText()) {
              if (c.type === 'block-end' && c.block?.type === 'text' && String(c.block.text ?? '').trim().length > 0) emitted = true
              yield c
            }
          }
          if (chunk.type === 'block-end' && ((chunk.block?.type === 'text' && String(chunk.block.text ?? '').trim().length > 0) || chunk.block?.type === 'tool-call')) emitted = true
          yield chunk
        }
      } else if (event.kind === 'tools') {
        for (const c of flushBufferedText()) {
          if (c.type === 'block-end' && c.block?.type === 'text' && String(c.block.text ?? '').trim().length > 0) emitted = true
          yield c
        }
        trace.step('tool.dispatch', { count: event.calls.length })
        let index = conversation.index
        for (const call of event.calls) {
          const args = JSON.stringify(call.args ?? {})
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: args }
          yield { type: 'block-end', index, block: { type: 'tool-call', id: call.id, name: call.name, arguments: args } }
          index += 1
        }
        conversation.index = index
        const stepUsage = conversation.takeStepUsage()
        if (stepUsage) yield stepUsage
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      } else if (event.kind === 'done') {
        const softError = detectSoftErrorText(conversation.stepText)
        if (softError) {
          // Discard any buffered raw soft-error banner so emittedRealOutput stays false
          // and transparent auto-repair retry can proceed cleanly without duplicate bubbles.
          bufferedTextChunks = null
          bufferedText = ''
          log(this.ctx, `soft upstream error intercepted (purpose=${options.purpose ?? 'main'}): ${softError.message}`)
          diag('turn.soft_error', { purpose: options.purpose ?? 'main', code: softError.code })
          const err = new Error(softError.message)
          err.code = softError.code
          err.softUpstreamError = true
          throw err
        }
        if (bufferedTextChunks !== null) {
          const trimmedBuffered = bufferedText.trim()
          if (trimmedBuffered.length > 0) {
            for (const c of flushBufferedText()) {
              if (c.type === 'block-end' && c.block?.type === 'text' && String(c.block.text ?? '').trim().length > 0) emitted = true
              yield c
            }
          } else {
            // Pure whitespace block: discard so empty-turn protection can nudge cleanly.
            bufferedTextChunks = null
            bufferedText = ''
          }
        }
        if (!emitted && !retried) {
          // agy ended the turn without a single answer block, almost always because
          // the agent reached for one of its own built-in tools, which this bridge
          // refuses. Nudge it once onto the harness tools instead of showing nothing.
          const tried = [...conversation.builtinCalls, ...conversation.refusals]
          log(this.ctx, `empty turn (purpose=${options.purpose ?? 'main'}), retrying once; tried=${tried.join(',') || 'none'}`)
          diag('turn.empty', { purpose: options.purpose ?? 'main', stopReason: event.result?.stopReason, tried, retrying: true })
          retried = true
          conversation.builtinCalls = []
          conversation.refusals = []
          conversation.resetBlocks()
          conversation.index = Math.max(conversation.index, startBlockIndex)
          const nudge = isCompaction
            ? 'Your previous response produced no text. Output ONLY the plain-text handoff checkpoint summary requested above, with no tool calls.'
            : isAuxiliary
              ? 'Your previous response produced no visible text. Output ONLY the requested plain-text response directly, without calling any tools.'
              : tried.length > 0
                ? `${TOOL_RULES}\n\n你刚才调用了被禁用的内置工具，那一轮没有任何回答。请改用上面的工具重做这一步；不需要工具就直接用文字回答。`
                : '上一轮未返回可见内容。请直接给出回答，或调用所需工具继续完成当前任务。'
          promptAgain([{ type: 'text', text: nudge }])
          continue
        }
        // The agent stopped on the output cap: continue in the same ACP session
        // instead of handing the user a truncated answer.
        const stopNow = event.result?.stopReason
        if ((stopNow === 'max_tokens' || stopNow === 'max_token') && continuationBudget > 0) {
          const segmentUsage = conversation.takeStepUsage(event.result?.usage)
          if (segmentUsage) yield segmentUsage
          continuationBudget -= 1
          conversation.resetBlocks()
          conversation.index = Math.max(conversation.index, startBlockIndex)
          diag('turn.continue', { remaining: continuationBudget })
          promptAgain([{ type: 'text', text: CONTINUE_PROMPT }])
          continue
        }
        const usage = conversation.takeStepUsage(event.result?.usage)
        if (usage) yield usage
        if (!emitted) {
          const stop = event.result?.stopReason ?? 'unknown'
          const tried = [...conversation.builtinCalls, ...conversation.refusals]
          log(this.ctx, `empty turn (purpose=${options.purpose ?? 'main'}): stopReason=${stop} tried=${tried.join(',') || 'none'} reasoning=${conversation.reasoningChars}`)
          const text = formatEmptyTurnMessage({ stopReason: stop, tried, reasoningChars: conversation.reasoningChars })
          // Auxiliary callers (especially DSH compaction) MUST fail closed on empty output:
          // emitting a synthetic Chinese notice as normal text causes DSH to commit that error
          // banner as a durable `<compacted-summary>`, wiping out hundreds of summarized turns.
          if (isAuxiliary) {
            diag('turn.empty_auxiliary_error', { purpose: options.purpose, stopReason: stop, tried, reasoningChars: conversation.reasoningChars })
            const err = new Error(text)
            err.code = 'EMPTY_RESPONSE'
            err.emptyAuxiliaryResponse = true
            throw err
          }
          // Main chat turn: never hand the user a blank turn; surface structured guidance.
          const index = conversation.index
          yield { type: 'block-start', index, blockType: 'text' }
          yield { type: 'text-delta', index, text }
          yield { type: 'block-end', index, block: { type: 'text', text } }
          conversation.index = index + 1
        }
        yield { type: 'finish', reason: finishReason(event.result?.stopReason) }
        return
      } else if (event.kind === 'error') {
        throw event.error
      }
    }
  }
}

function createAdapter(runtime) {
  const route = runtime.route
  const canProbe = () => !runtime.catalog.staticModels && (!isMockAcpCommand() || MOCK_CATALOG_PROBE)
  return {
    providerInfo(provider) {
      return { id: provider, name: route.providerName }
    },
    providerRetryPolicy() { return undefined },
    imageRequestPricing() { return undefined },
    imageRequestTarget(_provider, _model, image) {
      return { width: image.width || 1, height: image.height || 1, maxBytes: 4_000_000 }
    },
    async listModels(provider) {
      if (runtime.doctor.visibility.hidden(route.provider)) return []
      if (canProbe()) {
        if (!runtime.catalog.hasModels()) {
          await runtime.refreshModels({ reason: 'listModels-cold' }).catch(() => {})
        } else if (runtime.catalog.isStale(MODELS_TTL_MS)) {
          void runtime.refreshModels({ reason: 'listModels-stale' }).catch(() => {})
        }
      }
      return runtime.catalog.list().filter(entry => runtime.doctor.visibility.allows(route.provider, entry.id)).map((entry) => ({
        provider,
        id: entry.id,
        name: entry.name,
        description: `${route.providerName} via the official Antigravity ACP server`,
        inputModalities: ['text', 'image'],
      }))
    },
    async resolveModel(provider, model) {
      let entry = runtime.catalog.get(model)
      if (!entry.known && !runtime.catalog.hasModels() && canProbe()) {
        await runtime.refreshModels({ reason: 'resolveModel-cold' }).catch(() => {})
        entry = runtime.catalog.get(model)
      }
      const efforts = Array.isArray(entry.efforts) ? entry.efforts : []
      const contextWindow = resolveContextWindow(route, entry.id)
      return {
        provider,
        id: model,
        name: entry.name || model,
        description: `${route.providerName} via the official Antigravity ACP server`,
        inputModalities: ['text', 'image'],
        context: { contextWindow },
        ...(efforts.length > 0 ? {
          reasoning: {
            efforts: efforts.map((id) => ({ id, name: formatEffortLabel(id, entry.effortLabels?.[id]) })),
            defaultEffort: entry.defaultEffort && efforts.includes(entry.defaultEffort)
              ? entry.defaultEffort
              : (efforts.includes('medium') ? 'medium' : efforts[0]),
          },
        } : {}),
        systemPromptUpdate: 'in-history',
      }
    },
    async prepareCall(provider, model, signal) {
      const info = await this.resolveModel(provider, model, signal)
      return { model: info, stream: (options) => runtime.stream({ ...options, model: options.model || model }) }
    },
    stream(options) { return runtime.stream(options) },
  }
}

export function apply(ctx) {
  const runtimes = []
  const proxyManager = new ProxyManager({
    getProxyConfig: proxyConfig,
    getDoctorConfig: doctorConfig,
    getRoute: () => routes()[0] ?? null,
    logger: (message) => log(ctx, message),
  })
  applyQuota(ctx, runtimes)
  const doctor = new Doctor(ctx, runtimes, { proxyManager, ...(ctx?.__doctorDeps ?? {}) })
  ctx.effect(() => () => {
    doctor.dispose()
    invalidateQuotaCache()
    return proxyManager.close()
  })
  applyDoctor(ctx, doctor)
  for (const route of routes()) {
    const runtime = new Runtime(ctx, route)
    runtime.doctor = doctor
    runtime.proxyManager = proxyManager
    runtimes.push(runtime)
    ctx.effect(() => {
      runtime.start().catch((error) => log(ctx, `${route.id} startup failed: ${error instanceof Error ? error.message : error}`))
      const handle = ctx.llm.registerAdapter([route.provider], createAdapter(runtime))
      log(ctx, `registered provider ${route.provider} (${route.providerName})`)
      return async () => {
        try { handle() } finally { await runtime.stop() }
      }
    })
  }
}
