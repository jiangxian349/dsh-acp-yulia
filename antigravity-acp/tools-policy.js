/**
 * Single source of truth for Antigravity ACP tool-injection policy:
 * - Built-in Antigravity tool whitelist & strict runtime matching
 * - Tool description length cap & JSON Schema sanitization for Gemini/Claude
 * - Bridge agent (`dsh-bridge.md`) template & managed auto-sync detection
 * - Compact tool inventory & mid-session tool-delta formatting
 */

export const DEFAULT_ALLOWED_BUILTIN_TOOLS = Object.freeze([
  'generate_image',
  'search_web',
  'read_file',
])

export const DEFAULT_TOOL_DESC_MAX = 8_000

export const MANAGED_AGENT_MARKER = '<!-- dsh-acp-yulia:managed v2 -->'

const BUILTIN_TOOL_DOCS = Object.freeze({
  generate_image: {
    short: '`generate_image` (generate/edit images directly, up to 3 reference images)',
    detail: '- `generate_image`: Use directly when the user asks to generate or edit images (supports up to 3 reference images via `ImagePaths`). Present the result with `![description](/absolute/path.png)` or copy it into the workspace if requested.',
  },
  search_web: {
    short: '`search_web` (Google web search)',
    detail: '- `search_web`: Allowed alongside harness web search for Google web search.',
  },
  read_file: {
    short: '`read_file` (ONLY for file types DSH cannot read natively: PDF, video, audio, BMP/HEIC/HEIF/TIFF)',
    detail: '- `read_file`: Use ONLY for file types that DSH cannot natively read directly: PDF (including scanned/image PDFs), video (MP4/WebM/MOV/MPEG), audio (MP3/WAV/OGG/FLAC/AAC/M4A), and image formats unsupported by DSH `read_image` (BMP/HEIC/HEIF/TIFF). For all types DSH supports, always use DSH tools/skills instead: harness `read` / `grep` / `glob` for UTF-8 text and code, harness `read_image` for PNG/JPG/JPEG/WebP/GIF, and the DSH `office` skill plus bundled Python for DOCX/PPTX/XLSX/DOC/PPT/XLS.',
  },
})

const SCHEMA_KEYS = new Set([
  'type',
  'description',
  'enum',
  'items',
  'properties',
  'required',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'format',
  'default',
])

/** Normalize an allowed built-in tool list from env / local config / defaults. */
export function resolveAllowedBuiltins({ configured = undefined, env = process.env } = {}) {
  const envRaw = env?.DSH_AGY_ALLOWED_BUILTINS
  if (envRaw !== undefined) {
    const trimmed = String(envRaw).trim()
    if (trimmed === '' || trimmed.toLowerCase() === 'none') return []
    return dedupeNames(trimmed.split(','))
  }
  if (Array.isArray(configured)) return dedupeNames(configured)
  return [...DEFAULT_ALLOWED_BUILTIN_TOOLS]
}

function dedupeNames(list) {
  const seen = new Set()
  const out = []
  for (const item of list) {
    const name = String(item ?? '').trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  return out
}

/** Strip exact known Antigravity namespace prefixes without doing substring matching. */
export function normalizeBuiltinToolName(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  return text.replace(/^(?:default_api|antigravity|builtin):/i, '').trim()
}

/**
 * Strict runtime whitelist check for `session/request_permission` and `session/update`.
 * Uses exact tool name matching (never substring `.includes()`) so a disallowed tool
 * whose title merely mentions `read_file` or `search_web` can never bypass the gate.
 */
/**
 * Return the canonical whitelisted built-in tool name when matched exactly, or '' otherwise.
 * Never uses substring matching so disallowed tools whose titles mention `read_file` or
 * `search_web` cannot bypass the gate.
 */
export function matchAllowedBuiltinTool(toolCallOrName, allowedTools = DEFAULT_ALLOWED_BUILTIN_TOOLS) {
  const allowedSet = allowedTools instanceof Set ? allowedTools : new Set(allowedTools)
  if (allowedSet.size === 0) return ''
  let raw = ''
  if (typeof toolCallOrName === 'string') {
    raw = toolCallOrName
  } else if (toolCallOrName !== null && typeof toolCallOrName === 'object') {
    // Prefer explicit toolName / name; only fall back to title when neither exists
    // and the title itself is a bare identifier (no spaces or command arguments).
    const explicit = toolCallOrName.toolName ?? toolCallOrName.name
    if (explicit != null && typeof explicit !== 'string') return ''
    if (explicit?.trim()) {
      raw = explicit
    } else {
      const title = typeof toolCallOrName.title === 'string' ? toolCallOrName.title.trim() : ''
      if (/^[a-zA-Z0-9_.:-]+$/.test(title)) raw = title
    }
  }
  const normalized = normalizeBuiltinToolName(raw)
  return normalized !== '' && allowedSet.has(normalized) ? normalized : ''
}

export function isAllowedBuiltinTool(toolCallOrName, allowedTools = DEFAULT_ALLOWED_BUILTIN_TOOLS) {
  return matchAllowedBuiltinTool(toolCallOrName, allowedTools) !== ''
}

/**
 * Classify an ACP `tool_call` / `tool_call_update` event across agy versions.
 * agy 1.6.0 reports `update.name` (e.g. `search_web`, `mcp_dsh_run_code`) without
 * `mcpServerName` or `mcpToolName`; older builds used `mcpServerName`/`toolName`.
 */
export function classifyToolUpdate(
  update,
  { mcpServer = 'dsh', allowedTools = DEFAULT_ALLOWED_BUILTIN_TOOLS } = {},
) {
  const rawName = String(update?.mcpToolName ?? update?.toolName ?? update?.name ?? '').trim()
  const server = String(update?.mcpServerName ?? '').trim()
  const mcpPrefix = `mcp_${mcpServer}_`
  const isMcp = Boolean(
    (server && (server === mcpServer || server.startsWith(`${mcpServer}_`))) ||
    (rawName && rawName.startsWith(mcpPrefix)),
  )
  const canonicalName = isMcp
    ? ''
    : matchAllowedBuiltinTool(
        { toolName: update?.toolName, name: update?.mcpToolName ?? update?.name, title: update?.title },
        allowedTools,
      )
  return {
    isMcp,
    isAllowedBuiltin: canonicalName !== '',
    canonicalName,
    displayName: rawName || String(update?.title ?? 'unknown'),
  }
}

const PROGRESS_DONE_STATUSES = new Set(['completed', 'complete', 'done', 'succeeded', 'success'])
const PROGRESS_ERROR_STATUSES = new Set(['failed', 'error', 'cancelled', 'canceled', 'rejected', 'aborted'])
const PROGRESS_START_STATUSES = new Set(['pending', 'in_progress', 'running', 'started'])

export function nativeToolPhase(status, sessionUpdate = '') {
  const s = String(status ?? '').trim().toLowerCase()
  if (PROGRESS_DONE_STATUSES.has(s)) return 'done'
  if (PROGRESS_ERROR_STATUSES.has(s)) return 'error'
  if (PROGRESS_START_STATUSES.has(s)) return 'start'
  if (s === '' && sessionUpdate === 'tool_call') return 'start'
  return null
}

function cleanSnippet(value, maxChars = 56) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return ''
  return text.length > maxChars ? `${text.slice(0, maxChars - 1).trimEnd()}…` : text
}

function basenameOf(filePath = '') {
  const clean = String(filePath ?? '').trim().replace(/[\\/]+$/, '')
  if (!clean) return ''
  const parts = clean.split(/[\\/]/)
  return parts[parts.length - 1] || clean
}

function mediaKindLabel(fileName = '') {
  const ext = extOf(fileName)
  if (ext === '.pdf') return 'PDF'
  if (['.mp4', '.webm', '.mov', '.mpeg', '.mpg', '.avi', '.mkv', '.m4v'].includes(ext)) return '视频'
  if (['.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.opus', '.wma'].includes(ext)) return '音频'
  if (['.bmp', '.heic', '.heif', '.tif', '.tiff', '.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) return '图片'
  return '文件'
}

// Only a tiny progress label is used on a later tool_call_update. Never
// retain a tool body, base64 data or the backing store of a long V8 string.
export function progressText(value, limit = 192, tail = false) {
  if (typeof value !== 'string') return undefined
  if (value.length <= limit) return value
  const short = tail ? value.slice(-limit) : value.slice(0, limit)
  return Buffer.from(short, 'utf16le').toString('utf16le')
}

export function progressArgs(name, args) {
  if (!args) return undefined
  if (name === 'search_web') {
    const query = progressText(args.query ?? args.Query ?? args.q)
    if (query != null) return { query }
  } else if (name === 'generate_image') {
    const ImageName = progressText(args.ImageName ?? args.image_name ?? args.Prompt ?? args.prompt)
    if (ImageName != null) return { ImageName }
  } else if (name === 'read_file') {
    const path = progressText(args.Path ?? args.path ?? args.AbsolutePath ?? args.file_path, 256, true)
    if (path != null) return { path }
  }
}

/** Render a concise progress line for a whitelisted native tool. */
export function formatNativeToolProgress(update, { canonicalName, phase } = {}) {
  if (!canonicalName || !phase) return ''
  const args = (update?.args && typeof update.args === 'object' ? update.args : null)
    ?? (update?.rawInput && typeof update.rawInput === 'object' ? update.rawInput : null)
    ?? {}

  if (canonicalName === 'generate_image') {
    const label = cleanSnippet(args.ImageName ?? args.image_name ?? args.Prompt ?? args.prompt ?? '', 48)
    if (phase === 'start') return `[原生工具] 正在生成图片${label ? `：${label}` : ''}…`
    if (phase === 'done') return `[原生工具] 图片生成完成${label ? `（${label}）` : ''}`
    return `[原生工具] 图片生成失败${label ? `（${label}）` : ''}`
  }

  if (canonicalName === 'search_web') {
    const titleFallback = String(update?.title ?? '').replace(/\s+on Web$/i, '').replace(/^"|"$/g, '')
    const query = cleanSnippet(args.query ?? args.Query ?? args.q ?? titleFallback, 60)
    if (phase === 'start') return `[原生工具] 正在 Google 搜索${query ? `：${query}` : ''}…`
    if (phase === 'done') return `[原生工具] Google 搜索完成${query ? `（${query}）` : ''}`
    return `[原生工具] Google 搜索失败${query ? `（${query}）` : ''}`
  }

  if (canonicalName === 'read_file') {
    const rawPath = String(
      args.Path ?? args.path ?? args.AbsolutePath ?? args.file_path ?? update?.locations?.[0]?.path ?? '',
    ).trim()
    const fileName = cleanSnippet(basenameOf(rawPath) || String(update?.title ?? '').replace(/^File\s+/i, ''), 56)
    const kind = mediaKindLabel(fileName)
    if (phase === 'start') return `[原生工具] 正在原生读取${kind}${fileName ? `：${fileName}` : ''}…`
    if (phase === 'done') return `[原生工具] ${kind}读取完成${fileName ? `（${fileName}）` : ''}`
    return `[原生工具] ${kind}读取失败${fileName ? `（${fileName}）` : ''}`
  }

  if (phase === 'start') return `[原生工具] 正在调用 ${canonicalName}…`
  if (phase === 'done') return `[原生工具] ${canonicalName} 完成`
  return `[原生工具] ${canonicalName} 失败`
}

/** Trim a tool description cleanly at line/word boundaries when exceeding maxChars. */
export function truncateToolDescription(text, maxChars = DEFAULT_TOOL_DESC_MAX) {
  const raw = String(text ?? '')
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : DEFAULT_TOOL_DESC_MAX
  if (raw.length <= limit) return raw
  const suffix = '\n…(truncated)'
  if (limit <= suffix.length) return raw.slice(0, limit)
  const budget = limit - suffix.length
  let cut = raw.slice(0, budget)
  const lastNewline = cut.lastIndexOf('\n')
  if (lastNewline >= Math.floor(budget * 0.7)) {
    cut = cut.slice(0, lastNewline)
  } else {
    const lastSpace = cut.lastIndexOf(' ')
    if (lastSpace >= Math.floor(budget * 0.8)) cut = cut.slice(0, lastSpace)
  }
  return cut.trimEnd() + suffix
}

function jsonTypeOf(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  const t = typeof value
  if (t === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  if (t === 'string' || t === 'boolean' || t === 'object') return t
  return 'string'
}

function isNullSchema(branch) {
  if (branch === null || typeof branch !== 'object' || Array.isArray(branch)) return false
  if (typeof branch.type === 'string' && branch.type.toLowerCase() === 'null') return true
  if (branch.const === null) return true
  return false
}

/**
 * Sanitize JSON Schema for Gemini / Claude via agy ACP without corrupting
 * `const`, nullable `anyOf`/`oneOf`, or primitive union schemas into empty objects.
 */
export function sanitizeSchema(node) {
  if (Array.isArray(node)) return node.map(sanitizeSchema)
  if (node === null || typeof node !== 'object') return node

  // 1. Convert `const` cleanly, preserving `const: null` instead of falling back to object
  if (Object.prototype.hasOwnProperty.call(node, 'const')) {
    if (node.const === null) {
      const out = { type: 'null', nullable: true }
      if (typeof node.description === 'string' && node.description) out.description = node.description
      return out
    }
    const out = {
      type: jsonTypeOf(node.const),
      enum: [node.const],
    }
    if (typeof node.description === 'string' && node.description) out.description = node.description
    return out
  }

  // 2. Handle `anyOf` / `oneOf` cleanly before falling back to object type
  const unionList = Array.isArray(node.anyOf) ? node.anyOf : (Array.isArray(node.oneOf) ? node.oneOf : null)
  if (unionList && unionList.length > 0) {
    const nonNull = unionList.filter((branch) => !isNullSchema(branch))
    const hadNull = nonNull.length !== unionList.length
    if (nonNull.length === 0 && hadNull) {
      const out = { type: 'null', nullable: true }
      if (typeof node.description === 'string' && node.description) out.description = node.description
      return out
    }
    if (nonNull.length === 1) {
      const inner = sanitizeSchema(nonNull[0])
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        const merged = { ...inner }
        if (typeof node.description === 'string' && node.description && !merged.description) merged.description = node.description
        if (hadNull) merged.nullable = true
        return merged
      }
    }
    if (nonNull.length > 1) {
      const sanitizedBranches = nonNull.map(sanitizeSchema)
      // Collapse homogeneous literal/enum unions (e.g. oneOf: [{const:"a"},{const:"b"}])
      const allSimpleEnum = sanitizedBranches.every(
        (b) => b && typeof b === 'object' && Array.isArray(b.enum) && typeof b.type === 'string' && b.type === sanitizedBranches[0].type && !b.properties,
      )
      if (allSimpleEnum) {
        const values = [...new Set(sanitizedBranches.flatMap((b) => b.enum))]
        const merged = { type: sanitizedBranches[0].type, enum: values }
        if (typeof node.description === 'string' && node.description) merged.description = node.description
        if (hadNull) merged.nullable = true
        return merged
      }
      const merged = { anyOf: sanitizedBranches }
      if (typeof node.description === 'string' && node.description) merged.description = node.description
      if (hadNull) merged.nullable = true
      return merged
    }
  }

  // 3. Expand multi-type arrays (e.g. `type: ["string", "number"]`) into `anyOf` instead of dropping types
  if (Array.isArray(node.type)) {
    const seenTypes = new Set()
    const nonNullTypes = []
    let hadNull = false
    for (const entry of node.type) {
      if (typeof entry !== 'string') continue
      const lower = entry.trim().toLowerCase()
      if (!lower) continue
      if (lower === 'null') { hadNull = true; continue }
      if (!seenTypes.has(lower)) {
        seenTypes.add(lower)
        nonNullTypes.push(lower)
      }
    }
    if (nonNullTypes.length === 0 && hadNull) {
      const out = { type: 'null', nullable: true }
      if (typeof node.description === 'string' && node.description) out.description = node.description
      return out
    }
    if (nonNullTypes.length > 1) {
      const branches = nonNullTypes.map((typeName) => {
        const branch = { type: typeName }
        if (typeName === 'array') {
          branch.items = node.items !== undefined ? sanitizeSchema(node.items) : { type: 'string' }
          if (node.minItems !== undefined) branch.minItems = node.minItems
          if (node.maxItems !== undefined) branch.maxItems = node.maxItems
        } else if (typeName === 'object') {
          if (node.properties && typeof node.properties === 'object') {
            branch.properties = Object.fromEntries(Object.entries(node.properties).map(([k, v]) => [k, sanitizeSchema(v)]))
          }
          if (Array.isArray(node.required)) branch.required = node.required
        } else if (typeName === 'string') {
          if (node.minLength !== undefined) branch.minLength = node.minLength
          if (node.maxLength !== undefined) branch.maxLength = node.maxLength
          if (node.format !== undefined) branch.format = node.format
        } else if (typeName === 'number' || typeName === 'integer') {
          if (node.minimum !== undefined) branch.minimum = node.minimum
          if (node.maximum !== undefined) branch.maximum = node.maximum
        }
        return branch
      })
      const merged = { anyOf: branches }
      if (typeof node.description === 'string' && node.description) merged.description = node.description
      if (node.default !== undefined) merged.default = node.default
      if (hadNull) merged.nullable = true
      return merged
    }
  }

  const out = {}
  for (const [key, value] of Object.entries(node)) {
    if (!SCHEMA_KEYS.has(key)) continue
    if (key === 'type') {
      const list = Array.isArray(value) ? value : [value]
      const names = list.filter((entry) => typeof entry === 'string' && entry.toLowerCase() !== 'null')
      const hadNull = list.some((entry) => typeof entry === 'string' && entry.toLowerCase() === 'null')
      if (names.length === 0) {
        if (hadNull) {
          out.type = 'null'
          out.nullable = true
        }
        continue
      }
      out.type = names[0]
      if (hadNull) out.nullable = true
      continue
    }
    if (key === 'properties' && value && typeof value === 'object') {
      out.properties = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, sanitizeSchema(child)]))
      continue
    }
    if (key === 'items') { out.items = sanitizeSchema(value); continue }
    out[key] = value
  }
  if (!out.type) out.type = 'object'
  if (out.type === 'array' && !out.items) out.items = { type: 'string' }
  return out
}

/** Format a concise parameter + description summary for mid-session `<harness_tool_update>`. */
export function formatToolSummary(tool) {
  const name = String(tool?.name ?? '').trim()
  if (!name) return ''
  const schema = sanitizeSchema(tool?.parameters ?? { type: 'object', properties: {} })
  const props = schema?.properties && typeof schema.properties === 'object' ? schema.properties : {}
  const reqSet = new Set(Array.isArray(schema?.required) ? schema.required : [])
  const params = Object.entries(props).slice(0, 12).map(([key, spec]) => {
    const opt = reqSet.has(key) ? '' : '?'
    let typeText = spec?.type || (Array.isArray(spec?.anyOf) ? spec.anyOf.map((b) => b?.type || 'any').join('|') : 'any')
    if (Array.isArray(spec?.enum) && spec.enum.length > 0 && spec.enum.length <= 5) {
      typeText = spec.enum.map((v) => JSON.stringify(v)).join('|')
    }
    return `${key}${opt}: ${typeText}`
  })
  const extraCount = Math.max(0, Object.keys(props).length - 12)
  if (extraCount > 0) params.push(`...(+${extraCount} more)`)
  const rawDesc = String(tool?.description ?? '').replace(/\s+/g, ' ').trim()
  const shortDesc = rawDesc.length > 180 ? `${rawDesc.slice(0, 177).trimEnd()}…` : rawDesc
  return shortDesc ? `${name}(${params.join(', ')}) — ${shortDesc}` : `${name}(${params.join(', ')})`
}

function formatBuiltinDetailLines(allowedTools) {
  if (!allowedTools || allowedTools.length === 0) {
    return ['No built-in Antigravity tools are whitelisted. Never use any built-in Antigravity tool.']
  }
  const lines = [`Whitelisted built-in Antigravity tools (${allowedTools.length}):`]
  for (const name of allowedTools) {
    const doc = BUILTIN_TOOL_DOCS[name]
    lines.push(doc ? doc.detail : `- \`${name}\`: Explicitly whitelisted built-in Antigravity tool.`)
  }
  lines.push('Never use any other built-in Antigravity tool (such as `manage_task`, `list_resources`, `read_resource`, shell, or file-write tools).')
  return lines
}

function formatBuiltinShortSummary(allowedTools) {
  if (!allowedTools || allowedTools.length === 0) return 'No built-in Antigravity tools are whitelisted.'
  const items = allowedTools.map((name) => BUILTIN_TOOL_DOCS[name]?.short ?? `\`${name}\``)
  return `Whitelisted built-in Antigravity tools: ${items.join(', ')}.`
}

/** Core bridge rules shared by `dsh-bridge.md` and fallback `_meta.antigravity.systemPrompt`. */
export function buildBridgeInstructionBody({ allowedTools = DEFAULT_ALLOWED_BUILTIN_TOOLS, screenshotDir = '' } = {}) {
  const lines = [
    'You are the primary model of a DeepSeek Harness (DSH) session. The harness owns the conversation, the tools, and their permissions.',
    'Harness tools are exposed through the `dsh` MCP server (declared to you with an `mcp_dsh_` prefix, e.g. `mcp_dsh_run_code`). Call them by their declared tool name with arguments matching their schema.',
    'You have no built-in terminal, shell, or file-writing tools. Never claim to have executed shell commands or modified files yourself.',
    ...formatBuiltinDetailLines(allowedTools),
    'To show an image, write it to an absolute path and put `![what it shows](/absolute/path.png)` in the reply. Never paste base64 or a `data:` URI into a reply: the UI renders it as raw text.',
  ]
  if (screenshotDir) {
    lines.push(`Relative paths are not shared between tools. A Playwright screenshot saved as \`shot.png\` goes to the MCP server's own directory (${screenshotDir}) and a harness file tool will not find it there. Save and read screenshots by absolute path.`)
  }
  const hasReadFile = allowedTools.includes('read_file')
  lines.push(
    hasReadFile
      ? 'A user attachment appears as `[file <name> -> <absolute path>]`. That file is real and readable: open it with a harness tool (`read`/PTC; for Office files use the DSH `office` skill; for PDF/video/audio/BMP/HEIC/HEIF/TIFF you may use whitelisted `read_file`). Never reply that you cannot open an attached file when its path is given.'
      : 'A user attachment appears as `[file <name> -> <absolute path>]`. That file is real and readable: open it with a harness tool. Never reply that you cannot open an attached file when its path is given.',
  )
  return lines.join('\n')
}

/** Generate the canonical `dsh-bridge.md` agent definition used by both local and SSH modes. */
export function buildBridgeAgentMarkdown({
  agentName = 'dsh-bridge',
  allowedTools = DEFAULT_ALLOWED_BUILTIN_TOOLS,
  screenshotDir = '',
} = {}) {
  const toolsYaml = allowedTools.length > 0
    ? ['tools:', ...allowedTools.map((t) => `  - ${t}`)]
    : ['tools: []']
  return [
    '---',
    `name: ${agentName}`,
    'description: "DeepSeek Harness primary-model bridge: harness MCP tools + whitelisted Antigravity built-in tools"',
    ...toolsYaml,
    'excludeDefaultComponents: true',
    'mainAgent: true',
    'subagent: false',
    '---',
    '',
    MANAGED_AGENT_MARKER,
    buildBridgeInstructionBody({ allowedTools, screenshotDir }),
    '',
  ].join('\n')
}

/**
 * Detect whether an existing `dsh-bridge.md` is managed by this plugin (either
 * carrying the v2 marker or matching our legacy v5.5/v5.6 auto-generated template),
 * so plugin upgrades keep it in sync without overwriting custom user-authored files.
 */
export function isManagedBridgeAgentFile(content) {
  const text = String(content ?? '')
  if (!text.trim()) return true
  if (text.includes('<!-- dsh-acp-yulia:managed') || text.includes('<!-- dsh-antigravity-acp:managed')) return true
  // Recognize legacy auto-generated v5.5 / v5.6 dsh-bridge.md files
  return (
    text.includes('DeepSeek Harness primary-model bridge') &&
    text.includes('You are the primary model of a DeepSeek Harness (DSH) session.') &&
    text.includes('excludeDefaultComponents: true')
  )
}

/** Fallback system preamble when `--agent dsh-bridge` is not active. */
export function buildSystemPreamble({ allowedTools = DEFAULT_ALLOWED_BUILTIN_TOOLS, screenshotDir = '' } = {}) {
  return buildBridgeInstructionBody({ allowedTools, screenshotDir })
}

/** Corrective reminder sent only on empty-turn retry after a disallowed built-in call. */
export function buildToolRules({ allowedTools = DEFAULT_ALLOWED_BUILTIN_TOOLS } = {}) {
  return [
    'Hard rule: never use disallowed built-in Antigravity tools (terminal, shell, run command, write file, edit file, manage_task, list_resources, read_resource).',
    formatBuiltinShortSummary(allowedTools),
    'For all other actions, every tool call must be one of the harness MCP tools declared to you. If no tool is needed, answer in plain text.',
  ].join(' ')
}

/**
 * Compact, cleanly delimited tool inventory injected ONLY when a session starts,
 * resumes, or changes its tool list (never repeated on every unchanged turn and
 * always terminated with `\n\n` so agy never glues it onto the user message).
 */
const NATIVE_MULTIMODAL_EXTS = new Set([
  '.pdf',
  '.mp4', '.webm', '.mov', '.mpeg', '.mpg', '.avi', '.mkv', '.m4v',
  '.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.opus', '.wma',
  '.bmp', '.heic', '.heif', '.tif', '.tiff',
])
const NATIVE_MULTIMODAL_MIMES = /^(?:application\/pdf|video\/|audio\/|image\/(?:bmp|x-ms-bmp|heic|heif|tiff))$/i
const DSH_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const DSH_IMAGE_MIMES = /^image\/(?:png|jpe?g|webp|gif)$/i
const OFFICE_EXTS = new Set(['.docx', '.pptx', '.xlsx', '.doc', '.ppt', '.xls', '.odt', '.odp', '.ods'])
const OFFICE_MIMES = /^application\/(?:vnd\.openxmlformats-officedocument\.(?:wordprocessingml\.document|presentationml\.presentation|spreadsheetml\.sheet)|msword|vnd\.ms-powerpoint|vnd\.ms-excel|vnd\.oasis\.opendocument\.(?:text|presentation|spreadsheet))$/i

function extOf(filePath = '') {
  const clean = String(filePath || '').trim().split(/[?#]/)[0]
  const dot = clean.lastIndexOf('.')
  const sep = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return dot > sep ? clean.slice(dot).toLowerCase() : ''
}

/**
 * Route an attached file pointer `[file name -> hostPath]` to the right tool
 * without contradicting the system-level multimodal policy:
 * - PDF / video / audio / BMP·HEIC·HEIF·TIFF -> whitelisted built-in `read_file` (when enabled)
 * - PNG / JPG / WebP / GIF -> harness `read_image`
 * - Office docs (DOCX / PPTX / XLSX / DOC / PPT / XLS) -> harness `office` skill / Python
 * - Everything else -> harness `read` / `run_code`
 */
export function formatAttachmentHint({
  name = '',
  hostPath = '',
  mediaType = '',
  allowedTools = DEFAULT_ALLOWED_BUILTIN_TOOLS,
  isLocal = true,
} = {}) {
  if (!hostPath) {
    const label = String(name || '').trim() || 'unnamed'
    return `[file ${label}] (local file path is unavailable; ask the user to provide or re-attach the file instead of guessing its contents)`
  }
  const ext = extOf(name) || extOf(hostPath)
  const mime = String(mediaType || '').trim()
  const allowedSet = allowedTools instanceof Set ? allowedTools : new Set(allowedTools)
  if (allowedSet.has('read_file') && (NATIVE_MULTIMODAL_EXTS.has(ext) || NATIVE_MULTIMODAL_MIMES.test(mime))) {
    if (!isLocal) {
      return `[file ${name} -> ${hostPath}] The user attached this multimodal file on the local host (not on the remote agy host). Do NOT call remote built-in \`read_file\` on this local path; inspect or process it with a local harness tool (e.g. \`run_code\` / \`read\`) instead of guessing.`
    }
    return `[file ${name} -> ${hostPath}] The user attached this multimodal file; it exists at that absolute path. Inspect it directly with the whitelisted built-in \`read_file\` tool (native multimodal input) instead of guessing.`
  }
  if (DSH_IMAGE_EXTS.has(ext) || DSH_IMAGE_MIMES.test(mime)) {
    return `[file ${name} -> ${hostPath}] The user attached this image; it exists at that absolute path. Inspect it with a harness tool (\`read_image\`) instead of guessing.`
  }
  if (OFFICE_EXTS.has(ext) || OFFICE_MIMES.test(mime)) {
    return `[file ${name} -> ${hostPath}] The user attached this Office document; it exists at that absolute path. Inspect it with a harness tool (DSH \`office\` skill / bundled Python) instead of guessing.`
  }
  return `[file ${name} -> ${hostPath}] The user attached this file; it exists at that absolute path. Inspect it with a harness tool (e.g. \`read\` / \`run_code\`) instead of guessing.`
}

export function buildCompactToolInventory({ harnessTools = [], allowedTools = DEFAULT_ALLOWED_BUILTIN_TOOLS } = {}) {
  const lines = ['<harness_tools>']
  lines.push(`Available harness tools: ${harnessTools.join(', ')}.`)
  if (allowedTools.length > 0) {
    lines.push(`Whitelisted built-in tools: ${allowedTools.join(', ')} (follow system prompt rules).`)
  } else {
    lines.push('Whitelisted built-in tools: none.')
  }
  lines.push('</harness_tools>')
  return lines.join('\n') + '\n\n'
}

/**
 * Identify DSH's superseding context snapshots (blocks whose own contract states
 * that each new copy completely replaces earlier copies of the same category).
 */
export function classifySnapshotMessage(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return null
  if (trimmed.startsWith('<system-reminder>')) {
    if (
      trimmed.includes('The following information describes your current session:') ||
      (
        trimmed.includes('The following information describes your current session.') &&
        (trimmed.includes('It replaces earlier versions of this context') || trimmed.includes('Current working directory:'))
      )
    ) {
      return 'session-context'
    }
    if (
      (
        trimmed.includes('The available skill catalog changed.') &&
        trimmed.includes('replaces every earlier')
      ) ||
      (
        trimmed.includes('<available_skills>') &&
        (
          trimmed.includes('The following skills are available in this session') ||
          trimmed.includes('A skill is a reusable set of task-specific instructions')
        )
      )
    ) {
      return 'skill-catalog'
    }
  }
  if (trimmed.startsWith('Current runtime context.')) {
    return 'runtime-context'
  }
  return null
}

/**
 * Deduplicate injected context messages for a live delta turn:
 * 1. Intra-turn: collapse repeated superseding snapshots to the newest copy and drop
 *    exact duplicate injected reminders within the same turn.
 * 2. Inter-turn: skip a superseding snapshot whose hash is identical to the latest copy
 *    already delivered to this live ACP session (forward immediately whenever any char changes).
 * Messages carrying image/file blocks are never dropped.
 */
export function dedupeDeltaContextMessages(
  contextMessages,
  lastSnapshots,
  { getText, hasMedia, hashFn, mutateSnapshots = true },
) {
  const list = Array.isArray(contextMessages) ? contextMessages : []
  const lastCatIdx = new Map()
  const meta = list.map((msg, idx) => {
    const media = Boolean(hasMedia?.(msg))
    const text = media ? '' : String(getText(msg) ?? '').trim()
    const category = media ? null : classifySnapshotMessage(text)
    if (category) lastCatIdx.set(category, idx)
    return { msg, media, text, category }
  })

  const seenExact = new Set()
  const kept = []
  const nextSnapshots = new Map()
  let dropped = 0

  for (let i = 0; i < meta.length; i += 1) {
    const item = meta[i]
    if (item.media) {
      kept.push(item.msg)
      continue
    }
    if (item.category) {
      if (lastCatIdx.get(item.category) !== i) {
        dropped += 1
        continue
      }
      const digest = hashFn(item.text)
      if (lastSnapshots && lastSnapshots.get(item.category) === digest) {
        dropped += 1
        continue
      }
      nextSnapshots.set(item.category, digest)
      if (mutateSnapshots) lastSnapshots?.set(item.category, digest)
      kept.push(item.msg)
      continue
    }
    if (item.text) {
      const exactKey = hashFn(item.text)
      if (seenExact.has(exactKey)) {
        dropped += 1
        continue
      }
      seenExact.add(exactKey)
    }
    kept.push(item.msg)
  }

  return { kept, dropped, nextSnapshots }
}

/**
 * Compact a full conversation transcript before cold replay:
 * - Drops superseded earlier copies of `session-context`, `skill-catalog`, and `runtime-context`
 *   so only the newest copy of each rides along (reclaiming huge replay budget in long chats).
 * - Drops consecutive exact-duplicate injected user messages.
 * Returns both the compacted message list and the latest snapshot digests for seeding the new session.
 */
export function compactTranscriptMessages(
  messages,
  { getText, isInjected, isTimestamp, hasMedia, hashFn },
) {
  const list = Array.isArray(messages) ? messages : []
  const lastCatIdx = new Map()
  const meta = list.map((msg, idx) => {
    if (msg?.role !== 'user') return { msg, skip: false, injected: false, category: null, text: '' }
    if (isTimestamp?.(msg)) return { msg, skip: true, injected: true, category: null, text: '' }
    const media = Boolean(hasMedia?.(msg))
    if (media || !isInjected?.(msg)) return { msg, skip: false, injected: false, category: null, text: '' }
    const text = String(getText(msg) ?? '').trim()
    const category = classifySnapshotMessage(text)
    if (category) lastCatIdx.set(category, idx)
    return { msg, skip: false, injected: true, category, text }
  })

  const kept = []
  const latestSnapshots = new Map()
  let lastInjectedKey = ''
  let dropped = 0

  for (let i = 0; i < meta.length; i += 1) {
    const item = meta[i]
    if (item.skip) {
      dropped += 1
      continue
    }
    if (!item.injected) {
      lastInjectedKey = ''
      kept.push(item.msg)
      continue
    }
    if (item.category) {
      if (lastCatIdx.get(item.category) !== i) {
        dropped += 1
        continue
      }
      const digest = hashFn(item.text)
      latestSnapshots.set(item.category, digest)
      lastInjectedKey = digest
      kept.push(item.msg)
      continue
    }
    if (item.text) {
      const key = hashFn(item.text)
      if (key === lastInjectedKey) {
        dropped += 1
        continue
      }
      lastInjectedKey = key
    }
    kept.push(item.msg)
  }

  return { kept, dropped, latestSnapshots }
}
