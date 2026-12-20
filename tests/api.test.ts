import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { createApp, type App } from '../apps/server/src/server'
import { startFixture, type Fixture } from './fixture-server'

let fixture: Fixture
let a: App
let root: string
let port: number
const base = () => `http://127.0.0.1:${port}`

const TASK = (extra = '') => `
name: api-demo
start: ${'$BASE'}/list
limits: { delay: [0, 0], retries: 1, timeout: 8000 }
collect:
  list: li.item
  key: title
  fields: { title: h2 }
  next: a.next
  maxPages: 5
${extra}`

async function api(path: string, init: RequestInit = {}) {
  const res = await fetch(base() + path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) },
  })
  const text = await res.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.status, json: json as any, text, headers: res.headers }
}

async function waitFor<T>(fn: () => Promise<T | undefined | false>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 200))
  }
}

beforeAll(async () => {
  fixture = await startFixture()
  root = mkdtempSync(join(tmpdir(), 'webspider-api-'))
  mkdirSync(join(root, 'tasks'), { recursive: true })
  writeFileSync(join(root, 'tasks', 'demo.yaml'), TASK().replaceAll('$BASE', fixture.url))
  writeFileSync(join(root, 'tasks', 'demo-zh.yaml'), TASK('').replaceAll('$BASE', fixture.url).replace('name: api-demo', 'name: 识图比价演示'))
  a = await createApp(root, { concurrency: 2 })
  await a.app.listen({ host: '127.0.0.1', port: 0 })
  port = (a.app.server.address() as { port: number }).port
})

afterAll(async () => {
  await a?.close()
  await fixture?.close()
  rmSync(root, { recursive: true, force: true })
})

describe('task api', () => {
  it('lists tasks with validity', async () => {
    writeFileSync(join(root, 'tasks', 'bad.yaml'), 'name: x\n')
    const r = await api('/api/tasks')
    expect(r.status).toBe(200)
    const byFile = Object.fromEntries(r.json.map((t: any) => [t.file, t]))
    expect(byFile['demo.yaml']).toMatchObject({ valid: true, name: 'api-demo' })
    expect(byFile['bad.yaml'].valid).toBe(false)
    expect(byFile['bad.yaml'].errors[0]).toContain('start')
  })

  it('refuses to save an invalid task and accepts a valid one', async () => {
    const bad = await api('/api/tasks/new.yaml', { method: 'PUT', body: JSON.stringify({ content: 'name: x\nsteps:\n  - hover: a' }) })
    expect(bad.status).toBe(422)
    expect(bad.json.details.join(' ')).toContain('unknown action')
    const good = await api('/api/tasks/new.yaml', {
      method: 'PUT',
      body: JSON.stringify({ content: TASK().replaceAll('$BASE', fixture.url) }),
    })
    expect(good.status).toBe(200)
    expect((await api('/api/tasks/new.yaml')).json.content).toContain('api-demo')
    expect((await api('/api/tasks/new.yaml', { method: 'DELETE' })).status).toBe(204)
  })

  it('blocks path traversal in task and profile names', async () => {
    for (const p of ['/api/tasks/..%2F..%2Fpackage.json', '/api/tasks/%2e%2e%5csecret.yaml', '/api/tasks/a%2Fb.yaml']) {
      const r = await api(p)
      expect([400, 404]).toContain(r.status)
    }
    expect((await api('/api/profiles/..%2Fx', { method: 'DELETE' })).status).toBeGreaterThanOrEqual(400)
  })

  it('validates content on demand', async () => {
    const r = await api('/api/validate', { method: 'POST', body: JSON.stringify({ content: 'name: a\nstart: ftp://x' }) })
    expect(r.json.valid).toBe(false)
    expect(r.json.errors.join(' ')).toContain('http(s)')
  })
})

describe('local only guard', () => {
  it('rejects foreign Host and Origin headers', async () => {
    const host = await fetch(base() + '/api/health', { headers: { host: 'evil.example' } }).catch(() => null)
    // fetch forbids overriding Host; use a raw request instead.
    void host
    const http = await import('node:http')
    const status = await new Promise<number>((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/health', headers: { host: 'evil.example' } }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.end()
    })
    expect(status).toBe(403)
    const origin = await api('/api/health', { headers: { origin: 'https://evil.example' } })
    expect(origin.status).toBe(403)
    expect((await api('/api/health', { headers: { origin: `http://localhost:${port}` } })).status).toBe(200)
  })
})

describe('runs', () => {
  it('queues, runs, exposes items, logs, artifacts and downloads', async () => {
    const start = await api('/api/runs', { method: 'POST', body: JSON.stringify({ file: 'demo.yaml' }) })
    expect(start.status).toBe(202)
    const id = start.json.id as string

    const done = await waitFor(async () => {
      const r = await api(`/api/runs/${id}`)
      return ['succeeded', 'failed', 'cancelled'].includes(r.json.status) ? r.json : false
    })
    expect(done).toMatchObject({ status: 'succeeded', items: 10, pages: 3, errors: 0 })

    const items = await api(`/api/runs/${id}/items?limit=5&offset=8`)
    expect(items.json.total).toBe(10)
    expect(items.json.items.map((i: any) => i.title)).toEqual(['商品 9', '商品 10'])

    const logs = await api(`/api/runs/${id}/logs`)
    expect(logs.json.some((l: any) => l.message.includes('list page 3'))).toBe(true)

    const csv = await api(`/api/runs/${id}/download?format=csv`)
    expect(csv.headers.get('content-type')).toContain('text/csv')
    expect(csv.text.split('\r\n').length).toBe(12)
    const jsonl = await api(`/api/runs/${id}/download?format=jsonl`)
    expect(jsonl.text.trim().split('\n')).toHaveLength(10)

    const arts = await api(`/api/runs/${id}/artifacts`)
    expect(arts.json).toContainEqual({ kind: 'screenshots', name: 'final.png' })
    const png = await fetch(`${base()}/api/runs/${id}/artifacts/screenshots/final.png`)
    expect(png.headers.get('content-type')).toBe('image/png')
    expect(png.headers.get('x-content-type-options')).toBe('nosniff')
    expect((await api(`/api/runs/${id}/artifacts/screenshots/..%2F..%2Fmeta.json`)).status).toBe(404)

    expect((await api(`/api/runs/${id}/cancel`, { method: 'POST' })).status).toBe(409)
    expect((await api(`/api/runs/${id}`, { method: 'DELETE' })).status).toBe(204)
    expect((await api(`/api/runs/${id}`)).status).toBe(404)
  }, 120_000)

  it('downloads a run whose id contains Chinese characters', async () => {
    const start = await api('/api/runs', { method: 'POST', body: JSON.stringify({ file: 'demo-zh.yaml' }) })
    expect(start.status).toBe(202)
    const id = start.json.id as string
    // The task name is Chinese, so the run id slug (and every download filename) contains non-ASCII too.
    expect(id).toContain('识图比价演示')

    await waitFor(async () => {
      const r = await api(`/api/runs/${id}`)
      return ['succeeded', 'failed', 'cancelled'].includes(r.json.status) ? true : false
    })

    const csv = await api(`/api/runs/${id}/download?format=csv`)
    expect(csv.status).toBe(200)
    expect(csv.headers.get('content-type')).toContain('text/csv')
    const cd = csv.headers.get('content-disposition') ?? ''
    // Header must stay ASCII-safe, with the real (Chinese) name in the RFC 5987 part.
    expect(cd).toContain('attachment;')
    expect(cd).toContain("filename*=UTF-8''")
    expect(cd).toContain(encodeURIComponent(`${id}.csv`).replace(/'/g, '%27'))
    expect([...cd].every((ch) => ch.charCodeAt(0) < 128)).toBe(true)
  }, 120_000)

  it('opens a run folder without breaking on a Chinese run id', async () => {
    const start = await api('/api/runs', { method: 'POST', body: JSON.stringify({ file: 'demo-zh.yaml' }) })
    const id = start.json.id as string
    await waitFor(async () => {
      const r = await api(`/api/runs/${id}`)
      return ['succeeded', 'failed', 'cancelled'].includes(r.json.status) ? true : false
    })
    const opened = await api(`/api/runs/${id}/open-folder`, { method: 'POST', body: JSON.stringify({ file: 'items.csv' }) })
    expect(opened.status).toBe(200)
    expect(opened.json.ok).toBe(true)
    expect(typeof opened.json.dir).toBe('string')
    expect(opened.json.dir).toContain(id)
    expect((await api('/api/runs/nope/open-folder', { method: 'POST', body: '{}' })).status).toBe(404)
  }, 120_000)

  it('cancels a running task', async () => {
    writeFileSync(
      join(root, 'tasks', 'slow.yaml'),
      `name: slow\nstart: ${fixture.url}/slow\nlimits: { delay: [0, 0], retries: 0, timeout: 20000 }\n`,
    )
    const start = await api('/api/runs', { method: 'POST', body: JSON.stringify({ file: 'slow.yaml' }) })
    const id = start.json.id as string
    await waitFor(async () => (await api(`/api/runs/${id}`)).json.status === 'running')
    expect((await api(`/api/runs/${id}/cancel`, { method: 'POST' })).status).toBe(200)
    const done = await waitFor(async () => {
      const r = await api(`/api/runs/${id}`)
      return r.json.status === 'cancelled' ? r.json : false
    })
    expect(done.status).toBe('cancelled')
    expect((await api(`/api/runs/${id}/resume`, { method: 'POST' })).status).toBe(202)
    await waitFor(async () => ['succeeded', 'failed', 'cancelled'].includes((await api(`/api/runs/${id}`)).json.status))
  }, 120_000)

  it('rejects a run for a missing or invalid task', async () => {
    expect((await api('/api/runs', { method: 'POST', body: JSON.stringify({ file: 'nope.yaml' }) })).status).toBe(404)
    expect((await api('/api/runs', { method: 'POST', body: JSON.stringify({ file: 'bad.yaml' }) })).status).toBe(422)
    expect((await api('/api/runs', { method: 'POST', body: '{}' })).status).toBe(400)
  })
})

describe('schedules', () => {
  it('creates, toggles and deletes a schedule and reports the next run', async () => {
    const bad = await api('/api/schedules', { method: 'POST', body: JSON.stringify({ file: 'demo.yaml', cron: 'every day' }) })
    expect(bad.status).toBe(400)
    const created = await api('/api/schedules', { method: 'POST', body: JSON.stringify({ file: 'demo.yaml', cron: '0 8 * * *' }) })
    expect(created.status).toBe(201)
    const id = created.json.id
    const listed = (await api('/api/schedules')).json.find((s: any) => s.id === id)
    expect(listed.next_run_at).toBeTruthy()
    const off = await api(`/api/schedules/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled: false }) })
    expect(off.json.enabled).toBe(0)
    expect((await api('/api/schedules')).json.find((s: any) => s.id === id).next_run_at).toBeNull()
    expect((await api(`/api/schedules/${id}`, { method: 'DELETE' })).status).toBe(204)
  })
})

describe('interactive session', () => {
  it('validates and saves a persistent 1688 login under its fixed profile', async () => {
    const page = { url: () => 'https://www.1688.com/', frames: () => [], isClosed: () => false }
    const context = { cookies: async () => [{ name: '_nk_', value: 'account', expires: -1 }, { name: 'cookie2', value: 'session', expires: -1 }], pages: () => [page] }
    const session = { id: 's-persistent-test', url: 'https://s.1688.com', profile: 'ali1688', browser: null, context, page, savedAt: null, saveError: null }
    const sessions = (a.manager as any).sessions as Map<string, unknown>
    sessions.set(session.id, session)
    try {
      expect((await api('/api/sessions/s-persistent-test/save', { method: 'POST', body: JSON.stringify({ profile: 'different' }) })).status).toBe(400)
      page.url = () => 'https://login.1688.com/'
      expect((await api('/api/sessions/s-persistent-test/save', { method: 'POST', body: JSON.stringify({ profile: 'ali1688' }) })).status).toBe(409)
      expect(session.saveError).toContain('请先完成')
      page.url = () => 'https://www.1688.com/'
      expect((await api('/api/sessions/s-persistent-test/save', { method: 'POST', body: JSON.stringify({ profile: 'ali1688' }) })).status).toBe(200)
      expect((await api('/api/logins')).json.ali1688VerifiedAt).toBeTruthy()
    } finally { sessions.delete(session.id) }
  })
  it('automatically overwrites the named profile during the session and on close', async () => {
    const open = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ url: `${fixture.url}/form`, profile: 'auto-profile' }) })
    expect(open.status).toBe(201)
    const id = open.json.id as string
    const page = a.manager.livePage(id)!
    await page.evaluate(() => localStorage.setItem('auto-test', 'first'))
    await (a.manager as any).sweepSessions()
    expect(readFileSync(join(root, 'profiles', 'auto-profile.json'), 'utf8')).toContain('first')
    expect((await api('/api/sessions')).json.find((s: any) => s.id === id).savedAt).toBeTruthy()
    await page.evaluate(() => localStorage.setItem('auto-test', 'second'))
    expect((await api(`/api/sessions/${id}`, { method: 'DELETE' })).status).toBe(204)
    const state = readFileSync(join(root, 'profiles', 'auto-profile.json'), 'utf8')
    expect(state).toContain('second')
    expect(state).not.toContain('first')
    await api('/api/profiles/auto-profile', { method: 'DELETE' })
  }, 60_000)

  it('saves previously visited origins without opening temporary pages', async () => {
    const open = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ url: `${fixture.url}/form`, profile: 'quiet-profile' }) })
    const id = open.json.id as string
    const page = a.manager.livePage(id)!
    await page.evaluate(() => localStorage.setItem('first-origin', 'kept'))
    await (a.manager as any).sweepSessions()
    const otherOrigin = fixture.url.replace('127.0.0.1', 'localhost')
    await page.goto(`${otherOrigin}/form`)
    await page.evaluate(() => localStorage.setItem('second-origin', 'saved'))
    let addedPages = 0
    page.context().on('page', () => { addedPages++ })
    await (a.manager as any).sweepSessions()
    const saved = readFileSync(join(root, 'profiles', 'quiet-profile.json'), 'utf8')
    expect(saved).toContain('second-origin')
    expect(saved).toContain('first-origin')
    expect(addedPages).toBe(0)
    await api(`/api/sessions/${id}`, { method: 'DELETE' })
  }, 60_000)

  it('streams frames and obeys clicks, typing and navigation over the socket', async () => {
    const open = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ url: `${fixture.url}/form` }) })
    expect(open.status).toBe(201)
    const id = open.json.id as string

    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live/${id}`)
    const frames: any[] = []
    const metas: any[] = []
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString())
      if (m.t === 'frame') frames.push(m)
      if (m.t === 'meta') metas.push(m)
    })
    await new Promise((r, j) => {
      ws.once('open', r)
      ws.once('error', j)
    })
    await waitFor(async () => frames.length > 0)
    expect(frames[0].data.length).toBeGreaterThan(100)
    expect(frames[0].w).toBeGreaterThan(0)

    // Click into the input (it sits at the top left), type, then click the button.
    const send = (o: unknown) => ws.send(JSON.stringify(o))
    send({ t: 'mouse', kind: 'click', x: 40, y: 20 })
    send({ t: 'text', text: 'abc' })
    await waitFor(async () => {
      const p = a.manager.livePage(id)
      return p && (await p.inputValue('#q')) === 'abc'
    })

    send({ t: 'goto', url: `${fixture.url}/list` })
    await waitFor(async () => metas.some((m) => m.url.endsWith('/list')))
    send({ t: 'nav', to: 'back' })
    await waitFor(async () => metas.some((m) => m.url.endsWith('/form') && metas.indexOf(m) > 0))

    send({ t: 'goto', url: 'file:///C:/Windows/win.ini' })
    await new Promise((r) => setTimeout(r, 400))
    expect(a.manager.livePage(id)?.url()).toBe(`${fixture.url}/form`)

    ws.close()
    expect((await api(`/api/sessions/${id}`, { method: 'DELETE' })).status).toBe(204)
    expect((await api('/api/sessions')).json).toEqual([])
  }, 90_000)

  it('saves a session as a login profile', async () => {
    const open = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ url: `${fixture.url}/login` }) })
    const id = open.json.id as string
    const saved = await api(`/api/sessions/${id}/save`, { method: 'POST', body: JSON.stringify({ profile: 'api-profile' }) })
    expect(saved.json.profile).toBe('api-profile')
    expect((await api('/api/profiles')).json.map((p: any) => p.name)).toContain('api-profile')
    await api(`/api/sessions/${id}`, { method: 'DELETE' })
    expect((await api('/api/profiles/api-profile', { method: 'DELETE' })).status).toBe(204)
  }, 60_000)

  it('keeps a session watchable and saveable after its first page was closed', async () => {
    const open = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ url: `${fixture.url}/login` }) })
    const id = open.json.id as string
    try {
      const first = a.manager.livePage(id)!
      // A sign-in often opens a second tab, and the user may close the one the session started with.
      const second = await first.context().newPage()
      await second.goto(`${fixture.url}/form`)
      await first.close()
      expect(a.manager.livePage(id)).toBe(second)

      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live/${id}`)
      const metas: any[] = []
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString())
        if (m.t === 'meta') metas.push(m)
      })
      await new Promise((r, j) => {
        ws.once('open', r)
        ws.once('error', j)
      })
      await waitFor(async () => metas.some((m) => m.url.endsWith('/form')))
      ws.close()

      const saved = await api(`/api/sessions/${id}/save`, { method: 'POST', body: JSON.stringify({ profile: 'api-closed-first' }) })
      expect(saved.status).toBe(200)
      // The cookie the first page received is still in the saved state.
      expect(readFileSync(join(root, 'profiles', 'api-closed-first.json'), 'utf8')).toContain('abc123')
    } finally {
      await api(`/api/sessions/${id}`, { method: 'DELETE' })
      await api('/api/profiles/api-closed-first', { method: 'DELETE' })
    }
  }, 60_000)

  it('opens a session in a visible browser window that is also streamed, and closes the window with it', async () => {
    const open = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ url: `${fixture.url}/form`, headless: false }),
    })
    expect(open.status).toBe(201)
    const id = open.json.id as string
    try {
      const page = a.manager.livePage(id)!
      const browser = page.context().browser()!
      // A headless Chromium announces itself in the user agent; a browser with a real window does not.
      expect(await page.evaluate(() => navigator.userAgent)).not.toContain('Headless')

      // The live stream and input still work on the same page.
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live/${id}`)
      const frames: any[] = []
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString())
        if (m.t === 'frame') frames.push(m)
      })
      await new Promise((r, j) => {
        ws.once('open', r)
        ws.once('error', j)
      })
      await waitFor(async () => frames.length > 0)
      ws.send(JSON.stringify({ t: 'mouse', kind: 'click', x: 40, y: 20 }))
      ws.send(JSON.stringify({ t: 'text', text: 'win' }))
      await waitFor(async () => (await page.inputValue('#q')) === 'win')
      ws.close()

      expect((await api(`/api/sessions/${id}`, { method: 'DELETE' })).status).toBe(204)
      // Closing the session releases its window: the browser process goes away with the last session.
      await waitFor(async () => !browser.isConnected())
    } finally {
      await api(`/api/sessions/${id}`, { method: 'DELETE' })
    }
    expect((await api('/api/sessions')).json).toEqual([])
  }, 90_000)

  it('refuses a live socket for an unknown id', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live/nope`)
    const code = await new Promise<number>((r) => ws.once('close', (c) => r(c)))
    expect(code).toBe(1008)
  })
})
