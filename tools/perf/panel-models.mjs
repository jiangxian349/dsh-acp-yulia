// Offline React panel + the actual settings endpoint, with a memory-only config.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { ModelVisibility } from '../../antigravity-acp/model-visibility.js'

const provider = 'antigravity'
const path = '/api/agy-doctor/models/visibility'
export async function verifyModels(withPanel, dir) {
  for (const width of [650, 380]) {
    await withPanel(12, width === 650 ? 'models-current' : 'models-legacy', width, false, async page => {
      assert.equal(await page.evaluate(() => window.bench.injected), width === 650 ? 'remote:session' : 'remote.session')
      const ids = await page.evaluate(() => window.bench.models.map(model => model.id))
      let fail = false, loseReply = false, held, saved, inFlight = 0, peak = 0
      const visibility = new ModelVisibility({
        catalog: () => new Map([[provider, ids]]), stopped: () => false,
        save: value => { if (fail) throw Error('private-path'); saved = value }, notify: () => {},
      })
      const route = visibility.route(path)
      await page.exposeFunction('saveModel', async body => {
        peak = Math.max(peak, ++inFlight)
        if (held) await held
        const response = await route.fetch(new Request('http://localhost' + path, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body,
        }))
        inFlight--
        if (loseReply) {
          loseReply = false
          return { data: { ok: false, error: 'Lost acknowledgement' }, status: 502 }
        }
        return { data: await response.json(), status: response.status }
      })
      await page.evaluate(path => {
        const b = window.bench
        b.interceptor = async (url, options) => {
          if (url !== path) return b.mock(url, options)
          const { data, status } = await window.saveModel(options.body)
          return Response.json(data, { status })
        }
        b.toggle('models').click()
      }, path)
      const section = page.locator('[data-collapsible=models]')
      const box = section.getByRole('checkbox')
      const button = name => section.getByRole('button', { name, exact: true })
      const settled = () => page.waitForFunction(() => !document.querySelector('[data-collapsible=models]').textContent.includes('正在保存'))
      await box.first().waitFor({ timeout: 4000 })
      assert.equal(await box.count(), ids.length)
      assert.equal(await section.locator('input:checked').count(), ids.length)
      assert.equal(await box.first().isEnabled(), true)
      let release
      held = new Promise(resolve => { release = resolve })
      await box.nth(0).press('Space')
      await box.nth(1).click()
      await box.nth(2).click()
      await box.nth(1).click()
      assert.equal(await section.locator('input:checked').count(), ids.length - 2)
      release()
      held = null
      await settled()
      assert.equal(peak, 1)
      assert.deepEqual(new Set(saved[provider]), new Set(ids.filter((_, i) => ![0, 2].includes(i))))
      assert.equal(await box.first().isChecked(), false)
      assert.equal(await section.locator('[data-current-model]').count(), 1)
      assert.match(await section.locator('[data-current-model]').innerText(), /已隐藏/)
      await page.evaluate(() => window.bench.toggle('models').click())
      await page.evaluate(() => window.bench.toggle('models').click())
      assert.equal(await box.first().isChecked(), false)
      await button('刷新模型').click()
      await page.waitForFunction(() => !window.bench.button('刷新模型')?.disabled && !!window.bench.button('刷新模型'))
      assert.equal(await box.first().isChecked(), false)
      await section.evaluate(el => el.scrollIntoView({ block: 'start' }))
      await page.screenshot({ path: join(dir, 'models-' + width + '.png') })
      assert.ok(await section.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      fail = true
      await box.first().click()
      await settled()
      await section.getByText(/模型选择保存失败/).first().waitFor({ timeout: 3000 })
      assert.doesNotMatch(await section.innerText(), /private-path/)
      assert.equal(await box.first().isChecked(), false)
      fail = false
      loseReply = true
      await box.first().click()
      await settled()
      assert.ok(saved[provider].includes(ids[0]))
      assert.equal(await box.first().isChecked(), true)
      assert.doesNotMatch(await section.innerText(), /保存失败|Lost acknowledgement/)
      loseReply = true
      await button('清空').click()
      await settled()
      assert.deepEqual(saved[provider], [])
      assert.doesNotMatch(await section.innerText(), /保存失败|Lost acknowledgement/)
      assert.equal(await section.locator('input:checked').count(), 0)
      assert.equal(await box.count(), ids.length)
      loseReply = true
      await button('全选').click()
      await settled()
      assert.equal(saved, undefined)
      assert.doesNotMatch(await section.innerText(), /保存失败|Lost acknowledgement/)
      assert.equal(await section.locator('input:checked').count(), ids.length)
      console.log('PASS', width, 'service key, keyboard, rapid toggles, stale refresh, rollback, lost response, none/all, layout')
    })
  }
}
