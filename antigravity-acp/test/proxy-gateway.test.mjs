import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import test from 'node:test'
import { LocalProxyGateway, isLoopbackHost, parseUpstreamUrl, probeProxyProtocol } from '../proxy/gateway.js'
import { buildProxyEnv, buildProxyLoginCommand, discoverActiveProxy } from '../doctor/env.js'

/** Tiny echo target TCP server representing a remote TLS/HTTP destination. */
async function startEchoTarget() {
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      socket.write(Buffer.concat([Buffer.from('ECHO:'), chunk]))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port }
}

/** Tiny HTTP CONNECT upstream proxy (optionally requiring Basic auth). */
async function startMockHttpProxy({ expectedAuth = '', label = 'http-up' } = {}) {
  const hits = []
  const server = http.createServer((req, res) => {
    hits.push({ kind: 'http', url: req.url, auth: req.headers['proxy-authorization'] || '' })
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`HTTP-OK:${label}:${req.url}`)
  })
  server.on('connect', (req, clientSock, head) => {
    const auth = req.headers['proxy-authorization'] || ''
    hits.push({ kind: 'connect', target: req.url, auth })
    if (expectedAuth && auth !== expectedAuth) {
      clientSock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      return
    }
    const [host, portStr] = String(req.url).split(':')
    const targetHost = host === 'fake-remote.example' ? '127.0.0.1' : host
    const up = net.connect({ host: targetHost, port: Number(portStr) }, () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head && head.length) up.write(head)
      up.pipe(clientSock)
      clientSock.pipe(up)
    })
    up.on('error', () => clientSock.destroy())
    clientSock.on('error', () => up.destroy())
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port, hits }
}

/** Tiny RFC 1928/1929 SOCKS5 server recording ATYP + host + auth and tunneling to echoTarget. */
async function startMockSocks5Proxy({ username = '', password = '', redirectTargetPort = 0 } = {}) {
  const hits = []
  const server = net.createServer((sock) => {
    let stage = 'greeting'
    let buf = Buffer.alloc(0)
    let upSock = null
    const needAuth = Boolean(username || password)
    const processBuf = () => {
      if (stage === 'greeting') {
        if (buf.length < 2) return
        if (buf[0] !== 0x05) { sock.destroy(); return }
        const nMethods = buf[1]
        if (buf.length < 2 + nMethods) return
        const methods = [...buf.subarray(2, 2 + nMethods)]
        buf = buf.subarray(2 + nMethods)
        if (needAuth) {
          if (!methods.includes(0x02)) { sock.end(Buffer.from([0x05, 0xff])); return }
          sock.write(Buffer.from([0x05, 0x02]))
          stage = 'auth'
        } else {
          sock.write(Buffer.from([0x05, 0x00]))
          stage = 'request'
        }
      }
      if (stage === 'auth') {
        if (buf.length < 2) return
        const uLen = buf[1]
        if (buf.length < 2 + uLen + 1) return
        const u = buf.subarray(2, 2 + uLen).toString('utf8')
        const pLen = buf[2 + uLen]
        if (buf.length < 3 + uLen + pLen) return
        const p = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8')
        buf = buf.subarray(3 + uLen + pLen)
        if (u !== username || p !== password) {
          sock.end(Buffer.from([0x01, 0x01]))
          return
        }
        sock.write(Buffer.from([0x01, 0x00]))
        stage = 'request'
      }
      if (stage === 'request') {
        if (buf.length < 5) return
        const atyp = buf[3]
        let host = ''
        let offset = 4
        if (atyp === 0x03) {
          const dLen = buf[4]
          if (buf.length < 5 + dLen + 2) return
          host = buf.subarray(5, 5 + dLen).toString('utf8')
          offset = 5 + dLen
        } else if (atyp === 0x01) {
          if (buf.length < 10) return
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
          offset = 8
        } else {
          sock.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
          return
        }
        const port = buf.readUInt16BE(offset)
        buf = buf.subarray(offset + 2)
        hits.push({ atyp, host, port })
        stage = 'tunnel'
        const connectHost = host === 'fake-remote.example' ? '127.0.0.1' : host
        const connectPort = redirectTargetPort || port
        upSock = net.connect({ host: connectHost, port: connectPort }, () => {
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
          if (buf.length) { upSock.write(buf); buf = Buffer.alloc(0) }
          upSock.pipe(sock)
          sock.pipe(upSock)
        })
        upSock.on('error', () => sock.destroy())
      }
    }
    sock.on('data', (chunk) => {
      if (stage === 'tunnel') return
      buf = Buffer.concat([buf, chunk])
      processBuf()
    })
    sock.on('error', () => upSock?.destroy())
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port, hits }
}

/** Helper: send HTTP CONNECT through gateway and exchange one echo payload. */
function connectThroughGateway({ gatewayPort, target, payload = 'ping', authHeader = '' }) {
  return new Promise((resolve, reject) => {
    const headers = {}
    if (authHeader) headers['Proxy-Authorization'] = authHeader
    const req = http.request({ host: '127.0.0.1', port: gatewayPort, method: 'CONNECT', path: target, headers })
    req.on('connect', (res, sock) => {
      if (res.statusCode !== 200) {
        sock.destroy()
        resolve({ status: res.statusCode, data: '' })
        return
      }
      sock.once('data', (d) => {
        sock.destroy()
        resolve({ status: 200, data: d.toString('utf8') })
      })
      sock.on('error', reject)
      sock.write(payload)
    })
    req.on('error', reject)
    req.end()
  })
}

test('parseUpstreamUrl and isLoopbackHost normalize protocols, credentials, and loopback hosts', () => {
  const h = parseUpstreamUrl('127.0.0.1:7897')
  assert.equal(h.ok, true)
  assert.equal(h.protocol, 'http')
  assert.equal(h.port, 7897)
  assert.equal(h.url, 'http://127.0.0.1:7897')

  const s = parseUpstreamUrl('socks5://alice:s3cr3t@127.0.0.1:10808')
  assert.equal(s.ok, true)
  assert.equal(s.protocol, 'socks5')
  assert.equal(s.username, 'alice')
  assert.equal(s.password, 's3cr3t')
  assert.equal(s.maskedUrl, 'socks5://***@127.0.0.1:10808')
  assert.ok(!s.maskedUrl.includes('s3cr3t'))

  const bad = parseUpstreamUrl('ftp://127.0.0.1:21')
  assert.equal(bad.ok, false)

  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('::1'), true)
  assert.equal(isLoopbackHost('[::1]'), true)
  assert.equal(isLoopbackHost('daily-cloudcode-pa.googleapis.com'), false)
})

test('LocalProxyGateway hot-switches between HTTP upstream, authenticated SOCKS5 (remote DNS), and direct without restarting gateway', async () => {
  const echo = await startEchoTarget()
  const expectedHttpAuth = 'Basic ' + Buffer.from('u1:p1').toString('base64')
  const httpProxy = await startMockHttpProxy({ expectedAuth: expectedHttpAuth })
  const socksProxy = await startMockSocks5Proxy({ username: 'bob', password: 'pw', redirectTargetPort: echo.port })

  let currentPolicy = { mode: 'http', upstreamUrl: `http://u1:p1@127.0.0.1:${httpProxy.port}`, label: 'http-up' }
  const gw = new LocalProxyGateway({ resolveUpstream: () => currentPolicy, requireAuth: true })
  const info = await gw.start()
  const gwAuth = 'Basic ' + Buffer.from(`dsh:${info.token}`).toString('base64')

  try {
    // 1. Unauthenticated request is rejected with 407
    const unauth = await connectThroughGateway({ gatewayPort: info.port, target: `fake-remote.example:${echo.port}` })
    assert.equal(unauth.status, 407)

    // 2. Route through authenticated HTTP upstream
    const r1 = await connectThroughGateway({ gatewayPort: info.port, target: `fake-remote.example:${echo.port}`, payload: 'via-http', authHeader: gwAuth })
    assert.equal(r1.status, 200)
    assert.equal(r1.data, 'ECHO:via-http')
    assert.equal(httpProxy.hits.length, 1)
    assert.equal(httpProxy.hits[0].auth, expectedHttpAuth)

    // 3. Hot-switch to authenticated SOCKS5 upstream (ATYP=0x03 domain remote DNS) on SAME gateway port
    currentPolicy = { mode: 'socks5', upstreamUrl: `socks5://bob:pw@127.0.0.1:${socksProxy.port}`, label: 'socks-up' }
    const r2 = await connectThroughGateway({ gatewayPort: info.port, target: `fake-remote.example:${echo.port}`, payload: 'via-socks5', authHeader: gwAuth })
    assert.equal(r2.status, 200)
    assert.equal(r2.data, 'ECHO:via-socks5')
    assert.equal(socksProxy.hits.length, 1)
    assert.equal(socksProxy.hits[0].atyp, 0x03)
    assert.equal(socksProxy.hits[0].host, 'fake-remote.example')
    assert.equal(gw.getMetrics().lastUpstreamLabel, 'socks-up')

    // 4. Loopback safeguard: 127.0.0.1 ALWAYS goes direct even when SOCKS5 policy is active
    const rLoop = await connectThroughGateway({ gatewayPort: info.port, target: `127.0.0.1:${echo.port}`, payload: 'loopback', authHeader: gwAuth })
    assert.equal(rLoop.status, 200)
    assert.equal(rLoop.data, 'ECHO:loopback')
    assert.equal(socksProxy.hits.length, 1) // did NOT hit SOCKS5!
    assert.equal(gw.getMetrics().lastUpstreamLabel, 'loopback-direct')

    // 5. Hot-switch to Direct mode
    currentPolicy = { mode: 'direct', label: 'direct' }
    const rDirect = await connectThroughGateway({ gatewayPort: info.port, target: `127.0.0.1:${echo.port}`, payload: 'direct-now', authHeader: gwAuth })
    assert.equal(rDirect.status, 200)
    assert.equal(rDirect.data, 'ECHO:direct-now')

    const m = gw.getMetrics()
    assert.equal(m.listening, true)
    assert.ok(m.totalRequests >= 4)
  } finally {
    await gw.close()
    httpProxy.server.close()
    socksProxy.server.close()
    echo.server.close()
  }
})

test('LocalProxyGateway.resetActiveTunnels terminates open upstream tunnels on hot switch', async () => {
  const echo = await startEchoTarget()
  const httpProxy = await startMockHttpProxy()
  const gw = new LocalProxyGateway({
    resolveUpstream: () => ({ mode: 'http', upstreamUrl: `http://127.0.0.1:${httpProxy.port}`, label: 'http-up' }),
    requireAuth: false,
  })
  const info = await gw.start()
  try {
    const closed = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: info.port, method: 'CONNECT', path: `fake-remote.example:${echo.port}` })
      req.on('connect', (res, sock) => {
        assert.equal(res.statusCode, 200)
        sock.once('close', () => resolve(true))
        assert.equal(gw.getMetrics().activeTunnels, 1)
        const dropped = gw.resetActiveTunnels('switch-node')
        assert.equal(dropped, 1)
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(closed, true)
  } finally {
    await gw.close()
    httpProxy.server.close()
    echo.server.close()
  }
})

test('probeProxyProtocol detects HTTP vs SOCKS5 mismatch with clear Chinese guidance', async () => {
  const httpProxy = await startMockHttpProxy()
  const socksProxy = await startMockSocks5Proxy()
  try {
    const okHttp = await probeProxyProtocol(`http://127.0.0.1:${httpProxy.port}`)
    assert.equal(okHttp.ok, true)

    const okSocks = await probeProxyProtocol(`socks5://127.0.0.1:${socksProxy.port}`)
    assert.equal(okSocks.ok, true)

    // User writes http:// pointing at a SOCKS5-only server
    const wrongHttp = await probeProxyProtocol(`http://127.0.0.1:${socksProxy.port}`)
    assert.equal(wrongHttp.ok, false)
    assert.equal(wrongHttp.mismatch, true)
    assert.equal(wrongHttp.detectedProtocol, 'socks5')
    assert.match(wrongHttp.error, /SOCKS5/i)

    // User writes socks5:// pointing at an HTTP-only server
    const wrongSocks = await probeProxyProtocol(`socks5://127.0.0.1:${httpProxy.port}`)
    assert.equal(wrongSocks.ok, false)
    assert.equal(wrongSocks.mismatch, true)
    assert.equal(wrongSocks.detectedProtocol, 'http')
    assert.match(wrongSocks.error, /HTTP/i)
  } finally {
    httpProxy.server.close()
    socksProxy.server.close()
  }
})

test('discoverActiveProxy prioritizes explicit config over live Clash port, supports direct clearing, and builds proxy login command', async () => {
  // Explicit config MUST override live Clash port (fixes legacy precedence bug)
  const explicitRes = await discoverActiveProxy({
    clashState: { available: true, mixedPort: 7897 },
    doctorCfg: { proxyUrl: 'http://127.0.0.1:10809' },
    env: {},
    probeFallbackPorts: false,
    readSystemProxyFn: async () => '',
  })
  assert.equal(explicitRes.url, 'http://127.0.0.1:10809')
  assert.equal(explicitRes.source, 'config')

  // Direct mode clears inherited proxy environment variables
  const cleared = buildProxyEnv('', { HTTP_PROXY: 'http://127.0.0.1:7897', HTTPS_PROXY: 'http://127.0.0.1:7897', ALL_PROXY: 'socks5://127.0.0.1:7897', PATH: '/bin' }, { clearOnEmpty: true })
  assert.equal(cleared.HTTP_PROXY, undefined)
  assert.equal(cleared.HTTPS_PROXY, undefined)
  assert.equal(cleared.ALL_PROXY, undefined)
  assert.equal(cleared.PATH, '/bin')

  // buildProxyLoginCommand generates platform-appropriate proxy-prefixed login command
  const winCmd = buildProxyLoginCommand('http://127.0.0.1:7897', { platform: 'win32' })
  assert.match(winCmd, /\$env:HTTPS_PROXY='http:\/\/127\.0\.0\.1:7897'/)
  assert.match(winCmd, /agy login/)
  const unixCmd = buildProxyLoginCommand('http://127.0.0.1:7897', { platform: 'darwin' })
  assert.match(unixCmd, /HTTPS_PROXY='http:\/\/127\.0\.0\.1:7897'.*agy login/)
  assert.equal(buildProxyLoginCommand('', { platform: 'win32' }), 'agy login')
})
