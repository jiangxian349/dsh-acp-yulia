// Build for the current Node runtime. No npm install hook, downloads or global changes.
import { releaseEnvironment, checkBuildPaths } from './build-paths.mjs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const slug = pkg.name.match(/^dsh-(gpt|acp)-yulia$/)?.[1]
if (!slug) throw new Error('Unknown DSH plugin')
const dir = join(root, pkg.exports['.'], '..', 'native')
const manifest = join(root, 'native', 'Cargo.toml')
const expected = 'dsh_' + slug + '_core'
const mode = process.argv.includes('--debug') ? 'debug' : 'release'
const child = spawnSync(
  'cargo',
  [
    'build',
    '--manifest-path',
    manifest,
    '--locked',
    '--message-format=json-render-diagnostics',
    ...(mode === 'release' ? ['--release'] : []),
  ],
  {
    stdio: ['ignore', 'pipe', 'inherit'],
    encoding: 'utf8',
    windowsHide: true,
    cwd: root,
    env: mode === 'release' ? releaseEnvironment() : process.env,
    maxBuffer: 16 * 1024 * 1024,
  },
)
if (child.error) throw child.error
if (child.status !== 0) process.exit(child.status || 1)
let library
for (const line of child.stdout.split('\n')) {
  if (!line.trim()) continue
  const msg = JSON.parse(line)
  if (msg.reason === 'compiler-artifact' && msg.target?.name === expected)
    library = msg.filenames.find((f) => /\.(dll|so|dylib)$/.test(f))
}
if (!library) throw new Error('Cargo did not produce ' + expected)
mkdirSync(dir, { recursive: true })
// A .node loaded in the DSH process is locked on Windows. Use immutable
// filenames and replace only the short selector after verifying the new DLL.
const target = process.platform + '-' + process.arch
const index = join(dir, target + '.sha256')
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const bytes = readFileSync(resolve(root, library))
if (mode === 'release') checkBuildPaths(bytes)
const digest = hash(bytes)
const file = (id) => join(dir, target + '.' + id + '.node')
const binary = file(digest)
const read = (name) => {
  try {
    return readFileSync(name)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return null
  }
}
const previous = read(index)?.toString('ascii').trim()
const current = read(binary)
if (!current || hash(current) !== digest) {
  const temp = binary + '.' + process.pid
  try {
    writeFileSync(temp, bytes)
    try {
      renameSync(temp, binary)
    } catch (error) {
      // An identical concurrent build may have won the rename.
      if (hash(readFileSync(binary)) !== digest) throw error
    }
  } finally {
    rmSync(temp, { force: true })
  }
}
const check = spawnSync(
  process.execPath,
  [
    '-e',
    'process.env.DSH_YULIA_ENGINE="js"; import(require("node:url").pathToFileURL(process.argv[2]).href)' +
      '.then(({assertBinding})=>assertBinding(require(process.argv[1]))).catch(e=>{console.error(e);process.exitCode=1})',
    binary,
    join(dir, '..', 'native.js'),
  ],
  { stdio: 'inherit', windowsHide: true },
)
if (check.error || check.status !== 0) throw check.error || new Error('Native ABI verification failed')
if (previous !== digest) {
  const temp = index + '.' + process.pid
  try {
    writeFileSync(temp, digest + '\n')
    renameSync(temp, index)
  } finally {
    rmSync(temp, { force: true })
  }
}
// npm honors a nested .npmignore inside a package files directory. Select
// only the active platform build even if old DLLs are still open in DSH.
const excludes = join(dir, '.npmignore')
const ignore = [
  '*.node',
  '*.node.*',
  '*.sha256',
  '*.sha256.*',
  '!' + target + '.' + digest + '.node',
  '!' + target + '.sha256',
  '',
].join('\n')
const staged = excludes + '.' + process.pid
try {
  writeFileSync(staged, ignore)
  renameSync(staged, excludes)
} finally {
  rmSync(staged, { force: true })
}
console.log('Built ' + mode + ' ' + binary)
