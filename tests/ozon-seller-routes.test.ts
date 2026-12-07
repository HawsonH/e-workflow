import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, type App } from '../apps/server/src/server'
import { createPaths } from '../apps/server/src/paths'
import { writeSellerShops } from '../apps/server/src/ozon-seller-store'
import { startFixture, type Fixture } from './fixture-server'

let a: App
let root: string
let port: number
const base = () => `http://127.0.0.1:${port}`

async function api(path: string, init: RequestInit = {}) {
  const res = await fetch(base() + path, { ...init, headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) } })
  const text = await res.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.status, json: json as any, text }
}

// A minimal, never-resolving task file: concurrency 0 keeps every enqueued job sitting in the queue,
// so the 409-when-busy path can be exercised without actually launching a browser.
const SHOPS_TASK = `
name: shops-refresh
ozonSeller:
  mode: shops
`

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'webspider-ozon-seller-routes-'))
  mkdirSync(join(root, 'tasks'), { recursive: true })
  writeFileSync(join(root, 'tasks', 'ozon-seller-shops.yaml'), SHOPS_TASK)
  a = await createApp(root, { concurrency: 0 })
  await a.app.listen({ host: '127.0.0.1', port: 0 })
  port = (a.app.server.address() as { port: number }).port
})

afterAll(async () => {
  await a?.close()
  rmSync(root, { recursive: true, force: true })
})

describe('GET /api/ozon-seller/shops', () => {
  it('returns null when no shop cache has been written yet', async () => {
    const r = await api('/api/ozon-seller/shops')
    expect(r.status).toBe(200)
    expect(r.json).toBeNull()
  })

  it('returns the cached shops once one has been written', async () => {
    writeSellerShops(createPaths(root), ['Hiiot 16', 'Hiiot 15'], 'Hiiot 16')
    const r = await api('/api/ozon-seller/shops')
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ shops: ['Hiiot 16', 'Hiiot 15'], current: 'Hiiot 16' })
  })
})

describe('POST /api/ozon-seller/shops/refresh', () => {
  it('enqueues a run and rejects a second refresh while one is still pending', async () => {
    const first = await api('/api/ozon-seller/shops/refresh', { method: 'POST' })
    expect(first.status).toBe(200)
    expect(first.json).toHaveProperty('runId')

    const second = await api('/api/ozon-seller/shops/refresh', { method: 'POST' })
    expect(second.status).toBe(409)
  })
})

describe('live view interactivity for ozonSeller runs', () => {
  let fx: Fixture
  let b: App
  let bRoot: string

  beforeAll(async () => {
    fx = await startFixture()
    bRoot = mkdtempSync(join(tmpdir(), 'webspider-ozon-seller-live-'))
    mkdirSync(join(bRoot, 'tasks'), { recursive: true })
    writeFileSync(
      join(bRoot, 'tasks', 'ozon-seller-shops.yaml'),
      `
name: shops-refresh
ozonSeller:
  mode: shops
  baseUrl: "${fx.url}"
  profile: live-test
  limits: { loginTimeout: 10000, delayMs: 10 }
`,
    )
    b = await createApp(bRoot, { concurrency: 1 })
    await b.app.listen({ host: '127.0.0.1', port: 0 })
  })

  afterAll(async () => {
    await b?.close()
    await fx?.close()
    rmSync(bRoot, { recursive: true, force: true })
  })

  it('marks an ozonSeller run as interactive while it is running, and nothing else', async () => {
    const res = await b.app.inject({ method: 'POST', url: '/api/ozon-seller/shops/refresh' })
    const runId = (JSON.parse(res.body) as { runId: string }).runId

    const deadline = Date.now() + 20_000
    while (!b.manager.isInteractiveJob(runId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50))
    }
    expect(b.manager.isInteractiveJob(runId)).toBe(true)
    expect(b.manager.isInteractiveJob('no-such-run')).toBe(false)
  }, 40_000)
})
