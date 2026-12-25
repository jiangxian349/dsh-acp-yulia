// Compare the production transport and conversation in each checkout. Substitute
// only stdio (a PassThrough) and the child CLI. No remote model, real config,
// timestamps from the model, network, or DSH renderer in the measured interval.
import assert from 'node:assert/strict'
import cp, { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { cpus, homedir, release } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [old, dest, repetitions = '11', candidate = '.'] = process.argv.slice(2)
const plugin = 'antigravity-acp'
const isAcp = plugin === 'antigravity-acp'
if (!old || !dest) throw Error('Usage: node tools/perf/wire.mjs <originalRoot> <dest> [pairs] [candidateRoot]')
if (isAcp) assert.ok(homedir().startsWith(resolve('dist/perf-')), 'Use the isolated test profile')
const file = fileURLToPath(import.meta.url)
const origins = { before: resolve(old), after: resolve(candidate) }
if (dest !== '--trial') {
  assert(Number.isSafeInteger(+repetitions) && +repetitions > 0)
  const data = {
    plugin,
    origins,
    node: process.version,
    os: release(),
    cpu: cpus()[0].model,
    at: new Date(),
    before: [],
    after: [],
    order: [],
  }
  mkdirSync(dest, { recursive: true })
  for (let i = 0; i < Number(repetitions); i++) {
    const order = i % 2 ? ['after', 'before'] : ['before', 'after']
    data.order.push(order)
    for (const side of order) {
      const output = execFileSync(process.execPath, ['--expose-gc', file, origins[side], '--trial'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 90000,
        env: {
          ...process.env,
          NODE_DISABLE_COMPILE_CACHE: '1',
          DSH_YULIA_ENGINE: side === 'before' ? 'js' : 'rust',
        },
      })
      const point = JSON.parse(output.trim().split('\n').at(-1))
      if (side === 'after') assert.equal(point.engine, 'rust')
      data[side].push(point)
      writeFileSync(join(dest, 'wire.json'), JSON.stringify(data, null, 2))
    }
  }
  for (const side of ['before', 'after']) {
    console.log(
      side,
      Object.fromEntries(
        Object.keys(data[side][0])
          .filter((k) => k.endsWith('Ms') || k.endsWith('RSS'))
          .map((k) => {
            const values = data[side].map((v) => v[k]).sort((a, b) => a - b)
            return [k, values[Math.floor(values.length / 2)]]
          }),
      ),
    )
  }
} else {
  const dir = resolve(old, plugin)
  const url = (name) => pathToFileURL(join(dir, name))
  const engine = process.env.DSH_YULIA_ENGINE === 'rust' ? (await import(url('native.js'))).engine : 'baseline'
  let active, sendTurn, peer, Conversation, connection, failed
  // Expose the same private class without modifying either checkout or
  // adding public exports. Make it impossible to launch any executable.
  cp.spawn = () => {
    const child = (peer = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      stdin: new Writable({
        write(payload, _encoding, done) {
          const { id, method } = JSON.parse(payload)
          if (method && id != null)
            queueMicrotask(() => {
              const result =
                method === 'initialize' ? { agentInfo: { version: '1.6.0' } } : { turn: { id: 'turn' } }
              child.stdout.write(JSON.stringify({ id, result }) + '\n')
              if (method === 'turn/start') sendTurn()
            })
          done()
        },
      }),
      kill() {
        this.exitCode = 0
        this.emit('close', 0)
      },
    }))
    return child
  }
  syncBuiltinESMExports()
  if (isAcp) {
    process.env.DSH_AGY_WARMUP = '0'
    process.env.DSH_AGY_ACP_COMMAND = 'node "' + join(dir, 'test/mock-agy-acp.mjs') + '"'
    const src = url('index.js')
    const hooks = registerHooks({
      load(id, context, next) {
        if (id === src.href)
          return {
            format: 'module',
            shortCircuit: true,
            source: readFileSync(src, 'utf8') + '\nexport {Link, Conversation}\n',
          }
        return next(id, context)
      },
    })
    const lib = await import(src)
    hooks.deregister()
    Conversation = lib.Conversation
    connection = new lib.Link({ logger: { info() {} } }, { isLocal: true })
    await connection.start()
  } else {
    const { AppServer } = await import(url('rpc.js'))
    ;({ Conversation } = await import(url('conversation.js')))
    connection = new AppServer(
      { file: 'unused', args: [] },
      (event, units) => active.receive(event, units),
      (e) => {
        failed = e
      },
    )
    await connection.initialize()
  }

  function fixture(n, delta, readSize) {
    const event = isAcp
      ? {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 's',
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'answer',
              content: { type: 'text', text: delta },
            },
          },
        }
      : {
          method: 'item/agentMessage/delta',
          params: { threadId: 's', turnId: 'turn', itemId: 'answer', delta },
        }
    const row = JSON.stringify(event) + '\n'
    const answer = delta.repeat(n)
    // Include the final full item so the actual Codex verifier can check
    // the stream and compute any missing suffix.
    const end = isAcp
      ? ''
      : [
          {
            method: 'item/completed',
            params: {
              threadId: 's',
              turnId: 'turn',
              item: { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: answer },
            },
          },
          { method: 'turn/completed', params: { threadId: 's', turn: { id: 'turn', status: 'completed' } } },
        ]
          .map((m) => JSON.stringify(m) + '\n')
          .join('')
    const bytes = Buffer.from(row.repeat(n) + end)
    const chunks = []
    const size = readSize || Buffer.byteLength(row)
    for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size))
    return { n, answer, chunks, bytes: bytes.length }
  }
  async function measure({ n, answer, chunks, bytes }) {
    let joined = '',
      closed = '',
      count = 0
    function check(chunk) {
      if (chunk.type === 'text-delta') {
        joined += chunk.text
        count++
      }
      if (chunk.type === 'block-end') closed += chunk.block.text
    }
    sendTurn = () => {
      for (const c of chunks) peer.stdout.write(c)
    }
    const start = performance.now()
    if (isAcp) {
      active = new Conversation('offline')
      active.activeTurn = active.epoch = 1
      active.sessionId = 's'
      active.link = connection
      active.resetBlocks()
      connection.register('s', active)
      sendTurn()
      active.closeBlocks()
      active.push({ kind: 'done' })
      for (;;) {
        const event = await active.next()
        if (event.kind === 'done') break
        assert.equal(event.kind, 'chunks')
        for (const chunk of event.chunks) check(chunk)
      }
      connection.unregister('s')
    } else {
      const messages = [{ role: 'user', content: [{ type: 'text', text: 'offline' }] }]
      active = new Conversation(connection, 's', 'signature', new Map(), 10000)
      const step = active.step(messages, messages, undefined, undefined, undefined, { budget: 1000000 })
      for (;;) {
        const result = await step.next()
        if (result.done) {
          assert.equal(result.value, 'stop')
          break
        }
        check(result.value)
      }
    }
    const ms = performance.now() - start
    assert.equal(joined, answer)
    assert.equal(closed, answer)
    assert.equal(active.queue.length, 0)
    assert.equal(connection.pending.size, 0)
    assert.ok(!failed)
    return { ms, frames: n, deltas: count, bytes, reads: chunks.length }
  }
  const inputs = {
    paced: fixture(2048, '中文 + 1 ', 0),
    burst: fixture(16384, '中a🐟9 ', 64 * 1024),
    escaped: fixture(4096, 'x = "y"\\\n', 32768),
    fragmented: fixture(1, '字'.repeat(174762), 1024),
  }
  await measure(fixture(256, 'x', 1024))
  await measure(fixture(512, 'x', 0))
  const sample = { engine }
  for (const [label, input] of Object.entries(inputs)) {
    global.gc()
    const value = await measure(input)
    sample[label] = value
    sample[label + 'Ms'] = value.ms
  }
  sample.peakRSS = process.resourceUsage().maxRSS * 1024
  if (isAcp) connection.stop()
  else connection.close()
  console.log(JSON.stringify(sample))
}
