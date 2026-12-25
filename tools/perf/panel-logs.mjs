// Run with node tools/perf/panel.mjs . <output> logs. These tests run offline.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const plugin = 'dsh-acp-yulia'
const api = '/api/agy-doctor/logs'
export async function verifyLogs(withPanel, dir) {
  for (const width of [650, 380]) {
    await withPanel(12, 'overview', width, false, async page => {
      const button = page.getByRole('button', { name: '导出详细日志', exact: true })
      const notice = page.locator('[data-log-notice]')
      assert.ok(await button.isEnabled())
      await page.evaluate(({ api, plugin }) => {
        const b = window.bench
        b.logCalls = 0
        b.saves = []
        b.released = []
        const revoke = URL.revokeObjectURL.bind(URL)
        URL.revokeObjectURL = url => { b.released.push(url); revoke(url) }
        b.interceptor = async (url, options) => {
          if (b.stallRefresh && url === '/api/agy-subscription/status') {
            return new Promise(resolve => { b.resume = () => resolve(b.mock(url, options)) })
          }
          if (url !== api) return b.mock(url, options)
          b.logCalls++
          if (options.method !== 'POST' || options.body !== '{}') throw new Error('unexpected export request')
          if (b.error === 'offline') throw new Error('PRIVATE-SENTINEL')
          if (b.error === '404') return new Response('not found', { status: 404 })
          if (b.error === 'invalid') return Response.json({ ok: true, report: { email: 'PRIVATE-SENTINEL' } })
          if (b.error === 'hang') return new Promise(() => {})
          return Response.json({ ok: true, report: { schema: 1, plugin, events: [{ event: 'turn.start' }] } })
        }
        const blobs = new Map()
        const create = URL.createObjectURL.bind(URL)
        URL.createObjectURL = blob => {
          const url = create(blob)
          blobs.set(url, blob)
          return url
        }
        window.dshDesktop = { fileActions: { async save(request) {
          const contents = await blobs.get(request.url).text()
          b.saves.push({ request, contents })
          if (b.error === 'disk') throw Error('PRIVATE-SENTINEL')
          if (b.error === 'cancel') return { status: 'cancelled' }
          return { status: 'saved', path: 'test/' + request.name }
        } } }
      }, { api, plugin })
      const click = () => button.click()
      await page.screenshot({ path: join(dir, 'settings-' + width + '.png'), fullPage: true })
      await button.evaluate(b => { b.click(); b.click() })
      await notice.waitFor()
      assert.match(await notice.textContent(), /已保存到下载文件夹/)
      const first = await page.evaluate(() => ({
        calls: window.bench.logCalls, saves: window.bench.saves, released: window.bench.released,
        overflow: document.documentElement.scrollWidth - innerWidth,
      }))
      assert.equal(first.overflow, 0)
      assert.equal(first.calls, 1)
      assert.equal(first.saves.length, 1)
      const { request, contents } = first.saves[0]
      assert.deepEqual(first.released, [request.url])
      assert.equal(request.mode, 'download')
      assert.equal(request.mediaType, 'application/json')
      assert.ok(request.name.startsWith(plugin + '-logs-') && request.name.endsWith('.json'))
      const log = JSON.parse(contents)
      assert.equal(log.plugin, plugin)
      assert.equal(log.server.events[0].event, 'turn.start')
      assert.ok(log.client.requests.length >= 2)
      assert.doesNotMatch(contents, /PRIVATE-SENTINEL|东京|@example|127\.0\.0\.1|Bearer/)
      await page.screenshot({ path: join(dir, 'saved-' + width + '.png'), fullPage: true })
      if (width === 380) return

      // A hanging quota read must not block export or be cancelled by it.
      await page.evaluate(() => { window.bench.stallRefresh = true })
      await page.locator('header button').filter({ hasText: /^刷新$/ }).first().click()
      await page.waitForFunction(() => !!window.bench.resume)
      assert.ok(await button.isEnabled())
      await click()
      await page.waitForFunction(() => window.bench.saves.length === 2 && !!document.querySelector('[data-log-notice]'))
      const busyLog = await page.evaluate(() => JSON.parse(window.bench.saves.at(-1).contents))
      assert.ok(busyLog.client.requests.some(r => r.state === 'pending' && r.operation === 'agy-subscription/status' && r.elapsedMs >= 0))
      await page.evaluate(() => { window.bench.stallRefresh = false; window.bench.resume() })
      await page.waitForFunction(() => !document.querySelector('header button').disabled)

      for (const [reason, label] of [['disk', /导出失败/], ['cancel', /已取消/], ['404', /仅含界面/],
        ['invalid', /仅含界面/], ['offline', /仅含界面/], ['hang', /仅含界面/]]) {
        await page.evaluate(reason => {
          window.bench.error = reason
          if (reason === 'hang') {
            const original = window.setTimeout
            window.setTimeout = (fn, ms, ...args) => original(fn, ms === 5000 ? 15 : ms, ...args)
          }
        }, reason)
        await click()
        await page.waitForFunction(() => !!document.querySelector('[data-log-notice]') &&
          !document.querySelector('[data-action=export-logs]').disabled)
        assert.match(await notice.textContent(), label)
        const text = await page.evaluate(() => window.bench.saves.at(-1).contents)
        assert.doesNotMatch(text + await notice.textContent(), /PRIVATE-SENTINEL/)
        if (!['disk', 'cancel'].includes(reason)) {
          const fallback = JSON.parse(text)
          assert.ok(fallback.unavailable)
          assert.equal(fallback.server, undefined)
          assert.ok(fallback.client.requests.length > 0)
        }
      }
      assert.equal(await page.evaluate(() => window.bench.released.length), 8)

      await page.evaluate(() => { window.bench.error = null; delete window.dshDesktop })
      const downloaded = page.waitForEvent('download')
      await click()
      const file = await downloaded
      assert.ok(file.suggestedFilename().startsWith(plugin + '-logs-'))
      const output = join(dir, plugin + '-web.json')
      await file.saveAs(output)
      assert.equal(JSON.parse(readFileSync(output, 'utf8')).server.plugin, plugin)
      assert.match(await notice.textContent(), /已请求下载/)
    })
  }
  console.log('PASS log export: desktop, web file, stalled quota, narrow layout, double click, cancellation, save failure, offline, timeout, invalid and 404 responses')
}
