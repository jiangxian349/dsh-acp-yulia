// Panic locations can otherwise embed the developer's username and registry
// checkout path even in a stripped, optimized Windows binary.
import { homedir, tmpdir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('../', import.meta.url)))
const home = homedir()
const paths = [
  [home, '/home/builder'],
  [tmpdir(), '/scratch'],
  [root, '/src'],
  [process.env.CARGO_TARGET_DIR || join(root, 'native', 'target'), '/target'],
  [process.env.CARGO_HOME || join(home, '.cargo'), '/cargo'],
  [process.env.RUSTUP_HOME || join(home, '.rustup'), '/rustup'],
]
  .map(([from, to]) => [resolve(root, from), to])
  .filter(([from]) => from !== parse(from).root)
  .sort(([a], [b]) => a.length - b.length)

export function releaseEnvironment() {
  const flags =
    process.env.CARGO_ENCODED_RUSTFLAGS !== undefined
      ? process.env.CARGO_ENCODED_RUSTFLAGS.split('\x1f').filter(Boolean)
      : (process.env.RUSTFLAGS || '').split(/\s+/).filter(Boolean)
  // rustc uses the last matching prefix. Keep the most specific paths last.
  for (const [from, to] of paths) flags.push('--remap-path-prefix=' + from + '=' + to)
  return { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') }
}

export function checkBuildPaths(bytes) {
  const text = bytes.toString('utf8').replaceAll('\\', '/').toLowerCase()
  const wide = bytes.toString('utf16le').replaceAll('\\', '/').toLowerCase()
  for (const [from, label] of paths) {
    const prefix = from.replaceAll('\\', '/').toLowerCase() + '/'
    if (text.includes(prefix) || wide.includes(prefix)) {
      throw new Error('Local build path in native artifact (' + label + '). Rebuild with npm run build:rust.')
    }
  }
}
