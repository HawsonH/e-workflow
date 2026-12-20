import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { BrowserContext, Page, Worker } from 'playwright'
import { focusBrowserWindowOnScreen, launchPersistentBrowserContext, recordingDir, resolveExtensionBrowser } from './browser'
import { ozonChallenge } from './ozon-challenge'
import { prepareTask } from './inputs'
import type { RunFiles } from './output'
import { fromRoot, type Paths } from './paths'
import type { RunEvent, RunResult } from './runner'
import { loginDbe } from './dbe-plugin'
import { type OzonSpec, type RawOzonSpec, settleOzon, type Task } from './schema'
import { abortableSleep, errMsg } from './util'
import { loadImage, uploadImage, resultUrl } from './ozon-image-runner'
import { loadRows, rotateImage } from './price-match-runner'
import { evaluateOzonFilters, parseOzonFilters } from './ozon-filters'

export interface OzonRunOptions {
  files: RunFiles
  paths: Paths
  signal: AbortSignal
  /** Values for the task's declared inputs. Missing ones fall back to the defaults. */
  inputs?: Record<string, string>
  onEvent?: (e: RunEvent) => void
  /** Called with the page a person can watch, and with null when it is gone. */
  onPage?: (page: Page | null) => void
}

/** One product card read off the page, before a rule decides whether it is a candidate. */
export interface CardScan {
  sku: string
  title: string | null
  url: string | null
  sales: number | null
  salesText: string | null
  sellerCount?: number | null
  reviews?: number | null
  listedAt?: string | null
  turnover: string | null
  turnoverPositive: boolean
  isNew: boolean
  alreadyFavorited: boolean
  /** dbe only: the plugin's own notice on the card instead of data, e.g. "请登录ozon后台！". */
  maskText: string | null
  /** The first "₽ amount" found anywhere in the card's own text, for a priceMatch task's candidate list. Not used by an "ozon" task. */
  price: number | null
  /** The first <img> on the card that is not a plugin icon, for a priceMatch task's candidate thumbnail. Not used by an "ozon" task. */
  imageUrl: string | null
}

/** A candidate waiting for (or past) human review, persisted as review.json in the run folder. */
export interface ReviewCandidate {
  key: string
  term: string
  sku: string
  title: string | null
  url: string | null
  sales: number | null
  turnover: string | null
  isNew: boolean
  listedAt: string | null
  sellerCount?: number | null
  price?: number | null
  reviews?: number | null
  reasons: string[]
  decision: 'pending' | 'approved' | 'skipped'
  sourceImage?: string
  searchUrl?: string
  imageUrl?: string | null
}

export interface ReviewState {
  status: 'collecting' | 'awaiting' | 'done'
  candidates: ReviewCandidate[]
  updatedAt: string
  /** While awaiting: when undecided candidates are skipped. */
  deadline?: string | null
  maxPerImage?: number
  /** Set by a non-ozon runner that borrows this review file, so the console can word its buttons correctly. */
  action?: 'reprice' | 'skuDuplicate'
}

function reviewPath(files: RunFiles): string {
  return join(files.dir, 'review.json')
}

export function readReview(files: RunFiles): ReviewState | null {
  const p = reviewPath(files)
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as ReviewState
  } catch {
    return null
  }
}

export function writeReview(files: RunFiles, state: ReviewState): void {
  writeFileSync(reviewPath(files), JSON.stringify(state, null, 2))
}

/** What a workflow node shows while its run waits for a person; null when nothing is waiting. */
export interface ReviewBrief {
  pending: number
  total: number
  deadline: string | null
  /** Set to "annotate" when this brief comes from a priceMatch run's human-annotation stage, not an ozon review. */
  kind?: 'annotate' | 'skuDuplicate'
}

export function reviewBrief(files: RunFiles): ReviewBrief | null {
  const state = readReview(files)
  if (!state || state.status !== 'awaiting') return null
  const pending = state.candidates.filter((c) => c.decision === 'pending').length
  if (pending === 0) return null
  return { pending, total: state.candidates.length, deadline: state.deadline ?? null, ...(state.action === 'skuDuplicate' ? { kind: 'skuDuplicate' as const } : {}) }
}

/** Submit a person's choices; returns the updated state, or null when there is nothing to review. */
export function submitReview(files: RunFiles, decisions: Record<string, 'approved' | 'skipped'>): ReviewState | null {
  const state = readReview(files)
  if (!state || state.status !== 'awaiting') return state
  if (state.maxPerImage) {
    const counts = new Map<string, number>()
    for (const c of state.candidates) {
      const decision = Object.hasOwn(decisions, c.key) ? decisions[c.key] : c.decision
      if (decision === 'approved') counts.set(c.term, (counts.get(c.term) ?? 0) + 1)
    }
    if ([...counts.values()].some((n) => n > state.maxPerImage!)) throw new Error(`每张图片最多批准 ${state.maxPerImage} 个商品`)
  }
  for (const c of state.candidates) {
    if (Object.hasOwn(decisions, c.key)) c.decision = decisions[c.key]
  }
  state.updatedAt = new Date().toISOString()
  writeReview(files, state)
  return state
}

const rand = (lo: number, hi: number) => lo + Math.random() * Math.max(0, hi - lo)
const firstLine = (s: string) => s.split('\n')[0]

/** The full width and the plain semicolon are the same separator to a person typing a list. */
function splitTerms(text: string, sep: string): string[] {
  const alts = new Set([sep])
  if (sep === '；' || sep === ';') {
    alts.add('；')
    alts.add(';')
  }
  const pattern = new RegExp([...alts].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'))
  return text
    .split(pattern)
    .map((t) => t.trim())
    .filter(Boolean)
}

/**
 * Read every card's plugin-injected data off the current page. Pure in-page code, no outer closures.
 * `_includeUnmarked` is accepted only so this can be called through the same `(page, selector, loose)`
 * shape as scanDbeCards; the maozi scan already reads every tile in the DOM, so it has nothing to skip.
 */
export async function scanCards(page: Page, cardSelector: string, _includeUnmarked = false): Promise<CardScan[]> {
  return page.evaluate((cardSelector) => {
    // rowValue/turnoverIsPositive are bound via array destructuring, not `const name = () => {}`,
    // so they stay anonymous. A named const here would make esbuild's keepNames (which tsx always
    // enables) wrap it in a call to an injected __name() helper; page.evaluate() only ships the
    // stringified function body into the page, not the module scope __name lives in, so a named
    // binding crashes in-browser with "ReferenceError: __name is not defined".
    const [parseSales, rowValue, turnoverIsPositive, firstPrice, firstCardImage]: [
      (text: string | null) => number | null,
      (widget: Element, label: string) => string | null,
      (widget: Element) => boolean,
      (card: Element) => number | null,
      (card: Element) => string | null,
    ] = [
      (text) => {
        if (!text) return null
        const digits = text.replace(/[^\d]/g, '')
        return digits ? Number(digits) : null
      },
      (widget, label) => {
        // The real plugin's category-page widget nests each "label：value" row three levels deep
        // (mz-widget-cate > padding div > flex-col div > row div), not as a direct child of the
        // [data-mz-widget] root, so this must search all descendants, not just :scope > div.
        const spans = Array.from(widget.querySelectorAll('div'))
        for (const row of spans) {
          const first = row.querySelector('span')
          if (first && (first.textContent ?? '').trim().startsWith(label)) {
            const valueSpan = row.querySelectorAll('span')[1]
            const inner = valueSpan?.querySelector('span') ?? valueSpan
            return (inner?.textContent ?? '').trim() || null
          }
        }
        return null
      },
      (widget) => {
        const spans = Array.from(widget.querySelectorAll('div'))
        for (const row of spans) {
          const first = row.querySelector('span')
          if (first && (first.textContent ?? '').trim().startsWith('月周转')) {
            const valueSpan = row.querySelectorAll('span')[1]
            const inner = valueSpan?.querySelector('span') as HTMLElement | null
            const text = (inner?.textContent ?? '').trim()
            if (text.startsWith('+')) return true
            const color = inner ? getComputedStyle(inner).color : ''
            return /rgb\(\s*0\s*,\s*1[0-9]{2}\s*,\s*\d+\s*\)/.test(color)
          }
        }
        return false
      },
      (card) => {
        // The first "₽ 1 234" or "1 234 ₽" found in the card's own text; non-breaking and thin spaces
        // between the thousands groups are stripped before parsing the digits.
        const text = (card.textContent ?? '').replace(/[\u00a0\u2009\u202f]/g, ' ')
        const m = /(?:₽\s*([\d\s]{1,12}\d))|(?:([\d\s]{1,12}\d)\s*₽)/.exec(text)
        const digits = (m?.[1] ?? m?.[2] ?? '').replace(/\s/g, '')
        return digits ? Number(digits) : null
      },
      (card) => {
        // The plugin's own icons (new/favorite/collect badges) live under [data-mz-widget] or dbe-card-host;
        // the product photo is everything else, and ozon's own list markup always shows it first.
        const imgs = Array.from(card.querySelectorAll('img')) as HTMLImageElement[]
        const photo = imgs.find((img) => !img.closest('[data-mz-widget]') && !img.closest('dbe-card-host') && !/favorite|new\.png/i.test(img.src))
        return photo?.src || null
      },
    ]
    const cards = Array.from(document.querySelectorAll(cardSelector))
    return cards
      .map((card): CardScan | null => {
        const link = card.querySelector('a[href*="/product/"]') as HTMLAnchorElement | null
        // A card holds several links to the same product (the picture with its badge text, then the name),
        // so the name is the link with the longest text, not simply the first one.
        const nameLink = Array.from(card.querySelectorAll('a[href*="/product/"]')).reduce<Element | null>(
          (best, a) => ((a.textContent ?? '').trim().length > (best?.textContent ?? '').trim().length ? a : best),
          null,
        )
        const match = link ? /-(\d+)\/?(?:\?.*)?$/.exec(link.getAttribute('href') ?? '') : null
        const sku = match?.[1] ?? card.getAttribute('data-key')?.match(/(\d+)$/)?.[1] ?? null
        if (!sku) return null
        const widget = card.querySelector(`[data-mz-widget="${sku}"]`)
        const salesText = widget ? rowValue(widget, '月销量') : null
        // Ozon's own green badge is inside the product image link; plugin icons are not evidence.
        const isNew = Array.from(card.querySelectorAll('a[href*="/product/"] section [title]')).some((badge) => {
          if (!/^(?:Новинка|新品)$/i.test((badge.getAttribute('title') ?? '').trim())) return false
          const section = badge.closest('section')
          if (!section || badge.closest('[data-mz-widget], dbe-card-host')) return false
          let element: Element | null = badge
          while (element && element !== section) {
            const style = element.getAttribute('style') ?? ''
            const color = getComputedStyle(element).backgroundColor.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i)
            if (/--bgPositivePrimary/i.test(style) || (color && Number(color[2]) > Number(color[1]) * 1.2 && Number(color[2]) > Number(color[3]) * 1.1)) return true
            element = element.parentElement
          }
          return false
        })
        const heart = widget?.querySelector('img[src*="favorite" i]') as HTMLImageElement | null
        return {
          sku,
          title: nameLink?.textContent?.trim() || null,
          url: link ? new URL(link.getAttribute('href') ?? '', document.baseURI).href : null,
          salesText,
          sales: parseSales(salesText),
          sellerCount: (() => { const text = widget ? rowValue(widget, '跟卖人数') : null; return text && /^\d+$/.test(text.trim()) ? Number(text.trim()) : null })(),
          reviews: (() => {
            const text = Array.from(card.querySelectorAll('span, a')).filter((el) => !el.closest('[data-mz-widget], dbe-card-host')).map((el) => (el.textContent ?? '').trim()).find((s) => /^[\d,，\s\u00a0\u2009\u202f]+\s*(?:отзыв(?:а|ов)?|条?(?:评论|评价))$/i.test(s))
            const digits = text?.replace(/[^0-9]/g, '')
            return digits ? Number(digits) : null
          })(),
          listedAt: (() => { const value = widget ? rowValue(widget, '上架时间') : null; return value && value !== '暂无数据' && !/^-+$/.test(value) ? value : null })(),
          turnover: widget ? rowValue(widget, '月周转') : null,
          turnoverPositive: widget ? turnoverIsPositive(widget) : false,
          isNew,
          alreadyFavorited: !!heart && /filled/i.test(heart.src),
          maskText: null,
          price: firstPrice(card),
          imageUrl: firstCardImage(card),
        }
      })
      .filter((c): c is CardScan => c !== null)
  }, cardSelector)
}

/**
 * Read every card the dbe plugin has marked (it sets dbe-id on the tile and appends a <dbe-card-host> with an open
 * shadow root). The rows are "label：value" pairs of .field-row. Pure in-page code; see scanCards for why the
 * helpers are bound by array destructuring.
 *
 * `includeUnmarked` also returns tiles the plugin has not touched yet, with null plugin fields but the price and
 * photo read straight off the page. The `ozon` node keeps the default (marked only), because it must not act on a
 * card it has no sales data for; the priceMatch runner wants them, since a photo and price alone are still a usable
 * candidate for a person to compare against.
 */
export async function scanDbeCards(page: Page, cardSelector: string, includeUnmarked = false): Promise<CardScan[]> {
  return page.evaluate((args) => {
    const [cardSelector, includeUnmarked] = args
    const [parseSales, rowText, turnoverIsPositive, firstPrice, firstCardImage]: [
      (text: string | null) => number | null,
      (root: ParentNode, label: string) => string | null,
      (text: string | null) => boolean,
      (card: Element) => number | null,
      (card: Element) => string | null,
    ] = [
      (text) => {
        if (!text) return null
        const digits = text.replace(/[^\d]/g, '')
        return digits ? Number(digits) : null
      },
      (root, label) => {
        for (const row of Array.from(root.querySelectorAll('.field-row'))) {
          const name = (row.querySelector('.field-label')?.textContent ?? '').trim()
          if (!name.startsWith(label)) continue
          const text = (row.querySelector('.field-value')?.textContent ?? '').replace(/\s+/g, ' ').trim()
          // The plugin shows "暂无数据" (or "-") while it has nothing to show; that is no value.
          return text && text !== '暂无数据' && !/^-+$/.test(text) ? text : null
        }
        return null
      },
      (text) => {
        // The plugin writes "+12%" for growth (and "+0%" for none), "-5%" for a fall.
        const m = /^\+\s*(\d+(?:\.\d+)?)/.exec(text ?? '')
        return !!m && Number(m[1]) > 0
      },
      (card) => {
        const text = (card.textContent ?? '').replace(/[\u00a0\u2009\u202f]/g, ' ')
        const m = /(?:₽\s*([\d\s]{1,12}\d))|(?:([\d\s]{1,12}\d)\s*₽)/.exec(text)
        const digits = (m?.[1] ?? m?.[2] ?? '').replace(/\s/g, '')
        return digits ? Number(digits) : null
      },
      (card) => {
        const imgs = Array.from(card.querySelectorAll('img')) as HTMLImageElement[]
        const photo = imgs.find((img) => !img.closest('[data-mz-widget]') && !img.closest('dbe-card-host') && !/favorite|new\.png/i.test(img.src))
        return photo?.src || null
      },
    ]
    return Array.from(document.querySelectorAll(cardSelector))
      .filter((card) => includeUnmarked || card.hasAttribute('dbe-id'))
      .map((card): CardScan | null => {
        const root = card.querySelector('dbe-card-host')?.shadowRoot
        const markedSku = card.getAttribute('dbe-id')
        const link = card.querySelector('a[href*="/product/"]') as HTMLAnchorElement | null
        // Unmarked tiles have no dbe-id yet; take the product id off the tile's own link, the same way
        // scanCards does, so a card the plugin has not reached still carries a sku, price and photo.
        const linkSku = link ? /-(\d+)\/?(?:\?.*)?$/.exec(link.getAttribute('href') ?? '')?.[1] ?? null : null
        const sku = markedSku ?? linkSku
        if (!sku || (markedSku && !root)) return null
        const nameLink = Array.from(card.querySelectorAll('a[href*="/product/"]')).reduce<Element | null>(
          (best, a) => ((a.textContent ?? '').trim().length > (best?.textContent ?? '').trim().length ? a : best),
          null,
        )
        const salesText = root ? rowText(root, '月销量') : null
        const turnover = root ? rowText(root, '月周转动态') : null
        return {
          sku,
          title: nameLink?.textContent?.trim() || null,
          url: link ? new URL(link.getAttribute('href') ?? '', document.baseURI).href : null,
          salesText,
          sales: parseSales(salesText),
          sellerCount: (() => {
            const text = root ? rowText(root, '跟卖人数') ?? rowText(root, '跟卖列表') : null
            const match = /(?:^\s*|等\s*|共\s*)(\d+)\s*(?:个卖家|人|条)?\s*$/.exec(text ?? '')
            return match ? Number(match[1]) : null
          })(),
          listedAt: root ? rowText(root, '上架时间') : null,
          turnover,
          turnoverPositive: turnoverIsPositive(turnover),
          isNew: !!root?.querySelector('img[alt="newPRo"]'),
          alreadyFavorited: false,
          maskText: (root?.querySelector('.message-mask .message-mask-text')?.textContent ?? '').trim() || null,
          price: firstPrice(card),
          imageUrl: firstCardImage(card),
        }
      })
      .filter((c): c is CardScan => c !== null)
  }, [cardSelector, includeUnmarked] as const)
}

interface WidgetProbe {
  cards: number
  widgets: number
  /** Widgets whose 月销量 or 月周转 row still shows the "--" placeholder. */
  pending: number
}

/**
 * Wait for the plugin to finish filling the cards: no placeholder rows left, and the card and widget counts
 * unchanged over two polls. The plugin adds data-key to each card itself and fetches the numbers from its
 * server, so on a real page this takes several seconds and a fixed sleep reads half-empty cards.
 * Gives up at timeoutMs and returns what it saw, so a card the plugin never fills cannot hang the run.
 */
export async function waitForWidgets(page: Page, cardSelector: string, timeoutMs: number, signal: AbortSignal): Promise<WidgetProbe & { settled: boolean }> {
  const probe = (): Promise<WidgetProbe> =>
    page.evaluate((selector) => {
      const widgets = Array.from(document.querySelectorAll('[data-mz-widget]'))
      const pending = widgets.filter((w) => /(月销量|月周转动态)[：:]\s*--/.test((w.textContent ?? '').replace(/\s+/g, ' '))).length
      return { cards: document.querySelectorAll(selector).length, widgets: widgets.length, pending }
    }, cardSelector)
  const deadline = Date.now() + timeoutMs
  let last = await probe()
  let steady = 0
  while (Date.now() < deadline) {
    await abortableSleep(500, signal)
    if (signal.aborted) break
    const now = await probe()
    steady = now.cards === last.cards && now.widgets === last.widgets && now.pending === 0 ? steady + 1 : 0
    last = now
    if (steady >= 2 && now.widgets > 0) return { ...now, settled: true }
  }
  return { ...last, settled: false }
}

/**
 * The dbe counterpart of waitForWidgets. A card is marked (dbe-id) first, then the plugin fetches its data and
 * mounts the shadow-DOM widget, then the rows fill in. "暂无数据" can also be a final answer for a product the
 * plugin has nothing on, so this cannot wait for the placeholder to vanish; it waits until every marked card has
 * a widget, at least one shows data (or a notice), and the rows have not changed for three polls in a row.
 */
export async function waitForDbeWidgets(page: Page, cardSelector: string, timeoutMs: number, signal: AbortSignal): Promise<WidgetProbe & { settled: boolean }> {
  const probe = (): Promise<WidgetProbe & { filled: number; sig: string }> =>
    page.evaluate((selector) => {
      const cards = Array.from(document.querySelectorAll(selector)).filter((c) => c.hasAttribute('dbe-id'))
      let mounted = 0
      let filled = 0
      let sig = 0
      for (const c of cards) {
        const root = c.querySelector('dbe-card-host')?.shadowRoot
        if (!root) continue
        mounted++
        const text = (root.textContent ?? '').replace(/\s+/g, ' ')
        if (root.querySelector('.message-mask-text') || /月销量[：:]\s*(?!暂无数据)\S/.test(text)) filled++
        for (let i = 0; i < text.length; i++) sig = (sig * 31 + text.charCodeAt(i)) | 0
      }
      return { cards: cards.length, widgets: mounted, pending: cards.length - mounted, filled, sig: String(sig) }
    }, cardSelector)
  const deadline = Date.now() + timeoutMs
  let last = await probe()
  let steady = 0
  while (Date.now() < deadline) {
    await abortableSleep(500, signal)
    if (signal.aborted) break
    const now = await probe()
    steady = now.sig === last.sig && now.cards === last.cards && now.pending === 0 ? steady + 1 : 0
    last = now
    if (steady >= 3 && now.cards > 0 && now.filled > 0) return { cards: now.cards, widgets: now.widgets, pending: 0, settled: true }
  }
  return { cards: last.cards, widgets: last.widgets, pending: last.pending, settled: false }
}

/** The toasts the plugin shows (Element Plus .el-message), wherever it mounted them: the page, a card's shadow root or its portal. */
async function readToasts(page: Page): Promise<{ text: string; type: string }[]> {
  return page.evaluate(() => {
    const roots: ParentNode[] = [document]
    document.querySelectorAll('dbe-card-host, dbe-card-portal').forEach((h) => {
      if (h.shadowRoot) roots.push(h.shadowRoot)
    })
    const out: { text: string; type: string }[] = []
    for (const r of roots) {
      r.querySelectorAll('.el-message').forEach((m) => {
        out.push({ text: (m.textContent ?? '').trim(), type: /el-message--(\w+)/.exec(m.className)?.[1] ?? '' })
      })
    }
    return out
  })
}

const COLLECT_LABEL = '商品采集'

/**
 * Click the 商品采集 icon in a dbe card's header (the second of five on a list page: 一键发布, 商品采集, 利润计算,
 * 1688搜同款, 设置) and wait for the plugin's own toast. The plugin sends the product to the ERP; success is the
 * toast "采集成功", anything else is returned as the reason.
 */
async function collectCard(page: Page, cardSelector: string, sku: string, timeoutMs: number, signal: AbortSignal): Promise<{ ok: boolean; reason: string }> {
  if (!/^\d+$/.test(sku)) return { ok: false, reason: 'SKU 不是数字' }
  const card = page.locator(cardSelector).and(page.locator(`[dbe-id="${sku}"]`)).first()
  const icons = card.locator('.header-right .icon')
  const count = await icons.count()
  if (count < 2) return { ok: false, reason: `卡片头部只有 ${count} 个图标，找不到商品采集` }
  const icon = icons.nth(1)
  await icon.scrollIntoViewIfNeeded()
  await icon.hover()
  // The tooltip names the icon. Without it, only the known five-icon layout of a list page is trusted.
  const named = await card
    .locator('.el-popper', { hasText: COLLECT_LABEL })
    .first()
    .waitFor({ state: 'visible', timeout: 2000 })
    .then(
      () => true,
      () => false,
    )
  if (!named && count !== 5) return { ok: false, reason: `没有确认第 2 个图标是${COLLECT_LABEL}，也不是 5 个图标的列表页布局，未点击` }

  // A toast from the previous card would read as this card's answer, so let it go first.
  for (let i = 0; i < 10 && (await readToasts(page)).length > 0; i++) {
    await abortableSleep(400, signal)
    if (signal.aborted) return { ok: false, reason: '已取消' }
  }
  await icon.click()

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await abortableSleep(400, signal)
    if (signal.aborted) return { ok: false, reason: '已取消' }
    const toasts = await readToasts(page)
    if (toasts.some((t) => t.text.includes('采集成功'))) return { ok: true, reason: '' }
    const bad = toasts.find((t) => t.type === 'error' || t.type === 'warning')
    if (bad) return { ok: false, reason: bad.text }
  }
  return { ok: false, reason: `${Math.round(timeoutMs / 1000)} 秒内没有等到采集结果` }
}

/** Parses the date display formats currently emitted by the selection plugins, without guessing a timezone. */
export function parseListedAt(value: string): Date | null {
  const text = value.trim().replace(/\s*[（(]\s*\d+\s*天\s*[）)]\s*$/, '')
  const iso = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})$/.exec(text)
  const dotted = /^(\d{1,2})[.\/](\d{1,2})[.\/](\d{4})$/.exec(text)
  if (!iso && !dotted) return null
  const [, yearText, monthText, dayText] = iso ?? [undefined, dotted![3], dotted![2], dotted![1]]
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  const parsed = new Date(year, month - 1, day)
  return parsed.getFullYear() === year && parsed.getMonth() === month - 1 && parsed.getDate() === day ? parsed : null
}

function matchesRules(card: CardScan, rules: OzonSpec['rules'], now = new Date()): string[] {
  const reasons: string[] = []
  if (rules.newBadge && card.isNew) reasons.push('新品标')
  if (rules.turnoverPositive && card.turnoverPositive) reasons.push(`月周转动态为正(${card.turnover ?? ''})`)
  if (rules.monthlySalesMin !== undefined && card.sales !== null && card.sales >= rules.monthlySalesMin) {
    reasons.push(`月销量≥${rules.monthlySalesMin}(${card.sales})`)
  }
  const listedWithinDays = typeof rules.listedWithinDays === 'number' ? rules.listedWithinDays : Number(rules.listedWithinDays)
  if (reasons.length === 0 || !listedWithinDays || !card.listedAt) return reasons
  const listedAt = parseListedAt(card.listedAt)
  // A missing/unsupported date is deliberately left blank and does not block an otherwise qualified product.
  if (!listedAt) return reasons
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - listedWithinDays)
  if (listedAt < cutoff) return []
  reasons.push(`近${listedWithinDays}天上架(${card.listedAt})`)
  return reasons
}

/** Hover then click a card's heart icon; verifies the icon swapped to the filled asset afterward. */
async function favoriteCard(page: Page, cardSelector: string, sku: string): Promise<boolean> {
  const card = page.locator(cardSelector).filter({ has: page.locator(`[data-mz-widget="${sku}"]`) }).first()
  const heart = card.locator('img[src*="favorite" i]').first()
  if ((await heart.count()) === 0) return false
  if (/filled/i.test((await heart.getAttribute('src')) ?? '')) return true
  await heart.hover()
  await heart.click()
  try {
    await page.waitForFunction(
      (sku) => {
        const el = document.querySelector(`[data-mz-widget="${sku}"] img[src*="favorite" i]`) as HTMLImageElement | null
        return !!el && /filled/i.test(el.src)
      },
      sku,
      { timeout: 5000 },
    )
    return true
  } catch {
    return false
  }
}

/** Find an approved card as the live search list is rebuilt; Ozon may virtualize earlier rows. */
export async function revealFavoriteCard(page: Page, cardSelector: string, sku: string, steps: number, delay: number, signal: AbortSignal): Promise<boolean> {
  for (let i = 0; i <= steps; i++) {
    const card = page.locator(cardSelector).filter({ has: page.locator(`a[href*="-${sku}"]`) }).first()
    if (await card.count()) {
      try { await card.scrollIntoViewIfNeeded({ timeout: 5000 }) }
      catch (error) {
        if (!/not attached|detached|execution context was destroyed/i.test(errMsg(error))) throw error
        await abortableSleep(Math.max(delay, 200), signal)
        continue
      }
      const heart = card.locator('img[src*="favorite" i]').first()
      await heart.waitFor({ state: 'attached', timeout: 5000 }).catch(() => undefined)
      if (await heart.count()) return true
    }
    if (i === steps) break
    await page.evaluate(() => window.scrollBy(0, Math.max(window.innerHeight * 0.8, 600)))
    await abortableSleep(delay, signal)
  }
  return false
}

/** Exported for a focused unit test; the task runner only calls this through the search loop below. */
export function searchUrlFor(template: string, term: string): string {
  // A term that is already a full ozon.ru address (e.g. {{识图节点.first.url}}, a search-by-image result
  // page) is opened as-is instead of being dropped into the {term} slot of the search template.
  if (/^https:\/\/(?:www\.)?ozon\.ru\//i.test(term)) return term
  return template.replace('{term}', encodeURIComponent(term))
}

/**
 * ozon.ru occasionally answers a navigation with its own antibot/slider challenge instead of the
 * real page. The challenge page's title does not update itself once the person solves it, so this
 * reloads automatic challenges periodically, but leaves a slider untouched for manual interaction.
 */
export async function waitOutAntibot(
  page: Page,
  log: (level: 'info' | 'warn' | 'error', message: string) => void,
  timeoutMs: number,
  signal: AbortSignal,
  headless = false,
): Promise<void> {
  let state = await ozonChallenge(page)
  if (!state.challenge) return
  log('warn', `遇到 Ozon 验证页面，最长等待 ${Math.round(timeoutMs / 1000)} 秒`)
  const deadline = Date.now() + timeoutMs
  let focused = false
  for (;;) {
    if (signal.aborted) throw new Error('__cancelled__')
    if (state.slider && !focused) {
      focused = true
      log('warn', headless ? 'Ozon 需要人工滑块验证，请使用可见浏览器运行' : 'Ozon 需要人工滑块验证，请在浏览器窗口完成验证')
      if (!headless) await focusBrowserWindowOnScreen(page).catch(() => undefined)
    }
    await abortableSleep(2_000, signal)
    state = await ozonChallenge(page)
    if (!state.challenge) {
      log('info', '验证码已通过，继续执行')
      return
    }
    if (Date.now() > deadline) throw new Error('Ozon 反爬验证未在限定时间内通过')
    if (!state.slider) await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => undefined)
  }
}

/** Retry safe page navigations, without treating a stale page as the requested result. */
export async function navigateOzonPage(
  page: Page, url: string, options: {
    label: string; cardSelector?: string; timeout: number; antibotTimeout: number; signal: AbortSignal
    log: (level: 'info' | 'warn' | 'error', message: string) => void
    screenshot: (attempt: number) => Promise<void>
  },
): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (options.signal.aborted) throw new Error('__cancelled__')
    let committed = false
    const onFrame = (frame: import('playwright').Frame) => { if (frame === page.mainFrame()) committed = true }
    page.on('framenavigated', onFrame)
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: options.timeout })
      await waitOutAntibot(page, options.log, options.antibotTimeout, options.signal)
      return
    } catch (error) {
      if (options.signal.aborted) throw new Error('__cancelled__')
      const message = errMsg(error)
      if (!/timeout|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_TIMED_OUT/i.test(message)) throw error
      options.log('warn', options.label + '：页面加载超时或连接中断（第 ' + attempt + '/3 次），检查页面状态')
      await options.screenshot(attempt).catch(() => undefined)
      if (committed) {
        const challenge = await ozonChallenge(page).catch(() => ({ challenge: false, slider: false }))
        if (challenge.challenge) {
          await waitOutAntibot(page, options.log, options.antibotTimeout, options.signal)
          await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => undefined)
        }
        const ready = options.cardSelector ? (await page.locator(options.cardSelector).count().catch(() => 0)) > 0 : false
        if (ready && !(await ozonChallenge(page)).challenge) {
          options.log('info', options.label + '：页面已有商品，继续处理')
          return
        }
      }
      if (attempt === 3) throw new Error(options.label + '：打开 Ozon 页面连续 3 次超时或连接中断，请查看运行截图并检查网络后重试')
      await abortableSleep(2000, options.signal)
    } finally {
      page.off('framenavigated', onFrame)
    }
  }
}

/** The slice of the extension API the login needs; a service worker has it, this module's own scope does not. */
interface ExtensionApi {
  runtime: { getManifest(): { name?: string } }
  storage: { local: { set(items: Record<string, string>): Promise<void> } }
}

/** The accessToken the ERP website keeps in localStorage, read from a saved Playwright storage state. */
export function erpTokenFromState(stateFile: string): string | null {
  if (!existsSync(stateFile)) return null
  try {
    const state = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      origins?: { origin: string; localStorage?: { name: string; value: string }[] }[]
    }
    for (const o of state.origins ?? []) {
      const entry = o.localStorage?.find((i) => i.name === 'maozierp-core-access')
      if (!entry) continue
      const token = (JSON.parse(entry.value) as { accessToken?: unknown }).accessToken
      if (typeof token === 'string' && token) return token
    }
  } catch {
    // an unreadable state file just means the plugin starts logged out
  }
  return null
}

/**
 * Log the plugin in by writing the ERP token into the extension's own storage, the same place its login
 * flow stores it. The token never reaches the log. Returns false when there was nothing to do or it failed.
 */
async function loginPlugin(context: BrowserContext, extensionDir: string, token: string): Promise<boolean> {
  let name: string | undefined
  try {
    name = (JSON.parse(readFileSync(join(resolve(extensionDir), 'manifest.json'), 'utf8')) as { name?: string }).name
  } catch {
    return false
  }
  const isOurs = async (w: Worker) => {
    if (!w.url().startsWith('chrome-extension://')) return false
    const n = await w.evaluate(() => (globalThis as unknown as { chrome: ExtensionApi }).chrome.runtime.getManifest().name).catch(() => null)
    return n === name
  }
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    for (const w of context.serviceWorkers()) {
      if (!(await isOurs(w))) continue
      await w.evaluate((t) => (globalThis as unknown as { chrome: ExtensionApi }).chrome.storage.local.set({ 'maozierp-token': t }), token)
      return true
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

export async function runOzonTask(task: Task, opts: OzonRunOptions): Promise<RunResult> {
  const { files, paths, signal } = opts
  const spec = task.ozon
  if (!spec) throw new Error('this task has no "ozon" block')
  files.init()

  const prepared = prepareTask(task, opts.inputs)
  const settled = settleOzon(prepared.task.ozon as RawOzonSpec)
  if (!settled.ok) throw new Error(settled.error)
  const specResolved: OzonSpec = settled.spec
  if (specResolved.reviewMode && !['人工审核', '自动审核'].includes(specResolved.reviewMode)) throw new Error('审核方式只能是人工审核或自动审核')
  const autoReview = specResolved.reviewMode === '自动审核'
  const isDbe = specResolved.plugin === 'dbe'
  const pluginLabel = isDbe ? '大白鹅' : '毛子'

  const log = (level: 'info' | 'warn' | 'error', message: string) => opts.onEvent?.({ type: 'log', level, message })
  const progress = (items: number, errors: number) => opts.onEvent?.({ type: 'progress', items, pages: 1, errors })

  const existing = files.readItems()
  const stats = { items: existing.length, errors: 0 }

  const imageRows = specResolved.imageRows ? loadRows(specResolved.imageRows, paths, true) : null
  const maxPerImage = specResolved.maxPerImage === undefined ? undefined : Number(specResolved.maxPerImage)
  if (imageRows && (!Number.isSafeInteger(maxPerImage) || maxPerImage! < 1 || maxPerImage! > 500)) throw new Error('每张图片的商品数量必须是 1 到 500 的整数')
  const minCandidates = specResolved.minCandidates === undefined ? undefined : Number(specResolved.minCandidates)
  const maxSearchPages = specResolved.maxSearchPages === undefined ? 10 : Number(specResolved.maxSearchPages)
  const filters = specResolved.filters === undefined ? undefined : parseOzonFilters(specResolved.filters)
  if (minCandidates !== undefined && (!Number.isSafeInteger(minCandidates) || minCandidates < 1 || minCandidates > 500)) throw new Error('最低候选商品数必须是 1 到 500 的整数')
  if (!Number.isSafeInteger(maxSearchPages) || maxSearchPages < 1 || maxSearchPages > 100) throw new Error('最多搜索页数必须是 1 到 100 的整数')
  const terms = imageRows ? imageRows.map((row) => `${row.sheet} 第 ${row.row} 行`) : splitTerms(specResolved.terms, specResolved.separator)
  if (terms.length === 0) {
    log('warn', '没有检索词，没有写出结果')
    files.finalizeCsv()
    return { status: 'succeeded', items: 0, pages: 0, errors: 0 }
  }

  const userDataDir = join(paths.extProfiles, specResolved.profile)
  const extensionDir = fromRoot(paths, specResolved.extension)
  let context: BrowserContext
  try {
    log('info', `浏览器: ${resolveExtensionBrowser().source}`)
    context = await launchPersistentBrowserContext({
      userDataDir,
      proxy: specResolved.proxy,
      extensionDir,
      recordVideoDir: recordingDir(files.dir),
    })
  } catch (e) {
    const message = firstLine(errMsg(e))
    log('error', message)
    files.finalizeCsv()
    return { status: 'failed', items: 0, pages: 0, errors: 1, error: message }
  }
  context.setDefaultTimeout(task.limits.timeout)
  context.setDefaultNavigationTimeout(task.limits.timeout)
  const onAbort = () => void context.close().catch(() => undefined)
  signal.addEventListener('abort', onAbort, { once: true })

  if (isDbe) {
    const stateFile = join(paths.profiles, `${specResolved.erpLogin ?? 'dbe'}.json`)
    const login = await loginDbe(context, extensionDir, stateFile)
    if (login.problem) log('warn', login.problem)
    else log('info', login.source === 'saved login' ? '大白鹅插件已用保存的ERP登录态登录' : '大白鹅插件沿用配置目录里已有的登录态')
    if (login.state?.libraryModel === 'SERVER') {
      log('warn', '大白鹅插件的商品库模式是 SERVER：它会把卖家后台 cookie 上传到第三方ERP。平台不会改这个设置，请自行确认')
    }
  } else if (specResolved.erpLogin) {
    const token = erpTokenFromState(join(paths.profiles, `${specResolved.erpLogin}.json`))
    if (!token) log('warn', `没有找到 "${specResolved.erpLogin}" 的毛子ERP登录态，插件将保持未登录`)
    else if (await loginPlugin(context, extensionDir, token)) log('info', '已向毛子插件写入保存的ERP登录态，登录状态以插件页面为准')
    else log('warn', '没有等到毛子插件的后台页，插件将保持未登录')
  }

  const page = context.pages()[0] ?? (await context.newPage())
  opts.onPage?.(page)

  const checkAbort = () => {
    if (signal.aborted) throw new Error('__cancelled__')
  }
  const waitFor = (p: Page) =>
    (isDbe ? waitForDbeWidgets : waitForWidgets)(p, specResolved.card, specResolved.limits.widgetTimeout, signal)
  const scan = (p: Page) => (isDbe ? scanDbeCards : scanCards)(p, specResolved.card)
  let navigationFailure = 0
  const navigateOzon = (url: string, label: string, cardSelector?: string) => navigateOzonPage(page, url, {
    label, cardSelector, timeout: task.limits.timeout, antibotTimeout: specResolved.limits.antibotTimeout, signal, log,
    screenshot: async (attempt) => { await page.screenshot({ path: files.artifactPath('screenshots', 'navigation-timeout-' + (++navigationFailure) + '-attempt-' + attempt + '.png'), timeout: 5000 }) },
  })
  /** Click 商品采集 on one card and say in the log how it went. */
  const doCollect = async (sku: string, term: string): Promise<boolean> => {
    const r = await collectCard(page, specResolved.card, sku, 15_000, signal)
    if (r.ok) log('info', `已采集: ${term} / SKU ${sku}`)
    else log('warn', `采集失败: ${term} / SKU ${sku}${r.reason ? `（${r.reason}）` : ''}`)
    return r.ok
  }
  let navCount = 0
  const politeDelay = async () => {
    navCount++
    if (navCount <= 1) return
    const [lo, hi] = task.limits.delay
    await abortableSleep(rand(lo, hi), signal)
    checkAbort()
  }

  const review: ReviewState = { status: 'collecting', candidates: [], updatedAt: new Date().toISOString(), ...(imageRows ? { maxPerImage } : {}) }
  writeReview(files, review)

  let cancelled = false
  let failure: string | undefined
  try {
    for (const [termIndex, term] of terms.entries()) {
      checkAbort()
      try {
      await politeDelay()
      let searchUrl = searchUrlFor(specResolved.searchUrl, term)
      let sourceImage: string | undefined
      if (imageRows) {
        const row = imageRows[termIndex]
        const image = await loadImage(row.image, task.limits.timeout)
        await navigateOzon(new URL(specResolved.searchUrl).origin, term + ' 打开 Ozon 图片搜索')
        const rotated = await rotateImage(page, image.bytes.toString('base64'), image.mime, row.rotation)
        const uploaded = await uploadImage(page, rotated.base64, rotated.mime, task.limits.timeout)
        searchUrl = resultUrl(new URL(specResolved.searchUrl).origin, uploaded.imageId, 'score')
        const name = `source-${termIndex + 1}.jpg`
        writeFileSync(files.artifactPath('screenshots', name), Buffer.from(rotated.base64, 'base64'))
        sourceImage = name
      }
      log('info', `检索 "${term}"`)
      const seenSkus = new Set<string>()
      const visitedPages = new Set<string>()
      let matchedCount = 0
      const missingCounts = new Map<string, number>()
      let stopReason = '已达到搜索页数上限'
      let navigate = true
      for (let pageNumber = 1; pageNumber <= (minCandidates === undefined ? 1 : maxSearchPages); pageNumber++) {
      if (navigate) {
        visitedPages.add(searchUrl)
        await navigateOzon(searchUrl, term + ' 搜索第 ' + pageNumber + ' 页', specResolved.card)
      }
      for (let attempt = 0; ; attempt++) {
        try {
          await waitOutAntibot(page, log, specResolved.limits.antibotTimeout, signal)
          break
        } catch (error) {
          if (attempt >= 2 || !/Execution context was destroyed|Execution context is not available/i.test(errMsg(error))) throw error
          log('warn', '搜索页面正在跳转，等待页面稳定后重试')
          await page.waitForLoadState('domcontentloaded').catch(() => undefined)
          await abortableSleep(1000, signal)
        }
      }
      for (let i = 0; i < specResolved.limits.scrollTimes; i++) {
        checkAbort()
        try { await page.evaluate(() => window.scrollBy(0, Math.max(window.innerHeight * 0.8, 400))) }
        catch (error) {
          if (!/Execution context was destroyed|Execution context is not available/i.test(errMsg(error))) throw error
          await page.waitForLoadState('domcontentloaded').catch(() => undefined)
          await waitOutAntibot(page, log, specResolved.limits.antibotTimeout, signal)
        }
        await abortableSleep(specResolved.limits.scrollDelay, signal)
      }
      // The plugin fills each card in after the page loads; read only once the numbers are there.
      const ready = await waitFor(page)
      if (!ready.settled) log('warn', `${pluginLabel}插件数据没有在 ${Math.round(specResolved.limits.widgetTimeout / 1000)} 秒内填完：${ready.cards} 张卡片，${ready.widgets} 个数据块，${ready.pending} 个还在加载`)
      checkAbort()

      if (!ready.settled && ready.cards === 0) {
        if (pageNumber > 1 && minCandidates !== undefined) {
          stopReason = `第 ${pageNumber} 页未读取到商品卡片`
          break
        }
        await page.screenshot({ path: files.artifactPath('screenshots', 'ozon-no-cards.png') }).catch(() => undefined)
        const networkError = await page.getByText(/似乎没有网络连接|no internet connection/i).first().isVisible().catch(() => false)
        const pluginLogin = await page.getByText('登录有问题？', { exact: false }).first().isVisible().catch(() => false)
        throw new Error(networkError ? 'Ozon 页面提示没有网络连接，请检查网络或代理后重试' : pluginLogin ? '毛子插件提示请登录，未读取到商品数据；请重新登录毛子 ERP 并保存登录态' : 'Ozon 页面未读取到商品卡片，请检查页面、验证状态或选择器')
      }
      const scannedCards = await scan(page)
      const cards = minCandidates === undefined ? scannedCards.slice(0, specResolved.limits.maxCardsPerTerm) : scannedCards
      log('info', `"${term}" 第 ${pageNumber} 页：${cards.length} 个商品卡片`)
      const notices = [...new Set(cards.map((c) => c.maskText).filter((t): t is string => !!t))]
      for (const n of notices) log('warn', `${pluginLabel}插件在卡片上提示：${n}`)

      for (const card of cards) {
        checkAbort()
        const key = `${term}:${card.sku}`
        if (seenSkus.has(card.sku) || existing.some((it) => it._key === key)) continue
        seenSkus.add(card.sku)
        const listedAt = card.listedAt ? parseListedAt(card.listedAt) : null
        const today = new Date()
        const listedDays = listedAt ? Math.floor((Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()) - Date.UTC(listedAt.getFullYear(), listedAt.getMonth(), listedAt.getDate())) / 86400000) : null
        const evaluation = filters ? evaluateOzonFilters(filters, { newBadge: card.isNew, listedDays: listedDays !== null && listedDays >= 0 ? listedDays : null, sellerCount: card.sellerCount ?? null, price: card.price, reviews: card.reviews ?? null, sales: card.sales }) : null
        for (const field of evaluation?.missing ?? []) missingCounts.set(field, (missingCounts.get(field) ?? 0) + 1)
        const reasons = evaluation ? (evaluation.matched ? (evaluation.reasons.length ? evaluation.reasons : ['未设置筛选条件']) : []) : matchesRules(card, specResolved.rules)
        if (reasons.length === 0) continue
        matchedCount++
        if (specResolved.review) {
          review.candidates.push({
            key,
            term,
            sku: card.sku,
            title: card.title,
            url: card.url,
            sales: card.sales,
            turnover: card.turnover,
            isNew: card.isNew,
            listedAt: card.listedAt ?? null,
            sellerCount: card.sellerCount ?? null,
            price: card.price,
            reviews: card.reviews ?? null,
            reasons,
            decision: 'pending',
            searchUrl: page.url(),
            ...(imageRows ? { sourceImage, imageUrl: card.imageUrl } : {}),
          })
        } else {
          let favorited = false
          let collected = false
          if (specResolved.favorite && !card.alreadyFavorited) {
            favorited = await favoriteCard(page, specResolved.card, card.sku)
            if (!favorited) log('warn', `收藏失败: ${term} / SKU ${card.sku}`)
          } else if (specResolved.collect) {
            collected = await doCollect(card.sku, term)
          }
          if ((specResolved.favorite && !favorited && !card.alreadyFavorited) || (specResolved.collect && !collected)) continue
          files.appendItem({
            term,
            sku: card.sku,
            title: card.title,
            url: card.url,
            sales: card.sales,
            turnover: card.turnover,
            isNew: card.isNew,
            listedAt: card.listedAt ?? null,
            sellerCount: card.sellerCount ?? null,
            price: card.price,
            reviews: card.reviews ?? null,
            reasons: reasons.join('、'),
            favorited: favorited || card.alreadyFavorited,
            collected,
            reviewed: false,
            _key: key,
            _scrapedAt: new Date().toISOString(),
          })
          stats.items++
          progress(stats.items, stats.errors)
        }
      }
      if (minCandidates === undefined || matchedCount >= minCandidates) break
      if (pageNumber >= maxSearchPages) break
      const nextUrl = await page.evaluate((currentPage) => {
        const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))
        const next = links.find((a) => {
          const label = `${a.getAttribute('aria-label') ?? ''} ${a.getAttribute('title') ?? ''} ${a.textContent ?? ''}`.trim()
          const target = new URL(a.href)
          if (target.origin !== location.origin) return false
          return a.rel.split(/\s+/).includes('next') || /^(?:следующая(?: страница)?|далее|next(?: page)?|下一页)$/i.test(label) || (a.textContent?.trim() === String(currentPage + 1) && target.searchParams.get('page') === String(currentPage + 1))
        })
        return next?.href ?? null
      }, pageNumber)
      if (nextUrl && !visitedPages.has(nextUrl)) {
        log('info', `"${term}" 已找到 ${matchedCount}/${minCandidates} 个候选，继续搜索下一页`)
        await politeDelay()
        searchUrl = nextUrl
        navigate = true
      } else {
        log('info', `"${term}" 已找到 ${matchedCount}/${minCandidates} 个候选，等待继续加载商品`)
        const deadline = Date.now() + 20_000
        let foundMore = false
        while (Date.now() < deadline) {
          checkAbort()
          await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
          await abortableSleep(1000, signal)
          await waitOutAntibot(page, log, specResolved.limits.antibotTimeout, signal)
          if ((await scan(page)).some((card) => !seenSkus.has(card.sku))) { foundMore = true; break }
        }
        if (!foundMore) { stopReason = '等待 20 秒后没有更多商品或可用的下一页'; break }
        navigate = false
      }
      }
      if (minCandidates !== undefined) {
        if (matchedCount < minCandidates) log('warn', `"${term}" 候选数量不足：目标 ${minCandidates}，找到 ${matchedCount}（${stopReason}）`)
        else log('info', `"${term}" 已找到 ${matchedCount} 个符合条件的候选商品（目标 ${minCandidates}）`)
      }
      if (missingCounts.size) log('warn', `"${term}" 部分商品缺少筛选数据：${[...missingCounts].map(([name, count]) => `${name} ${count} 件`).join('、')}；按条件组合判断`)
      } catch (e) {
        if (!imageRows || signal.aborted || errMsg(e) === '__cancelled__') throw e
        stats.errors++
        log('warn', `${term} 图片搜索失败：${firstLine(errMsg(e))}`)
      }
    }

    if (specResolved.review && review.candidates.length > 0) {
      if (autoReview) {
        const counts = new Map<string, number>()
        for (const candidate of review.candidates) {
          const count = counts.get(candidate.term) ?? 0
          candidate.decision = maxPerImage !== undefined && count >= maxPerImage ? 'skipped' : 'approved'
          if (candidate.decision === 'approved') counts.set(candidate.term, count + 1)
        }
        review.status = 'awaiting'
        writeReview(files, review)
        log('info', `自动审核：通过 ${review.candidates.filter((c) => c.decision === 'approved').length} 个候选`)
      } else {
      const deadline = Date.now() + specResolved.limits.reviewTimeout
      review.status = 'awaiting'
      review.updatedAt = new Date().toISOString()
      review.deadline = new Date(deadline).toISOString()
      writeReview(files, review)
      log('info', `等待人工复核：${review.candidates.length} 个候选商品，最长等待 ${Math.round(specResolved.limits.reviewTimeout / 1000)} 秒`)

      for (;;) {
        checkAbort()
        const current = readReview(files)
        if (current && current.candidates.every((c) => c.decision !== 'pending')) {
          review.candidates = current.candidates
          break
        }
        if (Date.now() > deadline) {
          log('warn', '复核超时，未决定的候选商品按跳过处理')
          review.candidates = (readReview(files) ?? review).candidates.map((c) =>
            c.decision === 'pending' ? { ...c, decision: 'skipped' as const } : c,
          )
          break
        }
        await abortableSleep(2000, signal)
      }
      }

      const processedSkus = new Set<string>()
      for (const c of review.candidates) {
        checkAbort()
        if (c.decision !== 'approved') continue
        if (imageRows && processedSkus.has(c.sku)) continue
        try {
        let favorited = false
        let collected = false
        if (specResolved.favorite || specResolved.collect) {
          await politeDelay()
          await navigateOzon(c.searchUrl ?? searchUrlFor(specResolved.searchUrl, c.term), c.term + ' / SKU ' + c.sku + ' 收藏前打开搜索页', specResolved.card)
          if (specResolved.collect) await waitFor(page)
          else await revealFavoriteCard(page, specResolved.card, c.sku, Math.max(12, specResolved.limits.scrollTimes * 8), specResolved.limits.scrollDelay, signal)
          checkAbort()
          if (specResolved.collect) collected = await doCollect(c.sku, c.term)
          else {
            favorited = await favoriteCard(page, specResolved.card, c.sku)
            if (!favorited) {
              const vip = await page.getByText(/VIP专属功能|VIP 专属功能|会员已过期|请先开通/i).first().isVisible().catch(() => false)
              log('warn', `收藏失败: ${c.term} / SKU ${c.sku}${vip ? '；插件提示会员已过期或功能需要 VIP' : ''}`)
              await page.screenshot({ path: files.artifactPath('screenshots', `favorite-failed-${c.sku}.png`) }).catch(() => undefined)
            }
          }
        }
        if ((specResolved.favorite && !favorited) || (specResolved.collect && !collected)) continue
        processedSkus.add(c.sku)
        files.appendItem({
          term: c.term,
          sku: c.sku,
          title: c.title,
          url: c.url,
          sales: c.sales,
          turnover: c.turnover,
          isNew: c.isNew,
          listedAt: c.listedAt,
          sellerCount: c.sellerCount ?? null,
          price: c.price ?? null,
          reviews: c.reviews ?? null,
          reasons: c.reasons.join('、'),
          favorited,
          collected,
          reviewed: !autoReview,
          reviewMode: autoReview ? '自动审核' : '人工审核',
          ...(imageRows ? { sourceRows: review.candidates.filter((other) => other.sku === c.sku && other.decision === 'approved').map((other) => other.term).join('；') } : {}),
          _key: c.key,
          _scrapedAt: new Date().toISOString(),
        })
        stats.items++
        progress(stats.items, stats.errors)
        } catch (e) {
          if (signal.aborted || errMsg(e) === '__cancelled__' || (!imageRows && !/not attached|detached|execution context was destroyed/i.test(errMsg(e)))) throw e
          stats.errors++
          log('warn', `${c.term} / SKU ${c.sku} 收藏失败：${firstLine(errMsg(e))}`)
        }
      }
      review.status = 'done'
      writeReview(files, review)
    } else if (specResolved.review) {
      review.status = 'done'
      writeReview(files, review)
    }
    if (specResolved.review && stats.items === 0) {
      failure = review.candidates.length === 0
        ? '没有符合筛选条件的候选商品，未进入人工复核；请检查关键词、新品标、销量条件及插件数据'
        : review.candidates.every((c) => c.decision !== 'approved')
          ? '没有复核通过的商品，未执行收藏和上架'
          : '复核通过的商品未能成功收藏，未执行上架；请查看选品节点日志和插件状态'
      log('warn', failure)
      stats.errors++
    }
  } catch (e) {
    if (errMsg(e) === '__cancelled__' || signal.aborted) {
      cancelled = true
    } else {
      stats.errors++
      failure = firstLine(errMsg(e))
      log('error', failure)
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    opts.onPage?.(null)
    await context.close().catch(() => undefined)
    files.finalizeCsv()
  }

  if (cancelled) return { status: 'cancelled', items: stats.items, pages: terms.length, errors: stats.errors }
  if (failure) return { status: 'failed', items: stats.items, pages: terms.length, errors: stats.errors, error: failure }
  return { status: 'succeeded', items: stats.items, pages: terms.length, errors: stats.errors }
}
