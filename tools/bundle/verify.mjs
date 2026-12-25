// Run from the repository after npm run pack:rust and a local, offline
// installation of that tgz. Never touch the installed package in failure tests.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkBuildPaths } from '../build-paths.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const dist = join(root, 'dist/perf-rust/release')
const manifest = JSON.parse(readFileSync(join(dist, 'package-manifest.json'), 'utf8'))
const sha = (b) => createHash('sha256').update(b).digest('hex')
assert.equal(sha(readFileSync(join(dist, manifest.artifact))), manifest.sha256)
assert.ok(process.argv[2], 'Pass the directory of the installed or extracted package')
const installed = resolve(process.argv[2])
const pkg = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
const files = []
function visit(dir) {
  for (const base of readdirSync(dir)) {
    const file = join(dir, base)
    const entry = lstatSync(file)
    if (entry.isDirectory()) visit(file)
    else {
      assert.ok(entry.isFile() && !entry.isSymbolicLink(), base)
      files.push(relative(installed, file).replaceAll('\\', '/'))
    }
  }
}
visit(installed)
assert.deepEqual(files.sort(), manifest.files.map((f) => f.path).sort())
for (const entry of manifest.files) {
  const bytes = readFileSync(join(installed, entry.path))
  assert.equal(bytes.length, entry.size, entry.path)
  if (entry.path.endsWith('.node')) {
    assert.equal(sha(bytes), manifest.binary)
    checkBuildPaths(bytes)
  }
}
assert.equal(pkg.name, manifest.name)
assert.equal(pkg.version, manifest.version)
assert.ok(!pkg.scripts && !pkg.dependencies && !pkg.optionalDependencies)
assert.equal(manifest.target, process.platform + '-' + process.arch)
const source = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
assert.deepEqual(pkg.exports, source.exports)
assert.deepEqual(pkg.dsh, source.dsh)
assert.ok(files.includes(pkg.dsh.bundle.patch.slice(2)))
for (const suffix of ['client', 'icon', 'locale/en.json', 'locale/zh.json']) {
  const [key, glob] = suffix.startsWith('locale/')
    ? ['./locale/*.json', suffix.split('/')[1].split('.')[0]]
    : ['./' + suffix, null]
  const path = pkg.exports[key].replace('*', glob || '')
  assert.equal(sha(readFileSync(join(installed, path))), sha(readFileSync(join(root, path))), path)
}
const entry = pkg.exports['.']
const init = String.raw`
  import {createRequire} from 'node:module'
  const mod=await import(process.argv[1])
  const loaded=Object.keys(createRequire(import.meta.url).cache).filter(p=>p.endsWith('.node'))
  console.log(JSON.stringify({exports:Object.keys(mod).map(k=>[k,typeof mod[k]]),count:loaded.length}))
`
function load(dir, mode, error) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', init, pkg.name], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    env: { ...process.env, DSH_YULIA_ENGINE: mode, NODE_OPTIONS: '' },
  })
  if (error) {
    assert.ok(r.status > 0 && r.signal == null)
    assert.match(r.stderr, error)
    return
  }
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout.trim().split('\n').at(-1))
}
const original = load(root, 'js')
assert.equal(original.count, 0)
for (const mode of ['rust', 'auto', 'js']) {
  const result = load(installed, mode)
  assert.equal(result.count, mode === 'js' ? 0 : 1)
  assert.deepEqual(result.exports, original.exports)
}
console.log(
  'PASS archive and files',
  manifest.files.length,
  'public exports',
  original.exports.length,
  'rust, auto, js',
)
const scratch = mkdtempSync(join(dist, 'verify-'))
try {
  cpSync(installed, scratch, { recursive: true })
  const base = join(scratch, dirname(entry), 'native', manifest.target)
  const selector = base + '.sha256'
  const binary = base + '.' + manifest.binary + '.node'
  assert.equal(readFileSync(selector, 'utf8').trim(), manifest.binary)
  writeFileSync(binary, 'deliberately invalid test file')
  assert.deepEqual(load(scratch, 'auto'), original)
  load(scratch, 'rust', /Native checksum mismatch/)
  writeFileSync(selector, 'not-a-digest')
  assert.deepEqual(load(scratch, 'auto'), original)
  load(scratch, 'rust', /Invalid native build selector/)
  rmSync(selector)
  assert.deepEqual(load(scratch, 'auto'), original)
  load(scratch, 'rust', /ENOENT/)
  console.log('PASS corrupted, invalid selector and missing file fall back only in auto mode')
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
