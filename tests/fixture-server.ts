import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

/** A tiny site: paginated list, detail pages, a login wall, a flaky page and a form. */
export interface Fixture {
  url: string
  hits: Map<string, number>
  /** `/__log?e=...` hits from tests/fake-extension.ts (hover:<sku>, click:<sku>:plain|filled), in order. */
  events: string[]
  /** State of the fake ERP listing page, so a test can look at what was submitted and change what the ERP answers. */
  erp: ErpFixture
  /** Multipart bodies posted to the fake searchByImageUpload endpoint, newest last. */
  imageUploads: ImageUpload[]
  /** State of the fake 1688 site: whether the next hit should show the slider/verify page. */
  ali1688: Ali1688Fixture
  /** State of the fake seller.ozon.ru site: shops, products, saved prices. */
  ozonSeller: OzonSellerFixture
  /**
   * Queue of `text` strings (the same "sku:sales:turnover:isNew:flag:price:photo" encoding used by
   * /search-by-image's card rendering) a test can push onto before triggering an upload. Each upload
   * response's imageId is bound 1:1, in order, to the next entry here; /search-by-image then renders
   * that imageId's cards. Lets tests like price-match-runner.test.ts control exactly what one row's
   * search turns up without needing the runner to pass a `text` query param of its own.
   */
  nextSearchCards: string[]
  close(): Promise<void>
}

export interface Ali1688Fixture {
  /** When > 0, the next this-many hits to /ali1688-home or /youyuan show the verify page instead; each hit counts down. */
  verifyHits: number
  /** Offer ids /youyuan lists, in order. */
  offerIds: string[]
  reset(): void
}

export interface OzonSellerProduct {
  sku: string
  title: string
  /** 'в продаже' (在售) or anything else (treated as not 在售). */
  status: string
  /** '有利' | '中等' | '不利' | '无数值' */
  priceIndex: string
  /** Competitor price text on the detail page's #price-index-block, e.g. "1 280 ₽"; empty means no value. */
  ozonPrice: string
  /** Competitor price text on #price-index-card-list, used only when ozonPrice is empty. */
  otherPrice: string
  /** Current 最高价格 shown in the price input, as a plain number string. */
  maxPrice: string
  promoPrice?: string
  /** When true, /ozon-seller-save responds but the page's own script snaps the promo-limit field back
   *  to its pre-save value, simulating a validation error that silently rejects part of a save; used to
   *  test the runner's post-save re-read catches a write that looked like it succeeded but did not. */
  rejectPromoSave?: boolean
}

export interface OzonSellerFixture {
  /** False until a test "logs in"; while false every /app/products hit 302s to /auth/login. */
  loggedIn: boolean
  /** When > 0, the next this-many hits to /app/products or a product's price page show the antibot title instead; each hit counts down. */
  antibotHits: number
  shops: string[]
  currentShop: string
  products: OzonSellerProduct[]
  /** Every save: the sku and the two values typed in, in order. */
  saves: { sku: string; maxPrice: string; promoPrice: string }[]
  reset(): void
}

export interface ImageUpload {
  /** The uploaded file part's bytes and declared content type. */
  fileBytes: Buffer
  fileContentType: string | null
  /** The parsed `sourceMetadata` part, when present. */
  sourceMetadata: { width?: number; height?: number; type?: string } | null
}

export interface ErpFixture {
  /** Products of the fake favorites table. `listed` flips to true once a listing is submitted for it. */
  products: { sku: string; price: number; listed: boolean }[]
  /** Every submit of the dialog: the shops ticked and the rows as typed. */
  submissions: { shops: string[]; warehouse: string; stocks: Record<string, string>; rows: { sku: string; price: string; strike: string }[] }[]
  stockMode: 'normal' | 'missing' | 'disabled' | 'reset'
  /** The fake `import_logs` records, newest last. */
  logs: { id: number; sku: string; import_status: string; error_msg: string; price: number; old_price: number; shop_name: string }[]
  /** What a submit does to the records: make a successful one (default), a failed one, or nothing at all. */
  outcome: 'success' | 'failed' | 'all_failed' | 'silent'
  reset(): void
}

const ERP_SKUS = [
  ['1001', 10],
  ['1002', 20],
  ['1003', 30],
  ['1004', 40],
  ['1005', 50],
  ['1006', 60],
] as const

const PER_PAGE = 4
const TOTAL = 10

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)

const shell = (title: string, body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title></head><body>${body}</body></html>`

const ANTIBOT_DELAY_MS = 300
// A real, decodable 1x1 PNG (the well-known minimal red-pixel test image), so the browser's
// createImageBitmap() in ozon-image-runner.ts can actually decode it, not just pass the magic-byte sniff.
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

/** Reads one Node http request body fully into a Buffer. */
function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** Minimal multipart/form-data parser, just enough for the one `file` + `sourceMetadata` request this fixture expects. */
function parseMultipart(body: Buffer, contentType: string): { name: string; filename: string | null; contentType: string | null; data: Buffer }[] {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType)
  const boundary = m ? m[1] ?? m[2] : null
  if (!boundary) return []
  const delim = Buffer.from(`--${boundary}`)
  const parts: { name: string; filename: string | null; contentType: string | null; data: Buffer }[] = []
  let start = body.indexOf(delim) + delim.length
  for (;;) {
    const next = body.indexOf(delim, start)
    if (next === -1) break
    const chunk = body.subarray(start, next)
    const headerEnd = chunk.indexOf('\r\n\r\n')
    if (headerEnd !== -1) {
      const header = chunk.subarray(0, headerEnd).toString('utf8')
      // Strip the leading \r\n left by the previous boundary line, and the trailing \r\n before the next boundary.
      let data = chunk.subarray(headerEnd + 4)
      if (data.subarray(-2).toString() === '\r\n') data = data.subarray(0, -2)
      const nameMatch = /name="([^"]+)"/.exec(header)
      const filenameMatch = /filename="([^"]*)"/.exec(header)
      const ctMatch = /Content-Type:\s*([^\r\n]+)/i.exec(header)
      if (nameMatch) parts.push({ name: nameMatch[1], filename: filenameMatch ? filenameMatch[1] : null, contentType: ctMatch ? ctMatch[1].trim() : null, data })
    }
    start = next + delim.length
    if (body.subarray(start, start + 2).toString() === '--') break
    start += 2 // skip the \r\n after the boundary
  }
  return parts
}

/**
 * Test-only encoding for the ozon-runner tests, not anything real Ozon uses: the `text` query
 * parameter is one or more `sku:sales:turnover:isNew:flag:listedAt` cards joined by `;`, e.g.
 * "1001:320:+12%:1::2026-12-01;1002:50:-3%:0". Keep the task's `separator` away from `;` and `:` so a single
 * term (one search request) can carry several cards.
 */
function parseOzonCards(text: string): { sku: string; sales: string; turnover: string; isNew: boolean; flag: string; listedAt: string | null }[] {
  return text
    .split(';')
    .filter(Boolean)
    .map((part) => {
      const [sku, sales, turnover, isNew, flag, listedAt] = part.split(':')
      return { sku, sales: sales ?? '0', turnover: turnover ?? '0%', isNew: isNew === '1', flag: flag ?? '', listedAt: listedAt || null }
    })
}

export async function startFixture(port = 0): Promise<Fixture> {
  const hits = new Map<string, number>()
  const events: string[] = []
  const imageUploads: ImageUpload[] = []
  const nextSearchCards: string[] = []
  const cardsByImageId = new Map<string, string>()
  // First hit to "/" starts the antibot countdown; every later hit (any client) sees the real page once it elapses.
  const antibot = { clearedAt: 0 }
  const ali1688: Ali1688Fixture = {
    verifyHits: 0,
    offerIds: ['900001', '900002', '900003'],
    reset() {
      ali1688.verifyHits = 0
      ali1688.offerIds = ['900001', '900002', '900003']
    },
  }
  const ozonSeller: OzonSellerFixture = {
    loggedIn: true,
    antibotHits: 0,
    shops: ['Hiiot 16', 'Hiiot 15'],
    currentShop: 'Hiiot 16',
    products: [],
    saves: [],
    reset() {
      ozonSeller.loggedIn = true
      ozonSeller.antibotHits = 0
      ozonSeller.shops = ['Hiiot 16', 'Hiiot 15']
      ozonSeller.currentShop = 'Hiiot 16'
      ozonSeller.saves = []
      ozonSeller.products = [
        { sku: '7001', title: 'Favorable item', status: 'в продаже', priceIndex: '有利', ozonPrice: '', otherPrice: '', maxPrice: '1000' },
        { sku: '7002', title: 'Ozon competitor priced', status: 'в продаже', priceIndex: '不利', ozonPrice: '1 280 ₽', otherPrice: '', maxPrice: '150' },
        { sku: '7003', title: 'Other-site competitor priced', status: 'в продаже', priceIndex: '无数值', ozonPrice: '', otherPrice: '960 ₽', maxPrice: '100' },
        { sku: '7004', title: 'No competitor price at all', status: 'в продаже', priceIndex: '无数值', ozonPrice: '', otherPrice: '', maxPrice: '200' },
        { sku: '7005', title: 'Not for sale', status: 'снято с продажи', priceIndex: '不利', ozonPrice: '640 ₽', otherPrice: '', maxPrice: '80' },
      ]
    },
  }
  ozonSeller.reset()
  const erp: ErpFixture = {
    products: [],
    submissions: [],
    logs: [],
    outcome: 'success',
    stockMode: 'normal',
    reset() {
      erp.products = ERP_SKUS.map(([sku, price]) => ({ sku, price, listed: false }))
      erp.submissions = []
      erp.logs = [{ id: 500, sku: '1001', import_status: 'all_imported', error_msg: '', price: 1, old_price: 2, shop_name: 'old' }]
      erp.outcome = 'success'
      erp.stockMode = 'normal'
    },
  }
  erp.reset()
  const server: Server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://localhost')
    hits.set(u.pathname, (hits.get(u.pathname) ?? 0) + 1)
    const html = (body: string, status = 200) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' })
      res.end(body)
    }

    if (u.pathname === '/__log') {
      events.push(u.searchParams.get('e') ?? '')
      res.writeHead(204)
      return res.end()
    }

    if (u.pathname === '/ozon-search') {
      // A stand-in for an ozon.ru search results page: one .tile-root[data-key] card per encoded
      // product, which tests/fake-extension.ts (loaded as a real extension) then mounts its widget onto.
      const pages = (u.searchParams.get('text') ?? '').split('|')
      const page = Math.max(1, Number(u.searchParams.get('page') ?? 1))
      const cards = parseOzonCards(pages[page - 1] ?? '')
      const body = cards
        .map(
          (c) =>
            `<div class="tile-root" data-key="mz-0-${c.sku}" data-fake='${esc(JSON.stringify({ sales: c.sales, turnover: c.turnover, isNew: c.isNew, listedAt: c.listedAt, failFav: c.flag === 'fail' }))}'>` +
            `<a href="/product/item-${c.sku}/">${c.isNew && c.flag !== 'pluginonly' ? '<section><div style="background: rgb(0, 160, 80)"><div title="Новинка">Новинка</div></div></section>' : ''}Item ${c.sku}</a>${c.flag === 'reviews' ? '<span>1 515 отзывов</span>' : c.flag === 'reviewszh' ? '<span>1,515 评价</span>' : ''}</div>`,
        )
        .join('')
      const next = page < pages.length ? `<a rel="next" href="?text=${encodeURIComponent(pages.join('|'))}&amp;page=${page + 1}">Next</a>` : ''
      const later = u.searchParams.get('loadmore') === '1' ? `<script>setTimeout(() => { const card = document.createElement('div'); card.className = 'tile-root'; card.dataset.key = 'mz-0-1999'; card.dataset.fake = JSON.stringify({sales:'300',turnover:'+0%',isNew:false}); card.innerHTML = '<a href="/product/item-1999/">Item 1999</a>'; document.getElementById('search-results').appendChild(card) }, 2500)</script>` : ''
      return html(shell('ozon search', `<div id="search-results">${body}</div>${next}${later}`))
    }

    if (u.pathname === '/dbe-search') {
      // ?antibot=1 makes the very first hit that carries it answer with ozon.ru's own antibot/
      // captcha page instead of the real search results, so tests/ozon-runner.test.ts can check
      // that a run waits it out. Counted separately from the plain /dbe-search hits so it is not
      // thrown off by other tests hitting the same path at the same time.
      if (u.searchParams.get('antibot') === '1') {
        const seen = (hits.get('/dbe-search?antibot=1') ?? 0) + 1
        hits.set('/dbe-search?antibot=1', seen)
        if (seen === 1) return html(shell('Antibot Captcha', '<p>请拖动滑块，将拼图移入轮廓中。</p><script>setTimeout(() => location.reload(), 2500)</script>'))
      }
      // A stand-in for an ozon.ru search page for tests/fake-dbe-extension.ts. Cards are `sku:sales:turnover:isNew[:flag]`
      // joined by ";" where flag is "fail" (商品采集 reports an error) or "mask" (the card shows a notice, no data).
      const cards = parseOzonCards(u.searchParams.get('text') ?? '')
      const body = cards
        .map((c) => {
          const fake = { sales: c.sales, turnover: c.turnover, isNew: c.isNew, failCollect: c.flag === 'fail', mask: c.flag === 'mask' ? '请登录ozon后台！' : undefined }
          return (
            `<div class="tile-root" data-key="dbe-0-${c.sku}" data-fake='${esc(JSON.stringify(fake))}'>` +
            `<a href="/product/item-${c.sku}/">Item ${c.sku}</a></div>`
          )
        })
        .join('')
      return html(shell('ozon search (dbe)', `<div id="search-results">${body}</div>`))
    }

    if (u.pathname === '/' || u.pathname === '/antibot-slow') {
      // A stand-in for ozon.ru's first-load antibot page: the title reads "Antibot Challenge Page"
      // until ANTIBOT_DELAY_MS has passed since the first hit, then it serves the real page.
      if (antibot.clearedAt === 0) antibot.clearedAt = Date.now() + ANTIBOT_DELAY_MS
      // The real page's script navigates on its own once the check passes; mimic that with a reload.
      if (Date.now() < antibot.clearedAt)
        return html(
          shell(
            'Antibot Challenge Page',
            `<p>checking...</p><script>setTimeout(function () { location.reload() }, ${ANTIBOT_DELAY_MS + 100})</script>`,
          ),
        )
      return html(shell('ozon.ru (fake)', '<div id="home">ok</div>'))
    }

    if (u.pathname === '/sample.jpg') {
      res.writeHead(200, { 'content-type': 'image/png' })
      return res.end(PNG_1X1)
    }

    // A per-id thumbnail distinct from PNG_1X1: lets a test check that each card's downloaded thumbnail
    // actually holds that card's own bytes, instead of a filename collision overwriting an earlier one.
    const photoMatch = /^\/photo\/([\w-]+)\.jpg$/.exec(u.pathname)
    if (photoMatch) {
      res.writeHead(200, { 'content-type': 'image/jpeg' })
      return res.end(Buffer.from(`photo-${photoMatch[1]}`))
    }

    if (u.pathname === '/api/composer-api.bx/_action/searchByImageUpload' && req.method === 'POST') {
      void readBody(req).then((body) => {
        const parts = parseMultipart(body, req.headers['content-type'] ?? '')
        const file = parts.find((p) => p.name === 'file')
        const meta = parts.find((p) => p.name === 'sourceMetadata')
        if (!file) {
          res.writeHead(400, { 'content-type': 'application/json' })
          return res.end(JSON.stringify({ message: 'no file part' }))
        }
        let sourceMetadata: ImageUpload['sourceMetadata'] = null
        try {
          sourceMetadata = meta ? JSON.parse(meta.data.toString('utf8')) : null
        } catch {
          sourceMetadata = null
        }
        imageUploads.push({ fileBytes: file.data, fileContentType: file.contentType, sourceMetadata })
        const imageId = `fake-${imageUploads.length}-${Math.random().toString(36).slice(2, 8)}`
        const queued = nextSearchCards.shift()
        if (queued !== undefined) cardsByImageId.set(imageId, queued)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ imageId, imageSrc: `${u.protocol}//${u.host}/image-uploads/${imageId}.jpeg` }))
      })
      return
    }

    if (u.pathname === '/search-by-image') {
      const imageId = u.searchParams.get('image_id') ?? ''
      // When a test wants priceMatch's card-scanning path exercised, it pushes onto fixture.nextSearchCards
      // before triggering the row's upload (see cardsByImageId above), or a manual `text` query param can be
      // used directly. Cards are encoded the same way /ozon-search and /dbe-search do, with a price (in RUB)
      // and a photo URL appended as extra ":"-joined fields so scanCards/scanDbeCards have something real to read.
      const text = cardsByImageId.get(imageId) ?? u.searchParams.get('text') ?? ''
      if (!text) return html(shell('search by image', `<div id="result" data-image-id="${esc(imageId)}">matched products</div>`))
      // Ozon's real result page is an infinite virtual-scroll list: scrolling to the bottom loads a
      // further batch of cards without changing the URL. To let price-match-runner.test.ts exercise its
      // round-1-vs-round-2 split, a test can push `"<round1 cards>||<round2 cards>"` (same ";"-joined
      // card encoding on each side of "||"); the page below renders round 1 immediately and appends
      // round 2 once, a moment after the first `scroll` event, mimicking a scroll-triggered page load.
      const [round1Text, round2Text] = text.split('||')
      const renderCards = (batch: string) =>
        batch
          .split(';')
          .filter(Boolean)
          .map((part) => {
            const [sku, sales, turnover, isNew, flag, price, photo] = part.split(':')
            return { sku, sales: sales ?? '0', turnover: turnover ?? '0%', isNew: isNew === '1', flag: flag ?? '', price: price ?? '0', photo: photo ?? '/sample.jpg' }
          })
          .map(
            (c) =>
              `<div class="tile-root" data-key="mz-0-${c.sku}" data-fake='${esc(JSON.stringify({ sales: c.sales, turnover: c.turnover, isNew: c.isNew, failCollect: c.flag === 'fail', mask: c.flag === 'mask' ? '请登录ozon后台！' : undefined }))}'>` +
              `<img src="${esc(c.photo)}" />` +
              `<span class="price">₽ ${esc(c.price)}</span>` +
              `<a href="/product/item-${c.sku}/">Item ${c.sku}</a>` +
              `</div>`,
          )
          .join('')
      const round1Body = renderCards(round1Text)
      const round2Body = round2Text ? renderCards(round2Text) : ''
      const scrollScript = round2Body
        ? `<script>(function(){var done=false;window.addEventListener('scroll',function(){if(done)return;done=true;document.getElementById('search-results').insertAdjacentHTML('beforeend',${JSON.stringify(round2Body)});});})();</script>`
        : ''
      return html(
        shell(
          'search by image',
          `<div id="result" data-image-id="${esc(imageId)}"><div id="search-results">${round1Body}${round2Body ? '<div id="search-spacer" style="height:3000px"></div>' : ''}</div></div>${scrollScript}`,
        ),
      )
    }

    if (u.pathname === '/ali1688-verify') {
      // A stand-in for 1688's slider/安全验证 challenge page: ali1688-common.ts's waitOut1688Verify looks for
      // this wording in the page text. The fixture clears it once `ali1688.verifyHits` runs out.
      return html(shell('安全验证', '<div>请完成安全验证后继续访问，点击完成验证</div>'))
    }

    if (u.pathname === '/ali1688-home') {
      // A stand-in for s.1688.com's search-by-image landing page: a button that opens a native file
      // picker, whose change handler "uploads" by POSTing the file size to /ali1688-upload-done and
      // then navigating to the result page the real site would redirect to after an upload.
      if (ali1688.verifyHits > 0) {
        ali1688.verifyHits--
        return html(shell('安全验证', '<div>请完成安全验证后继续访问，点击完成验证</div>'))
      }
      return html(
        shell(
          '1688 identify image search',
          `<button class="search-by-pic">以图搜图</button>` +
            `<input type="file" accept="image/*" style="display:none" onchange="
              const r = new FileReader();
              r.onload = () => {
                  fetch('/ali1688-upload-done', { method: 'POST', body: JSON.stringify({ size: this.files[0].size, type: this.files[0].type }), headers: { 'content-type': 'application/json' } })
                    .then(() => { document.querySelector('#submit-image').style.display = 'block'; });
              };
              r.readAsArrayBuffer(this.files[0]);
            " />` +
              `<button id="submit-image" style="display:none" onclick="location.href='/youyuan?imageId=fake-img-1'">搜索图片</button>` +
              `<script>document.querySelector('.search-by-pic').onclick = () => document.querySelector('input[type=file]').click()</script>`,
        ),
      )
    }

    if (u.pathname === '/ali1688-upload-done' && req.method === 'POST') {
      void readBody(req).then(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
      return
    }

    if (u.pathname === '/youyuan') {
      // A stand-in for 1688's search-by-image result/listing page: a grid of offer cards linking to /offer/<id>.html.
      if (ali1688.verifyHits > 0) {
        ali1688.verifyHits--
        return html(shell('安全验证', '<div>请完成安全验证后继续访问，点击完成验证</div>'))
      }
      const cards = ali1688.offerIds.map((id, i) => `<div data-renderkey="1_${i}_normal_b2b-384595014828405_${id}" data-index="${i}" data-tracker="offer" class="searchOfferWrapper--test"><img alt="商品 ${id}" src="/image.png"><span>¥17.5 月销 200</span></div>`).join('')
      return html(shell('1688 search result', `<div id="offer-list-content"><div class="offerListLayoutWrapper--test">${cards}</div></div>`))
    }

    const offer = /^\/offer\/(\d+)\.html$/.exec(u.pathname)
    if (offer) {
      if (ali1688.verifyHits > 0) {
        ali1688.verifyHits--
        return html(shell('安全验证', '<div>请完成安全验证后继续访问，点击完成验证</div>'))
      }
      const id = offer[1]
      return html(
        shell(
          `offer ${id}`,
          `<h1 class="d-title">商品 ${id}</h1>` +
            `<div class="moq">2件起批</div>` +
            `<div>月销 ${Number(id) % 100} 件</div>` +
            `<a class="shop-name" href="https://winport.1688.com/shop-${id}.html">示例档口 ${id}</a>` +
            `<div class="main-image"><img src="/sample.jpg" /></div>` +
            `<ul class="price-range"><li><span>1-2件</span><span>¥10.00</span></li><li><span>≥3件</span><span>¥9.00</span></li></ul>` +
            `<ul class="attributes"><li><span class="label">颜色</span><span class="value">红色</span></li></ul>` +
            `<table class="sku-table"><tr class="sku-row"><td class="spec-name">红色;S</td><td class="price">¥9.50</td></tr></table>`,
        ),
      )
    }

    // --- seller.ozon.ru (卖家后台改价) ---------------------------------------------------------
    if (u.pathname === '/auth/login') {
      // Mimics a real login wall: a person either clicks the button, or logs in some other way (e.g. a
      // test flipping fixture.ozonSeller.loggedIn directly) while this tab sits here; either way, the
      // page polls /ozon-seller-login-status and navigates itself once the session becomes valid, the
      // same way a real "waiting for you to finish logging in" page would react to a new session cookie.
      return html(
        shell(
          'Войти',
          '<div>登录卖家后台（测试页，直接点击即登录）</div><button id="do-login">登录</button>' +
            `<script>
document.getElementById('do-login').onclick = () => fetch('/ozon-seller-do-login', { method: 'POST' }).then(() => { location.href = '/app/products' })
setInterval(() => fetch('/ozon-seller-login-status').then((r) => r.json()).then((s) => { if (s.loggedIn) location.href = '/app/products' }), 200)
</script>`,
        ),
      )
    }
    if (u.pathname === '/ozon-seller-do-login' && req.method === 'POST') {
      ozonSeller.loggedIn = true
      res.writeHead(204)
      return res.end()
    }
    if (u.pathname === '/ozon-seller-login-status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ loggedIn: ozonSeller.loggedIn }))
    }
    if (u.pathname === '/app/products') {
      if (!ozonSeller.loggedIn) {
        res.writeHead(302, { location: '/auth/login' })
        return res.end()
      }
      if (ozonSeller.antibotHits > 0) {
        ozonSeller.antibotHits--
        return html(shell('Antibot Challenge Page', '<p>checking...</p>'))
      }
      const switcherItems = ozonSeller.shops
        .map((s) => `<li role="menuitem" data-shop="${esc(s)}">${esc(s)}</li>`)
        .join('')
      const headerCells = [
        '<th data-cell-name="th-check">x</th>',
        '<th data-cell-name="th-title">x</th>',
        '<th data-cell-name="th-sku">x</th>',
        '<th data-cell-name="th-status">状态</th>',
        '<th data-cell-name="th-stock">x</th>',
        '<th data-cell-name="th-sellerPrice">价格指数</th>',
      ].join('')
      const rows = ozonSeller.products
        .map(
          (p) =>
            `<tr>` +
            `<td>x</td>` +
            `<td><a href="/product/item-${p.sku}/">${esc(p.title)}</a></td>` +
            `<td>${esc(p.sku)}</td>` +
            `<td>${esc(p.status)}</td>` +
            `<td>x</td>` +
            `<td><a href="/app/products/${p.sku}/price">${esc(p.priceIndex)}</a></td>` +
            `</tr>`,
        )
        .join('')
      return html(
        shell(
          'seller.ozon.ru products',
          `<div data-widget="currentSellerInfo"><div class="n2d-m2">${esc(ozonSeller.currentShop)}</div>` +
            `<ul>${switcherItems}</ul></div>` +
            `<table><thead><tr>${headerCells}</tr></thead><tbody>${rows}</tbody></table>` +
            `<button aria-label="Следующая страница" disabled>next</button>` +
            `<script>
document.querySelectorAll('[data-widget="currentSellerInfo"] [role="menuitem"]').forEach((el) => {
  el.onclick = () => fetch('/ozon-seller-switch', { method: 'POST', body: JSON.stringify({ shop: el.dataset.shop }), headers: { 'content-type': 'application/json' } })
    .then(() => location.reload())
})
</script>`,
        ),
      )
    }
    if (u.pathname === '/ozon-seller-switch' && req.method === 'POST') {
      void readBody(req).then((body) => {
        try {
          const { shop } = JSON.parse(body.toString('utf8')) as { shop?: string }
          if (shop && ozonSeller.shops.includes(shop)) ozonSeller.currentShop = shop
        } catch {
          /* ignore malformed body */
        }
        res.writeHead(204)
        res.end()
      })
      return
    }
    const sellerPrice = /^\/app\/products\/(\w+)\/price$/.exec(u.pathname)
    if (sellerPrice) {
      if (!ozonSeller.loggedIn) {
        res.writeHead(302, { location: '/auth/login' })
        return res.end()
      }
      if (ozonSeller.antibotHits > 0) {
        ozonSeller.antibotHits--
        return html(shell('Antibot Challenge Page', '<p>checking...</p>'))
      }
      const sku = sellerPrice[1]
      const product = ozonSeller.products.find((p) => p.sku === sku)
      if (!product) return html(shell('not found', 'no such product'), 404)
      return html(
        shell(
          `price management ${sku}`,
          `<div id="price-index-block">Ozon上的竞争对手价格${product.ozonPrice ? ': ' + esc(product.ozonPrice) : '：无数值'}</div>` +
            `<div id="price-index-card-list">竞争对手在其他网站上的价格${product.otherPrice ? ': ' + esc(product.otherPrice) : '：无数值'}</div>` +
            `<div class="price-field"><div>最高价格</div><input class="c8s136-a2" value="${esc(product.maxPrice)}" /></div>` +
            `<div class="price-field"><div>促销活动限制</div><input class="c8s136-a2" value="${esc(product.promoPrice ?? '0')}" /></div>` +
            `<button id="save-btn">Сохранить</button>` +
            `<script>
const rejectPromo = ${product.rejectPromoSave ? 'true' : 'false'}
const promoOriginal = document.querySelectorAll('.price-field input')[1].value
document.getElementById('save-btn').onclick = () => {
  const inputs = document.querySelectorAll('.price-field input')
  fetch('/ozon-seller-save?sku=${esc(sku)}', { method: 'POST', body: JSON.stringify({ maxPrice: inputs[0].value, promoPrice: inputs[1].value }), headers: { 'content-type': 'application/json' } })
    .then(() => { if (rejectPromo) inputs[1].value = promoOriginal })
}
</script>`,
        ),
      )
    }
    if (u.pathname === '/ozon-seller-save' && req.method === 'POST') {
      void readBody(req).then((body) => {
        const sku = u.searchParams.get('sku') ?? ''
        try {
          const { maxPrice, promoPrice } = JSON.parse(body.toString('utf8')) as { maxPrice?: string; promoPrice?: string }
          ozonSeller.saves.push({ sku, maxPrice: maxPrice ?? '', promoPrice: promoPrice ?? '' })
          const product = ozonSeller.products.find((p) => p.sku === sku)
          if (product && maxPrice) product.maxPrice = maxPrice
          if (product && promoPrice && !product.rejectPromoSave) product.promoPrice = promoPrice
        } catch {
          /* ignore malformed body */
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
      return
    }

    if (u.pathname === '/maozi-favorite') {
      // A stand-in for the maozierp favorites/listing table: a status cell and a checkbox cell per
      // row, plus one batch button. The real vxe-table's exact DOM shape is unverified (see README).
      const rows = [
        { id: 1, status: '未上架' },
        { id: 2, status: '已上架' },
        { id: 3, status: '未上架' },
        { id: 4, status: '未上架' },
      ]
      const body = rows
        .map(
          (r) =>
            `<div class="vxe-body--row" data-rowid="${r.id}">` +
            `<div class="vxe-cell c--tooltip status-cell" style="width: 120px; height: 70px;">${esc(r.status)}</div>` +
            `<div class="vxe-cell c--tooltip" style="width: 50px; height: 70px;"><input type="checkbox" class="row-check" /></div>` +
            `</div>`,
        )
        .join('')
      return html(
        shell(
          'favorites',
          `<div class="vxe-table">${body}</div>` +
            `<button class="css-1qv2a4q ant-btn ant-btn-primary flex items-center" type="button" id="batch-list" data-clicks="0" ` +
            `onclick="this.dataset.clicks=Number(this.dataset.clicks)+1">批量上架</button>`,
        ),
      )
    }

    if (u.pathname === '/price') {
      // A stand-in for the listing dialog row: an original price and an empty "my price" box.
      const orig = u.searchParams.get('orig') ?? '¥ 114.37'
      return html(
        shell(
          'price',
          `<table><tr><td class="orig">${esc(orig)}</td><td><input id="mine" /></td><td><input id="strike" /></td></tr></table>`,
        ),
      )
    }

    if (u.pathname === '/erp-favorites') {
      // A stand-in for the real favorites page of 毛子ERP, with the parts erpList depends on: a vxe-table whose
      // scroll area and fixed "操作" column both draw every row, a status filter, a search box, 2 rows a page,
      // ticks that are lost on a page change, and the "一键上架到OZON" dialog with shop cards and a price row per product.
      return html(
        shell(
          'erp favorites',
          `<div id="app"></div><script>
const PAGE = 2
let status = '', sku = '', page = 1, checked = new Set(), dialog = null, size = 2
const css = document.createElement('style')
css.textContent = '.hidden{display:none}.vxe-cell--checkbox{display:inline-block;width:14px;height:14px;border:1px solid #888}.row--checked .vxe-cell--checkbox{background:#36c}'
document.head.append(css)
async function load() {
  const all = await (await fetch('/erp-favorites-data')).json()
  window.__all = all
  draw()
}
function list() {
  return (window.__all || []).filter((p) => (status === '' || (status === '未上架') === !p.listed) && (sku === '' || p.sku === sku))
}
function draw() {
  const rows = list()
  const pages = Math.max(1, Math.ceil(rows.length / size))
  if (page > pages) page = pages
  const slice = rows.slice((page - 1) * size, page * size)
  const tr = (p, fixed) => '<tr class="vxe-body--row' + (!fixed && checked.has(p.sku) ? ' row--checked' : '') + '" rowid="' + p.sku + '">' +
    (fixed ? '<td>x</td><td>x</td><td>x</td><td>x</td>' : '<td><div class="vxe-cell"><span class="vxe-cell--checkbox" data-sku="' + p.sku + '"></span></div></td><td>img</td><td>title</td><td><div class="vxe-cell">' + p.sku + '</div></td><td>¥' + p.price + '</td><td>x</td><td>x</td><td><div class="vxe-cell">' + (p.listed ? '已上架' : '未上架') + '</div></td>') + '</tr>'
  document.getElementById('app').innerHTML =
    '<div class="ant-select" id="status-select">上架状态</div>' +
    '<div class="ant-select-dropdown ant-select-dropdown-hidden" id="status-menu"><div class="ant-select-item-option">已上架</div><div class="ant-select-item-option">未上架</div></div>' +
    '<input placeholder="请输入SKU" id="sku-box" value="' + sku + '"><button id="search">搜索</button>' +
    '<button class="ant-btn ant-btn-primary" id="batch">批量上架</button>' +
    '<div class="vxe-table--main-wrapper"><table>' + slice.map((p) => tr(p, false)).join('') + '</table></div>' +
    '<div class="vxe-table--fixed-right-wrapper"><table>' + slice.map((p) => tr(p, true)).join('') + '</table></div>' +
    '<div class="vxe-pager"><div class="vxe-select vxe-pager--sizes" id="sizes">' + size + '条/页</div><div class="vxe-table--ignore-clear vxe-select--panel hidden" id="size-panel"><div class="vxe-select-option">10条/页</div><div class="vxe-select-option">20条/页</div></div>' +
    '<button class="vxe-pager--next-btn' + (page >= pages ? ' is--disabled' : '') + '" id="next">下一页</button><span id="pageno">' + page + '/' + pages + '</span></div>'
  document.getElementById('status-select').onclick = () => document.getElementById('status-menu').classList.remove('ant-select-dropdown-hidden')
  document.querySelectorAll('#status-menu .ant-select-item-option').forEach((o) => o.onclick = () => { status = o.textContent; document.getElementById('status-menu').classList.add('ant-select-dropdown-hidden') })
  document.getElementById('search').onclick = () => { sku = document.getElementById('sku-box').value.trim(); page = 1; checked = new Set(); draw() }
  document.getElementById('sizes').onclick = () => document.getElementById('size-panel').classList.remove('hidden')
  document.querySelectorAll('.vxe-select-option').forEach((o) => o.onclick = () => { size = Number(o.textContent.replace(/\\D/g, '')) === 20 ? 4 : 2; document.getElementById('size-panel').classList.add('hidden'); page = 1; checked = new Set(); draw() })
  document.getElementById('next').onclick = () => { if (page < pages) { page++; checked = new Set(); draw() } }
  document.querySelectorAll('.vxe-table--main-wrapper .vxe-cell--checkbox').forEach((b) => b.onclick = () => { checked.has(b.dataset.sku) ? checked.delete(b.dataset.sku) : checked.add(b.dataset.sku); draw() })
  document.getElementById('batch').onclick = openDialog
}
function openDialog() {
  if (checked.size === 0) return
  const chosen = (window.__all || []).filter((p) => checked.has(p.sku))
  dialog = document.createElement('div')
  dialog.className = 'follow-listing-modal'
  const shops = ['SDUFH', 'Hiiot 15', 'zqwanju shop']
  dialog.innerHTML =
    shops.map((s, i) => '<div class="shop-card"><label class="shop-card-checkbox ant-checkbox-wrapper' + (i === 0 ? ' ant-checkbox-wrapper-checked' : '') + '"><span>' + s + '</span></label>' +
      '<div class="shop-warehouse-select" data-shop="' + s + '">仓库</div>' + ('${erp.stockMode}' === 'missing' ? '' : '<input placeholder="输入库存" ' + (i === 0 && '${erp.stockMode}' !== 'disabled' ? '' : 'disabled') + '>') + '</div>').join('') +
    '<div class="ant-select-dropdown ant-select-dropdown-hidden" id="wh-menu"><div class="ant-select-item-option"><div class="ant-select-item-option-content">不选择仓库</div></div><div class="ant-select-item-option"><div class="ant-select-item-option-content">ogl</div></div><div class="ant-select-item-option"><div class="ant-select-item-option-content">ozon ogl</div></div></div>' +
    '<button>一键生成</button><button>一键生成</button>' +
    '<table>' + chosen.map((p) => '<tr class="vxe-body--row" data-sku="' + p.sku + '"><td>1</td><td>SKU:' + p.sku + '</td><td><input class="code"></td><td>¥' + p.price + '</td>' +
      '<td><div class="ant-input-number"><input class="ant-input-number-input mine"></div></td><td><div class="ant-input-number"><input class="ant-input-number-input strike"></div></td><td>x</td></tr>').join('') + '</table>' +
    '<div id="err"></div><button id="cancel-btn">取 消</button><button id="ok-btn" class="ant-btn-primary">确定上架到Ozon</button>'
  document.body.append(dialog)
  dialog.querySelectorAll('.shop-card-checkbox').forEach((l) => l.onclick = () => { l.classList.toggle('ant-checkbox-wrapper-checked'); const input = l.closest('.shop-card').querySelector('input'); if (input) input.disabled = !l.classList.contains('ant-checkbox-wrapper-checked') || '${erp.stockMode}' === 'disabled' })
  if ('${erp.stockMode}' === 'reset') dialog.querySelectorAll('input[placeholder="输入库存"]').forEach((i) => i.addEventListener('blur', () => { i.value = '' }))
  dialog.querySelectorAll('.shop-warehouse-select').forEach((w) => w.onclick = () => document.getElementById('wh-menu').classList.remove('ant-select-dropdown-hidden'))
  dialog.querySelectorAll('#wh-menu .ant-select-item-option').forEach((o) => o.onclick = () => { dialog.dataset.warehouse = o.textContent; document.getElementById('wh-menu').classList.add('ant-select-dropdown-hidden') })
  dialog.querySelectorAll('button').forEach((b) => { if (b.textContent === '一键生成') b.onclick = () => dialog.querySelectorAll('.code').forEach((c, i) => c.value = 'mz-' + i) })
  const validate = () => {
    dialog.querySelectorAll('.ant-form-item-has-error').forEach((e) => e.classList.remove('ant-form-item-has-error'))
    dialog.querySelectorAll('tr.vxe-body--row').forEach((r) => {
      const m = Number(r.querySelector('.mine').value), s = Number(r.querySelector('.strike').value)
      if (!(m > 0) || !(s > m)) r.querySelector('.strike').parentElement.classList.add('ant-form-item-has-error')
    })
  }
  dialog.querySelectorAll('input.strike').forEach((i) => i.addEventListener('blur', validate))
  document.getElementById('cancel-btn').onclick = () => dialog.remove()
  document.getElementById('ok-btn').onclick = async () => {
    validate()
    if (dialog.querySelector('.ant-form-item-has-error')) return
    const shops = [...dialog.querySelectorAll('.shop-card-checkbox.ant-checkbox-wrapper-checked span')].map((s) => s.textContent)
    const rows = [...dialog.querySelectorAll('tr.vxe-body--row')].map((r) => ({ sku: r.dataset.sku, price: r.querySelector('.mine').value, strike: r.querySelector('.strike').value }))
    const stocks = Object.fromEntries([...dialog.querySelectorAll('.shop-card')].map((c) => [c.querySelector('.shop-card-checkbox span').textContent, c.querySelector('input[placeholder="输入库存"]')?.value || '']))
    await fetch('/erp-submit', { method: 'POST', body: JSON.stringify({ shops, stocks, warehouse: dialog.dataset.warehouse || '', rows }) })
    dialog.remove()
    await load()
  }
}
load()
</script>`,
        ),
      )
    }

    if (u.pathname === '/erp-favorites-data') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(erp.products))
    }

    if (u.pathname === '/erp-submit' && req.method === 'POST') {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        const body = JSON.parse(raw) as ErpFixture['submissions'][number]
        erp.submissions.push(body)
        for (const r of body.rows) {
          const p = erp.products.find((x) => x.sku === r.sku)
          if (!p) continue
          if (erp.outcome === 'silent') continue
          p.listed = erp.outcome === 'success'
          erp.logs.push({
            id: 600 + erp.logs.length,
            sku: r.sku,
            import_status: erp.outcome === 'success' ? 'all_imported' : erp.outcome === 'all_failed' ? 'all_failed' : 'not_imported',
            error_msg: erp.outcome === 'failed' ? 'Недопустимое значение атрибута' : '',
            price: Number(r.price),
            old_price: Number(r.strike),
            shop_name: body.shops[0] ?? '',
          })
        }
        res.writeHead(204)
        res.end()
      })
      return
    }

    if (u.pathname === '/api.product.import_logs/index') {
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(body))
      }
      if (req.headers.authorization !== 'Bearer tok') return json(401, { code: -1, msg: 'parser token failed.' })
      const sku = u.searchParams.get('sku') ?? ''
      const list = erp.logs.filter((l) => sku === '' || l.sku === sku).map((l) => ({ ...l, status: 1, type_text: '一键上架', create_time: '2026-11-29 10:00:00', sku: Number(l.sku) }))
      return json(200, { code: 1, msg: 'ok', data: { total: list.length, data: list } })
    }

    if (u.pathname === '/list') {
      const page = Math.max(1, Number(u.searchParams.get('page') ?? 1))
      const from = (page - 1) * PER_PAGE
      const rows = []
      for (let i = from + 1; i <= Math.min(TOTAL, from + PER_PAGE); i++) {
        rows.push(
          `<li class="item"><h2><a href="/item/${i}">商品 ${i}</a></h2><span class="price">¥${i * 10}.00</span></li>`,
        )
      }
      const hasNext = from + PER_PAGE < TOTAL
      const next = hasNext ? `<a class="next" href="/list?page=${page + 1}">下一页</a>` : `<span class="next-disabled">end</span>`
      return html(shell(`list ${page}`, `<ul id="items">${rows.join('')}</ul>${next}`))
    }

    const detail = /^\/item\/(\d+)$/.exec(u.pathname)
    if (detail) {
      const n = Number(detail[1])
      if (n < 1 || n > TOTAL) return html(shell('404', 'missing'), 404)
      return html(
        shell(
          `item ${n}`,
          `<h1 class="title">商品 ${n}</h1><div class="price">¥${n * 10}.00</div><div class="stock">库存 ${n * 3}</div>` +
            `<p class="tags"><i>a${n}</i><i>b${n}</i></p>`,
        ),
      )
    }

    if (u.pathname === '/flaky') {
      // The first request never answers, so the navigation times out and has to be retried.
      if (hits.get('/flaky') === 1) return
      return html(shell('flaky', '<p id="ok">recovered</p>'))
    }

    if (u.pathname === '/login') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'sid=abc123; Path=/' })
      return res.end(shell('login', '<p id="done">logged in</p>'))
    }

    if (u.pathname === '/signin') {
      // A sign-in page: its button goes to a page that keeps the ERP token in localStorage, the way a real sign-in ends.
      return html(shell('signin', `<button id="enter" onclick="location.href='/erp-home'">sign in</button>`))
    }

    if (u.pathname === '/erp-home') {
      const token = JSON.stringify(JSON.stringify({ accessToken: 'tok' }))
      return html(shell('home', `<p id="in">signed in</p><script>localStorage.setItem('maozierp-core-access', ${token})</script>`))
    }

    if (u.pathname === '/private') {
      const ok = /(?:^|;\s*)sid=abc123/.test(req.headers.cookie ?? '')
      return html(shell('private', ok ? '<p id="secret">members only data</p>' : '<p id="denied">please log in</p>'))
    }

    if (u.pathname === '/form') {
      return html(
        shell(
          'form',
          `<input id="q" /><button id="go" onclick="document.getElementById('out').textContent='got:'+document.getElementById('q').value">go</button><div id="out"></div>` +
            `<button id="later" style="display:none" onclick="document.getElementById('out').textContent+=' later'">later</button>` +
            `<script>setTimeout(()=>{document.getElementById('later').style.display='inline'},300)</script>`,
        ),
      )
    }

    if (u.pathname === '/slow') {
      setTimeout(() => html(shell('slow', '<p id="slow">slow</p>')), 3000)
      return
    }

    if (u.pathname === '/api.shop/lists') {
      // A stand-in for the 毛子ERP shop listing the console reads to offer shops and warehouses.
      // Only the token "tok" is accepted; anything else gets the ERP's own "token rejected" answer.
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(body))
      }
      if (req.headers.authorization !== 'Bearer tok') return json(401, { code: -1, msg: 'parser token failed.' })
      const shop = (name: string, warehouses: string[]) => ({
        name,
        status: 1,
        api_status: 1,
        warehouse: warehouses.map((w, i) => ({ name: w, warehouse_id: 1000 + i, warehouse_type: 'fbs' })),
      })
      // The first shop repeats a warehouse name on purpose: the console lists each name once.
      const list = [shop('Hiiot 21', ['ogl', 'ozon ogl', '邮政仓', 'ogl']), shop('zqwanju shop', [])]
      return json(200, { code: 1, msg: 'ok', data: { total: list.length, data: list } })
    }

    html(shell('home', '<a href="/list">list</a>'))
  })

  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r))
  const addr = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${addr.port}`,
    hits,
    events,
    erp,
    imageUploads,
    ali1688,
    ozonSeller,
    nextSearchCards,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  }
}

// `pnpm fixture` starts it by hand for manual poking.
if (process.argv[1] && /fixture-server\.ts$/.test(process.argv[1].replace(/\\/g, '/'))) {
  const f = await startFixture(Number(process.env.PORT ?? 8799))
  console.log(`fixture site: ${f.url}`)
}
