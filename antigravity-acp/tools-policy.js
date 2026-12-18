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

export const MANAGED_AGENT_MARKER = '<!-- dsh-antigravity-acp:managed v2 -->'

const BUILTIN_TOOL_DOCS = Object.freeze({
  generate_image: {
    short: '`generate_image` (generate/edit images directly, up to 3 reference images)',
    detail: '- `generate_image`: Use directly when the user asks to generate or edit images (supports up to 3 reference images via `image_paths`). Present the result with `![description](/absolute/path.png)` or copy it into the workspace if requested.',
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
export function isAllowedBuiltinTool(toolCallOrName, allowedTools = DEFAULT_ALLOWED_BUILTIN_TOOLS) {
  const allowedSet = allowedTools instanceof Set ? allowedTools : new Set(allowedTools)
  if (allowedSet.size === 0) return false
  let raw = ''
  if (typeof toolCallOrName === 'string') {
    raw = toolCallOrName
  } else if (toolCallOrName !== null && typeof toolCallOrName === 'object') {
    // Prefer explicit toolName / name; only fall back to title when neither exists
    // and the title itself is a bare identifier (no spaces or command arguments).
    const explicit = toolCallOrName.toolName ?? toolCallOrName.name
    if (explicit !== undefined && String(explicit).trim() !== '') {
      raw = String(explicit)
    } else {
      const title = String(toolCallOrName.title ?? '').trim()
      if (/^[a-zA-Z0-9_.:-]+$/.test(title)) raw = title
    }
  }
  const normalized = normalizeBuiltinToolName(raw)
  return normalized !== '' && allowedSet.has(normalized)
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

  // 1. Convert `const` to `{ type, enum: [value] }`
  if (Object.prototype.hasOwnProperty.call(node, 'const') && node.const !== null) {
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

  const out = {}
  for (const [key, value] of Object.entries(node)) {
    if (!SCHEMA_KEYS.has(key)) continue
    if (key === 'type') {
      const names = (Array.isArray(value) ? value : [value]).filter((entry) => typeof entry === 'string' && entry.toLowerCase() !== 'null')
      if (names.length === 0) continue
      out.type = names[0]
      if (Array.isArray(value) && names.length !== value.length) out.nullable = true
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
  if (text.includes('<!-- dsh-antigravity-acp:managed')) return true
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
const OFFICE_EXTS = new Set(['.docx', '.pptx', '.xlsx', '.doc', '.ppt', '.xls'])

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
} = {}) {
  if (!hostPath) return `[file ${name}]`
  const ext = extOf(name) || extOf(hostPath)
  const mime = String(mediaType || '').trim()
  const allowedSet = allowedTools instanceof Set ? allowedTools : new Set(allowedTools)
  if (allowedSet.has('read_file') && (NATIVE_MULTIMODAL_EXTS.has(ext) || NATIVE_MULTIMODAL_MIMES.test(mime))) {
    return `[file ${name} -> ${hostPath}] The user attached this multimodal file; it exists at that absolute path. Inspect it directly with the whitelisted built-in \`read_file\` tool (native multimodal input) instead of guessing.`
  }
  if (DSH_IMAGE_EXTS.has(ext) || DSH_IMAGE_MIMES.test(mime)) {
    return `[file ${name} -> ${hostPath}] The user attached this image; it exists at that absolute path. Inspect it with a harness tool (\`read_image\`) instead of guessing.`
  }
  if (OFFICE_EXTS.has(ext)) {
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
