import test from 'node:test'
import assert from 'node:assert/strict'
import { ModelVisibility } from '../model-visibility.js'

function setup(initial) {
  const routes = new Map([['first', ['a', 'b']], ['second', ['a', 'c']]])
  const saved = [], events = []
  let stopped = false
  const selection = new ModelVisibility({
    initial, catalog: () => routes, stopped: () => stopped,
    save: value => saved.push(value), notify: provider => events.push(provider),
  })
  const route = selection.route('/models/visibility')
  const request = (body, contentType = 'application/json', method = 'POST') => route.fetch(
    new Request('http://localhost' + route.path, {
      method, headers: { 'content-type': contentType }, body: typeof body === 'string' ? body : JSON.stringify(body),
    }))
  return { routes, selection, saved, events, request, stop: () => { stopped = true } }
}
const toggle = (provider, id, visible) => ({ action: 'set', provider, id, visible })

test('visibility is scoped by provider and exact id, including after discovery and reload', async () => {
  const { routes, selection, saved, events, request } = setup()
  assert.equal(selection.allows('first', 'a'), true)
  const response = await request(toggle('first', 'a', false), 'application/json; charset=utf-8')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual((await response.json()).modelVisibility.selected, { first: ['b'] })
  assert.equal(selection.allows('first', 'a'), false)
  assert.equal(selection.allows('second', 'a'), true)
  routes.get('first').push('new')
  assert.equal(selection.allows('first', 'new'), false)
  assert.equal(selection.allows('second', 'new'), true)
  assert.equal(setup(saved[0]).selection.allows('first', 'a'), false)
  await request(toggle('first', 'a', false))
  assert.equal(saved.length, 1)
  assert.deepEqual(events, ['first'])
  await request({ action: 'none' })
  assert.deepEqual(saved.at(-1), { first: [], second: [] })
  assert.equal(setup(saved.at(-1)).selection.hidden('second'), true)
  await request({ action: 'all' })
  assert.equal(saved.at(-1), undefined)
  assert.equal(selection.allows('first', 'new'), true)
  assert.deepEqual(events, ['first', 'first', 'second', 'first', 'second'])
})

test('concurrent clicks preserve independent edits, inactive providers and temporarily missing models', async () => {
  const { selection, saved, request } = setup({ inactive: ['hidden-route'], first: ['temporarily-gone', 'a', 'b'] })
  const edits = [toggle('first', 'a', false), toggle('second', 'a', false), toggle('first', 'b', false)]
  const responses = await Promise.all(edits.map(edit => request(edit)))
  assert.ok(responses.every(response => response.ok))
  assert.deepEqual(saved.at(-1), { inactive: ['hidden-route'], first: ['temporarily-gone'], second: ['c'] })
  assert.deepEqual(selection.snapshot().selected, { first: [], second: ['c'] })
  assert.equal(selection.allows('first', 'temporarily-gone'), true)
  assert.equal(selection.allows('first', 'a'), false)
  await request({ action: 'all' })
  assert.deepEqual(saved.at(-1), { inactive: ['hidden-route'] })
})

test('read, bad requests, failed saves and in-flight requests after disposal never change the catalog', async () => {
  const { selection, events, saved, request, stop } = setup()
  assert.equal((await request({ action: 'read' })).ok, true)
  for (const body of ['{', null, [], {}, toggle('unknown', 'a', false), toggle('first', 'b', 1),
    toggle('first', 'A', false), toggle('__proto__', 'b', true)]) {
    assert.equal((await request(body)).status, 400)
  }
  assert.equal((await request({ action: 'all' }, 'text/plain')).status, 415)
  assert.equal((await request({ action: 'none' }, 'application/json', 'PUT')).status, 405)
  const before = selection.snapshot()
  selection.save = () => { throw Error('PRIVATE FILE') }
  const failed = await request({ action: 'none' })
  assert.equal(failed.status, 400)
  assert.doesNotMatch(await failed.text(), /PRIVATE FILE/)
  const pending = request(toggle('first', 'b', false))
  stop()
  assert.match(await (await pending).text(), /已卸载/)
  assert.deepEqual(selection.snapshot(), before)
  assert.deepEqual(events, [])
  assert.deepEqual(saved, [])
})
