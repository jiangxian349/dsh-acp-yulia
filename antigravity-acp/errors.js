/**
 * Centralized Chinese user-facing error translator and quota label normalizer
 * for all Antigravity ACP chat-window errors, quota errors, and empty turns.
 *
 * Important DSH UI compatibility note:
 * DSH `dsh-client-ui-chat` overwrites `failure.message` with short built-in
 * strings whenever `failure.code` is `AUTH` ("API 密钥无效") or `QUOTA`
 * ("当前请求的额度已用尽"). Returning `INVALID_CREDENTIAL` for Antigravity
 * OAuth failures and `RATE_LIMIT` for 429/resource/quota exhaustion keeps
 * DSH taxonomy valid while ensuring our detailed Chinese explanation, cause,
 * and recovery steps are actually rendered in the chat window.
 */

const FORBIDDEN_DSH_CODES = new Set([
  'AUTH',
  'QUOTA',
  'ACCOUNT_QUOTA',
  'ACCOUNT_SIGNED_OUT',
  'ACCOUNT_SIGN_IN_REQUIRED',
])

/** Normalize upstream English quota window labels into pure Chinese. */
export function formatQuotaWindowLabel(windowKind, rawLabel = '') {
  const kind = String(windowKind ?? '').trim().toLowerCase()
  const raw = String(rawLabel ?? '').trim()
  if (kind === '5h' || /five\s*hour|5\s*h/i.test(raw)) return '五小时额度'
  if (kind === 'weekly' || /week/i.test(raw)) return '周额度'
  if (raw && !/[a-zA-Z]{3,}/.test(raw)) return raw
  return '订阅额度'
}

/** Normalize upstream quota model-group headings into clear Chinese. */
export function formatQuotaGroupName(rawName = '') {
  const raw = String(rawName ?? '').trim()
  if (!raw) return '默认模型额度'
  if (/claude/i.test(raw) && /gpt/i.test(raw)) return 'Claude 与 GPT 模型'
  if (/claude/i.test(raw)) return 'Claude 模型'
  if (/gemini/i.test(raw)) return 'Gemini 模型'
  if (/^quota$/i.test(raw)) return '订阅额度'
  return raw
}

/** Translate ACP stopReason identifiers into Chinese descriptions. */
export function translateStopReason(stopReason) {
  const key = String(stopReason ?? '').trim().toLowerCase()
  switch (key) {
    case 'end_turn':
    case 'stop': return '正常结束'
    case 'max_tokens':
    case 'max_token':
    case 'length': return '达到单轮最大输出长度'
    case 'cancelled':
    case 'canceled': return '请求被中止'
    case 'refusal':
    case 'safety':
    case 'content_filter': return '触发安全或内容策略拦截'
    case 'recitation': return '触发版权或引用内容复述限制'
    case 'malformed_function_call': return '模型生成的工具调用格式异常'
    case 'pause_turn': return '模型主动暂停本轮生成'
    case 'tool_use':
    case 'tool_calls': return '等待工具调用'
    case '':
    case 'unknown': return '未知结束状态'
    default: return `上游返回状态（${stopReason}）`
  }
}

/** Build a detailed Chinese message when agy finishes a turn with zero visible content. */
export function formatEmptyTurnMessage({ stopReason = 'unknown', tried = [], reasoningChars = 0 } = {}) {
  const uniqueTried = [...new Set((tried ?? []).map((s) => String(s ?? '').trim()).filter(Boolean))].slice(0, 4)
  const stopKey = String(stopReason ?? '').trim().toLowerCase()
  if (uniqueTried.length === 0 && (stopKey === 'safety' || stopKey === 'refusal' || stopKey === 'content_filter')) {
    return `【内容触发安全或策略拦截】模型因安全或内容合规策略拦截了本次输出，未返回可见正文。\n原因：上游返回了「${translateStopReason(stopReason)}」，本轮生成内容被安全过滤器或内容策略阻止。\n修复方法：请调整提问表述、移除可能触发审查的文本或附件后重新发送；此类拦截无需反复直接重试或执行 /compact。`
  }
  if (uniqueTried.length === 0 && stopKey === 'recitation') {
    return `【内容触发引用复述限制】模型输出因命中版权或引用复述限制被上游中止，未返回可见正文。\n原因：上游返回了「${translateStopReason(stopReason)}」，上游阻止了疑似原样复述受保护文本的内容。\n修复方法：请改为要求模型用自己的话总结、改写或仅提供思路要点后重新发送。`
  }
  const cause = uniqueTried.length > 0
    ? `模型尝试调用已被本插件禁用的 Antigravity 内置工具（${uniqueTried.join('、')}），导致本轮未产出有效回复。`
    : reasoningChars > 0
      ? `模型仅产生了内部思考内容，未输出可见正文（结束状态：${translateStopReason(stopReason)}）。`
      : `上游返回了空响应，没有生成任何可见文字或工具调用（结束状态：${translateStopReason(stopReason)}）。`
  const fix = uniqueTried.length > 0
    ? '1. 直接重发一次指令即可（通常会改用 DSH 本地工具执行）；2. 若反复出现，可在指令中明确提示“请直接回答或使用 DSH 提供的工具”。'
    : '1. 直接重新发送一次消息重试；2. 若连续出现空回复，可先执行 /compact 压缩上下文、切换其他模型，或打开「设置 → Antigravity 订阅」点击「立即诊断」。'
  return `【本轮未收到模型输出】模型结束了本轮生成，但没有返回可见内容。\n原因：${cause}\n修复方法：${fix}`
}

/** Translate common low-level network / OS / HTTP fragments into Chinese phrases. */
export function translateTechnicalFragment(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  if (/HTTP 代理而非 SOCKS5|SOCKS5 代理而非 HTTP/i.test(text)) return '代理协议前缀与端口实际协议不匹配（HTTP 与 SOCKS5 写反）'
  if (/SOCKS5?\s*代理.*认证/i.test(text)) return 'SOCKS5 代理用户名或密码认证失败'
  if (/\b407\b|proxy authentication required/i.test(text)) return '代理服务器要求身份认证（HTTP 407）'
  if (/ECONNREFUSED/i.test(text)) return '目标端口拒绝连接（本地代理或服务未启动）'
  if (/ECONNRESET|socket hang up/i.test(text)) return '网络连接被对端意外断开'
  if (/ETIMEDOUT|timed? ?out|deadline/i.test(text)) return '网络连接或等待响应超时'
  if (/ENOTFOUND|no such host|EAI_AGAIN/i.test(text)) return '域名解析失败（DNS 或代理不可用）'
  if (/EHOSTUNREACH|ENETUNREACH|network is unreachable/i.test(text)) return '网络路由不可达'
  if (/EPIPE|broken pipe/i.test(text)) return '底层进程通信管道已断开'
  if (/ENOENT|binary_missing/i.test(text)) return '找不到目标程序或文件'
  if (/EACCES|EPERM/i.test(text)) return '缺少文件或端口访问权限'
  if (/EADDRINUSE/i.test(text)) return '本地监听端口已被其他程序占用'
  if (/CERT_|ERR_SSL|EPROTO|certificate|tls|handshake/i.test(text)) return 'TLS 安全握手、SSL 协议或证书校验失败'
  if (/\bEOF\b|empty response|unexpected end|stream closed|stream terminated/i.test(text)) return '网络数据流意外中断'
  if (/proxyconnect|bad proxy/i.test(text)) return '代理服务器配置无效或建立隧道失败'
  if (/socks5?|\bsocks\b/i.test(text)) return 'SOCKS 代理握手或转发失败'
  if (/fetch failed/i.test(text)) return 'HTTP 网络请求发送失败'
  const httpMatch = /\bHTTP\s*(\d{3})\b|\bcode\s*(\d{3})\b/i.exec(text)
  if (httpMatch) {
    const status = httpMatch[1] || httpMatch[2]
    const map = {
      400: '请求参数无效（HTTP 400）',
      401: '身份认证未通过（HTTP 401）',
      403: '访问权限被拒绝或地区受限（HTTP 403）',
      404: '请求的模型或接口不存在（HTTP 404）',
      407: '代理服务器要求身份认证（HTTP 407）',
      408: '服务端等待请求超时（HTTP 408）',
      413: '请求内容体积超出上限（HTTP 413）',
      429: '请求频率超限或配额不足（HTTP 429）',
      500: '上游服务器内部错误（HTTP 500）',
      502: '上游网关异常（HTTP 502）',
      503: '上游服务暂时不可用或过载（HTTP 503）',
      504: '上游网关响应超时（HTTP 504）',
    }
    if (map[status]) return map[status]
  }
  return ''
}

function buildMessage(title, summary, cause, fix) {
  return `【${title}】${summary}\n原因：${cause}\n修复方法：${fix}`
}

function diagnosisNote(diagnosis, { retriedAfterRepair = false } = {}) {
  if (!diagnosis) return ''
  if (retriedAfterRepair && diagnosis.repaired) {
    return `已自动执行一次诊断修复（${diagnosis.summary || '链路修复'}）并重试一次，但仍未成功。`
  }
  if (diagnosis.repaired) {
    return `已自动执行一次诊断修复（${diagnosis.summary || '链路修复'}），直接重发即可继续。`
  }
  if (diagnosis.rootCause === 'healthy') {
    return '自动诊断已确认本机代理、Google 接口、agy 登录态与 ACP 进程均正常，属于上游临时异常。'
  }
  if (diagnosis.summary) {
    return `自动诊断结果：${diagnosis.summary}。`
  }
  return ''
}

/** Extract upstream reset duration hints such as "reset after 2h 15m" into Chinese. */
function extractResetHint(raw) {
  const text = String(raw ?? '')
  const m = /(?:resets?|will\s+reset|try\s+again)\s+(?:after|in)\s+([^.,;\n\r]+)/i.exec(text)
  if (!m) return ''
  const span = m[1].trim()
  if (!span) return ''
  const unitRe = /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi
  const parts = []
  let match
  while ((match = unitRe.exec(span)) !== null) {
    const val = Number(match[1])
    if (!Number.isFinite(val) || val <= 0) continue
    const unit = match[2].toLowerCase()
    if (unit.startsWith('d')) parts.push(`${val} 天`)
    else if (unit.startsWith('h')) parts.push(`${val} 小时`)
    else if (unit.startsWith('m')) parts.push(`${val} 分钟`)
    else if (unit.startsWith('s')) parts.push(`${val} 秒`)
  }
  if (parts.length > 0) return `上游提示预计约 ${parts.join(' ')} 后重置。`
  return `上游提示将在 ${span.slice(0, 48)} 后重置。`
}

/** Translate quota / subscription badge errors into clear Chinese with cause and fix. */
export function formatQuotaError(rawError) {
  const text = String(rawError ?? '').trim()
  if (!text) return '读取订阅额度失败（原因未知，请单击重试或打开设置页执行诊断）'
  if (/\b407\b|proxy[\s_-]?auth|SOCKS5 代理.*认证|HTTP 代理而非 SOCKS5|SOCKS5 代理而非 HTTP/i.test(text)) {
    if (/修复[：:]/.test(text)) return text
    return '代理配置或认证异常（原因：自定义代理协议写反或认证失败；修复：打开「设置 → Antigravity 订阅 → 代理与节点优先级」检查自定义代理地址并测试连通）'
  }
  // Already clear Chinese with actionable guidance
  if (/[\u4e00-\u9fff]{4,}/.test(text) && !/^HTTP\s*\d+/i.test(text) && !/^bridge\s/i.test(text) && !/^empty ACP/i.test(text)) {
    return text
  }
  if (/not signed in|not logged in|invalid_grant|unauthenticated|authentication required|agy login|\b401\b/i.test(text)) {
    return 'agy 登录状态已失效（原因：Google 授权已过期；修复：请在终端运行 agy login 登录后单击重试）'
  }
  if (/ENOENT|binary_missing/i.test(text)) {
    return '未找到本机 agy 程序（原因：未安装或不在 PATH 中；修复：安装 Antigravity CLI 或在配置中指定 agyBinary）'
  }
  if (/empty ACP \/usage output/i.test(text)) {
    return '读取额度返回空结果（原因：底层 agy 进程尚未返回额度信息；修复：请稍后单击重试，或在设置页执行「立即诊断」）'
  }
  if (/quota bridge is not configured|quota credential is not configured/i.test(text)) {
    return '远端额度桥未配置（原因：缺少 quotaUrl 或额度凭证；修复：在本地配置文件补齐配置或改用本机模式）'
  }
  if (/bridge .* returned HTTP\s*(\d+)/i.test(text)) {
    const code = /HTTP\s*(\d+)/i.exec(text)?.[1] ?? ''
    return `远端额度接口返回异常状态 ${code}（原因：远端额度桥异常或鉴权失败；修复：检查远端服务状态与凭证后重试）`
  }
  if (/timed? ?out|timeout|deadline|aborted/i.test(text)) {
    return '查询额度超时（原因：代理节点延迟过高或连接中断；修复：请单击重试，或在「设置 → Antigravity 订阅 → 代理与节点优先级」测速切换节点或调整代理模式）'
  }
  if (/failed to fetch|networkerror|econnrefused|econnreset|eof|proxy|socks|tls|ssl|eproto|certificate|socket|broken pipe|stream closed|stream terminated|HTTP\s*50[234]/i.test(text)) {
    return '额度接口连接失败（原因：本地服务或代理节点暂不可达；修复：打开「设置 → Antigravity 订阅 → 代理与节点优先级」检查代理模式或点击「诊断并修复」）'
  }
  const httpM = /^HTTP\s*(\d{3})/i.exec(text)
  if (httpM) {
    return `额度接口请求失败（HTTP ${httpM[1]}；原因：插件接口返回异常；修复：单击重试或在设置页点击「诊断并修复」）`
  }
  const frag = translateTechnicalFragment(text)
  return frag
    ? `读取订阅额度失败（原因：${frag}；修复：单击重试或在「设置 → Antigravity 订阅」点击「诊断并修复」）`
    : '读取订阅额度失败（原因：上游返回了未识别的异常；修复：单击重试或在「设置 → Antigravity 订阅」点击「诊断并修复」）'
}

/**
 * Translate any chat-turn failure into a DSH-compatible `{ code, message }`
 * object with detailed Chinese summary, cause, and actionable fix steps.
 */
export function formatChatFailure(error, { diagnosis = null, retriedAfterRepair = false, isLocal = true, model = '' } = {}) {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const trimmed = raw.trim()
  const rpcCode = error?.rpcCode
  const diagRoot = diagnosis?.rootCause ?? ''
  const diagExtra = diagnosisNote(diagnosis, { retriedAfterRepair })
  const loginCmd = diagnosis?.layers?.l3_auth?.loginCommand || 'agy login'
  const isPowerShellCmd = /\$env:/i.test(loginCmd)
  const shellHint = isPowerShellCmd ? '在 PowerShell 中运行' : '在终端运行'
  const repairedPendingRetry = Boolean(diagnosis?.repaired && !retriedAfterRepair)
  const withRepairedFix = (defaultFix, followUp = '若重发后仍失败，再打开「设置 → Antigravity 订阅」查看诊断详情或调整代理节点与模式。') => (
    repairedPendingRetry
      ? `1. 自动诊断修复已完成，直接重新发送当前消息即可继续；2. ${followUp}`
      : defaultFix
  )

  // 1. User or runtime abort / cancellation
  if (trimmed === 'aborted' || trimmed === 'cancelled' || trimmed === 'canceled' || error?.code === 'ABORTED' || error?.name === 'AbortError' || /\bAbortError\b/.test(trimmed)) {
    return {
      code: 'ABORTED',
      message: buildMessage(
        '对话已中止',
        '本轮回复在完成前被取消。',
        '你手动点击了停止，或当前请求被上层任务中断。',
        '如需继续，直接重新发送消息即可。',
      ),
    }
  }

  // 1b. Fail-closed empty response from auxiliary calls (e.g., DSH compaction)
  if (error?.code === 'EMPTY_RESPONSE' || error?.emptyAuxiliaryResponse) {
    return {
      code: 'SERVER',
      message: trimmed || formatEmptyTurnMessage(),
    }
  }

  // 1c. Already formatted by us (placed early to prevent secondary re-classification)
  if (trimmed.includes('原因：') && trimmed.includes('修复方法：')) {
    const safeCode = typeof error?.code === 'string' && !FORBIDDEN_DSH_CODES.has(error.code) ? error.code : 'SERVER'
    return {
      code: safeCode,
      message: diagExtra && !trimmed.includes('自动诊断') ? `${trimmed}\n补充诊断：${diagExtra}` : trimmed,
    }
  }

  // 2. Doctor proved proxy/network failure as the root cause (takes priority over misleading 401/EOF)
  if (diagRoot === 'proxy_down') {
    const detail = diagnosis?.layers?.l1_infra?.detail || '未检测到运行中的本地代理端口'
    return {
      code: 'TRANSPORT',
      message: buildMessage(
        '本地代理未启动',
        '无法通过当前代理通道访问 Google AI 服务。',
        `自动诊断检测到本地代理不可用（${detail}）。`,
        '1. 打开「设置 → Antigravity 订阅 → 代理与节点优先级」，按需选择「独享节点」「借用后台 Clash」「自定义代理」或「直连」模式（免开系统代理）；2. 若选择借用外部代理（如 Clash Verge / v2rayN），请先确认其后台运行后点击「诊断并修复」，完成后重试对话。',
      ),
    }
  }
  if (diagRoot === 'proxy_all_failed' || diagRoot === 'proxy_unreachable') {
    const detail = diagnosis?.layers?.l2_network?.detail || '当前代理节点无法连通 Google AI 接口'
    return {
      code: 'TRANSPORT',
      message: buildMessage(
        '代理节点无法连通 Google',
        '当前代理线路无法访问 Antigravity 上游接口。',
        `自动诊断结果：${detail}。`,
        '1. 打开「设置 → Antigravity 订阅 → 代理与节点优先级」，点击「Google 测速」切换至可用节点（如美/日/新/台），或按需切换为「独享节点 / 借用 Clash / 自定义代理 / 直连」模式（免开系统代理）；2. 确认订阅有效且本机网络通畅后重试。',
      ),
    }
  }

  // 2b. Proxy authentication failure (HTTP 407 / SOCKS5 auth) or HTTP/SOCKS5 protocol mismatch
  const isProxyProtocolMismatch = /HTTP 代理而非 SOCKS5|SOCKS5 代理而非 HTTP/i.test(trimmed)
  const isProxyAuthError = /\b407\b|proxy[\s_-]?auth(?:entication)?(?:\s+(?:required|failed|error))?|SOCKS5 代理.*认证/i.test(trimmed)
  if (isProxyProtocolMismatch || isProxyAuthError) {
    return {
      code: 'TRANSPORT',
      message: isProxyProtocolMismatch
        ? buildMessage(
          '代理协议配置不匹配',
          '自定义代理地址的协议前缀与目标端口实际协议不一致（HTTP 与 SOCKS5 写反）。',
          `${/[\u4e00-\u9fff]{4,}/.test(trimmed) ? trimmed : '代理协议前缀配置错误导致隧道握手失败'}。${diagExtra ? ` ${diagExtra}` : ''}`.trim(),
          '1. 打开「设置 → Antigravity 订阅 → 代理与节点优先级」，检查自定义代理地址并点击「测试连通」，按提示一键修正为正确的 http://、https:// 或 socks5:// 前缀后保存；2. 也可切换为「独享节点」「借用后台 Clash」或「直连」模式（免开系统代理）。',
        )
        : buildMessage(
          '代理服务器认证失败（HTTP 407）',
          '代理服务器拒绝了当前连接凭证，未能转发请求到 Google Antigravity。',
          '当前自定义代理（HTTP/HTTPS/SOCKS5）要求身份认证，但地址中缺少用户名密码或凭证有误（注意：这是代理认证问题，并非 Google OAuth 登录失效）。' + (diagExtra ? ` ${diagExtra}` : ''),
          '1. 打开「设置 → Antigravity 订阅 → 代理与节点优先级」，核对自定义代理地址中的用户名和密码后点击「测试连通」并保存；2. 若无需使用认证代理，可切换为「独享节点」「借用后台 Clash」或「直连」模式（免开系统代理）。',
        ),
    }
  }

  // 3. Antigravity OAuth login expired / unauthenticated (explicitly excludes proxy auth)
  // NOTE: Use INVALID_CREDENTIAL (NOT AUTH) so DSH chat UI does NOT replace
  // this detailed message with "API 密钥无效".
  if (
    !isProxyAuthError
    && (
      diagRoot === 'auth_required'
      || rpcCode === -32000
      || /authentication required|unauthenticated|unauthorized|\b401\b|invalid_grant|not signed in|not logged in|no saved credentials|token expired|please run.*agy login/i.test(trimmed)
    )
  ) {
    const cause = diagRoot === 'auth_required'
      ? '自动诊断已确认代理与 Google 接口连通正常，但本机 agy 命令行登录凭证已失效（注意：这是 Google OAuth 登录失效，并非 DeepSeek API 密钥错误）。'
      : isLocal
        ? '本机 Antigravity CLI（agy）尚未登录，或 Google OAuth 登录凭证已过期/被吊销。'
        : '远端 SSH 主机上的 Antigravity CLI（agy）未登录，或登录凭证已失效。'
    const fix = isLocal
      ? `1. ${shellHint} \`${loginCmd}\` 重新完成 Google 账号登录授权；2. 登录成功后返回对话直接重试，或在「设置 → Antigravity 订阅」点击「立即诊断」确认登录状态。`
      : '1. 登录远端 SSH 主机并在终端运行 `agy login` 重新授权；2. 完成后直接返回本对话重试。'
    return {
      code: 'INVALID_CREDENTIAL',
      message: buildMessage('Antigravity 登录状态已失效', '无法通过上游身份校验，请重新授权登录。', cause, fix),
    }
  }

  // 3b. Account suspended / disabled / Terms of Service restriction (distinct from region 403)
  if (/account\s+suspended|account\s+disabled|account\s+banned|terms\s+of\s+service|tos\s+violation/i.test(trimmed)) {
    const switchFix = isLocal
      ? `${shellHint} \`${loginCmd}\` 切换为其他正常账号后重试。`
      : '在远端主机运行 `agy login` 切换为其他正常账号后重试。'
    return {
      code: 'INVALID_CREDENTIAL',
      message: buildMessage(
        'Google 账号访问受限',
        'Google 上游因账号状态或服务条款限制拒绝了本次请求。',
        '当前登录的 Google 账号可能已被暂停、受限，或触发了服务条款合规检查，通常并非代理出口地区问题。' + (diagExtra ? ` ${diagExtra}` : ''),
        `1. 请在浏览器登录当前 Google 账号查看安全通知、服务条款或订阅状态；2. 如需更换账号，请${switchFix}`,
      ),
    }
  }

  // 4. Region / permission / subscription restriction (403)
  if (/PERMISSION_DENIED|\b403\b|forbidden|unsupported region|location is not supported|not available in your country/i.test(trimmed)) {
    return {
      code: 'INVALID_CREDENTIAL',
      message: buildMessage(
        '访问被拒绝或地区受限（HTTP 403）',
        'Google 上游拒绝了本次模型调用请求。',
        '当前代理出口 IP 位于不支持 Google AI 的地区（如香港或部分机房节点），或当前 Google 账号未开通/暂不支持该模型权限。' + (diagExtra ? ` ${diagExtra}` : ''),
        '1. 打开「设置 → Antigravity 订阅 → 代理与节点优先级」，切换至美国、日本、新加坡或台湾等支持地区的节点；2. 若切换节点后仍报 403，请确认当前账号的 Google AI Pro 订阅状态正常。',
      ),
    }
  }

  // 5. Context window / token / payload size exceeded
  if (/context[_\s-]?length|context[_\s-]?window|maximum context|token limit|too many tokens|input exceeds|prompt is too long|payload size exceeds|max_input_tokens|payload too large|\b413\b/i.test(trimmed)) {
    return {
      code: 'CONTEXT_WINDOW_EXCEEDED',
      message: buildMessage(
        '上下文长度超出上限',
        '当前对话历史与附件总大小超过了模型允许的输入窗口。',
        '会话累计轮次较多、粘贴了超大文本/日志，或附带了过多高清图片导致单次输入超限。',
        '1. 在输入框发送 /compact 压缩历史上下文后再继续；2. 移除过大的文件/图片附件；3. 或直接新建一个干净会话继续任务。',
      ),
    }
  }

  // 6. Upstream model capacity / rate limit / quota exhaustion (429)
  // NOTE: Use RATE_LIMIT (NOT QUOTA) so DSH chat UI renders our full Chinese guidance
  // instead of overwriting it with the bare "当前请求的额度已用尽".
  const isDiskQuota = /\b(?:disk|storage|filesystem|file\s*system|edquot|no\s+space)\b.*\bquota\b|\bquota\b.*\b(?:disk|storage|filesystem)\b|disk\s+quota\s+exceeded/i.test(trimmed)
  const resetHint = extractResetHint(trimmed)
  if (/MODEL_CAPACITY_EXHAUSTED|overloaded|high demand|model capacity|exhausted\s+your\s+capacity|capacity\s+exhausted/i.test(trimmed)) {
    return {
      code: 'RATE_LIMIT',
      message: buildMessage(
        '上游模型算力临时拥挤',
        `当前模型${model ? `（${model}）` : ''}服务端负载过高，暂时无法分配算力。`,
        `Google 服务端该模型集群当前处于高峰拥堵状态，通常并非你的订阅额度耗尽。${resetHint ? ` ${resetHint}` : ''}${diagExtra ? ` ${diagExtra}` : ''}`.trim(),
        '1. 等待 15–60 秒后直接重试；2. 若急需继续，可在输入框右侧临时切换至其他可用模型。',
      ),
    }
  }
  if (!isDiskQuota && /QUOTA_EXHAUSTED|quota exceeded|insufficient quota|out of quota/i.test(trimmed)) {
    return {
      code: 'RATE_LIMIT',
      message: buildMessage(
        '订阅额度已用尽或受限',
        '当前模型分组的可用配额不足，上游拒绝了本次请求。',
        `当前五小时额度或周额度已耗尽，或触发了账号级周期配额上限。${resetHint ? ` ${resetHint}` : ''}`.trim(),
        '1. 点击输入框右侧的额度显示刷新查看「五小时额度」与「周额度」剩余比例及重置倒计时；2. 可切换至另一模型分组（Gemini 与 Claude/GPT 独立计额）或等待额度重置后再试。',
      ),
    }
  }
  if (!isDiskQuota && /RESOURCE_EXHAUSTED|RATE_LIMIT_EXCEEDED|rate[\s_-]?limit|too many requests|\b429\b|\bquota\b/i.test(trimmed)) {
    return {
      code: 'RATE_LIMIT',
      message: buildMessage(
        '请求被限流或配额不足（HTTP 429）',
        'Google 上游暂时拒绝了本次请求。',
        `常见原因包括：① 五小时额度或周额度已用尽；② 短时间内请求过于频繁或单次上下文较大触发流控；③ 当前模型临时拥堵。${resetHint ? ` ${resetHint}` : ''}${diagExtra ? ` ${diagExtra}` : ''}`.trim(),
        withRepairedFix(
          '1. 点击输入框右侧额度图标刷新确认「五小时额度 / 周额度」是否充足；2. 若仍有额度，等待 30–60 秒后重试，或发送 /compact 精简上下文；3. 也可尝试切换其他模型或在「设置 → Antigravity 订阅 → 代理与节点优先级」更换代理节点。',
          '若重发后仍被限流，可刷新额度确认余量、发送 /compact 或切换其他模型。',
        ),
      ),
    }
  }

  // 7. Session lost / expired (-32002 / Session not found / trajectory not found) — check before generic 404/not found
  if (rpcCode === -32002 || /session not found|unknown session|no such session|trajectory not found|returned no sessionId/i.test(trimmed)) {
    return {
      code: 'SERVER',
      message: buildMessage(
        '底层对话会话已失效',
        '当前 Antigravity 底层会话已过期或不存在。',
        '底层 agy acp 进程刚发生过重启、空闲回收，或上游清理了旧的会话轨迹句柄。',
        '插件已自动清除失效会话记录，直接重新发送一次消息即可自动重建会话并续接上下文，无需重启 DSH。',
      ),
    }
  }

  // 8. Model not found / unsupported / reasoning effort invalid
  const isModelOrEffortError = /model not found|unknown model|invalid model|model.*not supported|model.*unavailable|not found for api version|reasoning effort|thinking level|thought[_\s-]?level|thinking[_\s-]?budget|unsupported\s+effort|invalid mode/i.test(trimmed)
    || (/(?:\bNOT_FOUND\b|\bHTTP\s*404\b)/i.test(trimmed) && /\b(?:model|models\/|gemini|claude|gpt|publishers\/|anthropic|vertex|antigravity)\b/i.test(trimmed))
  if (isModelOrEffortError) {
    return {
      code: 'UNKNOWN_MODEL',
      message: buildMessage(
        '所选模型或思考档位不可用',
        `上游不支持当前请求的模型${model ? `（${model}）` : ''}或思考强度档位。`,
        '上游已更新或下线了旧模型 ID，本地缓存的模型列表尚未同步，或当前账号无权使用该模型/档位。',
        '1. 打开「设置 → Antigravity 订阅 → 模型列表」点击「刷新模型」同步最新上游列表；2. 在对话框右下角重新选择可用模型及思考强度后重试。',
      ),
    }
  }

  // 9. Content safety / policy refusal
  if (/content_filter|prohibited_content|harm_category|recitation|safety\s*(?:filter|block|policy|setting|rating)|finish_reason.*safety|policy violation|blocked by.*(?:safety|policy|filter|content)/i.test(trimmed)) {
    return {
      code: 'CONTENT_REFUSED',
      message: buildMessage(
        '内容触发上游安全拦截',
        '上游安全策略阻止了本次输入或输出的生成。',
        '对话上下文或提问内容命中了 Google 模型的安全审查、版权复述或合规过滤规则。',
        '请调整提问表述、移除可能触发审查的文本/图片片段后重试，或新开会话继续。',
      ),
    }
  }

  // 10. Concurrency limit exceeded
  const concMatch = /too many concurrent Antigravity sessions\s*\((\d+)\)/i.exec(trimmed)
  if (concMatch || /too many concurrent/i.test(trimmed)) {
    const countText = concMatch ? `（当前活跃 ${concMatch[1]} 个）` : ''
    return {
      code: 'SERVER',
      message: buildMessage(
        '并发会话数量达到上限',
        `同时运行的 Antigravity 会话过多${countText}，已触发保护上限。`,
        '有多个对话窗口或子代理正在同时请求 Antigravity，超过了插件允许的最大并发会话数。',
        '1. 等待其他正在运行的对话或子代理结束后再重试；2. 如确需更高并发，可在环境变量中调大 DSH_AGY_MAX_SESSIONS_HARD 后重启 DSH。',
      ),
    }
  }

  // 11. Tool continuation / foreground collision
  if (/tool results arrived without an Antigravity session|foreground turn is already active|Concurrent receive_steps/i.test(trimmed)) {
    return {
      code: 'INVALID_REQUEST',
      message: buildMessage(
        '对话状态同步冲突',
        '工具返回结果或新请求与底层会话状态不一致。',
        '上一轮请求尚未完全收尾、底层会话在工具执行期间重建，或短时间内发起了并发请求。',
        '请稍候 1–2 秒后重新发送当前指令即可自动恢复。',
      ),
    }
  }

  // 12. Timeout / watchdog inactivity
  const idleMatch = /no activity for\s*(\d+)s/i.exec(trimmed)
  if (idleMatch) {
    const isFirstStall = Boolean(error?.firstResponse || /first-response stall/i.test(trimmed))
    const timeoutPath = '「设置 → Antigravity 订阅 → 代理与节点优先级 → 无响应自动触发诊断时长」'
    return {
      code: 'TIMEOUT',
      message: buildMessage(
        isFirstStall ? '模型长时间无响应' : '对话响应超时',
        isFirstStall
          ? `发出请求后连续 ${idleMatch[1]} 秒未收到模型任何输出，已自动终止盲等。`
          : `连续 ${idleMatch[1]} 秒未收到模型任何输出，已自动终止等待。`,
        '代理节点可能中途卡死断流、模型深度思考耗时过长，或上游服务端无响应。' + (diagExtra ? ` ${diagExtra}` : ''),
        retriedAfterRepair
          ? `1. 自动诊断与重试均未恢复，请打开「设置 → Antigravity 订阅 → 代理与节点优先级」测速并手动切换稳定节点或调整代理模式；2. 若正在使用超大上下文或深度思考，可先执行 /compact，或在${timeoutPath}适当调大等待时长。`
          : withRepairedFix(
            `1. 直接重试一次；2. 若再次超时，打开「设置 → Antigravity 订阅 → 代理与节点优先级」点击「诊断并修复」切换更稳定的代理节点或调整代理模式；3. 若会话很长或开启深度思考，可先执行 /compact，或在${timeoutPath}适当调大等待时长。`,
            `若重发后仍长时间无响应，可先执行 /compact，或在${timeoutPath}适当调大等待时长。`,
          ),
      ),
    }
  }
  const rpcTimeoutMatch = /ACP\s+(\S+)\s+timed out after\s+(\d+)ms/i.exec(trimmed)
  if (rpcTimeoutMatch || /DEADLINE_EXCEEDED|timed? ?out|timeout|context deadline|\b408\b|\b504\b/i.test(trimmed)) {
    const secs = rpcTimeoutMatch ? Math.max(1, Math.round(Number(rpcTimeoutMatch[2]) / 1000)) : null
    const summary = secs
      ? `底层通道请求超过 ${secs} 秒未获得响应。`
      : '请求在规定时间内未收到上游响应。'
    return {
      code: 'TIMEOUT',
      message: buildMessage(
        '请求超时',
        summary,
        '当前代理线路延迟过高/丢包，或 Google 上游响应缓慢导致连接超时。' + (diagExtra ? ` ${diagExtra}` : ''),
        withRepairedFix(
          '1. 直接重试一次；2. 打开「设置 → Antigravity 订阅 → 代理与节点优先级」点击「诊断并修复」测速并切换低延迟节点，或按需调整代理模式（独享节点 / 借用 Clash / 自定义代理 / 直连，免开系统代理）。',
          '若重发后仍超时，请打开「设置 → Antigravity 订阅 → 代理与节点优先级」测速切换更低延迟的节点。',
        ),
      ),
    }
  }

  // 13. SSH remote mode & reverse tunnel errors
  if (/provider is stopping/i.test(trimmed)) {
    return {
      code: 'TRANSPORT',
      message: buildMessage(
        '插件正在重启或停止',
        'Antigravity 通道正在关闭或重载，本次请求已中断。',
        'DSH 正在重载插件或停止后台连接。',
        '稍等 2–3 秒待插件就绪后重新发送消息即可。',
      ),
    }
  }
  if (/sshHost and sshKey|reverse tunnel|cannot open an SSH connection|sshd looks unhealthy|cannot reach the local tool bridge|tunnel attempts/i.test(trimmed)) {
    let cause = '远端 SSH 连接或本地工具反向隧道建立失败。'
    if (/sshHost and sshKey/i.test(trimmed)) cause = '当前处于 SSH 远端模式，但本地配置文件中未填写 sshHost 或 sshKey。'
    else if (/tunnel attempts/i.test(trimmed)) cause = '短时间内反向隧道连续多次重连失败，已触发自动退避熔断。'
    else if (/sshd looks unhealthy/i.test(trimmed)) cause = '远端服务器接受了端口转发但未转发任何流量，远端 sshd 服务可能异常。'
    else if (/cannot reach the local tool bridge/i.test(trimmed)) cause = '反向隧道虽已建立，但远端进程无法回连本机 MCP 工具桥端口。'
    return {
      code: 'TRANSPORT',
      message: buildMessage(
        'SSH 远端通道连接失败',
        '无法通过 SSH 连接到远端 Antigravity 服务或回传本地工具。',
        cause,
        '1. 检查 ~/.dsh/antigravity-acp.local.json 中的 sshHost、sshKey 与端口配置；2. 在终端手工执行 ssh 测试免密连通性与远端 sshd 状态；3. 若已触发熔断，修复远端后重启 DSH。',
      ),
    }
  }

  // 14. Local agy binary missing / failed to spawn / stale upgraded binary
  if (diagRoot === 'binary_missing' || /\bbinary_missing\b|agy acp failed to start|未找到可执行文件|spawn .*ENOENT|ENOENT.*agy|fork\/exec .*\.old\b|CreateProcess.*\.old\b|cannot find the file specified.*agy|starting worker/i.test(trimmed)) {
    const isUpgradeStale = /\.old\b|starting worker/i.test(trimmed)
    return {
      code: 'TRANSPORT',
      message: buildMessage(
        isUpgradeStale ? 'Antigravity 程序刚完成更新' : '无法启动本机 agy 通道程序',
        isUpgradeStale ? '旧版 agy 进程文件已被升级替换，需要拉起新进程。' : '未能成功启动本机 Antigravity CLI（agy acp）进程。',
        isUpgradeStale
          ? 'Antigravity CLI 在后台完成了自动版本更新，旧的可执行文件路径已失效。'
          : '本机未安装 Antigravity CLI（agy）、安装路径未加入系统 PATH，或程序文件被安全软件拦截。',
        isUpgradeStale
          ? '直接重试一次对话即可自动拉起新版进程；若仍报错，请打开「设置 → Antigravity 订阅」点击「诊断并修复」或重启 DSH。'
          : '1. 在终端运行 `agy --version` 确认已正确安装；2. 若安装在自定义目录，请在 ~/.dsh/antigravity-acp.local.json 中设置 `agyBinary` 绝对路径后重启 DSH。',
      ),
    }
  }

  // 15. ACP front process exited / replaced / not running
  if (/agy acp exited|ACP process exited|ACP process was replaced|ACP process is not running|acp_restart_failed/i.test(trimmed) || diagRoot === 'acp_restart_failed') {
    return {
      code: 'TRANSPORT',
      message: buildMessage(
        '底层 ACP 通道进程中断',
        '本机 Antigravity 后台进程在对话过程中意外退出或重启。',
        '常见原因包括代理突然断线、底层 agy 进程崩溃/被系统回收，或刚刚执行了通道热重启。' + (diagExtra ? ` ${diagExtra}` : ''),
        withRepairedFix(
          '1. 直接重新发送一次消息（插件会自动重新拉起 agy acp 进程）；2. 若反复闪退，请打开「设置 → Antigravity 订阅」点击「诊断并修复」检查代理与 agy 登录状态。',
          '若重发后仍闪退，请打开「设置 → Antigravity 订阅」查看诊断详情与代理状态。',
        ),
      ),
    }
  }

  // 16. Proxy / TLS / network / socket / EOF failures
  if (/\b407\b|proxyconnect|bad proxy|socks5?|\bsocks\b|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EPIPE|broken pipe|socket hang up|fetch failed|tls|handshake|CERT_|ERR_SSL|EPROTO|certificate|\bEOF\b|unexpected end|stream closed|stream terminated|connection reset|connection closed|network is unreachable/i.test(trimmed) || diagRoot === 'oauth_network_error') {
    const frag = translateTechnicalFragment(trimmed)
    return {
      code: 'TRANSPORT',
      message: buildMessage(
        '网络或代理连接中断',
        '与 Google Antigravity 服务通信时发生网络传输错误。',
        `${frag ? `${frag}。` : '代理节点或底层网络连接不稳定导致传输中断。'} ${diagExtra}`.trim(),
        withRepairedFix(
          '1. 打开「设置 → Antigravity 订阅 → 代理与节点优先级」，确认所选代理模式（独享节点 / 借用 Clash / 自定义代理 / 直连，免开系统代理）正常；2. 点击「诊断并修复」自动检测并切换健康节点，完成后重试对话。',
          '若重发后仍断连，请打开「设置 → Antigravity 订阅 → 代理与节点优先级」测速更换稳定节点。',
        ),
      ),
    }
  }

  // 17. Local port conflict or permission error
  if (/EADDRINUSE|EACCES|EPERM/i.test(trimmed)) {
    const isPort = /EADDRINUSE/i.test(trimmed)
    return {
      code: 'TRANSPORT',
      message: buildMessage(
        isPort ? '本地桥接端口被占用' : '本机文件或端口权限不足',
        isPort ? '插件无法监听本地 MCP 工具回环端口。' : '系统拒绝了插件对相关目录、程序或端口的访问。',
        isPort ? '另一进程占用了当前配置的本地回环端口。' : '当前系统账户缺少 ~/.dsh 缓存目录或 agy 可执行文件的读写/执行权限，或被安全软件拦截。',
        isPort
          ? '1. 检查并关闭占用端口的程序，或修改环境变量 DSH_AGY_MCP_PORT 为其他空闲端口后重启 DSH。'
          : '1. 检查安全软件是否拦截了 agy.exe；2. 确认当前用户对 ~/.dsh 与 agy 安装目录具有完整读写权限后重启 DSH。',
      ),
    }
  }

  // 18. Upstream 5xx / internal / unavailable
  if (/\b500\b|\b502\b|\b503\b|\bINTERNAL\b|\bUNAVAILABLE\b|bad gateway|service unavailable|internal server error/i.test(trimmed)) {
    const frag = translateTechnicalFragment(trimmed)
    return {
      code: 'SERVER',
      message: buildMessage(
        '上游服务端临时异常',
        `${frag || 'Google Antigravity 服务端返回了内部错误'}，暂时无法完成本次生成。`,
        'Google 服务端临时故障、上游网关抖动，或当前代理出口到达上游网关异常。' + (diagExtra ? ` ${diagExtra}` : ''),
        withRepairedFix(
          '1. 等待 10–30 秒后直接重试；2. 若多次出现 502/503，打开「设置 → Antigravity 订阅 → 代理与节点优先级」切换其他可用代理节点后再试。',
          '若重发后仍返回 5xx，请稍等 10–30 秒或切换其他可用代理节点后再试。',
        ),
      ),
    }
  }

  // 19. Invalid request / bad params / unsupported attachment (400 / -32602)
  if (rpcCode === -32602 || /INVALID_ARGUMENT|invalid params|\b400\b|bad request|unsupported.*(?:image|mime|media|format)/i.test(trimmed)) {
    return {
      code: 'INVALID_REQUEST',
      message: buildMessage(
        '请求参数或附件格式不合法',
        '上游拒绝了本次请求内容或参数格式。',
        '可能附带了损坏/不支持的图片或媒体格式、单条消息结构异常，或与当前模型能力不兼容。',
        '1. 检查最近一条消息是否附带了特殊格式文件/图片，移除后重试；2. 若上下文中存在异常记录，可尝试新开会话。',
      ),
    }
  }

  // 20. Catch-all fallback: still pure, detailed Chinese with cause & recovery steps
  const frag = translateTechnicalFragment(trimmed)
  const hasChinese = /[\u4e00-\u9fff]{3,}/.test(trimmed)
  const cause = frag
    ? `${frag}。${diagExtra ? ` ${diagExtra}` : ''}`
    : hasChinese
      ? `${trimmed.slice(0, 200)}${diagExtra ? `。${diagExtra}` : ''}`
      : `上游 Antigravity 通道返回了未归类的异常响应。${diagExtra ? ` ${diagExtra}` : ''}`
  return {
    code: 'SERVER',
    message: buildMessage(
      'Antigravity 对话请求失败',
      '本轮请求未能正常完成。',
      cause,
      withRepairedFix(
        '1. 请先直接重试一次对话；2. 若再次失败，打开「设置 → Antigravity 订阅」点击「诊断并修复」检查代理模式、节点连通性与 agy 登录状态；3. 若会话上下文较长，可先执行 /compact 后重试。',
        '若重发后仍失败，请打开「设置 → Antigravity 订阅」查看诊断详情或先执行 /compact 后重试。',
      ),
    ),
  }
}
