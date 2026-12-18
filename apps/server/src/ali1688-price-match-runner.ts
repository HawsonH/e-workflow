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

export async function scan1688Cards(page: Page): Promise<AnnotateCandidate[]> {
  return page.evaluate(() => {
    const result: AnnotateCandidate[] = []
    const seen = new Set<string>()
    const cards = document.querySelectorAll<HTMLElement>('#offer-list-content [data-renderkey], #offer-list-content [data-tracker="offer"]')
    for (const card of Array.from(cards)) {
      const link = card.querySelector<HTMLAnchorElement>('a[href*="/offer/"]')
      const href = link?.href ?? ''
      const id = /\/offer\/(\d+)\.html/i.exec(href)?.[1]
        ?? /_(\d+)$/.exec(card.dataset.renderkey ?? '')?.[1]
        ?? /(?:^|\^)object_id@(\d+)(?:\^|$)/.exec(card.getAttribute('data-aplus-report') ?? '')?.[1]
      if (!id || seen.has(id)) continue
      seen.add(id)
      const img = card.querySelector<HTMLImageElement>('img')
      const text = (card.innerText ?? card.textContent ?? '').trim()
      const sold = /(?:月销|成交)\s*([\d,.]+)/.exec(text)
      result.push({ id, url: `https://detail.1688.com/offer/${id}.html`, title: link?.title || img?.alt || text.split('\n')[0]?.slice(0, 150) || id, price: null, sales: sold ? Number(sold[1].replace(/,/g, '')) : null, thumb: null, imageUrl: img?.currentSrc || img?.src || null })
    }
    const links = document.querySelectorAll<HTMLAnchorElement>(cards.length ? '#offer-list-content a[href*="/offer/"]' : 'a[href*="/offer/"]')
    for (const a of Array.from(links)) {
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

export async function upload1688WebImage(page: Page, image: { name: string; mimeType: string; buffer: Buffer }, timeout: number, log: (message: string) => void = () => undefined): Promise<void> {
  const direct = page.locator('input[type="file"][aria-label*="以图搜款"], [class*="imageSearch" i] input[type="file"], [class*="search-by-pic" i] input[type="file"], [class*="img-search" i] input[type="file"]').first()
  const entry = page.getByText('以图搜款', { exact: true }).first()
  const fallback = page.locator('[class*="search-by-pic" i], [class*="img-search" i]').first()
  const until = Date.now() + timeout
  while (Date.now() < until && !(await direct.count()) && !(await entry.isVisible().catch(() => false)) && !(await fallback.isVisible().catch(() => false))) {
    await page.waitForTimeout(200)
  }
  // The homepage renders its label before mounting the transparent file input over it.
  if (!(await direct.count()) && await entry.isVisible().catch(() => false)) {
    await direct.waitFor({ state: 'attached', timeout: Math.min(timeout, 10000) }).catch(() => undefined)
  }
  if (await direct.count()) {
    log('发现网页识图上传控件，正在上传图片')
    await direct.setInputFiles(image, { timeout })
    return
  }
  if (await entry.isVisible().catch(() => false)) {
    log('发现以图搜款入口，正在展开上传区域')
    await page.mouse.move(0, 0)
    await entry.hover({ timeout: Math.min(timeout, 5000) }).catch(() => log('悬停未完成，尝试直接点击上传入口'))
    const local = page.getByText(/点击从本地上传图片/).first()
    await local.waitFor({ state: 'visible', timeout: Math.min(timeout, 1500) }).catch(() => undefined)
    if (await direct.count()) {
      log('展开后发现网页识图上传控件，正在上传图片')
      await direct.setInputFiles(image, { timeout })
      return
    }
    const trigger = await local.isVisible().catch(() => false) ? local : entry
    const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: Math.min(timeout, 5000) }), trigger.click({ timeout: Math.min(timeout, 5000) })])
    await chooser.setFiles(image)
    return
  }
  const trigger = fallback
  log('未找到文字入口，尝试图片搜索备用控件')
  const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: Math.min(timeout, 5000) }), trigger.click({ timeout: Math.min(timeout, 5000) })])
  await chooser.setFiles(image)
}

export async function upload1688AssistantImage(page: Page, image: { name: string; mimeType: string; buffer: Buffer }, timeout: number): Promise<void> {
  const input = page.locator('#market-mate-for-1688 input[type="file"][accept*="image"]').first()
  await input.waitFor({ state: 'attached', timeout })
  await input.setInputFiles(image, { timeout })
}

/** Close only the result tab created for this search; never close the original or a pre-existing tab. */
export async function close1688ResultTab(result: Page, upload: Page, previous: Set<Page>): Promise<Page> {
  if (result !== upload && !previous.has(result) && !upload.isClosed()) {
    await result.close().catch(() => undefined)
    return upload
  }
  return result
}

export async function runAli1688PriceMatchTask(task: Task, opts: PriceMatchRunOptions): Promise<RunResult> {
  const { files, paths, signal } = opts
  files.init()
  const spec = prepareTask(task, opts.inputs).task.ali1688PriceMatch!
  const mode = spec.mode === '采购助手' ? 'assistant' : spec.mode === '网页' ? 'web' : spec.mode
  const log = (level: 'info' | 'warn' | 'error', message: string) => opts.onEvent?.({ type: 'log', level, message })
  let context: BrowserContext | undefined
  let state: AnnotateState | undefined
  let errors = 0, items = 0, searched = 0, cancelled = false, failure: string | undefined
  try {
    if (mode !== 'web' && mode !== 'assistant') throw new Error('1688 搜索方式无效')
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
    const extensionDir = mode === 'assistant' ? fromRoot(paths, spec.extension ?? 'extensions/1688-official-assistant') : spec.extension ? fromRoot(paths, spec.extension) : undefined
    if (mode === 'assistant' && (!extensionDir || !existsSync(join(extensionDir, 'manifest.json')))) throw new Error('未找到 1688 官方采购助手，请将插件安装到 extensions/1688-official-assistant')
    context = await launchPersistentBrowserContext({ userDataDir: join(paths.extProfiles, spec.profile), extensionDir, recordVideoDir: recordingDir(files.dir), proxy: spec.proxy, headless: spec.headless })
    if (mode === 'assistant' && context.serviceWorkers().length === 0) {
      try { await context.waitForEvent('serviceworker', { timeout: Math.min(spec.timeoutMs, 15000) }) }
      catch { throw new Error('1688 官方采购助手未启动，请检查扩展是否兼容当前浏览器') }
    }
    let page = context.pages()[0] ?? await context.newPage()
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
        if (Date.now() > deadline) throw new Error('人工录价等待超时，未完成的行无法核算')
        if (next < rows.length && (!spec.prefetch || state.rows.filter((r) => r.status === 'ready').length < spec.prefetch)) {
          const source = rows[next++]
          const key = source.sheet + '!' + source.row
          const destName = 'src-' + next + (extname(source.image) || '.jpg')
          const row: AnnotateRow = { key, sheet: source.sheet, row: source.row, name: source.name, cost: source.cost, image: destName, rotation: source.rotation, status: 'searching', candidates: [], error: null, searchUrl: null }
          state.rows.push(row)
          state.updatedAt = new Date().toISOString(); writeAnnotate(files, state)
          try {
            const img = await loadImage(source.image, spec.timeoutMs)
            writeFileSync(files.artifactPath('downloads', destName), img.bytes)
            try {
              await page.goto(spec.baseUrl, { waitUntil: 'domcontentloaded', timeout: spec.timeoutMs })
              await waitOut1688Verify(page, (level, message) => {
                log(level, `${key} ${message}`)
                row.error = level === 'warn' ? '等待人工处理：请在实时画面完成 1688 登录或安全验证' : null
                if (state) { state.updatedAt = new Date().toISOString(); writeAnnotate(files, state) }
              }, spec.limits.antibotTimeout, signal)
            } catch (e) {
              if (signal.aborted || page.isClosed()) throw e
              log('warn', `${key} 打开 1688 页面未完成，请在实时画面检查：${errMsg(e).split('\n')[0]}`)
            }
            const previousPages = new Set(context.pages().filter((p) => p !== page))
            const uploadPage = page
            const uploadUrl = page.url()
            let bytes = img.bytes, mime = img.mime
            if (source.rotation) { const rotated = await rotateImage(page, bytes.toString('base64'), mime, source.rotation); bytes = Buffer.from(rotated.base64, 'base64'); mime = rotated.mime }
            if (mode === 'assistant') {
              const assistantInput = page.locator('#market-mate-for-1688 input[type="file"][accept*="image"]').first()
              try { await assistantInput.waitFor({ state: 'attached', timeout: spec.timeoutMs }) }
              catch { throw new Error('1688 官方采购助手未加载或上传控件不可用，请检查插件及登录状态') }
            }
            try {
              const upload = { name: 'image.' + (mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg'), mimeType: mime, buffer: bytes }
              if (mode === 'assistant') await upload1688AssistantImage(page, upload, spec.timeoutMs)
              else await upload1688WebImage(page, upload, spec.timeoutMs, (message) => log('info', key + ' ' + message))
              log('info', key + (mode === 'assistant' ? ' 已通过采购助手上传图片' : ' 已通过网页上传图片'))
            } catch (e) {
              if (signal.aborted) throw e
              await page.screenshot({ path: files.artifactPath('screenshots', 'upload-error-' + next + '.png') }).catch(() => undefined)
              try { writeFileSync(files.artifactPath('html', 'upload-error-' + next + '.html'), await page.content()) } catch { /* page may have closed */ }
              row.error = mode === 'assistant' ? '等待人工处理：采购助手上传未完成，请在实时画面检查登录或重试' : '等待人工处理：请在实时画面点击以图搜款并上传图片'
              state.updatedAt = new Date().toISOString(); writeAnnotate(files, state)
              log('warn', `${key} 自动上传图片未完成：${errMsg(e).split('\n')[0]}`)
            }
            // A search may open a new tab or retain a different URL. Recognize actual offer cards
            // in any tab, and let the user complete login, verification or search in the live view.
            let resultPage: Page | undefined
            const autoUntil = Date.now() + spec.timeoutMs
            const manualUntil = autoUntil + spec.limits.antibotTimeout
            let notified = false
            let submitted = false
            let challengePage: Page | undefined
            while (!resultPage) {
              if (signal.aborted) throw new Error('__cancelled__')
              if (readDecisions(files).finish) throw new Error('人工结束运行，当前图片搜索未完成')
              const pages = context.pages().filter((p) => !p.isClosed() && (p === uploadPage || !previousPages.has(p)))
              if (!pages.length) throw new Error('1688 浏览器已关闭，无法继续搜索')
              const challenge = pages.find((p) => /login\.(?:1688|taobao)\.com|punish|_____tmd_____|slider/i.test(p.url()))
              if (challenge && challenge !== challengePage) {
                challengePage = challenge
                page = challenge
                opts.onPage?.(page)
                row.error = '等待人工处理：请在实时画面完成 1688 登录或安全验证'
                state.updatedAt = new Date().toISOString(); writeAnnotate(files, state)
                log('warn', key + ' ' + row.error)
              }
              if (mode === 'web' && !submitted && !uploadPage.isClosed()) {
                const oldButton = uploadPage.getByText('搜索图片', { exact: true }).first()
                const panelButton = uploadPage.locator('div').filter({ has: uploadPage.getByText(/已上传\s*\d+\s*张图/) }).getByRole('button', { name: '搜索', exact: true }).last()
                const button = await oldButton.isVisible().catch(() => false) ? oldButton : panelButton
                if (await button.isVisible().catch(() => false)) {
                  try {
                    try { await button.click({ timeout: 3000 }) }
                    catch (e) {
                      if (!(await uploadPage.locator('.beacon-tour-mask__catcher:visible').count())) throw e
                      log('warn', key + ' 新手引导遮挡搜索按钮，尝试点击图片面板按钮')
                      await button.click({ timeout: 3000, force: true })
                    }
                    submitted = true; log('info', `${key} 已点击搜索图片`)
                  }
                  catch { /* keep waiting for a usable button or manual intervention */ }
                }
              }
              for (const candidatePage of pages.slice().reverse()) {
                const resultUrl = candidatePage.url()
                if (candidatePage === uploadPage && resultUrl === uploadUrl) continue
                let is1688 = false
                try { is1688 = /(^|\.)1688\.com$/i.test(new URL(resultUrl).hostname) } catch { continue }
                if (is1688 && !/image.?search|youyuan|similar_search/i.test(resultUrl)) continue
                const selector = is1688 ? '#offer-list-content [data-renderkey], #offer-list-content [data-tracker="offer"]' : '#offer-list-content [data-renderkey], #offer-list-content [data-tracker="offer"], a[href*="/offer/"]'
                if (await candidatePage.locator(selector).first().count().catch(() => 0)) { resultPage = candidatePage; break }
              }
              if (resultPage) break
              const latest = pages[pages.length - 1]
              if (latest !== page) { page = latest; opts.onPage?.(page) }
              if (!notified && Date.now() >= autoUntil) {
                notified = true
                row.error = '等待人工处理：请在实时画面或浏览器中完成登录、验证或图片搜索，打开含商品的结果页'
                state.updatedAt = new Date().toISOString(); writeAnnotate(files, state)
                log('warn', `${key} ${row.error}；图片：${files.artifactPath('downloads', destName)}`)
              }
              if (Date.now() >= manualUntil) throw new Error('等待人工完成 1688 图片搜索超时')
              await abortableSleep(1000, signal)
            }
            page = resultPage
            opts.onPage?.(page)
            row.error = null
            row.searchUrl = page.url()
            if (notified) log('info', `${key} 已检测到商品结果，继续采集`)
            const found = new Map<string, AnnotateCandidate>()
            for (let i = 0; i <= spec.limits.scrollTimes; i++) {
              for (const c of await scan1688Cards(page)) if (!found.has(c.id)) found.set(c.id, c)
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
            if (!row.candidates.length) throw new Error('结果页未能读取有效商品，请检查页面结构或验证状态')
            row.status = 'ready'
            page = await close1688ResultTab(resultPage, uploadPage, previousPages)
            opts.onPage?.(page)
            failures = 0
          } catch (e) {
            if (signal.aborted) throw e
            if (!page.isClosed()) {
              const label = 'search-error-' + String(next)
              await page.screenshot({ path: files.artifactPath('screenshots', label + '.png') }).catch(() => undefined)
              try { writeFileSync(files.artifactPath('html', label + '.html'), await page.content()) } catch { /* page may have closed */ }
            }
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
  if (!failure && errors > 0) failure = `${errors} 行搜索失败，请检查运行日志`
  return { status: cancelled ? 'cancelled' : failure ? 'failed' : 'succeeded', items, pages: searched, errors, ...(failure ? { error: failure } : {}) }
}
