// Manual smoke test for the web console. Needs the console (8787) and the fixture site (8799) running.
//   node tests/smoke-ui.mjs <screenshot-dir>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'

const out = process.argv[2] ?? 'smoke-shots'
const base = process.env.CONSOLE ?? 'http://127.0.0.1:8787'
mkdirSync(out, { recursive: true })

const browser = await chromium.launch({
  executablePath: process.env.WEBSPIDER_BROWSER || undefined,
  headless: true,
  args: ['--disable-blink-features=AutomationControlled', '--no-default-browser-check'],
})
const problems = []
const cleanup = []

// Demo entries are test fixtures only: create them through the API and remove them afterward.
const demoTasks = {
  'demo-list.yaml': `name: demo-list
site: fixture
start: http://127.0.0.1:8799/list
limits: { delay: [100, 300], detailConcurrency: 2 }
collect:
  list: li.item
  key: title
  fields:
    title: h2
    url: { selector: "h2 a", attr: href, absolute: true }
  next: a.next
  maxPages: 5
  detail:
    waitFor: .title
    fields:
      price: { selector: .price, regex: '[0-9]+' }
      stock: .stock
      tags: { selector: ".tags i", multiple: true }
`,
  'demo-form.yaml': 'name: demo-form\nsite: fixture\ninputs:\n  text: { default: hello, label: 填入输入框的文字 }\nstart: http://127.0.0.1:8799/form\nsteps:\n  - fill: { selector: "#q", value: "${input.text}" }\n  - click: "#go"\n  - waitFor: "#later"\n  - click: "#later"\n  - screenshot: after-click\ncollect:\n  list: "#out"\n  fields:\n    out: { attr: text }\n',
  'demo-login.yaml': 'name: demo-login\nsite: fixture\nprofile: demo\nstart: http://127.0.0.1:8799/private\ncollect:\n  list: body\n  fields:\n    text: { selector: "#secret", default: "NOT LOGGED IN" }\n',
  'demo-terms.yaml': 'name: demo-terms\ninputs:\n  book: { label: 表格文件, default: demo-terms.xlsx, pick: workbook }\n  tab: { label: 分表, default: 词表, pick: worksheet, of: book }\nsheet:\n  file: "${input.book}"\n  sheet: "${input.tab}"\n  columns: [核心俄语热搜词, 长尾俄语搜索词]\n  where:\n    优先级: S\n    风险级: [中, 低]\n  separator: "；"\n',
}
const demoWorkflow = { name: 'demo-flow', inputs: {}, nodes: [
  { id: 'list', task: 'demo-list.yaml', join: 'all', inputs: {}, x: 40, y: 110 },
  { id: 'form', task: 'demo-form.yaml', join: 'all', inputs: { text: '{{list.first.title}}' }, x: 340, y: 40 },
  { id: 'fallback', task: 'demo-login.yaml', join: 'all', inputs: {}, x: 340, y: 190 },
], edges: [{ from: 'list', to: 'form', when: 'success' }, { from: 'list', to: 'fallback', when: 'failure' }] }
for (const [file, content] of Object.entries(demoTasks)) {
  const r = await fetch(`${base}/api/tasks/${encodeURIComponent(file)}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content }) })
  if (!r.ok) throw new Error(`cannot create smoke task ${file}: ${r.status}`)
}
{
  const r = await fetch(`${base}/api/workflows/demo-flow.json`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workflow: demoWorkflow }) })
  if (!r.ok) throw new Error(`cannot create smoke workflow: ${r.status}`)
}
cleanup.push(async () => {
  await fetch(`${base}/api/workflows/demo-flow.json`, { method: 'DELETE' })
  await Promise.all(Object.keys(demoTasks).map((file) => fetch(`${base}/api/tasks/${encodeURIComponent(file)}`, { method: 'DELETE' })))
})
// A step that throws must not leave the browser, schedules and test workflows behind.
process.on('uncaughtException', async (e) => {
  console.log(`FAIL  script stopped: ${String(e.message).split('\n')[0]}`)
  await browser.close().catch(() => undefined)
  for (const fn of cleanup) await fn().catch(() => undefined)
  process.exitCode = 1
})
const check = (ok, msg) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`)
  if (!ok) problems.push(msg)
}

async function open(viewport) {
  const ctx = await browser.newContext({ viewport })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`))
  page.on('console', (m) => m.type() === 'error' && problems.push(`console: ${m.text()}`))
  return { ctx, page }
}

// Headless Chrome occasionally refuses a capture right after navigation, so retry briefly.
async function shot(page, name) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await page.screenshot({ path: join(out, `${name}.png`) })
    } catch (e) {
      if (attempt >= 4) throw e
      await page.waitForTimeout(400)
    }
  }
}
const overflowX = (page) => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)

// Polls until `fn` returns something truthy; resolves to that value, or null on timeout.
async function until(fn, ms = 10000, every = 200) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) return null
    await new Promise((r) => setTimeout(r, every))
  }
}
const urlSoon = (page, re, ms = 8000) => page.waitForURL(re, { timeout: ms }).then(() => true, () => false)

// The add list is only in the side panel while nothing is selected, and a new node is selected.
async function addTask(page, file) {
  const btn = page.locator(`button[title^="添加 ${file}"]`)
  if (!(await btn.isVisible())) await page.locator('.wf-canvas .react-flow__pane').click({ position: { x: 10, y: 450 } })
  await btn.click()
}

/** Removes a workflow, its runs and the task runs behind them. */
async function dropWorkflow(file) {
  const wruns = await (await fetch(`${base}/api/workflow-runs?workflow=${file}`)).json().catch(() => [])
  const runIds = []
  for (const w of wruns) {
    if (w.status === 'running' || w.status === 'queued') await fetch(`${base}/api/workflow-runs/${encodeURIComponent(w.id)}/cancel`, { method: 'POST' })
    for (const n of w.nodes) if (n.run_id) runIds.push(n.run_id)
  }
  for (const w of wruns) {
    await until(async () => (await (await fetch(`${base}/api/workflow-runs/${encodeURIComponent(w.id)}`)).json()).status !== 'running', 15000)
    await fetch(`${base}/api/workflow-runs/${encodeURIComponent(w.id)}`, { method: 'DELETE' })
  }
  for (const id of runIds) await fetch(`${base}/api/runs/${encodeURIComponent(id)}`, { method: 'DELETE' })
  await fetch(`${base}/api/workflows/${file}`, { method: 'DELETE' })
}

/* ---------- desktop: tasks, run, results ---------- */
{
  const { ctx, page } = await open({ width: 1280, height: 800 })
  await page.goto(`${base}/#/tasks`)
  await page.getByRole('button', { name: /demo-list/ }).waitFor()
  await shot(page, 'desktop-tasks-empty')
  await page.getByRole('button', { name: /demo-list/ }).click()
  await page.getByText('校验通过').waitFor()
  check(true, 'task opens and validates')
  await shot(page, 'desktop-tasks-editor')

  // A bad edit must be reported and block running.
  const area = page.getByLabel('任务 YAML')
  const original = await area.inputValue()
  await area.fill(original.replace('collect:', 'collectt:'))
  await page.locator('.problems:not(.good)').waitFor()
  check(await page.getByRole('button', { name: '运行', exact: true }).isDisabled(), 'invalid task disables Run')
  await shot(page, 'desktop-tasks-invalid')
  await area.fill(original)
  await page.getByText('校验通过').waitFor()

  await page.getByRole('button', { name: '运行', exact: true }).click()
  await page.getByRole('button', { name: '开始' }).click()
  await page.waitForURL(/#\/runs\//)
  const runId = decodeURIComponent(page.url().split('#/runs/')[1])
  let status = ''
  for (let i = 0; i < 60 && status !== 'succeeded' && status !== 'failed'; i++) {
    await page.waitForTimeout(500)
    const runs = await (await page.request.get(`${base}/api/runs`)).json()
    status = runs.find((r) => r.id === runId)?.status ?? ''
  }
  check(status === 'succeeded', `run from the UI finished (${status})`)
  await page.waitForTimeout(600)
  await shot(page, 'desktop-run-detail')

  const csv = await page.request.get(`${base}/api/runs/${encodeURIComponent(runId)}/download?format=csv`)
  const csvText = await csv.text()
  check(csv.ok() && csvText.includes('商品 10'), `CSV download has all rows (${csvText.split('\n').filter(Boolean).length - 1} rows)`)
  check(csvText.charCodeAt(0) === 0xfeff, 'CSV starts with a UTF-8 BOM')

  await page.goto(`${base}/#/runs`)
  await page.getByRole('heading', { name: '运行记录' }).waitFor()
  await shot(page, 'desktop-runs')

  await page.goto(`${base}/#/schedules`)
  await page.getByRole('heading', { name: '定时' }).waitFor()
  await page.getByLabel('cron 表达式').fill('*/30 * * * *')
  await page.getByRole('button', { name: '添加' }).click()
  await page.getByText('*/30 * * * *').first().waitFor()
  check(true, 'schedule created from the UI')
  cleanup.push(async () => {
    const list = await (await fetch(`${base}/api/schedules`)).json()
    for (const s of list.filter((x) => x.cron === '*/30 * * * *')) await fetch(`${base}/api/schedules/${s.id}`, { method: 'DELETE' })
  })
  await shot(page, 'desktop-schedules')
  check(!(await overflowX(page)), 'desktop: no horizontal overflow')
  await ctx.close()
}

/* ---------- workflow: build on the canvas, run, watch node status ---------- */
{
  const { ctx, page } = await open({ width: 1280, height: 800 })
  const name = 'smoke-flow'
  const file = `${name}.json`
  cleanup.push(async () => {
    const wruns = await (await fetch(`${base}/api/workflow-runs?workflow=${file}`)).json()
    const runIds = []
    for (const w of wruns) {
      for (const n of w.nodes) if (n.run_id) runIds.push(n.run_id)
      await fetch(`${base}/api/workflow-runs/${encodeURIComponent(w.id)}`, { method: 'DELETE' })
    }
    for (const id of runIds) await fetch(`${base}/api/runs/${encodeURIComponent(id)}`, { method: 'DELETE' })
    await fetch(`${base}/api/workflows/${file}`, { method: 'DELETE' })
  })

  await page.goto(`${base}/#/workflows`)
  await page.getByRole('button', { name: /demo-flow/ }).waitFor()
  await shot(page, 'desktop-workflows-list')
  await page.getByRole('button', { name: '新建工作流' }).click()
  await page.getByLabel(/保存为 workflows/).fill(name)
  await page.getByRole('button', { name: '创建', exact: true }).click()
  await page.getByLabel('工作流名称').waitFor()
  check(await page.getByRole('button', { name: '运行', exact: true }).isDisabled(), 'empty workflow cannot run')

  await addTask(page, 'demo-list.yaml')
  await addTask(page, 'demo-form.yaml')
  await page.waitForTimeout(500)
  check((await page.locator('.react-flow__node').count()) === 2, 'two nodes on the canvas')

  const handle = (id, kind) => page.locator(`.react-flow__node[data-id="${id}"] .react-flow__handle.${kind}`)
  async function drag(from, to) {
    const a = await handle(from, 'source').boundingBox()
    const b = await handle(to, 'target').boundingBox()
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2)
    await page.mouse.down()
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 })
    await page.mouse.up()
    await page.waitForTimeout(250)
  }
  await drag('demo-list', 'demo-form')
  check((await page.locator('.react-flow__edge').count()) === 1, 'dragging between handles creates an edge')
  await drag('demo-form', 'demo-list')
  check((await page.locator('.react-flow__edge').count()) === 1, 'a connection that would close a cycle is refused')

  await page.locator('.react-flow__edge-textwrapper').first().click({ force: true })
  await page.getByLabel('触发条件').waitFor()
  check((await page.getByLabel('触发条件').inputValue()) === 'success', 'new edge defaults to "on success"')

  // Bind the form node's `text` input to the first title the list node produces.
  await page.locator('.react-flow__node[data-id="demo-form"]').click()
  await page.getByLabel('输入 text', { exact: true }).waitFor()
  await page.getByLabel('为 text 插入引用').waitFor()
  await page.getByLabel('输入 text', { exact: true }).fill('{{demo-list.first.title}}')
  await shot(page, 'desktop-workflow-editor')

  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('已保存').waitFor()
  const stored = await (await page.request.get(`${base}/api/workflows/${file}`)).json()
  check(stored.workflow.nodes.length === 2 && stored.workflow.edges.length === 1, 'workflow saved to disk with 2 nodes and 1 edge')
  const storedForm = stored.workflow.nodes.find((n) => n.id === 'demo-form')
  check(storedForm?.inputs?.text === '{{demo-list.first.title}}', 'node input binding is saved with the workflow')

  await page.getByRole('button', { name: '运行', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.wf-node.running, .wf-node.succeeded, .wf-node.queued'), null, { timeout: 15000 })
  await shot(page, 'desktop-workflow-running')
  let wf = null
  for (let i = 0; i < 120; i++) {
    await page.waitForTimeout(500)
    const list = await (await page.request.get(`${base}/api/workflow-runs?workflow=${file}`)).json()
    wf = list[0] ?? null
    if (wf && !['queued', 'running'].includes(wf.status)) break
  }
  check(wf?.status === 'succeeded', `workflow run finished (${wf?.status})`)
  await page.locator('.wf-node.succeeded').nth(1).waitFor()
  check((await page.locator('.wf-node.succeeded').count()) === 2, 'both nodes show as succeeded on the canvas')
  const formNode = wf.nodes.find((n) => n.id === 'demo-form')
  // demo-list opens two detail pages at once, so which item is written first varies. Compare with what it really wrote first.
  const listNode = wf.nodes.find((n) => n.id === 'demo-list')
  const listItems = await (await page.request.get(`${base}/api/runs/${encodeURIComponent(listNode.run_id)}/items`)).json()
  const firstTitle = String(listItems.items?.[0]?.title ?? '')
  check(firstTitle !== '' && formNode?.inputs?.text === firstTitle, `value passed from the list node (${formNode?.inputs?.text})`)
  const formItems = await (await page.request.get(`${base}/api/runs/${encodeURIComponent(formNode.run_id)}/items`)).json()
  check(String(formItems.items?.[0]?.out ?? '').startsWith(`got:${firstTitle}`), `form task received it (${formItems.items?.[0]?.out})`)
  await shot(page, 'desktop-workflow-done')

  await page.locator('.react-flow__node[data-id="demo-form"]').click()
  await page.locator('.wf-data').first().waitFor()
  check((await page.locator('.wf-data').first().innerText()).includes(firstTitle), 'run panel shows the value the node received')
  await shot(page, 'desktop-workflow-node-io')
  await page.getByRole('button', { name: /查看结果与日志/ }).click()
  await page.waitForURL(/#\/runs\//)
  check(true, 'node opens its task run in the run history')
  await ctx.close()
}

/* ---------- workflow: a node with a bad/missing task warns but does not block "运行" ---------- */
{
  const { ctx, page } = await open({ width: 1280, height: 800 })
  const name = 'smoke-flow-warn'
  const file = `${name}.json`
  cleanup.push(() => dropWorkflow(file))
  await fetch(`${base}/api/workflows/${encodeURIComponent(file)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflow: { name, nodes: [{ id: 'good', task: 'demo-list.yaml', x: 0, y: 0 }, { id: 'bad', task: 'nope.yaml', x: 300, y: 0 }], edges: [] } }),
  })
  await page.goto(`${base}/#/workflows/${encodeURIComponent(file)}`)
  await page.getByLabel('工作流名称').waitFor()
  await page.locator('.problems.warn').waitFor()
  check(!(await page.getByRole('button', { name: '运行', exact: true }).isDisabled()), 'a node with a missing task warns but leaves Run enabled')
  await shot(page, 'desktop-workflow-warn')
  await page.getByRole('button', { name: '运行', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.wf-node.failed'), null, { timeout: 15000 })
  let wf = null
  for (let i = 0; i < 60; i++) {
    await page.waitForTimeout(300)
    const list = await (await page.request.get(`${base}/api/workflow-runs?workflow=${file}`)).json()
    wf = list[0] ?? null
    if (wf && !['queued', 'running'].includes(wf.status)) break
  }
  const bad = wf?.nodes.find((n) => n.id === 'bad')
  const good = wf?.nodes.find((n) => n.id === 'good')
  check(bad?.status === 'failed' && String(bad?.error ?? '').includes('nope.yaml'), `the bad node failed on its own (${bad?.status})`)
  check(good?.status === 'succeeded', `the other node ran normally (${good?.status})`)
  await ctx.close()
}

/* ---------- live session: canvas, click, type ---------- */
{
  /* ---------- typed workflow inputs: number, choice and switch controls, checked before a run ---------- */
  const { ctx, page } = await open({ width: 1280, height: 800 })
  const name = 'smoke-flow-typed'
  const file = `${name}.json`
  cleanup.push(() => dropWorkflow(file))
  await fetch(`${base}/api/workflows/${encodeURIComponent(file)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      workflow: {
        name,
        inputs: {
          factor: { type: 'number', min: 1, max: 5, step: 0.5, default: '2' },
          mode: { type: 'choice', options: ['fast', 'full'], default: 'fast' },
          dry: { type: 'boolean' },
          note: { default: 'hi' },
        },
        nodes: [{ id: 'good', task: 'demo-list.yaml', x: 0, y: 0 }],
        edges: [],
      },
    }),
  })
  await page.goto(`${base}/#/workflows/${encodeURIComponent(file)}`)
  await page.getByLabel('工作流名称').waitFor()

  // The side panel shows each declaration with the type it has.
  check((await page.getByLabel('factor 的类型').inputValue()) === 'number', 'the side panel shows factor as a number input')
  check((await page.getByLabel('mode 的类型').inputValue()) === 'choice', 'the side panel shows mode as a choice')
  check((await page.getByLabel('dry 的类型').inputValue()) === 'boolean', 'the side panel shows dry as a switch')
  check((await page.getByLabel('note 的类型').inputValue()) === 'text', 'an input without a type is text')
  check((await page.getByLabel('mode 的选项').inputValue()) === 'fast\nfull', 'the options are listed one per line')

  // Changing a type in the side panel is saved with the workflow.
  await page.getByLabel('note 的类型').selectOption('number')
  await page.getByLabel('note 的最小值').fill('0')
  await page.getByRole('button', { name: /^保存/ }).click()
  const saved = await until(async () => {
    const w = (await (await page.request.get(`${base}/api/workflows/${file}`)).json()).workflow
    return w?.inputs?.note?.type === 'number' ? w : null
  }, 8000)
  check(saved?.inputs?.note?.type === 'number' && saved.inputs.note.min === 0, 'a type changed in the side panel is saved')
  check(saved?.inputs?.note?.default === undefined, 'switching to number drops a default that is not a number')

  // The start dialog uses a control that fits each type.
  await page.getByLabel('note 的类型').selectOption('text')
  await page.getByRole('button', { name: '运行', exact: true }).click()
  const dialog = page.locator('.dialog')
  await dialog.waitFor()
  check((await dialog.locator('input[type=number]').count()) === 1, 'the start dialog has a number box for the number input')
  check((await dialog.locator('select').count()) === 1, 'the start dialog has a drop-down for the choice')
  check((await dialog.locator('input[type=checkbox]').count()) === 1, 'the start dialog has a check box for the switch')
  check((await dialog.locator('select option').allInnerTexts()).join() === '默认：fast,fast,full', 'the drop-down offers the options and the default')
  const num = dialog.getByLabel('输入 factor')
  await num.fill('9')
  check(await page.getByRole('button', { name: '开始' }).isDisabled(), 'a number above the maximum disables Start')
  check((await dialog.getByText('不能大于 5').count()) === 1, 'the reason is shown next to the number box')
  // `note` lost its default when it was switched to a number and back, so it is required now.
  await dialog.getByLabel('输入 note').fill('x')
  await num.fill('3.5')
  check(!(await page.getByRole('button', { name: '开始' }).isDisabled()), 'a number inside the range enables Start again')
  const panel = await page.locator('.wf-side').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)
  check(panel, 'the side panel with typed inputs does not overflow sideways')
  await shot(page, 'desktop-workflow-typed')

  // The server refuses the same wrong values when they come from the API.
  const wrong = await fetch(`${base}/api/workflow-runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ file, inputs: { mode: 'slow' } }),
  })
  check(wrong.status === 422 && String((await wrong.json()).error).includes('must be one of: fast, full'), 'the API refuses a choice that is not an option')
  await ctx.close()
}

{
  // Run a spreadsheet task from the dialog, picking the workbook and worksheet from drop-downs.
  const { ctx, page } = await open({ width: 1280, height: 800 })
  await page.goto(`${base}/#/tasks`)
  await page.getByRole('button', { name: /demo-terms/ }).waitFor()
  check((await page.getByRole('button', { name: /demo-terms/ }).locator('.tag', { hasText: '表格' }).count()) === 1, 'task list tags the spreadsheet task')
  await page.getByRole('button', { name: /demo-terms/ }).click()
  await page.getByText('校验通过').waitFor()
  await page.getByRole('button', { name: '运行', exact: true }).click()
  await page.getByLabel('选择 book 的表格文件').waitFor()
  // The file list is fetched when the dialog opens, so wait for it instead of counting at once.
  const listed = await page
    .getByLabel('选择 book 的表格文件')
    .locator('option[value="demo-terms.xlsx"]')
    .waitFor({ state: 'attached', timeout: 5000 })
    .then(() => true, () => false)
  check(listed, 'workbook drop-down lists sheets/demo-terms.xlsx')
  check((await page.getByLabel('上传表格').count()) === 1, 'upload button is offered next to the workbook')
  check((await page.getByText('显示浏览器窗口').count()) === 0 && (await page.getByText('最多翻页数').count()) === 0, 'sheet task hides the browser options')
  await page.getByLabel('选择 tab 的分表').selectOption('备用')
  await shot(page, 'desktop-sheet-run-dialog')
  await page.getByRole('button', { name: '开始' }).click()
  await page.waitForURL(/#\/runs\//)
  const sheetRunId = decodeURIComponent(page.url().split('#/runs/')[1])
  cleanup.push(() => fetch(`${base}/api/runs/${encodeURIComponent(sheetRunId)}`, { method: 'DELETE' }))
  let sheetStatus = ''
  for (let i = 0; i < 40 && sheetStatus !== 'succeeded' && sheetStatus !== 'failed'; i++) {
    await page.waitForTimeout(300)
    sheetStatus = (await (await page.request.get(`${base}/api/runs/${encodeURIComponent(sheetRunId)}`)).json()).status
  }
  check(sheetStatus === 'succeeded', `sheet run from the UI finished (${sheetStatus})`)
  const sheetItems = await (await page.request.get(`${base}/api/runs/${encodeURIComponent(sheetRunId)}/items`)).json()
  check(sheetItems.items?.[0]?.count === 6 && String(sheetItems.items[0].terms).includes('палки；'), `worksheet chosen in the dialog was read (${sheetItems.items?.[0]?.count} terms)`)
  await page.waitForTimeout(400)
  await shot(page, 'desktop-sheet-run-detail')
  await ctx.close()
}

/* ---------- workflow: a spreadsheet node feeding the form node ---------- */
/* ---------- choices read from the sheet: columns, filters, preview ---------- */
{
  // Needs sheets/demo-terms.xlsx and tasks/sheet-terms.yaml. Nothing here starts a run.
  const { ctx, page } = await open({ width: 1280, height: 900 })
  await page.goto(`${base}/#/tasks`)
  await page.getByRole('button', { name: /表格取词/ }).click()
  await page.getByText('校验通过').waitFor()
  await page.getByRole('button', { name: '运行', exact: true }).click()
  await page.getByLabel('选择 book 的表格文件').waitFor()
  check(await page.getByRole('button', { name: '开始' }).isDisabled(), 'nothing chosen yet: Start is disabled')
  await page.getByLabel('选择 book 的表格文件').selectOption('demo-terms.xlsx')
  const tab = page.getByLabel('选择 tab 的分表')
  await tab.locator('option').nth(1).waitFor({ state: 'attached', timeout: 5000 })
  const tabs = await tab.locator('option').allTextContents()
  check(tabs.length > 1, `worksheet drop-down lists the tabs (${tabs.slice(1).join(', ')})`)
  await tab.selectOption({ index: 1 })

  const colBox = page.getByRole('group', { name: '选择 columns 的列' })
  await colBox.waitFor({ timeout: 5000 })
  check((await colBox.locator('input[type=checkbox]').count()) > 1, 'columns are offered as check boxes')
  check((await page.getByLabel('输入 columns').count()) === 0, 'no free-text box for the columns')

  await colBox.locator('label', { hasText: '核心俄语热搜词' }).locator('input').check()
  const preview = page.getByRole('status').filter({ hasText: '命中' })
  await preview.waitFor({ timeout: 5000 })
  const all = await preview.innerText()
  check(/命中 \d+ 行，\d+ 个词，共 \d+ 字符/.test(all), `preview shows rows, terms and characters (${all.split('\n')[0]})`)

  // One condition: pick a column, then tick a value. The count must go down.
  await page.getByLabel('为 filters 添加筛选条件').click()
  await page.getByLabel('filters 的筛选列 1').selectOption('优先级')
  const values = page.getByRole('group', { name: '优先级 的取值' })
  await values.waitFor()
  await values.locator('label', { hasText: 'S' }).first().locator('input').check()
  await page.waitForFunction(
    (was) => {
      const el = [...document.querySelectorAll('[role=status]')].find((e) => e.textContent?.includes('命中'))
      return el && el.textContent !== was
    },
    all,
    { timeout: 5000 },
  )
  const some = await page.getByRole('status').filter({ hasText: '命中' }).innerText()
  const rowsOf = (t) => Number(/命中 (\d+) 行/.exec(t)?.[1])
  check(rowsOf(some) < rowsOf(all), `ticking a filter value lowers the count (${rowsOf(all)} -> ${rowsOf(some)} rows)`)
  await shot(page, 'desktop-sheet-pick-dialog')

  // Changing the workbook clears the tab, the columns and the filters.
  await page.getByLabel('选择 book 的表格文件').selectOption('')
  await page.waitForTimeout(300)
  check((await page.getByRole('group', { name: '选择 columns 的列' }).count()) === 0, 'changing the workbook removes the column choices')
  check(await page.getByRole('button', { name: '开始' }).isDisabled(), 'Start is disabled again until the choices are made')
  check(!(await overflowX(page)), 'sheet pick dialog: no horizontal overflow')
  await ctx.close()
}

/* ---------- shops and warehouses: drop-downs read from the ERP ---------- */
{
  // Needs a saved maozierp login. It only opens the start dialog and never starts a run.
  const { ctx, page } = await open({ width: 1280, height: 800 })
  await page.goto(`${base}/#/workflows`)
  await page.getByRole('button', { name: /选品到上架/ }).click()
  await page.getByLabel('工作流名称').waitFor()
  await page.getByRole('button', { name: '运行', exact: true }).click()
  // The side panel behind the dialog has the same drop-downs for the defaults, so look inside the dialog only.
  const dialog = page.locator('.dialog')
  const shop = dialog.getByLabel('选择 shop 的店铺')
  await shop.waitFor()
  const loaded = await shop.locator('option').nth(1).waitFor({ state: 'attached', timeout: 8000 }).then(() => true, () => false)
  if (!loaded) {
    const why = await page.locator('.dialog .bad-text').first().innerText().catch(() => '')
    check(false, `shop drop-down has options (${why || 'nothing shown'})`)
  } else {
    const names = (await shop.locator('option').allTextContents()).slice(1)
    check(names.length > 0, `shop drop-down lists the ERP shops (${names.length})`)
    check(await page.getByRole('button', { name: '开始' }).isDisabled(), 'Start is disabled until a shop is chosen')
    const wh = dialog.getByLabel('选择 warehouse 的仓库')
    check(await wh.isDisabled(), 'warehouse drop-down waits for a shop')
    const withWarehouse = names.find((n) => n === 'Hiiot 21') ?? names[0]
    await shop.selectOption(withWarehouse)
    await page.waitForTimeout(200)
    check(!(await wh.isDisabled()), `warehouse drop-down is enabled once ${withWarehouse} is chosen`)
    const offered = await wh.locator('option').allTextContents()
    await wh.selectOption({ index: Math.min(1, offered.length - 1) })
    const other = names.find((n) => n !== withWarehouse)
    if (other) {
      await shop.selectOption(other)
      await page.waitForTimeout(200)
      check((await wh.inputValue()) === '', 'changing the shop clears the chosen warehouse')
    }
    await shot(page, 'desktop-shop-dialog')
  }
  await ctx.close()
}

/* ---------- shops and warehouses in the side panel: the default is chosen from a drop-down too ---------- */
{
  const { ctx, page } = await open({ width: 1280, height: 800 })
  const name = 'smoke-flow-picks'
  const file = `${name}.json`
  cleanup.push(() => dropWorkflow(file))
  await fetch(`${base}/api/workflows/${encodeURIComponent(file)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      workflow: {
        name,
        inputs: { shop: { pick: 'shop' }, warehouse: { pick: 'warehouse', of: 'shop', default: '不选择仓库' } },
        nodes: [{ id: 'good', task: 'demo-list.yaml', x: 0, y: 0 }],
        edges: [],
      },
    }),
  })
  await page.goto(`${base}/#/workflows/${encodeURIComponent(file)}`)
  await page.getByLabel('工作流名称').waitFor()
  const side = page.locator('.wf-side')
  const shop = side.getByLabel('选择 shop 的店铺')
  await shop.waitFor()
  // These hold whether or not the ERP login is still valid: the controls are there, and a plain text box is not.
  check((await side.getByLabel('选择 warehouse 的仓库').count()) === 1, 'the side panel offers a warehouse drop-down')
  check((await side.getByLabel('shop 的默认值').count()) === 0 && (await side.getByLabel('warehouse 的默认值').count()) === 0, 'shop and warehouse have no default text box in the side panel')
  check((await side.locator('.tag', { hasText: '店铺' }).count()) === 1 && (await side.locator('.tag', { hasText: '仓库' }).count()) === 1, 'the side panel says what each input is a choice of')
  check((await side.getByText('先给 shop 选默认值').count()) === 1, 'the warehouse row says the shop default comes first')
  check((await side.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)), 'the side panel with shop and warehouse does not overflow sideways')
  const loaded = await shop.locator('option').nth(1).waitFor({ state: 'attached', timeout: 8000 }).then(() => true, () => false)
  if (!loaded) {
    const why = await side.locator('.bad-text').first().innerText().catch(() => '')
    console.log(`  (shops were not read, so the default is not chosen: ${why || 'nothing shown'})`)
  } else {
    const names = (await shop.locator('option').allTextContents()).slice(1)
    await shop.selectOption(names[0])
    await page.getByRole('button', { name: /^保存/ }).click()
    const saved = await until(async () => {
      const w = (await (await page.request.get(`${base}/api/workflows/${file}`)).json()).workflow
      return w?.inputs?.shop?.default === names[0] ? w : null
    }, 8000)
    check(saved?.inputs?.shop?.default === names[0], 'a shop chosen in the side panel is saved as the default')
    check(saved?.inputs?.warehouse?.default === '不选择仓库', 'the "no warehouse" default stays when the shop is chosen')
  }
  await shot(page, 'desktop-workflow-picks')
  await ctx.close()
}

{
  const { ctx, page } = await open({ width: 1280, height: 800 })
  const file = 'smoke-terms-flow.json'
  cleanup.push(async () => {
    const wruns = await (await fetch(`${base}/api/workflow-runs?workflow=${file}`)).json()
    const runIds = []
    for (const w of wruns) {
      for (const n of w.nodes) if (n.run_id) runIds.push(n.run_id)
      await fetch(`${base}/api/workflow-runs/${encodeURIComponent(w.id)}`, { method: 'DELETE' })
    }
    for (const id of runIds) await fetch(`${base}/api/runs/${encodeURIComponent(id)}`, { method: 'DELETE' })
    await fetch(`${base}/api/workflows/${file}`, { method: 'DELETE' })
  })
  await page.goto(`${base}/#/workflows`)
  await page.getByRole('button', { name: '新建工作流' }).click()
  await page.getByLabel(/保存为 workflows/).fill('smoke-terms-flow')
  await page.getByRole('button', { name: '创建', exact: true }).click()
  await page.getByLabel('工作流名称').waitFor()
  await addTask(page, 'demo-terms.yaml')
  await addTask(page, 'demo-form.yaml')
  await page.waitForTimeout(500)
  // The canvas node shows only the task name and its input controls, no id/kind tags.
  check((await page.locator('.react-flow__node[data-id="demo-terms"] .tag').count()) === 0, 'canvas node of a spreadsheet task has no tags')
  check((await page.locator('.react-flow__node[data-id="demo-form"] .tag').count()) === 0, 'a browser node has no tags either')

  const a = await page.locator('.react-flow__node[data-id="demo-terms"] .react-flow__handle.source').boundingBox()
  const b = await page.locator('.react-flow__node[data-id="demo-form"] .react-flow__handle.target').boundingBox()
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2)
  await page.mouse.down()
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 })
  await page.mouse.up()
  await page.waitForTimeout(250)
  check((await page.locator('.react-flow__edge').count()) === 1, 'sheet node connects to the form node')

  // The node face and the side panel both offer these choices, so look in the side panel.
  await page.locator('.react-flow__node[data-id="demo-terms"] .wf-node-head').click()
  const side = page.locator('.wf-side')
  await side.getByLabel('选择 book 的表格文件').waitFor()
  await side.getByLabel('选择 tab 的分表').selectOption('备用')
  check((await page.getByLabel('输入 tab', { exact: true }).inputValue()) === '备用', 'worksheet drop-down fills the node input text')
  await page.locator('.react-flow__node[data-id="demo-form"]').click()
  await page.getByLabel('输入 text', { exact: true }).fill('{{demo-terms.first.terms}}')
  await shot(page, 'desktop-sheet-workflow-editor')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText('已保存').waitFor()
  await page.getByRole('button', { name: '运行', exact: true }).click()
  let wf = null
  for (let i = 0; i < 120; i++) {
    await page.waitForTimeout(500)
    const list = await (await page.request.get(`${base}/api/workflow-runs?workflow=${file}`)).json()
    wf = list[0] ?? null
    if (wf && !['queued', 'running'].includes(wf.status)) break
  }
  check(wf?.status === 'succeeded', `sheet workflow run finished (${wf?.status})`)
  const passed = wf?.nodes.find((n) => n.id === 'demo-form')?.inputs?.text
  check(passed === 'велосипед；велосипед горный；велосипед городской；палки；палки для скандинавской ходьбы；палки треккинговые', `term list was passed to the next node (${passed})`)
  await page.locator('.wf-node.succeeded').nth(1).waitFor()
  await shot(page, 'desktop-sheet-workflow-done')
  await ctx.close()
}

/* ---------- live session: canvas, click, type ---------- */
{
  const { ctx, page } = await open({ width: 1280, height: 800 })
  await page.goto(`${base}/#/tasks`)
  await page.getByRole('button', { name: /登录站点/ }).click()
  const headedBox = page.getByLabel('同时打开浏览器窗口')
  // A real window is the default, and the hint says where the page appears.
  check(await headedBox.isChecked(), 'login dialog opens a browser window by default')
  check(await page.getByText(/弹出一个浏览器窗口/).isVisible(), 'the hint explains the window and the live view')
  // Choosing "no window" is remembered for the next visit, and the hint changes with it.
  await headedBox.uncheck()
  check(await page.getByText(/页面只在“实时画面”里打开/).isVisible(), 'the hint changes when the window is off')
  await page.getByLabel(/登录页地址/).fill('http://127.0.0.1:8799/form')
  await page.getByRole('button', { name: '打开页面' }).click()
  const canvas = page.getByLabel('远程页面')
  await canvas.waitFor()
  await page.waitForFunction(() => {
    const c = document.querySelector('canvas')
    if (!c || c.width < 10) return false
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
    for (let i = 0; i < d.length; i += 4) if (d[i] !== 255 || d[i + 1] !== 255 || d[i + 2] !== 255) return true
    return false
  }, null, { timeout: 15000 })
  check(true, 'live canvas shows non-blank page content')
  await shot(page, 'desktop-live-initial')

  const box = await canvas.boundingBox()
  const scale = box.width / 1280
  // The form page puts #q at the top left of the 1280x800 remote viewport.
  await page.mouse.click(box.x + 40 * scale, box.y + 20 * scale)
  await page.keyboard.type('hello', { delay: 30 })
  // The "go" button sits just right of the input; its click writes "got:hello" into the page.
  await page.mouse.click(box.x + 205 * scale, box.y + 20 * scale)
  await page.waitForTimeout(1200)
  await shot(page, 'desktop-live-typed')

  const sessions = await (await page.request.get(`${base}/api/sessions`)).json()
  check(sessions.length === 1, `one open session (${sessions.length})`)
  // The dialog remembered "no window"; reopening it shows the box unchecked.
  const remembered = await page.evaluate(() => localStorage.getItem('webspider.loginHeaded'))
  check(remembered === '0', `"no window" is remembered (${remembered})`)
  // Leaving and coming back to 实时画面 reopens the page that was being watched.
  await page.goto(`${base}/#/tasks`)
  await page.goto(`${base}/#/live`)
  check(await urlSoon(page, /#\/live\/.+/), 'coming back to 实时画面 reopens the session that was open')
  await canvas.waitFor()
  await page.getByRole('button', { name: '保存登录态' }).click()
  await page.getByLabel('名称').fill('smoke')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.waitForTimeout(500)
  const profiles = await (await page.request.get(`${base}/api/profiles`)).json()
  check(JSON.stringify(profiles).includes('smoke'), 'login state saved as profile "smoke"')
  cleanup.push(() => fetch(`${base}/api/profiles/smoke`, { method: 'DELETE' }))
  await page.getByRole('button', { name: '关闭会话' }).click()
  await page.waitForTimeout(500)
  const after = await (await page.request.get(`${base}/api/sessions`)).json()
  check(after.length === 0, 'session closed')
  await page.goto(`${base}/#/tasks`)
  await page.goto(`${base}/#/live`)
  await page.waitForTimeout(1200)
  check(/#\/live$/.test(page.url()), 'a closed session is not reopened')
  await ctx.close()
}

/* ---------- login with a real browser window next to the live view ---------- */
{
  const { ctx, page } = await open({ width: 1280, height: 800 })
  await page.goto(`${base}/#/tasks`)
  await page.evaluate(() => localStorage.removeItem('webspider.loginHeaded'))
  await page.reload()
  await page.getByRole('button', { name: /登录站点/ }).click()
  check(await page.getByLabel('同时打开浏览器窗口').isChecked(), 'with nothing remembered the window box starts checked')
  await page.getByLabel(/登录页地址/).fill('http://127.0.0.1:8799/form')
  await page.getByRole('button', { name: '打开页面' }).click()
  const canvas = page.getByLabel('远程页面')
  await canvas.waitFor()
  await page.waitForFunction(() => {
    const c = document.querySelector('canvas')
    if (!c || c.width < 10) return false
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
    for (let i = 0; i < d.length; i += 4) if (d[i] !== 255 || d[i + 1] !== 255 || d[i + 2] !== 255) return true
    return false
  }, null, { timeout: 15000 })
  check(true, 'the live view shows the page of a session that also has a window')
  const remembered = await page.evaluate(() => localStorage.getItem('webspider.loginHeaded'))
  check(remembered === '1', `"window on" is remembered (${remembered})`)
  await shot(page, 'desktop-live-with-window')
  await page.getByRole('button', { name: '关闭会话' }).click()
  check(await until(async () => (await (await page.request.get(`${base}/api/sessions`)).json()).length === 0, 8000), 'window session closed')
  await ctx.close()
}

/* ---------- login feedback: what to do, what was saved, and whether the ERP accepts it ---------- */
// It saves a login named maozierp, which is the real ERP login's name, so it only runs against an isolated
// console (its own WEBSPIDER_HOME, WEBSPIDER_ERP_API pointing at the fixture) with SMOKE_ERP_SAVE=1.
if (process.env.SMOKE_ERP_SAVE === '1') {
  const { ctx, page } = await open({ width: 1280, height: 800 })
  const before = problems.length
  const json = { 'content-type': 'application/json' }
  const openSession = async (url) => (await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ url }) })).json()
  const addr = page.getByLabel('地址')
  const note = page.locator('.login-note')
  const saveBtn = page.getByRole('button', { name: '保存登录态' })

  // A page that starts on a sign-in page and ends up signed in.
  const first = await openSession('http://127.0.0.1:8799/signin')
  await page.goto(`${base}/#/live/${first.id}`)
  await page.getByLabel('远程页面').waitFor()
  check(await note.getByText(/不会自动保存/).isVisible(), 'the live view says a login is not saved by itself')
  check((await saveBtn.getAttribute('class')).includes('primary'), 'Save login is the highlighted button until something is saved')
  await until(async () => (await addr.inputValue()).includes('/signin'))
  const canvas = page.getByLabel('远程页面')
  const box = await canvas.boundingBox()
  const scale = box.width / 1280
  // The sign-in button sits at the top left of the 1280x800 remote viewport.
  await page.mouse.click(box.x + 30 * scale, box.y + 18 * scale)
  check(!!(await until(async () => (await addr.inputValue()).includes('/erp-home'))), 'clicking sign in leaves the sign-in page')
  check(!!(await until(() => note.getByText(/已经离开登录页/).isVisible())), 'the note says the login looks done and to save it')
  await shot(page, 'desktop-login-left-signin')

  await saveBtn.click()
  const nameBox = page.getByLabel('名称')
  check((await nameBox.inputValue()) === '', 'a page that is not the ERP gets no suggested name')
  await nameBox.fill('maozierp')
  check(await page.getByText(/已有同名登录态/).isVisible(), 'the save dialog warns that the name is already taken and will be overwritten')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  check(!!(await until(() => note.getByText(/读到 2 个店铺/).isVisible(), 15000)), 'after saving as maozierp the note says the ERP login works and how many shops it reads')
  check((await saveBtn.getAttribute('class')).includes('primary') === false, 'Save login is no longer highlighted once saved')
  await shot(page, 'desktop-login-saved')

  // A session that never signed in: the save goes through, but the check says the ERP does not accept it.
  const second = await openSession('http://127.0.0.1:8799/login')
  await page.goto(`${base}/#/live/${second.id}`)
  await page.getByLabel('远程页面').waitFor()
  await saveBtn.click()
  await page.getByLabel('名称').fill('maozierp')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  check(!!(await until(() => note.getByText(/不认这份登录/).isVisible(), 15000)), 'a login the ERP refuses is reported right after saving')
  await shot(page, 'desktop-login-refused')

  // The run dialog offers a way back to the login instead of only a red message.
  await page.goto(`${base}/#/workflows`)
  await page.getByRole('button', { name: /选品到上架/ }).click()
  await page.getByLabel('工作流名称').waitFor()
  await page.getByRole('button', { name: '运行', exact: true }).click()
  const goLogin = page.getByRole('button', { name: /去登录毛子ERP/ })
  await goLogin.waitFor({ timeout: 10000 })
  check(await page.locator('.dialog .bad-text').first().isVisible(), 'the run dialog still shows why the shops could not be read')
  await shot(page, 'desktop-login-go-button')
  // This opens the real ERP address in the console's browser, so give a slow network time.
  await goLogin.click()
  check(await urlSoon(page, /#\/live\/.+/, 45000), 'the button opens a session in the live view')

  for (const s of await (await fetch(`${base}/api/sessions`)).json()) await fetch(`${base}/api/sessions/${s.id}`, { method: 'DELETE' })
  // Leave a working maozierp login behind, so a second run and the shop drop-down checks start from a valid one.
  const home = await openSession('http://127.0.0.1:8799/erp-home')
  await fetch(`${base}/api/sessions/${home.id}/save`, { method: 'POST', headers: json, body: JSON.stringify({ profile: 'maozierp' }) })
  await fetch(`${base}/api/sessions/${home.id}`, { method: 'DELETE' })
  // The refused read is the point of this block, and the browser reports it as a console error.
  for (let i = problems.length - 1; i >= before; i--) if (/status of 409/.test(problems[i])) problems.splice(i, 1)
  await ctx.close()
}

/* ---------- workflow editor: remembered workflow, node face, drop, review in the canvas, side panel ---------- */
{
  const { ctx, page } = await open({ width: 1400, height: 900 })
  const file = 'smoke-face-flow.json'
  const goneFile = 'smoke-gone-flow.json'
  const memFile = 'smoke-memory-flow.json'
  const slowTask = 'smoke-slow.yaml'
  const droppedBook = 'smoke-drop.xlsx'
  const J = async (path) => (await fetch(`${base}${path}`)).json()
  const put = (path, body) =>
    fetch(`${base}${path}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const node = (id) => page.locator(`.react-flow__node[data-id="${id}"]`)
  const side = page.locator('.wf-side')
  const flowNode = (id, task, x, inputs = {}) => ({ id, task, join: 'all', inputs, x, y: 40 })
  const storedNode = async (id) => (await J(`/api/workflows/${file}`)).workflow.nodes.find((n) => n.id === id)

  cleanup.push(() => dropWorkflow(file))
  cleanup.push(() => dropWorkflow(goneFile))
  cleanup.push(() => dropWorkflow(memFile))
  cleanup.push(() => fetch(`${base}/api/tasks/${slowTask}`, { method: 'DELETE' }))
  cleanup.push(() => fetch(`${base}/api/sheets/${droppedBook}`, { method: 'DELETE' }))

  try {
    // A task that stays busy long enough to look at, so its node can wait for a review.
    await put(`/api/tasks/${slowTask}`, {
      content: `name: smoke-slow\ndescription: 故意很慢的任务，用来在复核期间看节点状态\nstart: http://127.0.0.1:8799/slow\nlimits: { delay: [0, 0], retries: 0, timeout: 90000 }\nsteps:\n  - wait: 60000\n`,
    })
    await put(`/api/workflows/${file}`, {
      workflow: {
        name: 'smoke-face',
        inputs: {},
        nodes: [flowNode('terms', 'demo-terms.yaml', 40), flowNode('slow', slowTask, 420)],
        edges: [{ from: 'terms', to: 'slow', when: 'success' }],
      },
    })
    await put(`/api/workflows/${goneFile}`, { workflow: { name: 'smoke-gone', inputs: {}, nodes: [], edges: [] } })
    await put(`/api/workflows/${memFile}`, {
      workflow: {
        name: 'smoke-memory',
        inputs: { who: { default: 'nobody', label: 'who' } },
        nodes: [flowNode('form', 'demo-form.yaml', 40, { text: '{{input.who}}' })],
        edges: [],
      },
    })
    const sheetFiles = (await J('/api/sheets')).map((f) => f.file)
    const otherBook = sheetFiles.find((f) => f !== 'demo-terms.xlsx' && f !== droppedBook)

    /* -- 回到「工作流」时打开上次的那个 -- */
    await page.goto(`${base}/#/workflows`)
    await page.getByRole('button', { name: /smoke-face/ }).waitFor()
    await page.waitForTimeout(600)
    check(/#\/workflows$/.test(page.url()), 'nothing remembered yet: the workflow list stays open')
    await page.getByRole('button', { name: /smoke-face/ }).click()
    await page.getByLabel('工作流名称').waitFor()
    await page.waitForTimeout(400)
    await page.goto(`${base}/#/runs`)
    await page.goto(`${base}/#/workflows`)
    check(await urlSoon(page, /#\/workflows\/smoke-face-flow\.json$/), 'coming back to 工作流 reopens the workflow that was open')
    await page.getByLabel('工作流名称').waitFor()

    // A deleted workflow is not reopened.
    await page.goto(`${base}/#/workflows/${goneFile}`)
    await page.getByLabel('工作流名称').waitFor()
    await page.waitForTimeout(400)
    page.once('dialog', (d) => d.accept())
    await page.getByRole('button', { name: '删除工作流' }).click()
    check(await urlSoon(page, /#\/workflows$/), 'deleting the open workflow returns to the list')
    await page.goto(`${base}/#/runs`)
    await page.goto(`${base}/#/workflows`)
    await page.waitForTimeout(1200)
    check(/#\/workflows$/.test(page.url()), 'a deleted workflow is not reopened')
    await page.goto(`${base}/#/workflows/${file}`)
    await page.getByLabel('工作流名称').waitFor()
    await node('terms').waitFor()

    /* -- 节点预览上直接选常变参数 -- */
    const bookSel = node('terms').getByLabel('选择 book 的表格文件')
    const tabSel = node('terms').getByLabel('选择 tab 的分表')
    await bookSel.waitFor()
    check((await tabSel.count()) === 1, 'the spreadsheet choices are on the node itself')
    check((await node('slow').locator('.wf-node-ctl').count()) === 0, 'a node with nothing to vary has no controls')
    await bookSel.selectOption('demo-terms.xlsx')
    await tabSel.locator('option[value="备用"]').waitFor({ state: 'attached', timeout: 5000 })
    await tabSel.selectOption('备用')
    check((await tabSel.inputValue()) === '备用', 'a worksheet can be picked on the node')
    await page.getByText('未保存').waitFor()
    if (otherBook) {
      await bookSel.selectOption(otherBook)
      check((await tabSel.inputValue()) === '', 'changing the workbook on the node clears its worksheet')
      await bookSel.selectOption('demo-terms.xlsx')
    }
    await shot(page, 'desktop-workflow-node-face')

    /* -- 点击节点仍可编辑详细参数；固定或取消固定 -- */
    await node('terms').locator('.wf-node-head').click()
    await side.getByLabel('输入 book', { exact: true }).waitFor()
    check((await side.locator('h3').allInnerTexts()).join() === '节点属性', 'with a node selected the side panel shows only its properties')
    check((await side.getByText('运行记录').count()) === 0, 'no 运行记录 in the side panel when a node is selected')
    await side.getByLabel('取消固定 tab').click()
    check((await node('terms').getByLabel('选择 tab 的分表').count()) === 0, 'unpinning an input removes it from the node')
    await page.getByRole('button', { name: '保存', exact: true }).click()
    check(
      !!(await until(async () => JSON.stringify((await storedNode('terms')).quick) === '["book"]')),
      'the pinned inputs are saved with the node',
    )
    await side.getByLabel('固定 tab 到节点').click()
    await node('terms').getByLabel('选择 tab 的分表').waitFor()
    await page.getByRole('button', { name: '保存', exact: true }).click()
    check(
      !!(await until(async () => JSON.stringify((await storedNode('terms')).quick) === '["book","tab"]')),
      'pinning it again is saved in the task\'s own order',
    )

    /* -- 拖拽上传 -- */
    const xlsx = readFileSync(resolve(import.meta.dirname, '..', 'sheets', 'demo-terms.xlsx')).toString('base64')
    const tray = (name, b64) =>
      page.evaluateHandle(
        ({ name, b64 }) => {
          const dt = new DataTransfer()
          dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name))
          return dt
        },
        { name, b64 },
      )
    const face = node('terms').locator('.wf-node')
    const sheet = await tray(droppedBook, xlsx)
    await face.dispatchEvent('dragenter', { dataTransfer: sheet })
    check(!!(await until(async () => (await node('terms').locator('.wf-node.drop-over').count()) === 1, 3000)), 'a file held over the node lights it up')
    await face.dispatchEvent('drop', { dataTransfer: sheet })
    check(
      !!(await until(async () => (await bookSel.inputValue().catch(() => '')) === droppedBook, 8000)),
      'dropping an .xlsx on the node uploads it and selects it',
    )
    check((await J('/api/sheets')).some((f) => f.file === droppedBook), 'the dropped workbook is in the sheets folder')
    const text = await tray('notes.txt', Buffer.from('not a sheet').toString('base64'))
    await face.dispatchEvent('dragenter', { dataTransfer: text })
    await face.dispatchEvent('drop', { dataTransfer: text })
    await page.getByRole('status').filter({ hasText: '只能上传 .xlsx' }).waitFor({ timeout: 5000 })
    check(true, 'a file that is not .xlsx is refused with a message')
    check((await bookSel.inputValue()) === droppedBook, 'a refused file leaves the node as it was')

    /* -- 右侧栏可收起展开，状态记在 localStorage -- */
    const rightToggle = page.getByRole('button', { name: /收起侧栏|展开侧栏/ })
    await rightToggle.click()
    check((await side.isVisible()) === false, 'collapsing the right panel hides it')
    await page.reload()
    await node('terms').waitFor()
    check((await side.isVisible()) === false, 'the collapsed state survives a reload')
    await rightToggle.click()
    await side.waitFor()
    check(true, 'expanding it again brings the side panel back')

    /* -- 悬停节点名称和有 description 的输入会弹出说明，没有的不弹 -- */
    await node('slow').locator('.wf-node-head .tip-trigger').hover()
    await page.getByRole('tooltip', { hasText: '故意很慢的任务' }).waitFor({ timeout: 3000 })
    check(true, 'hovering a node with a description shows its tooltip')
    await node('terms').locator('.wf-node-head .tip-trigger').waitFor({ state: 'detached' }).catch(() => {})
    check((await node('terms').locator('.wf-node-head .tip-trigger').count()) === 0, 'a node without a description has no tooltip trigger')

    /* -- 画布右下角「+」展开侧栏并清空选中，拖拽任务到画布新增节点 -- */
    await node('terms').locator('.wf-node-head').click()
    await side.getByLabel('输入 book', { exact: true }).waitFor()
    await rightToggle.click() // collapse again to exercise the "+" button reopening it
    const fab = page.getByRole('button', { name: '添加节点', exact: true })
    await fab.click()
    await side.waitFor()
    check((await side.locator('h3').allInnerTexts()).join() === '添加节点,工作流输入', 'the "+" button opens the side panel on 添加节点, clearing the node selection')
    const nodeCountBefore = await page.locator('.react-flow__node').count()
    const pick = page.locator('.wf-pick', { hasText: 'demo-form' }).first()
    const canvasBox = await page.locator('.wf-canvas').boundingBox()
    const dt = await page.evaluateHandle(() => new DataTransfer())
    await pick.dispatchEvent('dragstart', { dataTransfer: dt })
    await page.locator('.wf-canvas').dispatchEvent('dragover', { dataTransfer: dt, clientX: canvasBox.x + 200, clientY: canvasBox.y + 200 })
    await page.locator('.wf-canvas').dispatchEvent('drop', { dataTransfer: dt, clientX: canvasBox.x + 200, clientY: canvasBox.y + 200 })
    check(!!(await until(async () => (await page.locator('.react-flow__node').count()) === nodeCountBefore + 1, 3000)), 'dropping a task from the side panel onto the canvas adds a node')
    check((await side.locator('h3').allInnerTexts()).join() === '添加节点,工作流输入', 'dropping a node keeps the side panel on 添加节点, ready for another drop')

    /* -- 侧栏只放与选中对象有关的内容 -- */
    await page.locator('.wf-canvas .react-flow__pane').click({ position: { x: 20, y: 400 } })
    check((await side.locator('h3').allInnerTexts()).join() === '添加节点,工作流输入', 'with nothing selected the side panel offers adding nodes and the workflow inputs')
    check((await side.getByText('运行记录').count()) === 0, 'no 运行记录 in the side panel when nothing is selected')
    await page.locator('.react-flow__edge-textwrapper').first().click({ force: true })
    await side.getByLabel('触发条件').waitFor()
    check((await side.locator('h3').allInnerTexts()).join() === '连线属性', 'with an edge selected the side panel shows only the edge')
    check((await side.getByText('运行记录').count()) === 0, 'no 运行记录 in the side panel when an edge is selected')

    /* -- 运行，并在画布里复核 -- */
    await page.getByRole('button', { name: '运行', exact: true }).click()
    await node('slow').locator('.wf-node.running').waitFor({ timeout: 30000 })
    const wf = (await J(`/api/workflow-runs?workflow=${file}`))[0]
    const slowRun = wf.nodes.find((n) => n.id === 'slow').run_id
    check(!!slowRun, `the slow node is running (${slowRun})`)
    check((await node('terms').locator('.wf-node-ctl').count()) === 1, 'a run keeps the node face, read-only')
    check((await node('terms').locator('.wf-node-ctl select, .wf-node-ctl input').count()) === 0, 'the node face cannot be edited while looking at a run')
    const cand = (i, term) => ({
      key: `smoke-${i}`,
      term,
      sku: `9000${i}`,
      title: `商品 ${i}`,
      url: null,
      sales: 100 + i,
      turnover: null,
      isNew: i % 2 === 0,
      reasons: ['月销量过200'],
      decision: 'pending',
    })
    const candidates = [0, 1, 2, 3, 4, 5].map((i) => cand(i, i < 3 ? 'ракетки' : 'воланы'))
    const root = process.env.WEBSPIDER_HOME ?? resolve(import.meta.dirname, '..')
    const deadline = new Date(Date.now() + 5 * 60_000).toISOString()
    writeFileSync(join(root, 'runs', slowRun, 'review.json'), JSON.stringify({ status: 'awaiting', candidates, updatedAt: new Date().toISOString(), deadline }))
    const yellow = node('slow').locator('.wf-node.needs-review')
    await yellow.waitFor({ timeout: 10000 })
    check(true, 'a node waiting for a review turns yellow')
    check((await page.getByRole('button', { name: /^待复核 6 条/ }).count()) === 1, 'the top bar offers the review too')
    check((await side.getByText('运行记录').count()) === 0, 'no 运行记录 in the side panel while looking at a run')
    await shot(page, 'desktop-workflow-review-waiting')

    // The history lists the run with its waiting review.
    await page.getByRole('button', { name: /历史运行/ }).click()
    const history = page.getByRole('dialog', { name: '历史运行' })
    await history.waitFor()
    check((await history.locator('.tag.warn', { hasText: '待复核 6' }).count()) === 1, 'the history marks the run that waits for a review')
    await history.getByRole('button', { name: '关闭' }).click()

    // The run page only shows it; the decision is made on the workflow page.
    await page.goto(`${base}/#/runs/${encodeURIComponent(slowRun)}`)
    await page.getByRole('tab', { name: /^复核/ }).click()
    await page.getByText('请在工作流页点击黄色的节点来复核').waitFor()
    check((await page.getByLabel('全选当前列表').count()) === 0, 'the run page cannot decide a workflow review')
    await page.goto(`${base}/#/workflows/${file}`)
    await node('slow').locator('.wf-node.needs-review').waitFor({ timeout: 10000 })

    await node('slow').locator('.wf-node-head').click()
    const review = page.getByRole('dialog', { name: '复核 slow' })
    await review.waitFor()
    await review.locator('tr.rv-row').first().waitFor({ timeout: 8000 })
    check((await review.locator('tr.rv-row').count()) === 6, 'clicking the yellow node opens its candidates in a pop-up')
    await review.getByRole('button', { name: '关闭' }).click()
    await page.goto(`${base}/#/pending`)
    const pendingCard = page.locator('.pending-card', { hasText: wf.workflow_name }).filter({ hasText: '待复核' })
    await pendingCard.waitFor({ timeout: 10000 })
    await pendingCard.click()
    check(page.url().includes('#/pending'), 'pending review opens without navigating to run history')
    await review.locator('tr.rv-row').first().waitFor({ timeout: 8000 })
    const picked = async () => Number(await review.locator('.review-foot b').innerText())
    await review.getByLabel('全选当前列表').check()
    check((await picked()) === 6, 'the header box selects every candidate')
    await review.getByLabel('全选当前列表').uncheck()
    check((await picked()) === 0, 'and clears them again')
    await review.locator('tr.rv-row').nth(1).click()
    await review.locator('tr.rv-row').nth(4).click({ modifiers: ['Shift'] })
    check((await picked()) === 4, 'shift-click selects a range')
    await shot(page, 'desktop-workflow-review-dialog')
    await review.getByRole('button', { name: /跳过所选/ }).click()
    const decisions = async () => (await J(`/api/runs/${slowRun}/review`)).candidates.map((c) => c.decision).join()
    check(
      !!(await until(async () => (await decisions()) === 'pending,skipped,skipped,skipped,skipped,pending')),
      `the selected range was skipped (${await decisions()})`,
    )
    await review.getByLabel('全选当前列表').check()
    check((await picked()) === 2, 'what is left can be selected in one click')
    await review.getByRole('button', { name: /批准所选/ }).click()
    check(
      !!(await until(async () => (await decisions()) === 'approved,skipped,skipped,skipped,skipped,approved')),
      `the rest was approved (${await decisions()})`,
    )
    await review.getByRole('button', { name: '关闭' }).click()
    await pendingCard.waitFor({ state: 'detached', timeout: 10000 })
    await page.goto(`${base}/#/workflows/${file}`)
    await node('slow').locator('.wf-node.needs-review').waitFor({ state: 'detached', timeout: 10000 })
    check(true, 'the node is no longer yellow once everything is decided')

    // Looking at a node of a run shows only that node.
    await node('terms').locator('.wf-node-head').click()
    await side.locator('.wf-result').waitFor()
    check((await side.locator('h3').allInnerTexts()).join() === '节点详情', 'with a run open the side panel shows only the node detail')
    check((await side.getByText('运行记录').count()) === 0, 'no 运行记录 in the side panel')

    await fetch(`${base}/api/workflow-runs/${encodeURIComponent(wf.id)}/cancel`, { method: 'POST' })
    const ended = await until(async () => (await J(`/api/workflow-runs/${encodeURIComponent(wf.id)}`)).status !== 'running', 20000)
    check(!!ended, 'the slow run was cancelled')
    const after = await J(`/api/workflow-runs/${encodeURIComponent(wf.id)}`)
    check(after.nodes.every((n) => !n.review), 'a node that ended no longer carries a review')

    /* -- 默认参数记住上次所选 -- */
    await page.goto(`${base}/#/workflows/${memFile}`)
    await page.getByLabel('工作流名称').waitFor()
    await page.getByRole('button', { name: '运行', exact: true }).click()
    const startDialog = page.getByRole('dialog', { name: '运行工作流' })
    const who = startDialog.locator('input.field')
    await who.waitFor()
    check((await who.inputValue()) === '', 'the first time nothing is filled in')
    await who.fill('remember-me')
    await startDialog.getByRole('button', { name: '开始' }).click()
    await page.getByRole('button', { name: '返回编辑' }).waitFor()
    await until(async () => ['succeeded', 'failed'].includes((await J(`/api/workflow-runs?workflow=${memFile}`))[0]?.status), 40000)
    check((await J(`/api/workflow-runs?workflow=${memFile}`))[0]?.status === 'succeeded', 'the memory flow run succeeded')

    /* -- 重跑单个节点：历史运行里点节点，重跑后同一条运行记录更新 -- */
    const before = (await J(`/api/workflow-runs?workflow=${memFile}`))[0]
    await node('form').locator('.wf-node-head').click()
    const rerunBtn = side.getByRole('button', { name: /重跑此节点/ })
    await rerunBtn.waitFor()
    check(await rerunBtn.isEnabled(), 'a finished run offers to rerun the selected node')
    check((await side.getByText('同时重跑后面的').count()) === 0, 'a node with nothing behind it has no downstream option')
    check((await side.getByText('这个节点会真实上架').count()) === 0, 'an ordinary node carries no real-listing warning')
    // Declining the confirmation changes nothing.
    page.once('dialog', (d) => void d.dismiss())
    await rerunBtn.click()
    await page.waitForTimeout(500)
    check((await J(`/api/workflow-runs/${encodeURIComponent(before.id)}`)).nodes[0].run_id === before.nodes[0].run_id, 'declining the confirmation leaves the node as it was')
    let asked = ''
    page.once('dialog', (d) => {
      asked = d.message()
      void d.accept()
    })
    await rerunBtn.click()
    const reran = await until(async () => {
      const r = await J(`/api/workflow-runs/${encodeURIComponent(before.id)}`)
      return r.status === 'succeeded' && r.nodes[0].run_id && r.nodes[0].run_id !== before.nodes[0].run_id ? r : null
    }, 40000)
    check(/重新运行节点 form/.test(asked), `the rerun asks first (${asked.split('\n')[0]})`)
    check(!!reran, 'the node ran again inside the same workflow run')
    check(JSON.stringify(reran?.nodes[0].earlier) === JSON.stringify([before.nodes[0].run_id]), 'the replaced task run is listed on the node')
    check((await J(`/api/workflow-runs?workflow=${memFile}`)).length === 1, 'rerunning did not add a second workflow run')
    await side.getByRole('button', { name: new RegExp(before.nodes[0].run_id) }).waitFor({ timeout: 8000 })
    check(true, 'the side panel links to the earlier task run')
    await shot(page, 'desktop-workflow-rerun')
    await page.getByRole('button', { name: '返回编辑' }).click()
    await page.getByRole('button', { name: '运行', exact: true }).click()
    await who.waitFor()
    check(!!(await until(async () => (await who.inputValue()) === 'remember-me', 4000)), 'the next run starts from the values used last time')
    await startDialog.getByRole('button', { name: '取消' }).click()
    check(!(await overflowX(page)), 'workflow editor: no horizontal overflow')
  } catch (e) {
    check(false, `workflow editor block stopped: ${String(e.message).split('\n')[0]}`)
    await shot(page, 'desktop-workflow-editor-failure').catch(() => undefined)
  } finally {
    await ctx.close()
  }
}

/* ---------- responsive layout ---------- */
for (const [label, viewport] of [
  ['tablet-820', { width: 820, height: 1000 }],
  ['mobile-390', { width: 390, height: 844 }],
]) {
  const { ctx, page } = await open(viewport)
  for (const [view, hash] of [
    ['tasks', 'tasks'],
    ['workflows', 'workflows'],
    ['workflow-canvas', 'workflows/demo-flow.json'],
    ['runs', 'runs'],
    ['live', 'live'],
    ['schedules', 'schedules'],
  ]) {
    await page.goto(`${base}/#/${hash}`)
    await page.waitForTimeout(view === 'workflow-canvas' ? 900 : 500)
    await shot(page, `${label}-${view}`)
    check(!(await overflowX(page)), `${label} ${view}: no horizontal overflow`)
  }
  await ctx.close()
}

await browser.close()
// Remove what this script created so repeated runs do not leave schedules firing in the background.
for (const fn of cleanup) await fn().catch((e) => console.log(`cleanup failed: ${e.message}`))
console.log(problems.length ? `\n${problems.length} problem(s):\n${problems.join('\n')}` : '\nall checks passed')
// Set the code instead of calling process.exit(), which trips a libuv assertion on Windows while handles close.
process.exitCode = problems.length ? 1 : 0
