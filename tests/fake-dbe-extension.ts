import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * A tiny stand-in for the 大白鹅跨境 plugin (dbe), used by the tests. It copies the parts of the real plugin that
 * the platform depends on, as read from the shipped 1.0.9 code:
 * - only draws cards when chrome.storage.local has show_card === "true" and a token;
 * - sets a `dbe-id` attribute on each .tile-root and appends a <dbe-card-host> with an OPEN shadow root;
 * - rows are `div.field-row > span.field-label "标签：" + span.field-value`, "暂无数据" first, filled after a delay;
 * - 月周转动态 value carries class text-green / text-red; a new product shows img[alt="newPRo"];
 * - the header holds five `.icon`s (一键发布, 商品采集, 利润计算, 1688搜同款, 设置) with a hover tooltip;
 * - clicking 商品采集 shows an .el-message toast "采集成功" (or an error text).
 * Its service worker answers the webext-core envelope {id,type,data,timestamp} with {res}/{err}; a content script on
 * localhost answers the dbe:plugin-ping and dbe:get-ozon-seller-list page bridge.
 *
 * Each card carries its fake data as JSON in `data-fake`:
 *   { "sales": "320", "turnover": "+12%", "isNew": true, "failCollect": true, "mask": "请登录ozon后台！", "delay": 400 }
 * Events (hover, click) are reported to `/__log?e=...` on the page's own origin so a test can read them.
 */

const CARD = String.raw`
const MARK = 'data-fake-dbe'
const log = (e) => fetch('/__log?e=' + encodeURIComponent(e)).catch(() => {})

function skuOf(card) {
  const a = card.querySelector('a[href*="/product/"]')
  const m = a && /-(\d+)\//.exec(a.getAttribute('href') || '')
  return m ? m[1] : null
}

function field(label, value, cls) {
  const row = document.createElement('div')
  row.className = 'field-row'
  const l = document.createElement('span')
  l.className = 'field-label'
  l.textContent = label + '：'
  const v = document.createElement('span')
  v.className = 'field-value' + (cls ? ' ' + cls : '')
  const inner = document.createElement('span')
  inner.textContent = value
  v.appendChild(inner)
  row.append(l, v)
  return { row, inner, v }
}

function mount(card, data) {
  const sku = card.getAttribute('dbe-id')
  const host = document.createElement('dbe-card-host')
  const root = host.attachShadow({ mode: 'open' })
  const wrap = document.createElement('div')
  root.appendChild(wrap)

  if (data.mask) {
    const mask = document.createElement('div')
    mask.className = 'message-mask'
    const t = document.createElement('span')
    t.className = 'message-mask-text'
    t.textContent = data.mask
    mask.appendChild(t)
    wrap.appendChild(mask)
  }

  const header = document.createElement('div')
  header.className = 'widget-header'
  const right = document.createElement('div')
  right.className = 'header-right'
  header.appendChild(right)
  wrap.appendChild(header)
  ;['一键发布', '商品采集', '利润计算', '1688搜同款', '设置'].forEach((name) => {
    const icon = document.createElement('div')
    icon.className = 'icon'
    icon.style.cssText = 'display:inline-block;width:18px;height:18px;margin:2px;background:#ccc;cursor:pointer'
    icon.addEventListener('mouseenter', () => {
      const tip = document.createElement('div')
      tip.className = 'el-popper'
      tip.textContent = name
      tip.setAttribute('data-fake-tip', '1')
      wrap.appendChild(tip)
      log('hover:' + sku + ':' + name)
    })
    icon.addEventListener('mouseleave', () => wrap.querySelectorAll('[data-fake-tip]').forEach((t) => t.remove()))
    if (name === '商品采集') {
      icon.addEventListener('click', () => {
        log('collect:' + sku)
        const toast = document.createElement('div')
        const fail = !!data.failCollect
        toast.className = 'el-message el-message--' + (fail ? 'error' : 'success')
        toast.textContent = fail ? '获取数据失败' : '采集成功'
        setTimeout(() => wrap.appendChild(toast), 150)
        setTimeout(() => toast.remove(), 1800)
      })
    } else {
      icon.addEventListener('click', () => log('other:' + sku + ':' + name))
    }
    right.appendChild(icon)
  })

  if (data.isNew) {
    const n = document.createElement('div')
    n.className = 'new-pro'
    const img = document.createElement('img')
    img.alt = 'newPRo'
    n.appendChild(img)
    wrap.appendChild(n)
  }

  const rows = document.createElement('div')
  rows.className = 'fields-container'
  wrap.appendChild(rows)
  const tag = field('选品标签', '--')
  rows.appendChild(tag.row)
  const turnover = String(data.turnover ?? '0%')
  const specs = [
    ['SKU', sku, ''],
    ['月销量', String(data.sales ?? '0'), 'blue'],
    ['月周转动态', turnover, turnover.includes('+') ? 'text-green' : turnover.includes('-') ? 'text-red' : ''],
  ]
  const live = specs.map(([label, value, cls]) => {
    const f = field(label, label === 'SKU' ? value : '暂无数据', cls)
    rows.appendChild(f.row)
    return { f, value, label }
  })
  setTimeout(() => live.forEach((x) => { x.f.inner.textContent = x.value }), data.delay ?? 350)
  card.appendChild(host)
}

async function main() {
  const st = await chrome.storage.local.get(['show_card', 'token'])
  if (st.show_card !== 'true' || !st.token) { log('hidden'); return }
  const run = () => document.querySelectorAll('.tile-root').forEach((card) => {
    if (card.hasAttribute('dbe-id') || card.hasAttribute(MARK)) return
    const sku = skuOf(card)
    if (!sku) return
    card.setAttribute(MARK, '1')
    card.setAttribute('dbe-id', sku)
    mount(card, JSON.parse(card.getAttribute('data-fake') || '{}'))
  })
  new MutationObserver(run).observe(document.documentElement, { childList: true, subtree: true })
  run()
}
main()
`

/** Answers the page bridge the real dbe.js offers on localhost, then forwards to the service worker. */
const BRIDGE = String.raw`
document.documentElement.dataset.dbePlugin = chrome.runtime.getManifest().version
window.addEventListener('message', (e) => {
  if (e.source !== window) return
  const m = e.data
  if (!m || !m.reqId) return
  const reply = (extra) => window.postMessage({ type: m.type + '-result', reqId: m.reqId, ...extra }, window.location.origin)
  if (m.type === 'dbe:plugin-ping') return reply({ result: { version: document.documentElement.dataset.dbePlugin, alive: true } })
  const map = { 'dbe:get-ozon-seller-list': 'getOzonSellerList', 'dbe:set-ozon-currency': 'setOzonCurrency' }
  const type = map[m.type]
  if (!type) return
  chrome.runtime
    .sendMessage({ id: 1, type, data: { productId: m.productId, currencyCode: m.currencyCode }, timestamp: Date.now() })
    .then((r) => (r && r.err ? reply({ error: String(r.err.message || r.err) }) : reply({ result: r && r.res })))
    .catch((err) => reply({ error: String(err && err.message || err) }))
})
`

const WORKER = String.raw`
chrome.runtime.onMessage.addListener((msg, _sender, send) => {
  if (!msg || typeof msg.type !== 'string' || typeof msg.timestamp !== 'number') return
  if (msg.type === 'getOzonSellerList') {
    const id = msg.data && msg.data.productId
    if (id === 'boom') send({ err: { message: 'fake failure' } })
    else send({ res: id === 'none' ? [] : [{ name: 'Seller A', sku: String(id) }, { name: 'Seller B', sku: String(id) }] })
    return true
  }
  if (msg.type === 'setOzonCurrency') {
    send({ res: true })
    return true
  }
})
`

export interface FakeDbeOptions {
  /** Seed chrome.storage.local the way a logged-in plugin looks. Off leaves the plugin logged out. */
  loggedIn?: boolean
}

export function writeFakeDbeExtension(dir: string): string {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'fake dbe',
      version: '1.0.9',
      permissions: ['storage'],
      host_permissions: ['<all_urls>'],
      background: { service_worker: 'background.js' },
      content_scripts: [
        { matches: ['<all_urls>'], js: ['card.js'], run_at: 'document_end' },
        { matches: ['*://127.0.0.1/*', '*://localhost/*'], js: ['bridge.js'], run_at: 'document_end' },
      ],
    }),
  )
  writeFileSync(join(dir, 'card.js'), CARD)
  writeFileSync(join(dir, 'bridge.js'), BRIDGE)
  writeFileSync(join(dir, 'background.js'), WORKER)
  return dir
}
