// Test-only access to unexported production helpers. Resolve local ESM imports
// to their original URLs and add exports in memory, without editing either
// source tree or adding test APIs to the shipped adapter.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function loadAdapter(engine, dir = '.') {
  assert.ok(homedir().startsWith(resolve('dist/perf-')), 'Use the isolated environment from tools/perf/isolate.ps1')
  const file = pathToFileURL(resolve(dir, 'antigravity-acp', 'index.js'))
  const code = readFileSync(file, 'utf8')
  const names = ['samePrefix', 'snapshotOf', 'renderTranscript', 'resolveToolName', 'Conversation', 'SCREENSHOT_DIR', 'continuationResults', 'Runtime']
  if (code.includes('function planDelta(')) names.push('planDelta', 'native')
  const text = code.replace(/from '(\.\/[^']+)'/g, (_, spec) => {
    const target = new URL(spec, file)
    if (spec === './native.js') target.searchParams.set('probe', engine)
    return `from '${target.href}'`
  }) + '\nexport { ' + names.join(', ') + ' }\n'
  const old = process.env.DSH_YULIA_ENGINE
  try {
    process.env.DSH_YULIA_ENGINE = engine
    const result = await import('data:text/javascript;base64,' + Buffer.from(text).toString('base64'))
    assert.equal(Boolean(result.native), engine === 'rust', 'forced engine must really be loaded')
    return result
  } finally {
    if (old === undefined) delete process.env.DSH_YULIA_ENGINE
    else process.env.DSH_YULIA_ENGINE = old
  }
}
