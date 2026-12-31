// Opt-in browser regression. Requires Playwright and DSH_HOST_PACKAGES pointing
// to the installed @deepseek-ai package directory. All Host responses are local fixtures.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { readClientSource, renderClient } from './build-client.mjs'

const { chromium, webkit } = createRequire(import.meta.url)('playwright')
const reactRoot = join(process.env.DSH_HOST_PACKAGES, 'dsh-client-ui-react', 'lib')
const client = renderClient(readClientSource() + '\nexport const fixture = { SessionTrashPanel, createActions, injectStyles, zh }')

for (const engine of [chromium, webkit]) {
  test(engine.name() + ' reviews a fixed selection and retries only failed trash entries', async t => {
    const executablePath = process.env[engine.name().toUpperCase() + '_EXECUTABLE_PATH']
    const browser = await engine.launch({ executablePath })
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 380, height: 820 } })
    page.setDefaultTimeout(5000)
    await page.setContent('<main></main>')
    await page.evaluate(() => {
      const modules = { '@deepseek-ai/dsh-client-ui-primitives': { Button: 'button' } }
      window.__ModuleLoader__ = { load({ chunk, factory }) {
        const value = factory(key => modules[key])
        if (chunk) modules['./' + chunk] = modules[chunk.slice(7, -3)] = value
        else {
          const { SessionTrashPanel, createActions, injectStyles, zh } = value.fixture
          injectStyles()
          const t = (key, args) => zh[key].replace(/[{](\w+)[}]/g, (_, k) => args[k])
          const view = modules.react.createElement(SessionTrashPanel, { t, actions: createActions() })
          modules['react-dom-client'].createRoot(document.querySelector('main')).render(view)
        }
      } }
      const entry = (id, state = 'deleted') => ({ id, state, scope: 'session', expiresAt: Date.now() + 86400000,
        sessions: (id === 'group' ? ['parent', 'child'] : [id]).map(sessionId => ({ sessionId })) })
      let entries = [entry('retry'), entry('group'), entry('keep'), entry('locked', 'restoring')]
      window.addInterrupted = () => {
        entries.push(...['one', 'two', 'three', 'four', 'five'].map(key => ({
          id: key, state: 'preparing', scope: 'session', sessions: [{ sessionId: 'source', title: 'Fixture log' }],
          interrupted: { version: 'version-' + key, digest: 'same', bytes: 114912, file: '/fixture/' + key + '/snapshots/source/session.v4.jsonl.zstd' },
        })), { id: 'unsafe', state: 'preparing', sessions: [{ sessionId: 'unsafe' }], warnings: ['unexpected file'] })
      }
      window.purges = []
      window.fetch = async (url, init) => {
        if (url.endsWith('.trash-list')) return Response.json({ entries, desktop: { available: true, fileManager: 'finder' } })
        if (url.endsWith('.trash-interrupted-reveal')) {
          window.revealed = JSON.parse(init.body)
          return Response.json({ opened: true })
        }
        if (!url.endsWith('.trash-purge')) throw Error(url)
        const body = JSON.parse(init.body)
        window.purges.push(body)
        if (window.purges.length === 1) {
          await new Promise(resolve => { window.resume = resolve })
          return Response.json({ error: { message: 'Fixture conflict' } }, { status: 409 })
        }
        entries = entries.filter(row => row.id !== body.id)
        return Response.json({ purged: true })
      }
    })
    for (const name of ['rolldown-runtime', 'react', 'react-dom', 'react-dom-client']) {
      await page.addScriptTag({ content: readFileSync(join(reactRoot, 'client.' + name + '.js'), 'utf8') })
    }
    await page.addScriptTag({ content: client })
    const button = name => page.getByRole('button', { name, exact: true })
    const row = id => page.locator('input[value="' + id + '"]')
    const all = page.locator('[name=trashSelectAll]')
    const requests = () => page.evaluate(() => window.purges)
    await all.check()
    assert.equal(await row('locked').isDisabled(), true)
    await page.getByText('已选 3 条记录 · 4 个会话').waitFor()
    await button('取消选择').click()
    await row('group').check()
    await row('retry').check()
    assert.equal(await all.evaluate(node => node.indeterminate), true)
    await button('永久清除所选…').click()
    await page.getByText(/2 条记录中的 3 个会话/).waitFor()
    assert.equal(await row('keep').count(), 0)
    await button('取消').click()
    assert.equal(await row('group').isChecked(), true)
    await button('永久清除所选…').click()
    await button('刷新').click()
    await page.getByText('可选 3 条记录').waitFor()
    assert.deepEqual(await requests(), [])
    await row('group').check()
    await row('retry').check()
    await button('永久清除所选…').click()
    await button('确认永久清除（2 条）').dblclick()
    await page.getByText(/已处理 0 \/ 2 条/).waitFor()
    const retry = { id: 'retry', confirmed: true }
    assert.deepEqual(await requests(), [retry])
    await page.evaluate(() => window.resume())
    await page.getByText(/Fixture conflict/).waitFor()
    await page.getByText('已选 1 条记录 · 1 个会话').waitFor()
    assert.equal(await row('retry').isChecked(), true)
    assert.equal(await row('keep').isChecked(), false)
    await button('永久清除所选…').click()
    await button('确认永久清除（1 条）').click()
    await page.getByText(/已永久清除 1 条记录/).waitFor()
    assert.deepEqual(await requests(), [retry, { id: 'group', confirmed: true }, retry])
    await page.getByText('可选 1 条记录').waitFor()
    await page.evaluate(() => window.addInterrupted())
    await button('刷新').click()
    await button('异常残留 · 6').waitFor()
    await all.check()
    await page.getByText('已选 1 条记录 · 1 个会话').waitFor()
    await button('异常残留 · 6').click()
    await page.getByText('5 份相同日志 · 共 561 KB').waitFor()
    assert.equal(await row('unsafe').isDisabled(), true)
    assert.equal(await all.isChecked(), false)
    await button('在 Finder 中定位').first().click()
    await page.waitForFunction(() => window.revealed)
    assert.deepEqual(await page.evaluate(() => window.revealed), { id: 'one', interruptedVersion: 'version-one' })
    await all.check()
    await page.getByText('已选 5 条记录 · 1 个会话').waitFor()
    await button('清理所选残留…').click()
    await page.getByText(/最后可用的日志/).waitFor()
    await button('取消').click()
    assert.equal((await requests()).length, 3)
    await row('two').uncheck()
    await button('清理所选残留…').click()
    await button('确认永久清除（4 条）').click()
    await page.getByText('已清除 4 份残留日志，涉及 1 个会话。').waitFor()
    assert.deepEqual((await requests()).slice(3), ['one', 'three', 'four', 'five'].map(id => ({ id, confirmed: true, interruptedVersion: 'version-' + id })))
    await row('two').waitFor()
    await button('回收记录 · 2').click()
    await row('keep').waitFor()
    assert.equal(await row('keep').isChecked(), false)
  })
}
