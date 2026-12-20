import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, type App } from '../apps/server/src/server'
import { decide, edgeFires, failureMessage, overallStatus, toView, type NodeState, type NodeStatus } from '../apps/server/src/workflow-runner'
import { parseWorkflow, WorkflowLibrary, type Workflow } from '../apps/server/src/workflow'
import { createPaths, ensureDirs } from '../apps/server/src/paths'
import { startFixture, type Fixture } from './fixture-server'
import { buildXlsx } from './xlsx-fixture'

const wf = (nodes: string[], edges: [string, string, string?][], extra: Partial<Workflow['nodes'][number]> = {}): unknown => ({
  name: 'w',
  nodes: nodes.map((id) => ({ id, task: 'ok.yaml', ...extra })),
  edges: edges.map(([from, to, when]) => ({ from, to, ...(when ? { when } : {}) })),
})

function parsed(input: unknown): Workflow {
  const r = parseWorkflow(input)
  if (!r.ok) throw new Error(r.errors.join('; '))
  return r.workflow
}

describe('workflow definition', () => {
  it('keeps product review and SKU duplicate review independently configurable', () => {
    for (const name of ['maozi-flow.json', 'image-follow-sell.json']) {
      const workflow = parsed(JSON.parse(readFileSync(join(process.cwd(), 'workflows', name), 'utf8')))
      expect(['人工审核', '自动审核']).toContain(workflow.inputs.reviewMode.default)
      expect(['人工审核', '自动审核']).toContain(workflow.inputs.selectionReviewMode.default)
      expect(workflow.nodes.find((n) => n.id === 'ozon')?.inputs.reviewMode).toBe('{{input.selectionReviewMode}}')
      expect(workflow.nodes.find((n) => n.id === 'ozon')?.quick).toContain('reviewMode')
      for (const id of ['sku_check', 'erp']) expect(workflow.nodes.find((n) => n.id === id)?.inputs.reviewMode).toBe('{{input.reviewMode}}')
      expect(workflow.nodes.find((n) => n.id === 'erp')?.quick).toContain('reviewMode')
    }
  })
  it('hides updater backup copies while retaining normal workflows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'workflow-backups-'))
    try {
      const paths = createPaths(dir); ensureDirs(paths)
      const value = JSON.stringify(wf(['a'], []))
      for (const name of ['main.json', 'custom.json', 'maozi-flow.local-backup.json', 'maozi-flow.local-20261218-155327-110.json']) writeFileSync(join(paths.workflows, name), value)
      expect(new WorkflowLibrary(paths).list().map((w) => w.file)).toEqual(['custom.json', 'main.json'])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('applies defaults to edges, join and position', () => {
    const w = parsed(wf(['a', 'b'], [['a', 'b']]))
    expect(w.edges[0].when).toBe('success')
    expect(w.nodes[0]).toMatchObject({ join: 'all', x: 0, y: 0 })
  })

  it('rejects duplicate ids, unknown endpoints, self loops and repeated connections', () => {
    const r = parseWorkflow(wf(['a', 'a'], []))
    expect(r.ok).toBe(false)
    const bad = parseWorkflow(wf(['a', 'b'], [['a', 'zzz'], ['a', 'a'], ['a', 'b'], ['a', 'b']]))
    expect(bad.ok).toBe(false)
    if (!bad.ok) {
      expect(bad.errors.join('\n')).toMatch(/unknown node "zzz"/)
      expect(bad.errors.join('\n')).toMatch(/cannot connect to itself/)
      expect(bad.errors.join('\n')).toMatch(/duplicate connection a -> b/)
    }
  })

  it('detects cycles and names the nodes involved', () => {
    const r = parseWorkflow(wf(['a', 'b', 'c'], [['a', 'b'], ['b', 'c'], ['c', 'b']]))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.join('\n')).toMatch(/cycle.*b.*c|cycle.*c.*b/)
  })

  it('rejects unknown keys, bad ids and bad task names', () => {
    expect(parseWorkflow({ ...(wf(['a'], []) as object), extra: 1 }).ok).toBe(false)
    expect(parseWorkflow({ name: 'w', nodes: [{ id: 'a b', task: 'ok.yaml' }] }).ok).toBe(false)
    expect(parseWorkflow({ name: 'w', nodes: [{ id: 'a', task: '../x.yaml' }] }).ok).toBe(false)
    expect(parseWorkflow({ name: 'a/b', nodes: [] }).ok).toBe(false)
  })

  describe('quick (inputs pinned to the node face)', () => {
    const withQuick = (quick: unknown) => ({ name: 'w', nodes: [{ id: 'a', task: 'ok.yaml', quick }] })

    it('is optional, and stays absent when not given', () => {
      expect(parsed(wf(['a'], [])).nodes[0].quick).toBeUndefined()
    })

    it('keeps the names in order, and an empty list means nothing is pinned', () => {
      expect(parsed(withQuick(['tab', 'book'])).nodes[0].quick).toEqual(['tab', 'book'])
      expect(parsed(withQuick([])).nodes[0].quick).toEqual([])
    })

    it('refuses bad names, repeats, more than 20 names and non-lists', () => {
      expect(parseWorkflow(withQuick(['bad name'])).ok).toBe(false)
      expect(parseWorkflow(withQuick(['tab', 'tab'])).ok).toBe(false)
      expect(parseWorkflow(withQuick(Array.from({ length: 21 }, (_, i) => `i${i}`))).ok).toBe(false)
      expect(parseWorkflow(withQuick(Array.from({ length: 20 }, (_, i) => `i${i}`))).ok).toBe(true)
      expect(parseWorkflow(withQuick('tab')).ok).toBe(false)
    })
  })
})

describe('scheduling rules', () => {
  const status = (m: Record<string, NodeStatus>) => (id: string) => m[id]

  it('maps edge conditions to upstream outcomes', () => {
    expect(edgeFires('success', 'succeeded')).toBe(true)
    expect(edgeFires('success', 'failed')).toBe(false)
    expect(edgeFires('failure', 'failed')).toBe(true)
    expect(edgeFires('failure', 'succeeded')).toBe(false)
    expect(edgeFires('always', 'failed')).toBe(true)
    expect(edgeFires('always', 'succeeded')).toBe(true)
    // A cancelled or skipped upstream never triggers anything, not even "always".
    expect(edgeFires('always', 'cancelled')).toBe(false)
    expect(edgeFires('always', 'skipped')).toBe(false)
  })

  it('starts roots, waits on running upstream and skips on a mismatch', () => {
    const w = parsed(wf(['a', 'b'], [['a', 'b']]))
    expect(decide(w, 'a', status({}))).toBe('run')
    expect(decide(w, 'b', status({ a: 'running' }))).toBe('wait')
    expect(decide(w, 'b', status({ a: 'queued' }))).toBe('wait')
    expect(decide(w, 'b', status({ a: 'succeeded' }))).toBe('run')
    expect(decide(w, 'b', status({ a: 'failed' }))).toBe('skip')
    expect(decide(w, 'b', status({ a: 'skipped' }))).toBe('skip')
  })

  it('join "all" needs every edge, join "any" needs one', () => {
    const edges: [string, string, string?][] = [['a', 'c'], ['b', 'c']]
    const all = parsed(wf(['a', 'b', 'c'], edges))
    const any = parsed({ ...(wf(['a', 'b', 'c'], edges) as Workflow), nodes: (wf(['a', 'b', 'c'], edges) as Workflow).nodes.map((n) => ({ ...n, join: 'any' })) })
    const s = status({ a: 'succeeded', b: 'failed' })
    expect(decide(all, 'c', s)).toBe('skip')
    expect(decide(any, 'c', s)).toBe('run')
    expect(decide(any, 'c', status({ a: 'running', b: 'failed' }))).toBe('wait')
  })

  it('a failure only fails the workflow when nothing handles it', () => {
    const state = (id: string, status: NodeStatus): NodeState => ({
      id, task: 'ok.yaml', status, run_id: null, items: 0, errors: 0, error: null, started_at: null, finished_at: null, inputs: {}, output: null, review: null,
    })
    const plain = parsed(wf(['a', 'b'], [['a', 'b']]))
    const handled = parsed(wf(['a', 'b'], [['a', 'b', 'failure']]))
    const nodes = [state('a', 'failed'), state('b', 'succeeded')]
    expect(overallStatus(plain, nodes, false)).toBe('failed')
    expect(overallStatus(handled, nodes, false)).toBe('succeeded')
    expect(overallStatus(plain, nodes, true)).toBe('cancelled')
  })

  it('shows node failure reasons and upgrades historical generic errors', () => {
    const node: NodeState = { id: 'reprice', task: 'order-reprice.yaml', status: 'failed', run_id: null, items: 0, errors: 1, error: '浏览器启动失败', started_at: null, finished_at: null, inputs: {}, output: null, review: null }
    expect(failureMessage([node])).toBe('节点 order-reprice：浏览器启动失败')
    expect(failureMessage([{ ...node, error: null }])).toContain('未提供具体原因')
    const old = { error: 'node reprice failed', nodes: JSON.stringify([node]), definition: JSON.stringify(parsed(wf(['reprice'], []))), options: null }
    expect(toView(old as Parameters<typeof toView>[0]).error).toBe('节点 order-reprice：浏览器启动失败')
  })
})

/* ---------- end to end against the local fixture site ---------- */

let fixture: Fixture
let app: App
let root: string
let base = ''

const OK = (url: string) => `
name: ok
start: ${url}/list
limits: { delay: [0, 0], retries: 0, timeout: 8000 }
collect:
  list: li.item
  key: title
  fields: { title: h2 }
  maxPages: 1
`
const BAD = (url: string) => `
name: bad
start: ${url}/form
limits: { delay: [0, 0], retries: 0, timeout: 1200 }
steps:
  - click: "#nope"
`
const SLOW = (url: string) => `
name: slow
start: ${url}/slow
limits: { delay: [0, 0], retries: 0, timeout: 20000 }
steps:
  - wait: 20000
`
// Types its `text` input into the form and reads back what the page printed.
const FORM = (url: string) => `
name: form
inputs:
  text: { default: hello, label: Text }
start: ${url}/form
limits: { delay: [0, 0], retries: 0, timeout: 8000 }
steps:
  - fill: { selector: "#q", value: "\${input.text}" }
  - click: "#go"
collect:
  list: "#out"
  fields:
    out: { attr: text }
`
// Opens the list page that `page` selects, so an input can steer navigation.
const PAGED = (url: string) => `
name: paged
inputs:
  page: {}
start: ${url}/list?page=\${input.page}
limits: { delay: [0, 0], retries: 0, timeout: 8000 }
collect:
  list: li.item
  key: title
  fields: { title: h2 }
  maxPages: 1
`

async function api(path: string, init: RequestInit = {}) {
  const res = await fetch(base + path, { ...init, headers: { 'content-type': 'application/json' } })
  const text = await res.text()
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.status, json }
}
const put = (file: string, workflow: unknown) => api(`/api/workflows/${file}`, { method: 'PUT', body: JSON.stringify({ workflow }) })
const start = (file: string) => api('/api/workflow-runs', { method: 'POST', body: JSON.stringify({ file }) })

async function finished(id: string, ms = 60_000) {
  const end = Date.now() + ms
  for (;;) {
    const r = (await api(`/api/workflow-runs/${id}`)).json
    if (r.status !== 'running') return r
    if (Date.now() > end) throw new Error(`workflow run ${id} did not finish`)
    await new Promise((res) => setTimeout(res, 150))
  }
}
const byId = (run: { nodes: NodeState[] }) => Object.fromEntries(run.nodes.map((n) => [n.id, n]))

beforeAll(async () => {
  fixture = await startFixture()
  root = mkdtempSync(join(tmpdir(), 'webspider-wf-'))
  mkdirSync(join(root, 'tasks'), { recursive: true })
  writeFileSync(join(root, 'tasks', 'ok.yaml'), OK(fixture.url))
  writeFileSync(join(root, 'tasks', 'bad.yaml'), BAD(fixture.url))
  writeFileSync(join(root, 'tasks', 'slow.yaml'), SLOW(fixture.url))
  writeFileSync(join(root, 'tasks', 'form.yaml'), FORM(fixture.url))
  writeFileSync(join(root, 'tasks', 'paged.yaml'), PAGED(fixture.url))
  app = await createApp(root, { concurrency: 2 })
  await app.app.listen({ host: '127.0.0.1', port: 0 })
  base = `http://127.0.0.1:${(app.app.server.address() as { port: number }).port}`
})

afterAll(async () => {
  await app?.close()
  await fixture?.close()
  rmSync(root, { recursive: true, force: true })
})

const node = (id: string, task: string) => ({ id, task, x: 0, y: 0 })

describe('workflow api', () => {
  it('shares concurrent profile preflight checks', async () => {
    let checks = 0
    let finish!: (value: string | null) => void
    const pending = new Promise<string | null>((resolve) => { finish = resolve })
    const first = app.manager.checkProfile('preflight-test', () => { checks++; return pending })
    const second = app.manager.checkProfile('preflight-test', () => { checks++; return Promise.resolve(null) })
    await Promise.resolve()
    expect(checks).toBe(1)
    finish('登录已失效')
    expect(await Promise.all([first, second])).toEqual(['登录已失效', '登录已失效'])
    expect(app.manager.profileInUse('preflight-test')).toBe(false)
  })
  it('queues jobs sharing a persistent browser profile without blocking other profiles', async () => {
    for (const [name, profile] of [['profile-a', 'shared-test'], ['profile-b', 'shared-test'], ['profile-c', 'other-test']]) {
      writeFileSync(join(root, 'tasks', name + '.yaml'), `name: ${name}\nozonImage: { image: '${fixture.url}/sample.jpg', profile: ${profile}, headless: true, baseUrl: '${fixture.url}' }`)
    }
    const first = app.manager.enqueue({ file: 'profile-a.yaml', trigger: 'manual' })
    const second = app.manager.enqueue({ file: 'profile-b.yaml', trigger: 'manual' })
    const third = app.manager.enqueue({ file: 'profile-c.yaml', trigger: 'manual' })
    try {
      expect(app.store.getRun(first.id)?.status).toBe('running')
      expect(app.store.getRun(second.id)?.status).toBe('queued')
      expect(app.store.getRun(third.id)?.status).toBe('running')
    } finally {
      for (const run of [first, second, third]) { const state = app.store.getRun(run.id); if (state?.status === 'running' || state?.status === 'queued') app.manager.cancel(run.id) }
      for (let i = 0; i < 100 && [first, second, third].some((run) => ['running', 'queued'].includes(app.store.getRun(run.id)?.status ?? '')); i++) await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }, 20000)
  it('runs independent workflows at the same time', async () => {
    await put('parallel-a.json', { name: 'parallel A', nodes: [node('a', 'slow.yaml')], edges: [] })
    await put('parallel-b.json', { name: 'parallel B', nodes: [node('b', 'slow.yaml')], edges: [] })
    const first = (await start('parallel-a.json')).json
    const second = (await start('parallel-b.json')).json
    try {
      let bothRunning = false
      for (let i = 0; i < 50; i++) {
        const [a, b] = await Promise.all([api('/api/workflow-runs/' + first.id), api('/api/workflow-runs/' + second.id)])
        if (byId(a.json).a.status === 'running' && byId(b.json).b.status === 'running') { bothRunning = true; break }
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      expect(bothRunning).toBe(true)
    } finally {
      await Promise.all([api('/api/workflow-runs/' + first.id + '/cancel', { method: 'POST' }), api('/api/workflow-runs/' + second.id + '/cancel', { method: 'POST' })])
      await Promise.all([finished(first.id, 10000), finished(second.id, 10000)])
    }
  }, 20000)
  it('stops before ERP when every duplicate SKU is skipped', async () => {
    app.manager.sku.record('prior', [{ sku: '123', shop: 'shop A', status: '已上架' }])
    writeFileSync(join(root, 'tasks', 'sku-check.yaml'), readFileSync(join(process.cwd(), 'tasks', 'sku-check.yaml')))
    writeFileSync(join(root, 'tasks', 'sku-record.yaml'), readFileSync(join(process.cwd(), 'tasks', 'sku-record.yaml')))
    writeFileSync(join(root, 'tasks', 'sku-source.yaml'), 'name: source\nsheet: { file: ignored.xlsx, sheet: S, columns: [name] }')
    const source = app.manager.filesOf('sku-source-run'); source.init(); source.appendItem({ sku: '123', title: 'existing' })
    const flow = { name: 'duplicate', nodes: [
      { ...node('check', 'sku-check.yaml'), inputs: { source: 'sku-source-run', shop: 'shop B' } },
      { ...node('erp', 'maozi-batch-list.yaml'), inputs: { sku: '{{check.all.sku}}', shop: 'shop B' } },
    ], edges: [{ from: 'check', to: 'erp' }] }
    writeFileSync(join(root, 'tasks', 'maozi-batch-list.yaml'), readFileSync(join(process.cwd(), 'tasks', 'maozi-batch-list.yaml')))
    expect((await put('duplicate.json', flow)).status).toBe(200)
    const started = (await start('duplicate.json')).json
    let checkId = ''
    for (let i = 0; i < 40; i++) {
      const current = (await api('/api/workflow-runs/' + started.id)).json
      checkId = byId(current).check.run_id ?? ''
      if (checkId && (await api('/api/runs/' + checkId + '/review')).json?.status === 'awaiting') break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(checkId).not.toBe('')
    expect((await api('/api/runs/' + checkId + '/review', { method: 'POST', body: JSON.stringify({ decisions: { '123': 'skipped' } }) })).status).toBe(200)
    const result = await finished(started.id, 10000)
    expect(byId(result).erp.status).toBe('skipped')
    expect(byId(result).erp.run_id).toBeNull()
  }, 15000)

  it('serializes duplicate checks until the first workflow finishes', async () => {
    app.manager.sku.record('parallel-prior', [{ sku: '9921', shop: 'existing', status: '上架成功' }])
    writeFileSync(join(root, 'tasks', 'sku-check.yaml'), readFileSync(join(process.cwd(), 'tasks', 'sku-check.yaml')))
    const source = app.manager.filesOf('parallel-source'); source.init(); source.appendItem({ sku: '9921' })
    await put('parallel-sku.json', { name: 'parallel sku', nodes: [{ ...node('check', 'sku-check.yaml'), inputs: { source: 'parallel-source', shop: 'shop' } }], edges: [] })
    const first = (await start('parallel-sku.json')).json
    const second = (await start('parallel-sku.json')).json
    const secondState = (await api('/api/workflow-runs/' + second.id)).json
    expect(byId(secondState).check.run_id).toBeNull()
    let firstId = ''
    for (let i = 0; i < 40; i++) {
      firstId = byId((await api('/api/workflow-runs/' + first.id)).json).check.run_id ?? ''
      if (firstId && (await api('/api/runs/' + firstId + '/review')).json?.status === 'awaiting') break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    await api('/api/runs/' + firstId + '/review', { method: 'POST', body: JSON.stringify({ decisions: { '9921': 'skipped' } }) })
    await finished(first.id, 10000)
    let secondId = ''
    for (let i = 0; i < 60; i++) {
      secondId = byId((await api('/api/workflow-runs/' + second.id)).json).check.run_id ?? ''
      if (secondId && (await api('/api/runs/' + secondId + '/review')).json?.status === 'awaiting') break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(secondId).not.toBe('')
    await api('/api/runs/' + secondId + '/review', { method: 'POST', body: JSON.stringify({ decisions: { '9921': 'skipped' } }) })
    expect((await finished(second.id, 10000)).status).toBe('succeeded')
  }, 20000)
  it('runs the spreadsheet workflow with a missing Ozon task and exports its partial results', async () => {
    writeFileSync(join(root, 'sheets', 'merge-input.xlsx'), buildXlsx([{ name: 'S', rows: [['name', 'cost', 'image'], ['product', '1', '']] }]))
    writeFileSync(join(root, 'tasks', 'sheet-images.yaml'), readFileSync(join(process.cwd(), 'tasks', 'sheet-images.yaml')))
    writeFileSync(join(root, 'tasks', 'ali1688-price-match.yaml'), readFileSync(join(process.cwd(), 'tasks', 'ali1688-price-match.yaml')))
    writeFileSync(join(root, 'tasks', 'sheet-merge.yaml'), readFileSync(join(process.cwd(), 'tasks', 'sheet-merge.yaml')))
    const flow = {
      name: 'merge integration',
      nodes: [
        { ...node('clean', 'sheet-images.yaml'), inputs: { book: 'merge-input.xlsx', tab: 'S', nameCol: 'name', costCol: 'cost', imageCol: 'image', rows: 'all' } },
        node('ozon', 'missing-ozon.yaml'),
        { ...node('ali', 'ali1688-price-match.yaml'), inputs: { clean: '{{clean.runId}}' } },
        { ...node('merge', 'sheet-merge.yaml'), inputs: { clean: '{{clean.runId}}', ozon: '{{ozon.runId}}', ali: '{{ali.runId}}' } },
      ],
      edges: [{ from: 'clean', to: 'ozon' }, { from: 'clean', to: 'ali' }, { from: 'ozon', to: 'merge', when: 'always' }, { from: 'ali', to: 'merge', when: 'always' }],
    }
    expect((await put('merge-integration.json', flow)).status).toBe(200)
    const started = await start('merge-integration.json')
    expect(started.status).toBe(202)
    const run = await finished(started.json.id)
    const states = byId(run)
    expect(states.ozon.status).toBe('failed')
    expect(states.ali.status).toBe('succeeded')
    expect(states.merge.status).toBe('succeeded')
    const artifacts = (await api('/api/runs/' + states.merge.run_id + '/artifacts')).json
    expect(artifacts.some((a: { name: string }) => a.name.endsWith('.xlsx'))).toBe(true)
  })
  it('passes the run ID of a failed upstream node to an always edge', async () => {
    await put('failure-runid.json', {
      name: 'failure-runid',
      nodes: [node('a', 'bad.yaml'), { ...node('b', 'form.yaml'), inputs: { text: '{{a.runId}}' } }],
      edges: [{ from: 'a', to: 'b', when: 'always' }],
    })
    const result = await finished((await start('failure-runid.json')).json.id)
    const states = byId(result)
    expect(states.a.status).toBe('failed')
    expect(states.b.status).toBe('succeeded')
    expect(states.b.inputs.text).toBe(states.a.run_id)
  })
  it('waits for a missing login while other branches run, then resumes after it is saved', async () => {
    writeFileSync(join(root, 'tasks', 'login-wait.yaml'), OK(fixture.url) + '\nprofile: workflow-login-test\n')
    await put('login-wait.json', { name: 'login-wait', nodes: [node('a', 'login-wait.yaml'), node('b', 'ok.yaml')], edges: [] })
    const started = (await start('login-wait.json')).json
    expect(started.status).toBe('running')
    expect(byId(started).a.login).toMatchObject({ profile: 'workflow-login-test' })
    await new Promise((resolve) => setTimeout(resolve, 1500))
    const waiting = (await api('/api/workflow-runs/' + started.id)).json
    expect(byId(waiting).b.status).toBe('succeeded')
    writeFileSync(join(root, 'profiles', 'workflow-login-test.json'), JSON.stringify({ cookies: [], origins: [] }))
    const result = await finished(started.id, 12000)
    expect(result.status).toBe('succeeded')
    expect(byId(result).a.login).toBeNull()
  }, 20000)

  it('clears a waiting login when the workflow is cancelled', async () => {
    writeFileSync(join(root, 'tasks', 'login-cancel.yaml'), OK(fixture.url) + '\nprofile: workflow-cancel-test\n')
    await put('login-cancel.json', { name: 'login-cancel', nodes: [node('a', 'login-cancel.yaml')], edges: [] })
    const run = (await start('login-cancel.json')).json
    expect(byId(run).a.login).toBeTruthy()
    const cancelled = (await api('/api/workflow-runs/' + run.id + '/cancel', { method: 'POST' })).json
    expect(byId(cancelled).a.login).toBeNull()
    expect(cancelled.status).toBe('cancelled')
  })
  it('saves, lists, reads and deletes a workflow, and refuses an invalid one', async () => {
    const good = { name: 'crud', nodes: [node('a', 'ok.yaml')], edges: [] }
    expect((await put('crud.json', good)).status).toBe(200)
    const list = (await api('/api/workflows')).json
    expect(list.find((w: { file: string }) => w.file === 'crud.json')).toMatchObject({ valid: true, nodes: 1 })
    expect((await api('/api/workflows/crud.json')).json.workflow.name).toBe('crud')

    const cyc = await put('cyc.json', { name: 'cyc', nodes: [node('a', 'ok.yaml'), node('b', 'ok.yaml')], edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] })
    expect(cyc.status).toBe(422)
    expect(JSON.stringify(cyc.json.details)).toMatch(/cycle/)
    expect((await api('/api/workflows/cyc.json')).status).toBe(404)
    expect((await api('/api/workflows/..%2Fx.json')).status).toBe(400)

    expect((await api('/api/workflows/crud.json', { method: 'DELETE' })).status).toBe(204)
    expect((await api('/api/workflows/crud.json')).status).toBe(404)
  })

  it('validates without saving', async () => {
    const r = await api('/api/workflows/validate', { method: 'POST', body: JSON.stringify({ workflow: { name: 'x', nodes: [node('a', 'ok.yaml')], edges: [{ from: 'a', to: 'q' }] } }) })
    expect(r.json.valid).toBe(false)
    expect(r.json.errors.join()).toMatch(/unknown node "q"/)
  })

  it('starts even when a node points at a missing task; only that node fails, on its own turn', async () => {
    await put('missing.json', { name: 'missing', nodes: [node('a', 'ok.yaml'), node('b', 'nope.yaml')], edges: [] })
    const run = await finished((await start('missing.json')).json.id)
    const n = byId(run)
    expect(n.a.status).toBe('succeeded')
    expect(n.b.status).toBe('failed')
    expect(n.b.error).toMatch(/nope\.yaml not found/)
    // "a" had nothing wired to react to "b" failing, so the workflow as a whole failed too.
    expect(run.status).toBe('failed')
  })

  it('does not fail the workflow when a node with a bad task is caught by a failure edge', async () => {
    await put('bad-node.json', {
      name: 'bad-node',
      nodes: [node('t', 'nope.yaml'), node('recover', 'ok.yaml')],
      edges: [{ from: 't', to: 'recover', when: 'failure' }],
    })
    const run = await finished((await start('bad-node.json')).json.id)
    const n = byId(run)
    expect(n.t.status).toBe('failed')
    expect(n.t.error).toMatch(/nope\.yaml not found/)
    expect(n.recover.status).toBe('succeeded')
    expect(run.status).toBe('succeeded')
  })
})

describe('workflow runs', () => {
  it('runs a chain in order and records each node as a normal run', async () => {
    await put('chain.json', { name: 'chain', nodes: [node('a', 'ok.yaml'), node('b', 'ok.yaml'), node('c', 'ok.yaml')], edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }] })
    const run = await finished((await start('chain.json')).json.id)
    expect(run.status).toBe('succeeded')
    const n = byId(run)
    for (const id of ['a', 'b', 'c']) expect(n[id]).toMatchObject({ status: 'succeeded', items: 4 })
    // b only started once a had finished, c once b had.
    expect(Date.parse(n.b.started_at!)).toBeGreaterThanOrEqual(Date.parse(n.a.finished_at!))
    expect(Date.parse(n.c.started_at!)).toBeGreaterThanOrEqual(Date.parse(n.b.finished_at!))
    const taskRun = (await api(`/api/runs/${n.a.run_id}`)).json
    expect(taskRun).toMatchObject({ trigger: 'workflow', status: 'succeeded', items: 4 })
  })

  it('runs parallel branches and waits for both before a joining node', async () => {
    await put('fan.json', {
      name: 'fan',
      nodes: [node('root', 'ok.yaml'), node('l', 'ok.yaml'), node('r', 'ok.yaml'), node('end', 'ok.yaml')],
      edges: [{ from: 'root', to: 'l' }, { from: 'root', to: 'r' }, { from: 'l', to: 'end' }, { from: 'r', to: 'end' }],
    })
    const run = await finished((await start('fan.json')).json.id)
    expect(run.status).toBe('succeeded')
    const n = byId(run)
    const lastBranch = Math.max(Date.parse(n.l.finished_at!), Date.parse(n.r.finished_at!))
    expect(Date.parse(n.end.started_at!)).toBeGreaterThanOrEqual(lastBranch)
  })

  it('routes a failure to its failure branch and skips the success branch', async () => {
    await put('branch.json', {
      name: 'branch',
      nodes: [node('t', 'bad.yaml'), node('good', 'ok.yaml'), node('recover', 'ok.yaml')],
      edges: [{ from: 't', to: 'good', when: 'success' }, { from: 't', to: 'recover', when: 'failure' }],
    })
    const run = await finished((await start('branch.json')).json.id)
    const n = byId(run)
    expect(n.t.status).toBe('failed')
    expect(n.t.error).toMatch(/step .* failed/)
    expect(n.good.status).toBe('skipped')
    expect(n.recover.status).toBe('succeeded')
    // The failure was handled by an edge, so the workflow as a whole is fine.
    expect(run.status).toBe('succeeded')
  })

  it('fails the workflow when a failure has no handler, and skips what depended on it', async () => {
    await put('unhandled.json', { name: 'unhandled', nodes: [node('t', 'bad.yaml'), node('next', 'ok.yaml')], edges: [{ from: 't', to: 'next' }] })
    const run = await finished((await start('unhandled.json')).json.id)
    expect(run.status).toBe('failed')
    expect(run.error).toContain(byId(run).t.error)
    expect(byId(run).next.status).toBe('skipped')
  })

  it('"always" runs after a failure, and join "any" merges branches', async () => {
    await put('cleanup.json', {
      name: 'cleanup',
      nodes: [node('t', 'bad.yaml'), { ...node('tidy', 'ok.yaml'), join: 'any' }],
      edges: [{ from: 't', to: 'tidy', when: 'always' }],
    })
    const run = await finished((await start('cleanup.json')).json.id)
    expect(byId(run).tidy.status).toBe('succeeded')
    expect(run.status).toBe('succeeded')
  })

  it('cancels running nodes and the ones still waiting', async () => {
    await put('cancel.json', { name: 'cancel', nodes: [node('s', 'slow.yaml'), node('after', 'ok.yaml')], edges: [{ from: 's', to: 'after' }] })
    const id = (await start('cancel.json')).json.id as string
    // Wait until the slow node is really running before cancelling.
    for (let i = 0; i < 100; i++) {
      const r = (await api(`/api/workflow-runs/${id}`)).json
      if (byId(r).s.status === 'running') break
      await new Promise((res) => setTimeout(res, 100))
    }
    expect((await api(`/api/workflow-runs/${id}/cancel`, { method: 'POST' })).status).toBe(200)
    const run = await finished(id, 30_000)
    expect(run.status).toBe('cancelled')
    expect(byId(run).s.status).toBe('cancelled')
    expect(byId(run).after.status).toBe('cancelled')
    expect((await api(`/api/workflow-runs/${id}/cancel`, { method: 'POST' })).status).toBe(409)
  }, 60_000)

  it('shows a waiting review on the node while it runs, and drops it when the node ends', async () => {
    await put('review.json', { name: 'review', nodes: [node('s', 'slow.yaml')], edges: [] })
    const id = (await start('review.json')).json.id as string
    const nodeOf = async () => byId((await api(`/api/workflow-runs/${id}`)).json).s as NodeState
    let st = await nodeOf()
    for (let i = 0; i < 100 && st.status !== 'running'; i++) {
      await new Promise((res) => setTimeout(res, 100))
      st = await nodeOf()
    }
    expect(st.status).toBe('running')
    expect(st.review).toBeNull()

    const candidate = (key: string, decision: string) => ({ key, term: 't', sku: key, title: null, url: null, sales: 1, turnover: null, isNew: false, reasons: [], decision })
    const deadline = new Date(Date.now() + 60_000).toISOString()
    writeFileSync(
      join(root, 'runs', st.run_id!, 'review.json'),
      JSON.stringify({ status: 'awaiting', updatedAt: deadline, deadline, candidates: [candidate('a', 'pending'), candidate('b', 'pending'), candidate('c', 'approved')] }),
    )
    // The runner looks at running nodes every couple of seconds.
    for (let i = 0; i < 60 && !st.review; i++) {
      await new Promise((res) => setTimeout(res, 200))
      st = await nodeOf()
    }
    expect(st.review).toEqual({ pending: 2, total: 3, deadline })

    expect((await api(`/api/workflow-runs/${id}/cancel`, { method: 'POST' })).status).toBe(200)
    const run = await finished(id, 30_000)
    expect(byId(run).s.status).toBe('cancelled')
    expect(byId(run).s.review).toBeNull()
  }, 60_000)

  it('lists runs, keeps the definition it ran with, and deletes a finished run', async () => {
    const runs = (await api('/api/workflow-runs')).json as { id: string; definition: Workflow; workflow_file: string }[]
    const chain = runs.find((r) => r.workflow_file === 'chain.json')!
    expect(chain.definition.nodes).toHaveLength(3)
    expect((await api(`/api/workflow-runs/${chain.id}`, { method: 'DELETE' })).status).toBe(204)
    expect((await api(`/api/workflow-runs/${chain.id}`)).status).toBe(404)
  })
})

describe('passing values between nodes', () => {
  const formNode = (id: string, inputs: Record<string, string>) => ({ ...node(id, 'form.yaml'), inputs })
  const items = async (runId: string) => (await api(`/api/runs/${runId}/items`)).json.items as Record<string, unknown>[]

  it('feeds the first item of one node into the next node\'s task', async () => {
    await put('pass.json', {
      name: 'pass',
      nodes: [node('a', 'ok.yaml'), formNode('b', { text: 'got {{a.first.title}} of {{a.count}}' })],
      edges: [{ from: 'a', to: 'b' }],
    })
    const run = await finished((await start('pass.json')).json.id)
    expect(run.status).toBe('succeeded')
    const n = byId(run)
    expect(n.a.output).toMatchObject({ count: 4, fields: ['title'] })
    expect(n.a.output!.rows[0]).toEqual({ title: '商品 1' })
    expect(n.b.inputs).toEqual({ text: 'got 商品 1 of 4' })
    expect((await items(n.b.run_id!))[0].out).toBe('got:got 商品 1 of 4')
    // The values are kept on the task run as well, so Resume reuses them.
    expect(JSON.parse((await api(`/api/runs/${n.b.run_id}`)).json.options).inputs).toEqual({ text: 'got 商品 1 of 4' })
  })

  it('joins every item of a field and passes workflow inputs given at start', async () => {
    await put('params.json', {
      name: 'params',
      inputs: { who: { default: 'anyone' }, tag: {} },
      nodes: [node('a', 'ok.yaml'), formNode('b', { text: '{{input.who}}/{{input.tag}}: {{a.all.title}}' })],
      edges: [{ from: 'a', to: 'b' }],
    })
    const missing = await start('params.json')
    expect(missing.status).toBe(422)
    expect(missing.json.error).toMatch(/workflow input "tag" needs a value/)

    const res = await api('/api/workflow-runs', { method: 'POST', body: JSON.stringify({ file: 'params.json', inputs: { tag: 'red' } }) })
    expect(res.status).toBe(202)
    const run = await finished(res.json.id)
    expect(run.status).toBe('succeeded')
    expect(run.options.inputs).toEqual({ who: 'anyone', tag: 'red' })
    expect(byId(run).b.inputs.text).toBe('anyone/red: 商品 1, 商品 2, 商品 3, 商品 4')

    const bad = await api('/api/workflow-runs', { method: 'POST', body: JSON.stringify({ file: 'params.json', inputs: { tag: 'x', nope: 'y' } }) })
    expect(bad.status).toBe(422)
    expect(bad.json.error).toMatch(/unknown workflow input "nope"/)
  })

  it('refuses a workflow input of the wrong type before the run starts', async () => {
    await put('typed.json', {
      name: 'typed',
      inputs: { n: { type: 'number', min: 1, max: 5, default: '2' }, kind: { type: 'choice', options: ['red', 'blue'] } },
      nodes: [formNode('b', { text: '{{input.kind}}-{{input.n}}' })],
      edges: [],
    })
    const wrongChoice = await api('/api/workflow-runs', { method: 'POST', body: JSON.stringify({ file: 'typed.json', inputs: { kind: 'green' } }) })
    expect(wrongChoice.status).toBe(422)
    expect(wrongChoice.json.error).toMatch(/workflow input "kind" must be one of: red, blue/)
    const outOfRange = await api('/api/workflow-runs', { method: 'POST', body: JSON.stringify({ file: 'typed.json', inputs: { kind: 'red', n: 9 } }) })
    expect(outOfRange.status).toBe(422)
    expect(outOfRange.json.error).toMatch(/workflow input "n" must be at most 5/)
    const good = await api('/api/workflow-runs', { method: 'POST', body: JSON.stringify({ file: 'typed.json', inputs: { kind: 'blue', n: 4 } }) })
    expect(good.status).toBe(202)
    const run = await finished(good.json.id)
    expect(run.options.inputs).toEqual({ n: '4', kind: 'blue' })
    expect(byId(run).b.inputs.text).toBe('blue-4')
  })

  it('lets an input steer which page a node opens', async () => {
    await put('steer.json', {
      name: 'steer',
      nodes: [{ ...node('p', 'paged.yaml'), inputs: { page: '{{input.n}}' } }],
      edges: [],
      inputs: { n: { default: '3' } },
    })
    const run = await finished((await start('steer.json')).json.id)
    expect(run.status).toBe('succeeded')
    // Page 3 of the fixture list holds items 9 and 10.
    expect(byId(run).p.output!.rows.map((r) => r.title)).toEqual(['商品 9', '商品 10'])
  })

  it('fails a node with a clear reason when the value it needs is not there', async () => {
    await put('nodata.json', {
      name: 'nodata',
      nodes: [node('t', 'bad.yaml'), formNode('f', { text: '{{t.first.title}}' })],
      edges: [{ from: 't', to: 'f', when: 'always' }],
    })
    const run = await finished((await start('nodata.json')).json.id)
    const n = byId(run)
    expect(n.t.status).toBe('failed')
    expect(n.f.status).toBe('failed')
    expect(n.f.run_id).toBeNull()
    expect(n.f.error).toMatch(/input "text": .*node t has no output \(failed\)/)
  })

  it('starts when a binding does not fit the task; only that node fails, and a dangling reference still refuses to save', async () => {
    await put('wrongname.json', { name: 'wrongname', nodes: [formNode('f', { nope: 'x' })], edges: [] })
    const runA = await finished((await start('wrongname.json')).json.id)
    expect(byId(runA).f.error).toMatch(/has no input "nope"/)

    await put('required.json', { name: 'required', nodes: [node('p', 'paged.yaml')], edges: [] })
    const runB = await finished((await start('required.json')).json.id)
    expect(byId(runB).p.error).toMatch(/input "page" of paged\.yaml needs a value/)

    const c = await put('dangling.json', { name: 'dangling', nodes: [node('a', 'ok.yaml'), formNode('b', { text: '{{a.count}}' })], edges: [] })
    expect(c.status).toBe(422)
    expect(c.json.details.join('\n')).toMatch(/needs a connection from a to b/)
  })

  it('does the same through the task api: values, defaults and refusals', async () => {
    const list = (await api('/api/tasks')).json as { file: string; inputs: { name: string; default: string | null; required: boolean }[] }[]
    expect(list.find((t) => t.file === 'form.yaml')!.inputs).toEqual([{ name: 'text', label: 'Text', description: null, default: 'hello', required: false }])
    expect(list.find((t) => t.file === 'paged.yaml')!.inputs[0]).toMatchObject({ name: 'page', required: true })

    const post = (body: unknown) => api('/api/runs', { method: 'POST', body: JSON.stringify(body) })
    expect((await post({ file: 'paged.yaml' })).status).toBe(422)
    expect((await post({ file: 'form.yaml', inputs: { zzz: '1' } })).status).toBe(422)
    expect((await post({ file: 'form.yaml', inputs: { text: { a: 1 } } })).status).toBe(400)

    const res = await post({ file: 'form.yaml', inputs: { text: 'typed by hand' } })
    expect(res.status).toBe(202)
    for (let i = 0; i < 100; i++) {
      const r = (await api(`/api/runs/${res.json.id}`)).json
      if (r.status !== 'queued' && r.status !== 'running') break
      await new Promise((r) => setTimeout(r, 150))
    }
    expect((await items(res.json.id))[0].out).toBe('got:typed by hand')
  })
})

describe('rerunning one node of a finished run', () => {
  const formNode = (id: string, inputs: Record<string, string>) => ({ ...node(id, 'form.yaml'), inputs })
  const rerun = (id: string, nodeId: string, body: unknown = {}) =>
    api(`/api/workflow-runs/${id}/nodes/${nodeId}/rerun`, { method: 'POST', body: JSON.stringify(body) })
  const items = async (runId: string) => (await api(`/api/runs/${runId}/items`)).json.items as Record<string, unknown>[]
  const run = async (file: string, inputs?: Record<string, string>) => {
    const res = await api('/api/workflow-runs', { method: 'POST', body: JSON.stringify({ file, inputs }) })
    expect(res.status).toBe(202)
    return finished(res.json.id)
  }
  const chain = async (name: string) => {
    await put(`${name}.json`, {
      name,
      inputs: { who: { default: 'anyone' } },
      nodes: [node('a', 'ok.yaml'), formNode('b', { text: '{{input.who}}: {{a.first.title}}' }), formNode('c', { text: 'after {{b.count}}' })],
      edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }],
    })
    return run(`${name}.json`, { who: 'carol' })
  }

  it('runs the node again in the same workflow run, with the old inputs and the upstream output, and leaves the rest alone', async () => {
    const first = await chain('rr-one')
    const before = byId(first)
    expect(first.status).toBe('succeeded')

    const res = await rerun(first.id, 'b')
    expect(res.status).toBe(202)
    // The run is open again right away.
    expect(res.json.status).toBe('running')
    expect(res.json.finished_at).toBeNull()

    const done = await finished(first.id)
    const after = byId(done)
    expect(done.status).toBe('succeeded')
    expect(done.id).toBe(first.id)
    expect(after.b.run_id).not.toBe(before.b.run_id)
    expect(after.b).toMatchObject({ status: 'succeeded', items: 1, inputs: { text: 'carol: 商品 1' } })
    expect((await items(after.b.run_id!))[0].out).toBe('got:carol: 商品 1')
    expect(after.b.earlier).toEqual([before.b.run_id])
    // Upstream and downstream keep the task runs they had.
    expect(after.a.run_id).toBe(before.a.run_id)
    expect(after.c.run_id).toBe(before.c.run_id)
    // The replaced task run is still there.
    expect((await api(`/api/runs/${before.b.run_id}`)).status).toBe(200)
  })

  it('runs the nodes behind it as well when asked', async () => {
    const first = await chain('rr-down')
    const before = byId(first)
    expect((await rerun(first.id, 'b', { downstream: true })).status).toBe(202)
    const after = byId(await finished(first.id))
    expect(after.a.run_id).toBe(before.a.run_id)
    expect(after.b.run_id).not.toBe(before.b.run_id)
    expect(after.c.run_id).not.toBe(before.c.run_id)
    expect(after.c.status).toBe('succeeded')
    expect(after.c.earlier).toEqual([before.c.run_id])
  })

  it('uses the workflow as the run saw it, not the file as it is now', async () => {
    const first = await chain('rr-snap')
    // Edit the saved workflow so node b would say something else.
    await put('rr-snap.json', {
      name: 'rr-snap',
      inputs: { who: { default: 'anyone' } },
      nodes: [node('a', 'ok.yaml'), formNode('b', { text: 'changed' }), formNode('c', { text: 'after {{b.count}}' })],
      edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }],
    })
    expect((await rerun(first.id, 'b')).status).toBe(202)
    expect(byId(await finished(first.id)).b.inputs).toEqual({ text: 'carol: 商品 1' })
  })

  it('turns a failed run into a succeeded one once the failed node works', async () => {
    await put('rr-fail.json', { name: 'rr-fail', nodes: [node('t', 'bad.yaml')], edges: [] })
    const first = await run('rr-fail.json')
    expect(first.status).toBe('failed')
    expect(first.error).toContain(byId(first).t.error)

    // Fix the task itself: a rerun runs the task file as it is now.
    const fixed = `
name: bad
start: ${fixture.url}/list
limits: { delay: [0, 0], retries: 0, timeout: 8000 }
collect:
  list: li.item
  key: title
  fields: { title: h2 }
  maxPages: 1
`
    writeFileSync(join(root, 'tasks', 'bad.yaml'), fixed)
    try {
      expect((await rerun(first.id, 't')).status).toBe(202)
      const done = await finished(first.id)
      expect(done.status).toBe('succeeded')
      expect(done.error).toBeNull()
      expect(byId(done).t).toMatchObject({ status: 'succeeded', items: 4 })
      expect(byId(done).t.earlier).toHaveLength(1)
    } finally {
      writeFileSync(join(root, 'tasks', 'bad.yaml'), BAD(fixture.url))
    }
  })

  it('refuses while the run is in progress, for a node that is not in the run, and for an unknown run', async () => {
    await put('rr-live.json', { name: 'rr-live', nodes: [node('s', 'slow.yaml')], edges: [] })
    const id = (await start('rr-live.json')).json.id as string
    const busy = await rerun(id, 's')
    expect(busy.status).toBe(409)
    expect(busy.json.error).toMatch(/still in progress/)
    expect((await api(`/api/workflow-runs/${id}/cancel`, { method: 'POST' })).status).toBe(200)
    const cancelled = await finished(id, 30_000)
    expect(cancelled.status).toBe('cancelled')

    expect((await rerun(id, 'nope')).status).toBe(404)
    expect((await rerun('does-not-exist', 's')).status).toBe(404)
    expect((await rerun(id, 's', { downstream: 'yes' })).status).toBe(400)
  }, 60_000)

  it('refuses a node whose upstream did not end the way its connection asks', async () => {
    await put('rr-skip.json', { name: 'rr-skip', nodes: [node('t', 'bad.yaml'), node('next', 'ok.yaml')], edges: [{ from: 't', to: 'next' }] })
    const first = await run('rr-skip.json')
    expect(byId(first).next.status).toBe('skipped')
    const r = await rerun(first.id, 'next')
    expect(r.status).toBe(409)
    expect(r.json.error).toMatch(/upstream nodes did not end the way/)
    // Nothing changed on the stored run.
    expect((await api(`/api/workflow-runs/${first.id}`)).json.status).toBe('failed')
  })

  it('says so clearly when the output it needs was deleted with its task run', async () => {
    const first = await chain('rr-gone')
    const a = byId(first).a
    expect((await api(`/api/runs/${a.run_id}`, { method: 'DELETE' })).status).toBe(204)
    expect((await rerun(first.id, 'b')).status).toBe(202)
    const done = await finished(first.id)
    const b = byId(done).b
    expect(b.status).toBe('failed')
    expect(b.run_id).toBeNull()
    expect(b.error).toMatch(/task run of node a was deleted/)
    expect(done.status).toBe('failed')
  })

  it('refuses to rerun a node whose own task is bad, but a downstream node with a bad task does not block rerunning an earlier one', async () => {
    await put('rr-bad-task.json', { name: 'rr-bad-task', nodes: [node('a', 'ok.yaml'), node('b', 'nope.yaml')], edges: [{ from: 'a', to: 'b' }] })
    const first = await run('rr-bad-task.json')
    expect(byId(first).b.status).toBe('failed')

    const onBad = await rerun(first.id, 'b')
    expect(onBad.status).toBe(422)
    expect(onBad.json.details.join('\n')).toMatch(/nope\.yaml not found/)

    // Rerunning "a" with downstream:true pulls "b" into the targets, but its bad task no longer blocks the request up front: "b" just fails again on its own turn.
    expect((await rerun(first.id, 'a', { downstream: true })).status).toBe(202)
    const done = await finished(first.id)
    expect(byId(done).a.status).toBe('succeeded')
    expect(byId(done).b.status).toBe('failed')
  })

  it('can rerun a run that the server marked failed after a restart', async () => {
    const first = await chain('rr-restart')
    // Pretend the server died while node c was running.
    const nodes = first.nodes.map((n: NodeState) => (n.id === 'c' ? { ...n, status: 'running', finished_at: null } : n))
    app.store.db.prepare(`UPDATE workflow_runs SET status='running', nodes=?, finished_at=NULL WHERE id=?`).run(JSON.stringify(nodes), first.id)
    expect(app.store.failInterruptedWorkflows()).toBe(1)
    const interrupted = (await api(`/api/workflow-runs/${first.id}`)).json
    expect(interrupted.status).toBe('failed')
    expect(byId(interrupted).c.status).toBe('failed')

    expect((await rerun(first.id, 'c')).status).toBe(202)
    const done = await finished(first.id)
    expect(done.status).toBe('succeeded')
    expect(byId(done).c).toMatchObject({ status: 'succeeded' })
  })
})
