import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { assertBinding, native } from '../native.js'

test('an incomplete older binary cannot silently run with a newer bridge', () => {
  assert.throws(() => assertBinding({}), /Incompatible DSH kernel/)
  if (native) {
    assert.equal(assertBinding(native), native)
    assert.throws(() => assertBinding({ ...native, RpcDecoder: class {} }), /RpcDecoder/)
    assert.throws(() => assertBinding({ ...native, engineId: () => 'unrelated' }), /Incompatible/)
    assert.throws(() => assertBinding({ ...native, prepareProxyYaml: undefined }), /Incompatible/)
  }
})

test('selector, checksum and compatibility handling are deterministic in clean processes', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-kernel-'))
  t.after(() => rmSync(cwd, { recursive:true, force:true }))
  const dir = join(cwd, 'native')
  mkdirSync(dir)
  copyFileSync(new URL('../native.js', import.meta.url), join(cwd, 'native.mjs'))
  const base = join(dir, process.platform + '-' + process.arch)
  const read = mode => spawnSync(process.execPath,
    ['--input-type=module', '-e', 'import { engine } from "./native.mjs"; console.log(engine)'],
    { cwd, env: { ...process.env, DSH_YULIA_ENGINE: mode }, encoding:'utf8', windowsHide:true })
  const assertJs = mode => {
    const result = read(mode)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), 'js')
  }
  const assertRejected = (mode, message) => {
    const result = read(mode)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, message)
  }
  assertJs('auto')
  assertRejected('rust', /ENOENT/)
  assertRejected('unexpected', /DSH_YULIA_ENGINE/)
  writeFileSync(base + '.sha256', '../other-file')
  assertJs('auto')
  assertRejected('rust', /Invalid native build selector/)
  const digest = '0'.repeat(64)
  writeFileSync(base + '.sha256', digest + '\n')
  writeFileSync(base + '.' + digest + '.node', 'not a native library')
  assertJs('auto')
  assertJs('js')
  assertRejected('rust', /checksum mismatch/)
})
