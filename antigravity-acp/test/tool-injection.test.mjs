import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { fileURLToPath } from 'node:url'

const MOCK_LOG = joinPath(tmpdir(), 'mock-acp-tool-injection.log')
const PLUGIN_STORE = joinPath(tmpdir(), 'plugin-store-tool-injection.json')
for (const file of [MOCK_LOG, PLUGIN_STORE]) { try { rmSync(file) } catch { /* fresh */ } }
writeFileSync(MOCK_LOG, '')

Object.assign(process.env, {
  DSH_AGY_ACP_COMMAND: `node "${fileURLToPath(new URL('./mock-agy-acp.mjs', import.meta.url))}"`,
  DSH_AGY_NO_TUNNEL: '1',
  DSH_AGY_LOCAL_FILE: joinPath(tmpdir(), 'dsh-agy-test-none.json'),
  DSH_AGY_MCP_PORT: '19990',
  DSH_AGY_PROMPT_TIMEOUT_MS: '20000',
  DSH_AGY_MAX_SESSIONS: '16',
  DSH_AGY_MAX_SESSIONS_HARD: '32',
  DSH_AGY_IDLE_MS: '600000',
  DSH_AGY_SWEEP_MS: '600000',
  MOCK_LOG,
  DSH_AGY_SESSION_STORE: PLUGIN_STORE,
})

const { apply, sanitizeSchema, toolFingerprint } = await import('../index.js')
const {
  DEFAULT_ALLOWED_BUILTIN_TOOLS,
  MANAGED_AGENT_MARKER,
  formatAttachmentHint,
  formatToolSummary,
  isAllowedBuiltinTool,
  resolveAllowedBuiltins,
  truncateToolDescription,
} = await import('../tools-policy.js')
const { ensureLocalBridgeAgent } = await import('../doctor/env.js')

let adapter
apply({
  effect: (fn) => fn(),
  get: () => undefined,
  logger: { info() {} },
  llm: { registerAdapter(_p, instance) { adapter = instance; return () => {} } },
})

const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}
const user = (id, text) => ({ role: 'user', id, content: [{ type: 'text', text }] })
const logText = () => { try { return readFileSync(MOCK_LOG, 'utf8') } catch { return '' } }
const promptLinesFrom = (offset) => logText().slice(offset).split('\n').filter((line) => line.includes('prompt-text')).join('\n')

async function runTurn(sessionId, messages, { tools = [], system = '' } = {}) {
  const out = { text: '', toolCalls: [], finish: undefined, failure: undefined }
  const stream = adapter.stream({
    provider: 'antigravity', model: 'gemini-4-hydrogen',
    messages, tools, sessionId, system, reasoningEffort: 'medium',
  })
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') out.text += chunk.text
    else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.toolCalls.push(chunk.block)
    else if (chunk.type === 'finish') out.finish = chunk.reason
  }
  return out
}

// -------------------------------- 1. Full tool description (no 800-char chop)
{
  const longDesc = 'PTC_START ' + 'Run TypeScript safely. '.repeat(180) + 'PTC_END_MARKER_4200'
  const hugeDesc = 'HUGE_START ' + 'x'.repeat(12000) + ' HUGE_END'
  const RUN_CODE = {
    name: 'run_code',
    description: longDesc,
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'program' },
        mode: { oneOf: [{ const: 'fast' }, { const: 'safe' }], description: 'mode' },
        note: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'optional note' },
      },
      required: ['code'],
    },
  }
  const HUGE_TOOL = {
    name: 'huge_tool',
    description: hugeDesc,
    parameters: { type: 'object', properties: {} },
  }
  const from = logText().length
  await runTurn('ti-desc', [user('u1', 'hello')], { tools: [RUN_CODE, HUGE_TOOL] })
  const chunk = logText().slice(from)
  const match = /mcpServers=(\[[^\n]+\])/.exec(chunk)
  const server = match ? JSON.parse(match[1])[0] : null
  const headers = Object.fromEntries((server?.headers ?? []).map((h) => [h.name, h.value]))
  const res = await fetch(server.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'list-1', method: 'tools/list', params: {} }),
  })
  const payload = await res.json()
  const listed = payload?.result?.tools ?? []
  const listedRun = listed.find((t) => t.name === 'run_code')
  const listedHuge = listed.find((t) => t.name === 'huge_tool')
  record(
    'tools/list preserves full 4200-char PTC run_code description without 800-char truncation',
    Boolean(listedRun && listedRun.description.includes('PTC_END_MARKER_4200') && listedRun.description.length === longDesc.length),
    `len=${listedRun?.description?.length ?? 0}/${longDesc.length}`,
  )
  record(
    'tools/list cleanly truncates extreme descriptions above TOOL_DESC_MAX with marker',
    Boolean(listedHuge && listedHuge.description.length <= 8000 && listedHuge.description.endsWith('…(truncated)')),
    `len=${listedHuge?.description?.length ?? 0}`,
  )
  record(
    'tools/list inputSchema preserves literal oneOf as enum and nullable anyOf as nullable string',
    listedRun?.inputSchema?.properties?.mode?.type === 'string' &&
    JSON.stringify(listedRun?.inputSchema?.properties?.mode?.enum) === JSON.stringify(['fast', 'safe']) &&
    listedRun?.inputSchema?.properties?.note?.type === 'string' &&
    listedRun?.inputSchema?.properties?.note?.nullable === true,
    JSON.stringify(listedRun?.inputSchema?.properties),
  )
}

// -------------------------------- 2. sanitizeSchema unit edge cases
{
  const constSchema = sanitizeSchema({ const: 'status', description: 'fixed action' })
  const mixedUnion = sanitizeSchema({ anyOf: [{ type: 'string' }, { type: 'number' }], description: 'id or count' })
  record(
    'sanitizeSchema converts const to single-value enum instead of bogus object',
    constSchema.type === 'string' && JSON.stringify(constSchema.enum) === JSON.stringify(['status']) && constSchema.description === 'fixed action',
    JSON.stringify(constSchema),
  )
  record(
    'sanitizeSchema preserves multi-type anyOf instead of overwriting with type:object',
    Array.isArray(mixedUnion.anyOf) && mixedUnion.anyOf.length === 2 && mixedUnion.type === undefined && mixedUnion.description === 'id or count',
    JSON.stringify(mixedUnion),
  )
  const trimmed = truncateToolDescription('line1\nline2\nline3\nline4\nline5', 24)
  record(
    'truncateToolDescription cuts cleanly within maxChars with ellipsis suffix',
    trimmed.length <= 24 && trimmed.endsWith('…(truncated)'),
    `len=${trimmed.length} val=${JSON.stringify(trimmed)}`,
  )
}

// -------------------------------- 3. System prompt not duplicated on Turn 1; updates forwarded on change
{
  const SYS_V1 = 'SYS_SENTINEL_ALPHA_9981'
  const SYS_V2 = 'SYS_SENTINEL_BETA_7742'
  const m1 = [user('s1', 'turn one question')]
  const off1 = logText().length
  await runTurn('ti-sys', m1, { system: SYS_V1 })
  const p1 = promptLinesFrom(off1)
  record(
    'Turn 1 does NOT duplicate options.system into user prompt when delivered via _meta',
    !p1.includes(SYS_V1) && p1.includes('turn one question'),
    `p1=${JSON.stringify(p1.slice(0, 180))}`,
  )

  const m2 = [...m1, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, user('s2', 'turn two question')]
  const off2 = logText().length
  await runTurn('ti-sys', m2, { system: SYS_V1 })
  const p2 = promptLinesFrom(off2)
  record(
    'Steady Turn 2 sends ZERO repetitive tool inventory and ZERO duplicate system prompt',
    !p2.includes('<harness_tools>') && !p2.includes('Available harness tools:') && !p2.includes(SYS_V1) && p2.includes('turn two question'),
    `p2=${JSON.stringify(p2.slice(0, 180))}`,
  )

  const m3 = [...m2, { role: 'assistant', content: [{ type: 'text', text: 'ok2' }] }, user('s3', 'turn three question')]
  const off3 = logText().length
  await runTurn('ti-sys', m3, { system: SYS_V2 })
  const p3 = promptLinesFrom(off3)
  record(
    'Changed options.system mid-session IS forwarded in-band with clean separation',
    p3.includes(SYS_V2) && p3.includes('turn three question'),
    `p3=${JSON.stringify(p3.slice(0, 180))}`,
  )
}

// -------------------------------- 4. Compact Turn 1 inventory & rich toolDelta + schema-aware fingerprint
{
  const TOOL_1 = { name: 'alpha', description: 'Alpha tool', parameters: { type: 'object', properties: {} } }
  const TOOL_2 = {
    name: 'search_docs',
    description: 'Search indexed project documentation.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer' },
      },
      required: ['query'],
    },
  }
  const m1 = [user('d1', 'hello world')]
  const off1 = logText().length
  await runTurn('ti-delta', m1, { tools: [TOOL_1] })
  const p1 = promptLinesFrom(off1)
  record(
    'Turn 1 tool inventory is compact, XML-delimited, and does not repeat the 280-char read_file essay',
    p1.includes('<harness_tools>') && p1.includes('</harness_tools>') && !p1.includes('BMP/HEIC/HEIF/TIFF'),
    `p1=${JSON.stringify(p1.slice(0, 220))}`,
  )

  const m2 = [...m1, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, user('d2', 'now search docs')]
  const off2 = logText().length
  await runTurn('ti-delta', m2, { tools: [TOOL_1, TOOL_2] })
  const p2 = promptLinesFrom(off2)
  record(
    'Mid-session toolDelta includes parameter signature and description for newly added tools',
    p2.includes('<harness_tool_update>') && p2.includes('search_docs(query: string, limit?: integer)') && p2.includes('Search indexed project documentation.'),
    `p2=${JSON.stringify(p2.slice(0, 260))}`,
  )

  const fpA = toolFingerprint([TOOL_2])
  const fpB = toolFingerprint([{ ...TOOL_2, description: 'Updated description' }])
  const fpC = toolFingerprint([{ ...TOOL_2, parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }])
  record(
    'toolFingerprint detects description and parameter schema changes even with same tool name',
    fpA !== fpB && fpA !== fpC && fpB !== fpC,
    `${fpA} / ${fpB} / ${fpC}`,
  )
  const summary = formatToolSummary(TOOL_2)
  record(
    'formatToolSummary produces readable typed signature',
    summary === 'search_docs(query: string, limit?: integer) — Search indexed project documentation.',
    summary,
  )
}

// -------------------------------- 5. Strict runtime permission gate (no substring bypass)
{
  const allowed = new Set(DEFAULT_ALLOWED_BUILTIN_TOOLS)
  const okCases = [
    isAllowedBuiltinTool({ toolName: 'generate_image' }, allowed),
    isAllowedBuiltinTool({ toolName: 'default_api:search_web', title: 'Search web' }, allowed),
    isAllowedBuiltinTool({ name: 'read_file' }, allowed),
    isAllowedBuiltinTool({ title: 'read_file' }, allowed),
  ]
  const blockedCases = [
    isAllowedBuiltinTool({ toolName: 'run_command', title: 'cat read_file.py' }, allowed),
    isAllowedBuiltinTool({ toolName: 'write_or_read_file' }, allowed),
    isAllowedBuiltinTool({ title: 'Execute read_file command' }, allowed),
    isAllowedBuiltinTool({ toolName: 'my_search_web_wrapper' }, allowed),
    isAllowedBuiltinTool({ toolName: 'manage_task' }, allowed),
    isAllowedBuiltinTool({ toolName: 'list_resources' }, allowed),
  ]
  record(
    'isAllowedBuiltinTool allows exact whitelisted tools (including known namespaces)',
    okCases.every(Boolean),
    JSON.stringify(okCases),
  )
  record(
    'isAllowedBuiltinTool blocks substring lookalikes and command titles mentioning whitelisted names',
    blockedCases.every((v) => v === false),
    JSON.stringify(blockedCases),
  )
  const pdfNative = formatAttachmentHint({ name: 'paper.pdf', hostPath: '/tmp/paper.pdf', allowedTools: ['read_file'] })
  const pdfNoNative = formatAttachmentHint({ name: 'paper.pdf', hostPath: '/tmp/paper.pdf', allowedTools: [] })
  const audioNative = formatAttachmentHint({ name: 'voice.m4a', hostPath: '/tmp/voice.m4a', allowedTools: ['read_file'] })
  record(
    'formatAttachmentHint routes PDF/audio to native read_file only when read_file is whitelisted',
    pdfNative.includes('whitelisted built-in `read_file`') && audioNative.includes('whitelisted built-in `read_file`') && !pdfNoNative.includes('read_file') && pdfNoNative.includes('Inspect it with a harness tool'),
    'multimodal attachment routing ok',
  )
  record(
    'resolveAllowedBuiltins honors configured list and DSH_AGY_ALLOWED_BUILTINS=none',
    JSON.stringify(resolveAllowedBuiltins({ configured: ['generate_image'], env: {} })) === JSON.stringify(['generate_image']) &&
    JSON.stringify(resolveAllowedBuiltins({ configured: ['generate_image'], env: { DSH_AGY_ALLOWED_BUILTINS: 'none' } })) === JSON.stringify([]),
    'configured + env override ok',
  )
}

// -------------------------------- 6. ensureLocalBridgeAgent auto-sync + empty mcp_config.json + custom preservation
{
  const tmpHome = mkdtempSync(joinPath(tmpdir(), 'dsh-agy-bridge-sync-'))
  try {
    const f1 = ensureLocalBridgeAgent({ agyHome: tmpHome, screenshotDir: 'C:/shots' })
    const md1 = readFileSync(f1, 'utf8')
    const mcpCfgPath = joinPath(tmpHome, 'config', 'mcp_config.json')
    record(
      'ensureLocalBridgeAgent creates managed dsh-bridge.md and isolated empty mcp_config.json',
      md1.includes(MANAGED_AGENT_MARKER) && md1.includes('C:/shots') && existsSync(mcpCfgPath) && readFileSync(mcpCfgPath, 'utf8') === '',
      `file=${f1}`,
    )

    // Updating allowedTools auto-syncs managed file
    ensureLocalBridgeAgent({ agyHome: tmpHome, allowedTools: ['generate_image'], screenshotDir: 'C:/shots' })
    const md2 = readFileSync(f1, 'utf8')
    record(
      'ensureLocalBridgeAgent auto-updates managed dsh-bridge.md when whitelist changes',
      md2.includes('- generate_image') && !md2.includes('- search_web') && !md2.includes('- read_file'),
      'managed sync ok',
    )

    // Legacy v5.6 auto-generated file also upgrades cleanly
    writeFileSync(f1, [
      '---',
      'name: dsh-bridge',
      'description: "DeepSeek Harness primary-model bridge: harness MCP tools + whitelisted Antigravity built-in tools"',
      'tools:',
      '  - generate_image',
      'excludeDefaultComponents: true',
      '---',
      '',
      'You are the primary model of a DeepSeek Harness (DSH) session.',
    ].join('\n'), 'utf8')
    ensureLocalBridgeAgent({ agyHome: tmpHome, allowedTools: ['generate_image', 'read_file'] })
    const mdLegacyUpgraded = readFileSync(f1, 'utf8')
    record(
      'ensureLocalBridgeAgent upgrades legacy v5.5/v5.6 auto-generated dsh-bridge.md',
      mdLegacyUpgraded.includes(MANAGED_AGENT_MARKER) && mdLegacyUpgraded.includes('- read_file'),
      'legacy upgrade ok',
    )

    // Custom hand-authored file is preserved untouched
    const customBody = '---\nname: dsh-bridge\ndescription: "My personal custom agent"\n---\n\nCustom user rules only.\n'
    writeFileSync(f1, customBody, 'utf8')
    ensureLocalBridgeAgent({ agyHome: tmpHome, allowedTools: ['generate_image', 'search_web', 'read_file'] })
    record(
      'ensureLocalBridgeAgent preserves custom hand-authored dsh-bridge.md untouched',
      readFileSync(f1, 'utf8') === customBody,
      'custom preserved',
    )
  } finally {
    try { rmSync(tmpHome, { recursive: true, force: true }) } catch { /* cleanup */ }
  }
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  console.log('FAILURES:')
  for (const item of failed) console.log(` - ${item.name}: ${item.detail}`)
  process.exitCode = 1
}
setTimeout(() => process.exit(process.exitCode ?? 0), 300)
