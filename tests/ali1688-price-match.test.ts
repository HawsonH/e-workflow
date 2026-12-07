import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runAli1688PriceMatchTask } from '../apps/server/src/ali1688-price-match-runner'
import { readAnnotate, readDecisions, requestFinish, saveQuotes, submitDecision } from '../apps/server/src/price-match-runner'
import { RunFiles } from '../apps/server/src/output'
import { createPaths, ensureDirs } from '../apps/server/src/paths'
import { parseTask } from '../apps/server/src/schema'
import { startFixture, type Fixture } from './fixture-server'

let fixture: Fixture
let root: string
beforeAll(async () => { fixture = await startFixture(); root = mkdtempSync(join(tmpdir(), 'ali-match-')) })
afterAll(async () => { await fixture.close(); rmSync(root, { recursive: true, force: true }) })

describe('1688 price matching', () => {
  it('collects candidates, preserves drafts and calculates average cost', async () => {
    const paths = createPaths(root); ensureDirs(paths)
    const clean = new RunFiles(join(paths.runs, 'clean')); clean.init()
    const image = clean.artifactPath('downloads', 'source.png')
    writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
    clean.appendItem({ sheet: 'A', row: 2, name: '样品', cost: '8', image, rotation: 0 })
    const parsed = parseTask('name: test\nali1688PriceMatch:\n  rows: clean\n  profile: test-match\n  headless: true\n  baseUrl: "' + fixture.url + '/ali1688-home"\n  cards: 2\n  limits: { scrollTimes: 0, scrollDelay: 0, annotateTimeout: 10000 }')
    if (!parsed.ok) throw new Error(parsed.errors.join(','))
    const files = new RunFiles(join(paths.runs, 'match'))
    const running = runAli1688PriceMatchTask(parsed.task, { files, paths, signal: new AbortController().signal })
    let row = readAnnotate(files)?.rows[0]
    for (let i = 0; i < 100 && row?.status !== 'ready'; i++) { await new Promise((r) => setTimeout(r, 100)); row = readAnnotate(files)?.rows[0] }
    expect(row?.status).toBe('ready')
    expect(row?.candidates).toHaveLength(2)
    const [first, second] = row!.candidates.map((c) => c.id)
    expect(saveQuotes(files, row!.key, { [first]: { price: '10', shipping: '2' }, [second]: { price: '20', shipping: '' } })).toBeNull()
    expect(saveQuotes(files, row!.key, { unknown: { price: '1', shipping: '0' } })).toContain('无效')
    expect(submitDecision(files, row!.key, 'same', [first, second])).toContain('运费')
    expect(saveQuotes(files, row!.key, { [first]: { price: '10', shipping: '2' }, [second]: { price: '20', shipping: '0' } })).toBeNull()
    expect(readDecisions(files).drafts?.[row!.key][second].shipping).toBe('0')
    expect(submitDecision(files, row!.key, 'same', [first, second])).toBeNull()
    expect(submitDecision(files, row!.key, 'same', [first])).toContain('已经提交')
    expect((await running).status).toBe('succeeded')
    expect(files.readItems()[0]).toMatchObject({ 名称: '样品', 同款数: 2, 成本价: 16, '平均价¥': 16, 状态: '已核算' })
  }, 30000)

  it('exports a submitted decision when finish is requested before the runner polls', async () => {
    const paths = createPaths(root); ensureDirs(paths)
    const parsed = parseTask('name: test\nali1688PriceMatch:\n  rows: clean\n  profile: test-finish\n  headless: true\n  baseUrl: "' + fixture.url + '/ali1688-home"\n  cards: 1\n  limits: { scrollTimes: 0, annotateTimeout: 10000 }')
    if (!parsed.ok) throw new Error(parsed.errors.join(','))
    const files = new RunFiles(join(paths.runs, 'finish'))
    const running = runAli1688PriceMatchTask(parsed.task, { files, paths, signal: new AbortController().signal })
    let row = readAnnotate(files)?.rows[0]
    for (let i = 0; i < 100 && row?.status !== 'ready'; i++) { await new Promise((r) => setTimeout(r, 100)); row = readAnnotate(files)?.rows[0] }
    expect(row?.status).toBe('ready')
    const id = row!.candidates[0].id
    expect(saveQuotes(files, row!.key, { [id]: { price: '8', shipping: '0' } })).toBeNull()
    expect(submitDecision(files, row!.key, 'same', [id])).toBeNull()
    requestFinish(files)
    expect((await running).status).toBe('succeeded')
    expect(files.readItems()).toHaveLength(1)
    expect(files.readItems()[0].成本价).toBe(8)
  }, 30000)
})
