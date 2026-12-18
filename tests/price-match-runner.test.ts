import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { RunFiles } from '../apps/server/src/output'
import { createPaths, ensureDirs, type Paths } from '../apps/server/src/paths'
import {
  discardThumbnails,
  readAnnotate,
  readDecisions,
  requestFinish,
  runPriceMatchTask,
  submitDecision,
} from '../apps/server/src/price-match-runner'
import { parseTask, type Task } from '../apps/server/src/schema'
import { startFixture, type Fixture } from './fixture-server'
import { writeFakeExtension } from './fake-extension'

let fixture: Fixture
let root: string
let paths: Paths
let extensionDir: string

beforeAll(async () => {
  fixture = await startFixture()
  root = mkdtempSync(join(tmpdir(), 'webspider-price-match-'))
  paths = createPaths(root)
  ensureDirs(paths)
  extensionDir = writeFakeExtension(join(root, 'ext'))
})

afterAll(async () => {
  await fixture?.close()
  rmSync(root, { recursive: true, force: true })
})

afterEach(() => {
  fixture.imageUploads.length = 0
  fixture.nextSearchCards.length = 0
})

// The well-known minimal 1x1 red PNG: valid for both the magic-byte sniff and createImageBitmap().
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

let n = 0

/** Builds a sheetImages-shaped rows file (items.jsonl) inside paths.runs, one row per entry, each with its own
 *  source image copied into that run's own downloads/ folder (loadRows() requires both inside paths.runs). */
function writeRows(rows: { sheet: string; row: number; name: string; cost: string; rotation?: number }[]): string {
  const dir = join(paths.runs, `clean-${++n}`)
  mkdirSync(join(dir, 'downloads'), { recursive: true })
  const lines = rows.map((r, i) => {
    const image = join(dir, 'downloads', `img-${String(i + 1).padStart(4, '0')}.png`)
    writeFileSync(image, TINY_PNG)
    return JSON.stringify({ sheet: r.sheet, row: r.row, name: r.name, cost: r.cost, image, rotation: r.rotation ?? 0 })
  })
  const rowsFile = join(dir, 'items.jsonl')
  writeFileSync(rowsFile, lines.join('\n') + '\n')
  return rowsFile
}

/** A "sku:sales:turnover:isNew:flag:price:photo" card string, per the fixture's /search-by-image encoding. */
function card(sku: string, sales: number, price: number, photo = '/sample.jpg'): string {
  return `${sku}:${sales}:+10%:0::${price}:${photo}`
}

function priceMatchTask(body: string, profile: string, limits?: string): Task {
  // The template always sets one `limits:` line (YAML forbids duplicate keys), so a test that needs
  // different limits passes them here rather than by appending a second `limits:` to `body`.
  const limitsLine = limits ?? '{ scrollTimes: 0, widgetTimeout: 2000, annotateTimeout: 10000 }'
  const text = `
name: price-match-test
priceMatch:
  plugin: maozi
  extension: "${extensionDir.replace(/\\/g, '/')}"
  profile: ${profile}
  baseUrl: "${fixture.url}"
  timeoutMs: 15000
  limits: ${limitsLine}
${body}
`
  const r = parseTask(text)
  if (!r.ok) throw new Error(r.errors.join('; '))
  return r.task
}

function start(
  body: string,
  dir?: string,
  limits?: string,
): { resultPromise: ReturnType<typeof runPriceMatchTask>; files: RunFiles; logs: string[] } {
  const profile = `pm${++n}`
  const task = priceMatchTask(body, profile, limits)
  const files = new RunFiles(join(root, 'runs', dir ?? profile))
  const logs: string[] = []
  const resultPromise = runPriceMatchTask(task, {
    files,
    paths,
    signal: new AbortController().signal,
    onEvent: (e) => {
      if (e.type === 'log') logs.push(`${e.level}: ${e.message}`)
    },
  })
  return { resultPromise, files, logs }
}

/** Polls annotate.json until the given row key reaches "ready", for tests that need to submit a decision for it. */
async function waitForReadyRow(files: RunFiles, key: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const state = readAnnotate(files)
    const row = state?.rows.find((r) => r.key === key)
    if (row && row.status === 'ready') return
    if (Date.now() > deadline) throw new Error(`row ${key} never became ready (last: ${row?.status ?? 'none'})`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

describe('priceMatch: end to end with scripted annotation', () => {
  it('marks the result incomplete when a selected match has no monthly sales', async () => {
    const rowsFile = writeRows([{ sheet: 'S1', row: 2, name: '测试商品', cost: '1' }])
    fixture.nextSearchCards.push('9001::+10%:0::1000:/sample.jpg')
    const { resultPromise, files } = start(`
  rows: "${rowsFile.replace(/\\/g, '/')}"
`)
    await waitForReadyRow(files, 'S1!2')
    const row = readAnnotate(files)!.rows.find((r) => r.key === 'S1!2')!
    expect(row.candidates[0].sales).toBeNull()
    expect(submitDecision(files, 'S1!2', 'same', [row.candidates[0].id])).toBeNull()
    expect((await resultPromise).status).toBe('succeeded')
    const item = files.readItems()[0]
    expect(item['状态']).toBe('数据不完整')
    expect(item['提示']).toContain('1 个同款缺少月销量，无法完整排序销量前三')
  }, 30_000)

  it('keeps round-1 cards regardless of sales, computes stats from the annotated cards, and writes the output row', async () => {
    const rowsFile = writeRows([{ sheet: 'S1', row: 2, name: '\u8d27\u54c1\u7532', cost: '\uffe5 19.9' }])
    // All three cards load before any scrolling, so all three are "round 1" and none is dropped for sales,
    // even the one with only 5 monthly sales: round 1 is Ozon's own closest visual match and is trusted as-is.
    fixture.nextSearchCards.push([card('9001', 50, 1000), card('9002', 5, 2000), card('9003', 30, 1200)].join(';'))
    const { resultPromise, files } = start(`
  rows: "${rowsFile.replace(/\\/g, '/')}"
  salesAbove: 10
`)
    await waitForReadyRow(files, 'S1!2')
    const state = readAnnotate(files)!
    const row = state.rows.find((r) => r.key === 'S1!2')!
    expect(row.candidates.map((c) => c.id).sort()).toEqual(['9001', '9002', '9003'])
    const err = submitDecision(files, 'S1!2', 'same', row.candidates.map((c) => c.id))
    expect(err).toBeNull()
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    const items = files.readItems()
    expect(items).toHaveLength(1)
    expect(items[0]['\u540d\u79f0']).toBe('\u8d27\u54c1\u7532')
    expect(items[0]['\u8fdb\u8d27\u4ef7']).toBe('\uffe5 19.9')
    expect(items[0]['\u72b6\u6001']).toBe('\u5df2\u6838\u7b97')
    expect(items[0]['\u540c\u6b3e\u6570']).toBe(3)
    expect(items[0]['\u6700\u4f4e\u4ef7\u20bd']).toBe(1000)
    expect(items[0]['\u6700\u4f4e\u4ef7\u00a5']).toBe(80)
    expect(items[0]['销量前三价₽']).toBe('1000 / 1200 / 2000')
    expect(items[0]['销量前三月销量']).toBe('50 / 30 / 5')
    expect(JSON.parse(String(items[0]['同款商品明细'])).map((item: { SKU: string }) => item.SKU)).toEqual(['9001', '9002', '9003'])
  }, 30_000)

  it('filters round-2+ (scrolled-in) cards by salesAbove while keeping all of round 1', async () => {
    const rowsFile = writeRows([{ sheet: 'S1', row: 2, name: '\u8d27\u54c1\u7532', cost: '\uffe5 19.9' }])
    // Round 1: one low-sales card (kept regardless). Round 2 (loaded after the fixture's simulated
    // scroll-triggered page load): one card above salesAbove and one below it.
    fixture.nextSearchCards.push(
      [card('9001', 2, 1000)].join(';') + '||' + [card('9002', 50, 1200), card('9003', 5, 1300)].join(';'),
    )
    const { resultPromise, files } = start(
      `
  rows: "${rowsFile.replace(/\\/g, '/')}"
  salesAbove: 10
`,
      undefined,
      // minCards is pinned to 2 (not 1): the scroll loop only keeps patiently re-polling for a round-2 batch
      // while collected.size is still under minCards, so minCards: 1 would let round 1's single card satisfy
      // the floor immediately and the loop would stop trying before round 2 ever has a chance to land. 2 also
      // stays low enough that the 25-card floor does not backfill 9003 back in, which is this test's actual
      // subject: whether the salesAbove filter on rounds 2+ correctly drops it.
      '{ scrollTimes: 3, scrollDelay: 50, widgetTimeout: 2000, annotateTimeout: 10000, minCards: 2 }',
    )
    await waitForReadyRow(files, 'S1!2')
    const state = readAnnotate(files)!
    const row = state.rows.find((r) => r.key === 'S1!2')!
    // 9001 survives as round 1 despite low sales; 9002 clears salesAbove in round 2; 9003 does not.
    expect(row.candidates.map((c) => c.id).sort()).toEqual(['9001', '9002'])
    const err = submitDecision(files, 'S1!2', 'same', row.candidates.map((c) => c.id))
    expect(err).toBeNull()
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
  }, 30_000)

  it('backfills rounds-2+ cards dropped by salesAbove once the floor is not otherwise met', async () => {
    const rowsFile = writeRows([{ sheet: 'S1', row: 3, name: '\u8d27\u54c1\u4e59', cost: '1' }])
    // Round 1 has just 2 cards (always kept). Round 2 adds 28 more, all below salesAbove: the sales
    // filter alone would leave only the 2 round-1 cards, so 23 of the 28 rejected round-2 cards must be
    // backfilled (in their original order) to reach the default minCards of 25.
    // Skus must stay purely numeric: the fixture's card marker is "mz-0-<sku>" and the runner (like the
    // real plugin) reads the sku back off that key's trailing digits, so a sku with a "-" in it would be
    // truncated on the way back out.
    const round1 = [card('8001', 1, 100), card('8002', 1, 110)]
    const round2 = Array.from({ length: 28 }, (_, i) => card(String(8100 + i), 1, 200 + i))
    fixture.nextSearchCards.push(round1.join(';') + '||' + round2.join(';'))
    const { resultPromise, files } = start(
      `
  rows: "${rowsFile.replace(/\\/g, '/')}"
  salesAbove: 10
`,
      undefined,
      '{ scrollTimes: 3, scrollDelay: 50, widgetTimeout: 2000, annotateTimeout: 10000 }',
    )
    await waitForReadyRow(files, 'S1!3')
    const state = readAnnotate(files)!
    const row = state.rows.find((r) => r.key === 'S1!3')!
    expect(row.candidates).toHaveLength(25)
    const ids = row.candidates.map((c) => c.id)
    expect(ids).toContain('8001')
    expect(ids).toContain('8002')
    // The first 23 round-2 cards (by original order) fill the rest of the floor; the last 5 do not.
    for (let i = 0; i < 23; i++) expect(ids).toContain(String(8100 + i))
    for (let i = 23; i < 28; i++) expect(ids).not.toContain(String(8100 + i))
    const err = submitDecision(files, 'S1!3', 'same', row.candidates.map((c) => c.id))
    expect(err).toBeNull()
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
  }, 30_000)

  it('keeps exactly the number of cards the node field asks for', async () => {
    const rowsFile = writeRows([{ sheet: 'S1', row: 4, name: '\u8d27\u54c1\u4e19', cost: '1' }])
    // Ten qualifying cards, but the node field asks for 5: the cap must trim the list to exactly 5.
    fixture.nextSearchCards.push(Array.from({ length: 10 }, (_, i) => card(String(9200 + i), 50, 100 + i)).join(';'))
    const { resultPromise, files } = start(`
  rows: "${rowsFile.replace(/\\/g, '/')}"
  salesAbove: 10
  cards: 5
`)
    await waitForReadyRow(files, 'S1!4')
    const row = readAnnotate(files)!.rows.find((r) => r.key === 'S1!4')!
    expect(row.candidates).toHaveLength(5)
    expect(submitDecision(files, 'S1!4', 'same', row.candidates.map((c) => c.id))).toBeNull()
    expect((await resultPromise).status).toBe('succeeded')
  }, 30_000)

  it('rejects a non-numeric card count before searching', async () => {
    const rowsFile = writeRows([{ sheet: 'S1', row: 5, name: '\u8d27\u54c1\u4e01', cost: '1' }])
    const { resultPromise } = start(`
  rows: "${rowsFile.replace(/\\/g, '/')}"
  cards: "abc"
`)
    await expect(resultPromise).rejects.toThrow('\u5361\u7247\u6570\u91cf')
  }, 30_000)

  it('names each row\'s thumbnails so a later row cannot overwrite an earlier one\'s image', async () => {
    const rowsFile = writeRows([
      { sheet: 'S1', row: 20, name: '\u8d27\u54c1A', cost: '1' },
      { sheet: 'S1', row: 21, name: '\u8d27\u54c1B', cost: '1' },
    ])
    fixture.nextSearchCards.push(card('9601', 50, 100, '/photo/row1-cardA.jpg'))
    fixture.nextSearchCards.push(card('9602', 50, 100, '/photo/row2-cardA.jpg'))
    const { resultPromise, files } = start(`
  rows: "${rowsFile.replace(/\\/g, '/')}"
  salesAbove: 10
  prefetch: 0
`)
    await waitForReadyRow(files, 'S1!21')
    const state = readAnnotate(files)!
    const row1 = state.rows.find((r) => r.key === 'S1!20')!
    const row2 = state.rows.find((r) => r.key === 'S1!21')!
    const thumb1 = row1.candidates[0].thumb!
    const thumb2 = row2.candidates[0].thumb!
    // Different filenames, and each still holds its own bytes rather than the other row's.
    expect(thumb1).not.toBe(thumb2)
    expect(readFileSync(files.artifactPath('downloads', thumb1), 'utf8')).toBe('photo-row1-cardA')
    expect(readFileSync(files.artifactPath('downloads', thumb2), 'utf8')).toBe('photo-row2-cardA')
    expect(submitDecision(files, 'S1!20', 'none', [])).toBeNull()
    expect(submitDecision(files, 'S1!21', 'none', [])).toBeNull()
    await resultPromise
  }, 30_000)

  it('records the Ozon search-by-image results page and outputs it as "搜索链接"', async () => {
    const rowsFile = writeRows([{ sheet: 'S1', row: 23, name: '\u8d27\u54c1\u4e01\u4e01', cost: '1' }])
    fixture.nextSearchCards.push(card('9901', 50, 100))
    const { resultPromise, files } = start(`
  rows: "${rowsFile.replace(/\\/g, '/')}"
  salesAbove: 10
`)
    await waitForReadyRow(files, 'S1!23')
    const state = readAnnotate(files)!
    const row = state.rows.find((r) => r.key === 'S1!23')!
    expect(row.searchUrl).toContain('/search-by-image?image_id=')
    expect(submitDecision(files, 'S1!23', 'same', row.candidates.map((c) => c.id))).toBeNull()
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    const items = files.readItems()
    expect(items[0]['\u641c\u7d22\u94fe\u63a5']).toBe(row.searchUrl)
  }, 30_000)

  it('deletes a row\'s thumbnails right after its decision, leaving other rows untouched', async () => {
    const rowsFile = writeRows([
      { sheet: 'S1', row: 24, name: '\u8d27\u54c1A', cost: '1' },
      { sheet: 'S1', row: 25, name: '\u8d27\u54c1B', cost: '1' },
    ])
    fixture.nextSearchCards.push(card('9910', 50, 100, '/photo/row24.jpg'))
    fixture.nextSearchCards.push(card('9911', 50, 100, '/photo/row25.jpg'))
    const { resultPromise, files } = start(`
  rows: "${rowsFile.replace(/\\/g, '/')}"
  salesAbove: 10
  prefetch: 0
`)
    await waitForReadyRow(files, 'S1!24')
    await waitForReadyRow(files, 'S1!25')
    const before = readAnnotate(files)!
    const row24Thumb = before.rows.find((r) => r.key === 'S1!24')!.candidates[0].thumb!
    const row25Thumb = before.rows.find((r) => r.key === 'S1!25')!.candidates[0].thumb!
    expect(existsSync(files.artifactPath('downloads', row24Thumb))).toBe(true)
    expect(existsSync(files.artifactPath('downloads', row25Thumb))).toBe(true)

    expect(submitDecision(files, 'S1!24', 'none', [])).toBeNull()
    // Wait for the runner's main loop (polls every second) to notice the decision and clean up.
    await new Promise((r) => setTimeout(r, 2000))
    expect(existsSync(files.artifactPath('downloads', row24Thumb))).toBe(false)
    expect(readAnnotate(files)!.rows.find((r) => r.key === 'S1!24')!.candidates[0].thumb).toBeNull()
    // Row 25 has not been decided yet, so its thumbnail must still be there.
    expect(existsSync(files.artifactPath('downloads', row25Thumb))).toBe(true)

    expect(submitDecision(files, 'S1!25', 'none', [])).toBeNull()
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
  }, 30_000)

  it('deletes every remaining thumbnail when the run ends, keeping the source image copies', async () => {
    const rowsFile = writeRows([
      { sheet: 'S1', row: 26, name: '\u8d27\u54c1C', cost: '1' },
      { sheet: 'S1', row: 27, name: '\u8d27\u54c1D', cost: '1' },
    ])
    fixture.nextSearchCards.push(card('9920', 50, 100))
    fixture.nextSearchCards.push(card('9921', 50, 100))
    const { resultPromise, files } = start(`
  rows: "${rowsFile.replace(/\\/g, '/')}"
  salesAbove: 10
  prefetch: 0
`)
    await waitForReadyRow(files, 'S1!26')
    await waitForReadyRow(files, 'S1!27')
    // Decide only the first row, then finish early: the second row's thumbnail must be cleaned up too.
    expect(submitDecision(files, 'S1!26', 'none', [])).toBeNull()
    requestFinish(files)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    const downloads = readdirSync(join(files.dir, 'downloads'))
    expect(downloads.some((n) => n.startsWith('card-'))).toBe(false)
    expect(downloads.some((n) => n.startsWith('src-'))).toBe(true)
    const state = readAnnotate(files)!
    for (const row of state.rows) {
      for (const c of row.candidates) expect(c.thumb).toBeNull()
    }
  }, 30_000)

  it('prefetch: 0 keeps searching every row back to back without waiting on annotation', async () => {
    const rowsFile = writeRows([
      { sheet: 'S1', row: 30, name: '\u8d27\u54c1A', cost: '1' },
      { sheet: 'S1', row: 31, name: '\u8d27\u54c1B', cost: '1' },
      { sheet: 'S1', row: 32, name: '\u8d27\u54c1C', cost: '1' },
    ])
    fixture.nextSearchCards.push(card('9701', 50, 100))
    fixture.nextSearchCards.push(card('9702', 50, 100))
    fixture.nextSearchCards.push(card('9703', 50, 100))
    const { resultPromise, files } = start(`
  rows: "${rowsFile.replace(/\\/g, '/')}"
  salesAbove: 10
  prefetch: 0
`)
    // All three rows should reach "ready" with no decision submitted on any of them.
    await waitForReadyRow(files, 'S1!30')
    await waitForReadyRow(files, 'S1!31')
    await waitForReadyRow(files, 'S1!32')
    requestFinish(files)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
  }, 30_000)

  it('resets the idle timeout on every new decision or newly searched row', async () => {
    const rowsFile = writeRows([
      { sheet: 'S1', row: 40, name: '\u8d27\u54c1A', cost: '1' },
      { sheet: 'S1', row: 41, name: '\u8d27\u54c1B', cost: '1' },
      { sheet: 'S1', row: 42, name: '\u8d27\u54c1C', cost: '1' },
    ])
    fixture.nextSearchCards.push(card('9801', 50, 100))
    fixture.nextSearchCards.push(card('9802', 50, 100))
    fixture.nextSearchCards.push(card('9803', 50, 100))
    const { resultPromise, files } = start(`
  rows: "${rowsFile.replace(/\\/g, '/')}"
  salesAbove: 10
  prefetch: 1
`)
    for (const key of ['S1!40', 'S1!41', 'S1!42']) {
      await waitForReadyRow(files, key)
      // Each gap stays well under the task's 10s idle timeout, even though the whole run takes longer than that.
      await new Promise((r) => setTimeout(r, 4000))
      expect(submitDecision(files, key, 'none', [])).toBeNull()
    }
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    const items = files.readItems()
    const byKey = new Map(items.map((it) => [it._key as string, it]))
    for (const key of ['S1!40', 'S1!41', 'S1!42']) {
      expect(byKey.get(key)!['\u72b6\u6001']).toBe('\u65e0\u540c\u6b3e')
    }
  }, 30_000)

  it('keeps a row with no candidates ready for an explicit human decision', async () => {
    const rowsFile = writeRows([{ sheet: 'S1', row: 3, name: '\u8d27\u54c1\u4e59', cost: '10' }])
    // Round 1 keeps cards regardless of sales, so an actual "no candidates" row needs the results page
    // to come back with nothing at all, not merely a low-sales card (that case is now a real candidate).
    fixture.nextSearchCards.push('')
    const { resultPromise, files } = start(`
  rows: "${rowsFile.replace(/\\/g, '/')}"
  salesAbove: 10
`)
    await waitForReadyRow(files, 'S1!3')
    const state = readAnnotate(files)!
    expect(state.rows[0].candidates).toEqual([])
    expect(files.readItems()).toHaveLength(0)
    expect(submitDecision(files, 'S1!3', 'none', [])).toBeNull()
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    const items = files.readItems()
    expect(items).toHaveLength(1)
    expect(items[0]['\u72b6\u6001']).toBe('\u65e0\u540c\u6b3e')
  }, 30_000)

  it('honors a "skip" verdict and a "none" verdict', async () => {
    const rowsFile = writeRows([
      { sheet: 'S1', row: 4, name: '\u8d27\u54c1\u4e19', cost: '20' },
      { sheet: 'S1', row: 5, name: '\u8d27\u54c1\u4e01', cost: '30' },
    ])
    fixture.nextSearchCards.push(card('9201', 50, 100))
    fixture.nextSearchCards.push(card('9301', 50, 200))
    const { resultPromise, files } = start(`
  rows: "${rowsFile.replace(/\\/g, '/')}"
  salesAbove: 10
  prefetch: 2
`)
    await waitForReadyRow(files, 'S1!4')
    await waitForReadyRow(files, 'S1!5')
    expect(submitDecision(files, 'S1!4', 'skip', [])).toBeNull()
    expect(submitDecision(files, 'S1!5', 'none', [])).toBeNull()
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    const items = files.readItems()
    const byKey = new Map(items.map((it) => [it._key as string, it]))
    expect(byKey.get('S1!4')!['\u72b6\u6001']).toBe('\u5df2\u8df3\u8fc7')
    expect(byKey.get('S1!5')!['\u72b6\u6001']).toBe('\u65e0\u540c\u6b3e')
  }, 30_000)

  it('stops early on "finish and export", keeping only the rows already processed', async () => {
    const rowsFile = writeRows([
      { sheet: 'S1', row: 6, name: '\u8d27\u54c1\u620a', cost: '40' },
      { sheet: 'S1', row: 7, name: '\u8d27\u54c1\u5df1', cost: '50' },
      { sheet: 'S1', row: 8, name: '\u8d27\u54c1\u5e9a', cost: '60' },
    ])
    fixture.nextSearchCards.push(card('9401', 50, 100))
    fixture.nextSearchCards.push(card('9402', 50, 100))
    fixture.nextSearchCards.push(card('9403', 50, 100))
    const { resultPromise, files } = start(`
  rows: "${rowsFile.replace(/\\/g, '/')}"
  salesAbove: 10
  prefetch: 1
`)
    await waitForReadyRow(files, 'S1!6')
    expect(submitDecision(files, 'S1!6', 'none', [])).toBeNull()
    requestFinish(files)
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    expect(files.readItems().length).toBeGreaterThanOrEqual(1)
    expect(files.readItems().length).toBeLessThan(3)
  }, 30_000)

  it('keeps going after one row fails, by moving past an undownloadable image', async () => {
    // A row whose image file has valid magic bytes but isn't actually a decodable picture: createImageBitmap()
    // throws inside the page, so uploadImage() never runs and the row is recorded as a single failure.
    const dir = join(paths.runs, `clean-${++n}`)
    mkdirSync(join(dir, 'downloads'), { recursive: true })
    const badImage = join(dir, 'downloads', 'img-0001.png')
    writeFileSync(badImage, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))
    const goodImage = join(dir, 'downloads', 'img-0002.png')
    writeFileSync(goodImage, TINY_PNG)
    const rowsFile = join(dir, 'items.jsonl')
    writeFileSync(
      rowsFile,
      [
        JSON.stringify({ sheet: 'S1', row: 9, name: '\u574f\u56fe', cost: '1', image: badImage, rotation: 0 }),
        JSON.stringify({ sheet: 'S1', row: 10, name: '\u597d\u56fe', cost: '2', image: goodImage, rotation: 0 }),
      ].join('\n') + '\n',
    )
    fixture.nextSearchCards.push(card('9501', 50, 100))
    const { resultPromise, files } = start(`
  rows: "${rowsFile.replace(/\\/g, '/')}"
  salesAbove: 10
`)
    await waitForReadyRow(files, 'S1!10')
    expect(submitDecision(files, 'S1!10', 'none', [])).toBeNull()
    const result = await resultPromise
    expect(result.status).toBe('succeeded')
    const items = files.readItems()
    const byKey = new Map(items.map((it) => [it._key as string, it]))
    expect(byKey.get('S1!9')!['\u72b6\u6001']).toBe('\u641c\u7d22\u5931\u8d25')
    expect(byKey.get('S1!10')!['\u72b6\u6001']).toBe('\u65e0\u540c\u6b3e')
  }, 30_000)

  it('cleans up thumbnails on cancel too, keeping the source image copies', async () => {
    const rowsFile = writeRows([
      { sheet: 'S1', row: 28, name: '\u8d27\u54c1E', cost: '1' },
      { sheet: 'S1', row: 29, name: '\u8d27\u54c1F', cost: '1' },
    ])
    fixture.nextSearchCards.push(card('9930', 50, 100))
    fixture.nextSearchCards.push(card('9931', 50, 100))
    const profile = `pm${++n}`
    const task = priceMatchTask(
      `
  rows: "${rowsFile.replace(/\\/g, '/')}"
  salesAbove: 10
  prefetch: 0
`,
      profile,
    )
    const files = new RunFiles(join(root, 'runs', profile))
    const controller = new AbortController()
    const resultPromise = runPriceMatchTask(task, { files, paths, signal: controller.signal })
    await waitForReadyRow(files, 'S1!28')
    controller.abort()
    const result = await resultPromise
    expect(result.status).toBe('cancelled')
    const downloads = readdirSync(join(files.dir, 'downloads'))
    expect(downloads.some((n) => n.startsWith('card-'))).toBe(false)
    expect(downloads.some((n) => n.startsWith('src-'))).toBe(true)
  }, 30_000)

  it('fails the whole run after 3 consecutive row failures', async () => {
    const dir = join(paths.runs, `clean-${++n}`)
    mkdirSync(join(dir, 'downloads'), { recursive: true })
    const lines: string[] = []
    for (let i = 1; i <= 3; i++) {
      const image = join(dir, 'downloads', `img-${i}.png`)
      writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]))
      lines.push(JSON.stringify({ sheet: 'S1', row: i, name: `bad-${i}`, cost: '1', image, rotation: 0 }))
    }
    const rowsFile = join(dir, 'items.jsonl')
    writeFileSync(rowsFile, lines.join('\n') + '\n')
    const { resultPromise } = start(`
  rows: "${rowsFile.replace(/\\/g, '/')}"
  salesAbove: 10
`)
    const result = await resultPromise
    expect(result.status).toBe('failed')
    expect(result.error).toContain('\u8fde\u7eed')
  }, 30_000)
})

describe('priceMatch: safety', () => {
  it('rejects a rows file outside paths.runs', async () => {
    const outside = join(root, 'outside.jsonl')
    writeFileSync(outside, JSON.stringify({ sheet: 'S1', row: 1, name: 'x', cost: '1', image: outside, rotation: 0 }) + '\n')
    const { resultPromise } = start(`
  rows: "${outside.replace(/\\/g, '/')}"
`)
    const result = await resultPromise
    expect(result.status).toBe('failed')
    expect(result.error).toContain('runs')
  }, 15_000)

  it('rejects a row whose image path points outside paths.runs', async () => {
    const dir = join(paths.runs, `clean-${++n}`)
    mkdirSync(dir, { recursive: true })
    const outsideImage = join(root, 'outside.png')
    writeFileSync(outsideImage, TINY_PNG)
    const rowsFile = join(dir, 'items.jsonl')
    writeFileSync(rowsFile, JSON.stringify({ sheet: 'S1', row: 1, name: 'x', cost: '1', image: outsideImage, rotation: 0 }) + '\n')
    const { resultPromise } = start(`
  rows: "${rowsFile.replace(/\\/g, '/')}"
`)
    const result = await resultPromise
    expect(result.status).toBe('failed')
    expect(result.error).toContain('\u8d8a\u754c')
  }, 15_000)
})

describe('discardThumbnails', () => {
  it('deletes only card-* files and nulls their thumb field, leaving src-* and other fields untouched', () => {
    const dir = join(paths.runs, `discard-${++n}`)
    mkdirSync(join(dir, 'downloads'), { recursive: true })
    writeFileSync(join(dir, 'downloads', 'card-1-1.jpg'), 'a')
    writeFileSync(join(dir, 'downloads', 'card-2-1.png'), 'b')
    writeFileSync(join(dir, 'downloads', 'src-1.png'), 'c')
    const state = {
      runId: 'discard-test',
      stage: 'finished' as const,
      params: { salesAbove: 0, rubToCny: 0.08, outlierFactor: 3, warnRatio: 10 },
      rows: [
        {
          key: 'S1!1',
          sheet: 'S1',
          row: 1,
          name: '\u8d27\u54c1',
          cost: '1',
          image: 'src-1.png',
          rotation: 0,
          status: 'done' as const,
          candidates: [
            { id: 'a', title: null, url: null, price: 1, sales: 1, thumb: 'card-1-1.jpg', imageUrl: null },
            { id: 'b', title: null, url: null, price: 2, sales: 2, thumb: 'card-2-1.png', imageUrl: null },
          ],
          error: null,
          searchUrl: null,
        },
      ],
      updatedAt: new Date().toISOString(),
    }
    const files = new RunFiles(dir)
    writeFileSync(join(dir, 'annotate.json'), JSON.stringify(state))
    discardThumbnails(files)
    const remaining = readdirSync(join(dir, 'downloads'))
    expect(remaining.sort()).toEqual(['src-1.png'])
    const after = readAnnotate(files)!
    expect(after.rows[0].candidates.every((c) => c.thumb === null)).toBe(true)
    expect(after.rows[0].name).toBe('\u8d27\u54c1')
    // Idempotent: calling it again does not throw and leaves the same result.
    expect(() => discardThumbnails(files)).not.toThrow()
    expect(readdirSync(join(dir, 'downloads')).sort()).toEqual(['src-1.png'])
  })
})
