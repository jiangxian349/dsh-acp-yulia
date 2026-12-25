// The native core receives a borrowed Buffer. File access and provider path
// isolation stay in the host so injected callbacks and rollback keep working.
import { readFileSync } from 'node:fs'
import { native } from '../native.js'

export function readProxyYaml(file) {
  return readFileSync(file, native?.prepareProxyYaml ? undefined : 'utf8')
}

function bytesOf(raw) {
  if (Buffer.isBuffer(raw)) return raw
  if (typeof raw !== 'string' || !raw.isWellFormed()) return null
  return Buffer.from(raw)
}

export function hasProxyYamlNodes(raw) {
  if (!native?.proxyYamlHasNodes) return null
  const bytes = bytesOf(raw)
  return bytes ? native.proxyYamlHasNodes(bytes) : null
}

export function prepareProxyYaml(raw, header, rewriteProvider, addSelector) {
  if (!native?.prepareProxyYaml) return null
  const plan = Buffer.isBuffer(raw)
    ? native.prepareProxyYaml(raw, header, !addSelector)
    : typeof raw === 'string' && native.prepareProxyText?.(raw, header, !addSelector)
  // Non-UTF-8 files use Node's original replacement-character semantics.
  if (!plan) return null
  const { bytes: yaml, providers, groups, indent, hasNodes } = plan
  if (!providers.length) return { yaml, hasProxiesOrProviders: hasNodes, providerGroup: null }

  const edits = []
  for (let i = 0; i < providers.length; i += 2) {
    const start = providers[i], end = providers[i + 1]
    const lines = yaml.toString('utf8', start, end - 1).split('\n')
    edits.push({ start, end, value: lines.map(rewriteProvider).join('\n') + '\n' })
  }
  let providerGroup = null
  if (addSelector) {
    const [start, end] = groups ?? [yaml.length, yaml.length]
    const lines = groups ? [yaml.toString('utf8', start, end - 1)] : []
    providerGroup = addSelector(lines, raw, indent ?? '  ')
    edits.push({ start, end, value: lines.join('\n') + '\n' })
  }
  const parts = []
  let offset = 0
  for (const { start, end, value } of edits.sort((a, b) => a.start - b.start)) {
    parts.push(yaml.subarray(offset, start), Buffer.from(value))
    offset = end
  }
  parts.push(yaml.subarray(offset))
  return { yaml: Buffer.concat(parts), hasProxiesOrProviders: hasNodes, providerGroup }
}

// Bound both declared and chunked responses. A caller synchronizing an
// unusually large local subscription may explicitly raise this byte limit.
const DEFAULT_MAX_CONTROLLER_BYTES = 64 * 1024 * 1024

export function requestController(http, conn, reqPath, {
  method = 'GET', body, timeoutMs = 5000, signal, rawResponse = false,
  maxResponseBytes = DEFAULT_MAX_CONTROLLER_BYTES,
} = {}) {
  return new Promise((resolve, reject) => {
    const headers = {}
    let payload
    if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body)
      headers['content-type'] = 'application/json'
      headers['content-length'] = Buffer.byteLength(payload)
    }
    if (conn.secret) headers.authorization = 'Bearer ' + conn.secret
    const options = conn.transport === 'pipe'
      ? { socketPath: conn.target, path: reqPath, method, headers }
      : { hostname: conn.hostname, port: conn.port, path: reqPath, method, headers }
    if (signal) options.signal = signal
    const limit = Number.isSafeInteger(maxResponseBytes) && maxResponseBytes > 0
      ? maxResponseBytes : DEFAULT_MAX_CONTROLLER_BYTES
    let settled = false, deadline
    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      if (err) reject(err)
      else resolve(value)
    }
    const incomplete = () => finish(new Error('Mihomo 控制器响应中断。'))
    const req = http.request(options, res => {
      const chunks = []
      let size = 0
      const oversized = () => {
        chunks.length = 0
        finish(new Error('Mihomo 控制器响应超过大小限制。'))
        res.destroy()
      }
      res.once('error', finish)
      res.once('aborted', incomplete)
      res.once('close', () => { if (!res.complete) incomplete() })
      if (Number(res.headers?.['content-length']) > limit) return oversized()
      res.on('data', chunk => {
        if (settled) return
        size += chunk.length
        if (size > limit) return oversized()
        chunks.push(chunk)
      })
      res.once('end', () => {
        if (settled) return
        if (!res.complete) return incomplete()
        try {
          const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size)
          const status = res.statusCode ?? 0
          if (rawResponse) return finish(null, { status, raw })
          const text = raw.toString('utf8')
          let json
          try { json = text ? JSON.parse(text) : undefined } catch { json = undefined }
          finish(null, { status, text, json })
        } catch (error) {
          finish(error)
        }
      })
    })
    // An inactivity timeout alone misses both a truncated body and trickles.
    deadline = setTimeout(() => {
      finish(new Error('Mihomo 控制器请求超时。'))
      req.destroy()
    }, timeoutMs)
    req.on('error', finish)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function responseJson(reply) {
  if (!Buffer.isBuffer(reply?.raw)) return reply?.json
  try { return JSON.parse(reply.raw) } catch { return undefined }
}

// Keep the exact response bytes until both stages succeed. A malformed body,
// unsupported field shape or injected JSON mock can then use the original JS
// extractor without ever repeating a request or mutating controller state.
export async function readSidecarNodes(reqFn, controller, { acp, group, selection }) {
  const options = native?.proxySnapshot ? { timeoutMs: 3000, rawResponse: true } : { timeoutMs: 3000 }
  const reply = await reqFn(controller, '/proxies', options)
  const { status } = reply
  if (status !== 200) return { status }
  let providerReply
  if (native?.proxySnapshot && Buffer.isBuffer(reply.raw)) {
    const order = selection ? JSON.stringify(selection) : undefined
    let encoded = native.proxySnapshot(reply.raw, acp, group, undefined, order)
    if (encoded === 'providers') {
      providerReply = await reqFn(controller, '/providers/proxies', options)
      encoded = Buffer.isBuffer(providerReply?.raw)
        ? native.proxySnapshot(reply.raw, acp, group, providerReply.raw, order)
        : null
    }
    if (encoded) {
      const { names, types, alive, delays, providers, leafCount, activeNode, chosen } = JSON.parse(encoded)
      const nodes = acp
        ? names.map((name, i) => ({ name, type: types[i], alive: alive[i], delay: delays[i], isSpecial: i >= leafCount }))
        : names.map((name, i) => ({
          name, type: types[i], provider: providers?.[i] ?? undefined,
          alive: alive[i], delay: delays[i], isSpecial: i >= leafCount,
        }))
      return { status, snapshot: { nodes, names, activeNode, chosen } }
    }
  }
  const proxiesMap = responseJson(reply)?.proxies
  if (group && proxiesMap?.[group] && !providerReply) {
    providerReply = await reqFn(controller, '/providers/proxies', options)
  }
  return { status, proxiesMap, providers: responseJson(providerReply)?.providers }
}

// This projection is private to getClashState. Public mihomoRequest calls
// continue to return the original text and full parsed JSON by default.
const latestDelay = Symbol('latestDelay')

export function mainProxyOptions() {
  return native?.proxyCatalog ? { timeoutMs: 3000, rawResponse: true } : { timeoutMs: 3000 }
}

export function mainProxyData(reply) {
  if (native?.proxyCatalog && Buffer.isBuffer(reply.raw)) {
    const encoded = native.proxyCatalog(reply.raw)
    if (encoded) {
      const { keys, types, alive, delays, groups } = JSON.parse(encoded)
      const map = Object.create(null)
      for (let i = 0; i < keys.length; i++) {
        // A repeated JSON property overwrites the whole previous group in V8.
        if (map[keys[i]] !== undefined) return { proxiesMap: responseJson(reply)?.proxies }
        map[keys[i]] = { type: types[i], alive: alive[i], [latestDelay]: delays[i] }
      }
      const groupsByKey = Object.create(null)
      for (const { index, name, now, all } of groups) {
        const key = keys[index]
        groupsByKey[key] = Object.assign(map[key], { name, now, all })
      }
      return { proxiesMap: map, groupEntries: Object.values(groupsByKey) }
    }
  }
  return { proxiesMap: responseJson(reply)?.proxies }
}

export function proxyDelay(info) {
  if (info[latestDelay] !== undefined) return info[latestDelay]
  const last = Array.isArray(info.history) ? info.history.at(-1) : null
  return typeof last?.delay === 'number' ? last.delay : 0
}
