// npm run pack:rust. Produce a minimal, installable DSH package. Build in
// a fresh directory, with no changes to the source or running plugin.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rolldown } from 'rolldown'
import { checkBuildPaths } from '../build-paths.mjs'
import { writeNotices } from './notices.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
process.chdir(root)
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
assert.match(pkg.name, /^dsh-(gpt|acp)-yulia$/)
const target = process.platform + '-' + process.arch
const entry = pkg.exports['.'].slice(2)
const folder = dirname(entry)
assert.ok(folder === 'chatgpt' || folder === 'antigravity-acp')
const dir = resolve('dist/perf-rust/release')
mkdirSync(dir, { recursive: true })
const stage = mkdtempSync(join(dir, 'stage-'))
const native = folder + '/native/'
const selector = native + target + '.sha256'
const digest = readFileSync(selector, 'utf8').trim()
assert.match(digest, /^[a-f0-9]{64}$/)
const binary = native + target + '.' + digest + '.node'
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
assert.equal(sha256(binary), digest)
checkBuildPaths(readFileSync(binary))
const files = [
  'LICENSE',
  'README.md',
  'README.en.md',
  'CHANGELOG.md',
  'RUST.md',
  folder + '/client.js',
  folder + '/icon.svg',
  folder + '/cordis.patch.yml',
  folder + '/locale/en.json',
  folder + '/locale/zh.json',
  native + 'README.md',
  selector,
  binary,
  ...(folder === 'chatgpt'
    ? ['dsh-gpt-yulia.local.example.json']
    : [folder + '/README.md', 'antigravity-acp.local.example.json']),
]
for (const path of files) {
  const dest = join(stage, path)
  mkdirSync(dirname(dest), { recursive: true })
  if (path.endsWith('.md')) {
    // The runtime archive omits source-only files and large guide images.
    // Keep those links usable against the corresponding stable docs.
    const ref = 'v' + pkg.version
    const base = 'https://github.com/jiangxian349/' + pkg.name
    const markdown = readFileSync(path, 'utf8').replace(
      /\]\((?:\.\.\/)?((?:docs\/|tools\/|scripts\/|antigravity-acp\/package\.json)[^)\s]*)\)/g,
      (_, file) => '](' + base + (/\.(?:svg|png)$/.test(file) ? '/raw/' : '/blob/') + ref + '/' + file + ')',
    )
    writeFileSync(dest, markdown)
  } else copyFileSync(path, dest)
}
writeNotices(join(stage, native))
files.push(native + 'THIRD_PARTY.txt', native + 'RUST-STD.html.gz')
const bundler = await rolldown({
  input: entry,
  platform: 'node',
  onwarn(w) {
    throw Error(w.message)
  },
})
try {
  const { output } = await bundler.write({ file: join(stage, entry), format: 'esm', codeSplitting: false })
  assert.equal(output.length, 1)
  for (const spec of [...output[0].imports, ...output[0].dynamicImports]) {
    assert.ok(spec.startsWith('node:') && isBuiltin(spec), 'Unexpected runtime dependency ' + spec)
  }
} finally {
  await bundler.close()
}
files.push(entry)
delete pkg.scripts
pkg.files = files.slice().sort()
writeFileSync(join(stage, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
const run = (args, mode) =>
  execFileSync(process.execPath, args, {
    cwd: stage,
    windowsHide: true,
    encoding: 'utf8',
    env: { ...process.env, DSH_YULIA_ENGINE: mode },
  })
run(['--check', folder + '/client.js'], 'js')
for (const mode of ['rust', 'js']) {
  run(
    [
      '--input-type=module',
      '-e',
      'const plugin=await import(process.argv[1]);if(typeof plugin.apply!=="function")process.exit(1)',
      pkg.name,
    ],
    mode,
  )
}
assert.equal(sha256(join(stage, binary)), digest)
assert.equal(readFileSync(join(stage, selector), 'utf8').trim(), digest)
if (!process.env.npm_execpath) throw Error('Run npm run pack:rust from the project root.')
const packed = JSON.parse(
  run(
    [process.env.npm_execpath, 'pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', dir],
    'rust',
  ),
)
const archive = Array.isArray(packed) ? packed[0] : packed[pkg.name]
assert.equal(archive?.name, pkg.name, 'Unexpected npm pack result')
assert.equal(archive.version, pkg.version)
assert.equal(archive.filename, basename(archive.filename))
assert.deepEqual(archive.files.map((f) => f.path).sort(), [...files, 'package.json'].sort())
const path = join(dir, archive.filename)
const record = {
  name: pkg.name,
  version: pkg.version,
  target,
  sha256: sha256(path),
  binary: digest,
  artifact: archive.filename,
  size: archive.size,
  unpackedSize: archive.unpackedSize,
  files: archive.files,
}
writeFileSync(join(dir, 'package-manifest.json'), JSON.stringify(record, null, 2) + '\n')
console.log(path, record.sha256, archive.entryCount + ' files', archive.size + ' bytes')
