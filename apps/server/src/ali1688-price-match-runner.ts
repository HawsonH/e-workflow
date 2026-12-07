import { basename, extname, isAbsolute, join } from 'node:path'
import { existsSync, writeFileSync } from 'node:fs'
import type { BrowserContext, Page } from 'playwright'
import { waitOut1688Verify } from './ali1688-common'
import { launchPersistentBrowserContext, recordingDir } from './browser'
import { prepareTask } from './inputs'
import { loadImage } from './ozon-image-runner'
import { discardThumbnails, dropRowThumbs, loadRows, readDecisions, rotateImage, writeAnnotate, type AnnotateCandidate, type AnnotateRow, type AnnotateState, type Decision, type PriceMatchRunOptions } from './price-match-runner'
import { fromRoot, SAFE_NAME } from './paths'
import type { RunResult } from './runner'
import type { Task } from './schema'
import { abortableSleep, errMsg } from './util'

export function aliCostOutput(row: AnnotateRow, decision?: Decision): Record<string, unknown> {
  const chosen = row.candidates.filter((c) => decision?.cardIds.includes(c.id) && decision.quotes?.[c.id])
  const details = chosen.map((c) => {
    const q = decision!.quotes![c.id]
    return { id: c.id, title: c.title, url: c.url, price: Number(q.price), shipping: Number(q.shipping), cost: Number(q.price) + Number(q.shipping) }
  })
  const costs = details.map((d) => d.cost).sort((a, b) => b - a)
  const rounded = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
  const avg = costs.length ? rounded(costs.reduce((a, b) => a + b, 0) / costs.length) : ''
  const status = row.status === 'failed' ? '搜索失败' : row.status === 'no-candidates' || decision?.verdict === 'none' ? '无同款' : decision?.verdict === 'same' ? '已核算' : '已跳过'
  const warning = costs.length > 1 && costs[0] / costs[costs.length - 1] >= 10 ? '同款成本相差至少一个数量级' : ''
  return { 名称: row.name, 进货价: row.cost, 分表: row.sheet, 行号: row.row, 同款数: costs.length, 成本价: avg, '最低价¥': costs.length ? rounded(costs[costs.length - 1]) : '', '最高前三价¥': costs.slice(0, 3).map(rounded).join(' / '), '平均价¥': avg, 同款商品明细: JSON.stringify(details), 同款链接: chosen.map((c) => c.url).filter(Boolean).join(' / '), 搜索链接: row.searchUrl ?? '', 状态: status, 提示: row.error ?? warning, _key: row.key }
}

async function scan(page: Page): Promise<AnnotateCandidate[]> {
  return page.evaluate(() => {
    const result: AnnotateCandidate[] = []
    const seen = new Set<string>()
    for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="/offer/"]'))) {
      const match = /\/offer\/(\d+)\.html/i.exec(a.href)
      if (!match || seen.has(match[1])) continue
      seen.add(match[1])
      const card = a.closest('[class*="offer" i], [class*="card" i], [class*="item" i]') ?? a
      const img = card.querySelector<HTMLImageElement>('img')
      const text = (card.textContent ?? '').trim()
      const p = /[¥￥]\s*([\d,.]+)/.exec(text)
      const sold = /(?:月销|成交)\s*([\d,.]+)/.exec(text)
      result.push({ id: match[1], url: a.href.split('?')[0], title: a.title || img?.alt || text.slice(0, 150) || match[1], price: p ? Number(p[1].replace(/,/g, '')) : null, sales: sold ? Number(sold[1].replace(/,/g, '')) : null, thumb: null, imageUrl: img?.currentSrc || img?.src || null })
    }
    return result
  })
}

export async function runAli1688PriceMatchTask(task: Task, opts: PriceMatchRunOptions): Promise<RunResult> {
  const { files, paths, signal } = opts
  files.init()
  const spec = prepareTask(task, opts.inputs).task.ali1688PriceMatch!
  const log = (level: 'info' | 'warn' | 'error', message: string) => opts.onEvent?.({ type: 'log', level, message })
  let context: BrowserContext | undefined
  let state: AnnotateState | undefined
  let errors = 0, items = 0, searched = 0, cancelled = false, failure: string | undefined
  try {
    const cards = Number(spec.cards)
    if (!Number.isInteger(cards) || cards < 1 || cards > 500) throw new Error('候选卡片数量必须为 1 到 500')
    const rowsFile = isAbsolute(spec.rows) ? spec.rows : SAFE_NAME.test(spec.rows) ? join(paths.runs, spec.rows, 'items.jsonl') : ''
    const emptyRun = !isAbsolute(spec.rows) && SAFE_NAME.test(spec.rows) && existsSync(join(paths.runs, spec.rows)) && !existsSync(rowsFile)
    let rows = emptyRun ? [] : loadRows(rowsFile, paths)
    if (spec.maxRows) rows = rows.slice(0, spec.maxRows)
    const existingKeys = new Set(files.readItems().map((r) => r._key))
    items = existingKeys.size
    rows = rows.filter((r) => !existingKeys.has(r.sheet + '!' + r.row))
    if (!rows.length) { files.finalizeCsv(); return { status: 'succeeded', items, pages: 0, errors: 0 } }
    state = { platform: '1688', runId: basename(files.dir), stage: 'running', params: { salesAbove: 0, rubToCny: 1, outlierFactor: 3, warnRatio: 10 }, rows: [], totalRows: rows.length, updatedAt: new Date().toISOString() }
    writeAnnotate(files, state)
    context = await launchPersistentBrowserContext({ userDataDir: join(paths.extProfiles, spec.profile), extensionDir: spec.extension ? fromRoot(paths, spec.extension) : undefined, recordVideoDir: recordingDir(files.dir), proxy: spec.proxy, headless: spec.headless })
    const page = context.pages()[0] ?? await context.newPage()
    opts.onPage?.(page)
    const onAbort = () => void context?.close().catch(() => undefined)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      let next = 0, failures = 0, deadline = Date.now() + spec.limits.annotateTimeout, lastDraft = ''
      for (;;) {
        if (signal.aborted) throw new Error('__cancelled__')
        const decisions = readDecisions(files)
        const draft = JSON.stringify(decisions.drafts ?? {})
        if (draft !== lastDraft) { lastDraft = draft; deadline = Date.now() + spec.limits.annotateTimeout }
        for (const row of state.rows) {
          const d = decisions.decisions[row.key]
          if (row.status !== 'ready' || !d) continue
          row.status = d.verdict === 'same' ? 'done' : d.verdict === 'none' ? 'no-candidates' : 'skipped'
          files.appendItem(aliCostOutput(row, d)); items++; dropRowThumbs(files, row)
          deadline = Date.now() + spec.limits.annotateTimeout
          writeAnnotate(files, state)
          opts.onEvent?.({ type: 'progress', items, pages: searched, errors })
        }
        if (decisions.finish || (next >= rows.length && !state.rows.some((r) => r.status === 'ready'))) break
        if (Date.now() > deadline) { log('warn', '人工录价等待超时，导出已处理的行'); break }
        if (next < rows.length && (!spec.prefetch || state.rows.filter((r) => r.status === 'ready').length < spec.prefetch)) {
          const source = rows[next++]
          const key = source.sheet + '!' + source.row
          const destName = 'src-' + next + (extname(source.image) || '.jpg')
          const row: AnnotateRow = { key, sheet: source.sheet, row: source.row, name: source.name, cost: source.cost, image: destName, rotation: source.rotation, status: 'searching', candidates: [], error: null, searchUrl: null }
          state.rows.push(row)
          try {
            const img = await loadImage(source.image, spec.timeoutMs)
            writeFileSync(files.artifactPath('downloads', destName), img.bytes)
            await page.goto(spec.baseUrl, { waitUntil: 'domcontentloaded', timeout: spec.timeoutMs })
            await waitOut1688Verify(page, log, spec.limits.antibotTimeout, signal)
            let bytes = img.bytes, mime = img.mime
            if (source.rotation) { const rotated = await rotateImage(page, bytes.toString('base64'), mime, source.rotation); bytes = Buffer.from(rotated.base64, 'base64'); mime = rotated.mime }
            const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: spec.timeoutMs }), page.locator('[class*="search-by-pic" i], [class*="img-search" i], input[type="file"]').first().click().catch(() => undefined)])
            await chooser.setFiles({ name: 'image.' + (mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg'), mimeType: mime, buffer: bytes })
            await page.waitForURL(/\/(youyuan|image_search)/i, { timeout: spec.timeoutMs })
            await waitOut1688Verify(page, log, spec.limits.antibotTimeout, signal)
            row.searchUrl = page.url()
            const found = new Map<string, AnnotateCandidate>()
            for (let i = 0; i <= spec.limits.scrollTimes; i++) {
              for (const c of await scan(page)) if (!found.has(c.id)) found.set(c.id, c)
              if (found.size >= cards || i === spec.limits.scrollTimes) break
              await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
              await abortableSleep(spec.limits.scrollDelay, signal)
            }
            row.candidates = [...found.values()].slice(0, cards)
            if (row.candidates.length < cards) log('warn', key + ' 仅找到 ' + row.candidates.length + ' 个候选')
            for (let i = 0; i < row.candidates.length; i++) {
              const c = row.candidates[i]
              if (!c.imageUrl) continue
              try {
                const res = await context.request.get(c.imageUrl, { timeout: 5000 })
                const contentType = (res.headers()['content-type'] ?? '').split(';')[0].toLowerCase()
                const extension = ({ 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' } as Record<string, string>)[contentType]
                if (res.ok() && extension) {
                  const name = 'card-' + next + '-' + i + extension
                  writeFileSync(files.artifactPath('downloads', name), await res.body()); c.thumb = name
                }
              } catch { /* remote image remains available */ }
            }
            row.status = row.candidates.length ? 'ready' : 'no-candidates'
            if (row.status === 'no-candidates') { files.appendItem(aliCostOutput(row)); items++ }
            failures = 0
          } catch (e) {
            if (signal.aborted) throw e
            row.status = 'failed'; row.error = errMsg(e).split('\n')[0]; errors++; failures++
            files.appendItem(aliCostOutput(row)); items++
            log('warn', key + ': ' + row.error)
          }
          searched++; deadline = Date.now() + spec.limits.annotateTimeout
          state.updatedAt = new Date().toISOString(); writeAnnotate(files, state)
          opts.onEvent?.({ type: 'progress', items, pages: searched, errors })
          if (failures >= 3) throw new Error('连续三行搜索失败')
          continue
        }
        await abortableSleep(1000, signal)
      }
    } finally { signal.removeEventListener('abort', onAbort) }
  } catch (e) {
    if (signal.aborted || errMsg(e) === '__cancelled__') cancelled = true
    else { failure = errMsg(e).split('\n')[0]; log('error', failure); errors++ }
  } finally {
    if (state) {
      const decisions = readDecisions(files)
      for (const row of state.rows) {
        const d = decisions.decisions[row.key]
        if (row.status === 'ready' && d) {
          row.status = d.verdict === 'same' ? 'done' : d.verdict === 'none' ? 'no-candidates' : 'skipped'
          files.appendItem(aliCostOutput(row, d)); items++
        }
        dropRowThumbs(files, row)
      }
      state.stage = 'finished'; writeAnnotate(files, state); discardThumbnails(files)
    }
    opts.onPage?.(null)
    await context?.close().catch(() => undefined)
    files.finalizeCsv()
  }
  return { status: cancelled ? 'cancelled' : failure ? 'failed' : 'succeeded', items, pages: searched, errors, ...(failure ? { error: failure } : {}) }
}
