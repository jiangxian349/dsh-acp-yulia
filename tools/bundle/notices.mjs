// Collect exact dependency notices from the locked crates used on this target.
// The napi-rs workspace license is absent from its registry subpackages.
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const read = (path) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n').trimEnd()
const run = (tool, args) =>
  execFileSync(tool, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 16 << 20 }).trim()
export function writeNotices(dest) {
  const version = run('rustc', ['-vV'])
  const target = /^host: (\S+)$/m.exec(version)[1]
  const meta = JSON.parse(
    run('cargo', [
      'metadata',
      '--manifest-path',
      'native/Cargo.toml',
      '--locked',
      '--offline',
      '--format-version',
      '1',
      '--filter-platform',
      target,
    ]),
  )
  const licenses = new Map()
  function add(id, path) {
    const body = read(path)
    if (!body) throw Error('Empty notice: ' + id)
    if (!licenses.has(body)) licenses.set(body, [])
    licenses.get(body).push(id)
  }
  for (const pkg of meta.packages.filter((p) => p.source).sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const id = pkg.name + ' ' + pkg.version + ' (' + pkg.license + ')'
    const root = dirname(pkg.manifest_path)
    if (['napi', 'napi-build', 'napi-derive', 'napi-derive-backend', 'napi-sys'].includes(pkg.name)) {
      add(id, join(here, 'NAPI-LICENSE'))
      continue
    }
    const name = ['LICENSE-MIT', 'license-mit', 'LICENSE_CC0', 'LICENSE-CC0', 'LICENSE'].find((name) =>
      existsSync(join(root, name)),
    )
    if (!name) throw Error('Missing license: ' + id)
    add(id, join(root, name))
    if (pkg.license.includes('Unicode-3.0')) add(id, join(root, 'LICENSE-UNICODE'))
  }
  const packer = join(here, 'node_modules', 'rolldown')
  add('Rolldown ' + JSON.parse(read(join(packer, 'package.json'))).version, join(packer, 'LICENSE'))
  add('Rolldown contributor notices', join(packer, 'THIRD-PARTY-LICENSE'))
  const notes = [
    'Third-party notices · ' + version.split('\n')[0],
    'License options are listed as published by each dependency.',
  ]
  for (const [body, items] of licenses) notes.push(items.join('\n') + '\n\n' + body)
  const std = join(run('rustc', ['--print', 'sysroot']), 'share', 'doc', 'rust', 'COPYRIGHT-library.html')
  writeFileSync(join(dest, 'RUST-STD.html.gz'), gzipSync(readFileSync(std), { level: 9 }))
  notes.push('Rust standard library notices are included in RUST-STD.html.gz.')
  writeFileSync(join(dest, 'THIRD_PARTY.txt'), notes.join('\n\n' + '='.repeat(72) + '\n\n') + '\n')
}
