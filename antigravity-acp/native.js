// DSH loads ESM plugins. Only load a verified local Node-API binary.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

// Check methods too. A binary from an older hot reload can still have
// a valid digest and the same class names but a different method table.
export function assertBinding(binding) {
  const methods = {
    RpcDecoder: ['feed', 'finish', 'buffered'],
    AcpHistory: ['resultIndices', 'serialize'],
    AcpTurn: ['appendTo', 'compare', 'compareTail', 'resultIndices', 'snapshot', 'delta', 'replay'],
    AcpFence: ['accept', 'retire'],
    AcpUsage: ['observe', 'take', 'finish', 'reset'],
    AcpTools: ['resolve'],
  }
  const functions = [
    'prepareProxyText', 'prepareProxyYaml', 'proxyYamlHasNodes', 'proxyCatalog', 'proxySnapshot',
    'acpSanitizeToolText', 'acpSystemBounds',
  ]
  if (binding?.engineId?.() !== 'dsh-acp-core/1' ||
      functions.some(name => typeof binding[name] !== 'function')) throw new Error('Incompatible DSH kernel')
  for (const [key, names] of Object.entries(methods)) {
    const proto = binding[key]?.prototype
    if (typeof binding[key] !== 'function' || !proto || names.some(name => {
      const desc = Object.getOwnPropertyDescriptor(proto, name)
      return typeof (name === 'buffered' ? desc?.get : desc?.value) !== 'function'
    })) throw new Error('Incompatible DSH kernel: ' + key)
  }
  return binding
}

const choice = process.env.DSH_YULIA_ENGINE || 'auto'
function load() {
  if (choice === 'js') return null
  if (!['auto', 'rust'].includes(choice)) throw new Error('DSH_YULIA_ENGINE must be auto, rust or js')
  const base = fileURLToPath(new URL('./native/' + process.platform + '-' + process.arch, import.meta.url))
  const selector = base + '.sha256'
  if (choice === 'auto' && !existsSync(selector)) return null
  try {
    // The content-specific filename lets a hot reload select new code while
    // the previous DLL is still loaded by another DSH context on Windows.
    const digest = readFileSync(selector, 'utf8').trim()
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('Invalid native build selector')
    const binary = base + '.' + digest + '.node'
    if (createHash('sha256').update(readFileSync(binary)).digest('hex') !== digest) throw new Error('Native checksum mismatch')
    const binding = createRequire(import.meta.url)(binary)
    return assertBinding(binding)
  } catch (error) {
    if (choice === 'rust') throw error
    process.emitWarning('dsh-acp-yulia: native engine unavailable, using JS (' + (error.code || error.message) + ')')
    return null
  }
}

export const native = load()
export const engine = native ? 'rust' : 'js'
