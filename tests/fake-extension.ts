import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * A tiny stand-in for the 毛子ERP plugin, used by the tests. It copies the parts of the real plugin's DOM that the
 * Ozon node depends on: a [data-mz-widget="<sku>"] block inside each .tile-root card with "label：value" rows
 * (the turnover colour sits on an inner span), a new.png badge, and a favorite.png heart that turns into
 * favorite-filled.png after a click. Rows show "--" first, like the real widget while its data loads.
 *
 * Each card carries its fake data as JSON in `data-fake`:
 *   { "sales": "320", "turnover": "+12%", "listedAt": "2026-12-01", "isNew": true, "failFav": true }
 * Events (hover, click) are reported to `/__log?e=...` on the page's own origin so a test can read them.
 */

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

const CONTENT = String.raw`
const MARK = 'data-fake-mounted'
const asset = (n) => chrome.runtime.getURL('assets/' + n)
const log = (e) => fetch('/__log?e=' + encodeURIComponent(e)).catch(() => {})

function skuOf(card) {
  const a = card.querySelector('a[href*="/product/"]')
  const m = a && /-(\d+)\/?(?:\?.*)?$/.exec(a.getAttribute('href') || '')
  return m ? m[1] : null
}

function row(label, value, color) {
  const d = document.createElement('div')
  const l = document.createElement('span')
  l.textContent = label + '：'
  const v = document.createElement('span')
  const inner = document.createElement('span')
  inner.textContent = value
  if (color) inner.style.color = color
  v.appendChild(inner)
  d.append(l, v)
  return { d, inner }
}

function mount(card) {
  if (card.hasAttribute(MARK)) return
  const sku = skuOf(card)
  if (!sku) return
  card.setAttribute(MARK, '1')
  const data = JSON.parse(card.getAttribute('data-fake') || '{}')
  const holder = document.createElement('div')
  holder.id = 'mz-insertion-' + sku
  const widget = document.createElement('div')
  widget.setAttribute('data-mz-widget', sku)
  widget.style.position = 'relative'
  holder.appendChild(widget)
  // The real plugin's category-page widget nests its rows several levels deep inside the
  // [data-mz-widget] root (outer div > padding div > flex-col div > row div), not as direct
  // children, so this fake mirrors that shape instead of a flatter one.
  const outerRoot = document.createElement('div')
  outerRoot.setAttribute('data-v-app', '')
  const padding = document.createElement('div')
  const rowsContainer = document.createElement('div')
  padding.appendChild(rowsContainer)
  outerRoot.appendChild(padding)
  widget.appendChild(outerRoot)
  const rows = [['SKU', sku], ['月销量', data.sales ?? '0'], ['月周转动态', data.turnover ?? '0%'], ...(data.listedAt ? [['上架时间', data.listedAt]] : [])]
  const live = rows.map(([label, value]) => {
    const color = label === '月周转动态' ? (String(value).startsWith('+') ? 'rgb(0, 176, 80)' : String(value).startsWith('-') ? 'rgb(255, 77, 79)' : 'rgb(102, 102, 102)') : undefined
    const r = row(label, label === 'SKU' ? value : '--', color)
    rowsContainer.appendChild(r.d)
    return { r, value, label }
  })
  setTimeout(() => live.forEach((x) => { x.r.inner.textContent = x.value }), data.delay ?? 350)
  if (data.isNew) {
    const n = document.createElement('img')
    n.src = asset('new.png')
    n.style.cssText = 'height:20px;position:absolute;top:0;right:0'
    outerRoot.appendChild(n)
  }
  const heart = document.createElement('img')
  heart.src = asset('favorite.png')
  heart.style.cssText = 'height:20px;cursor:pointer'
  heart.addEventListener('mouseenter', () => {
    const tip = document.createElement('div')
    tip.className = 'ant-tooltip-on'
    tip.textContent = '收藏商品'
    tip.id = 'fake-tip'
    document.body.appendChild(tip)
    log('hover:' + sku)
  })
  heart.addEventListener('mouseleave', () => document.getElementById('fake-tip')?.remove())
  heart.addEventListener('click', () => {
    log('click:' + sku + ':' + (heart.src.includes('filled') ? 'filled' : 'plain'))
    if (data.failFav) return
    setTimeout(() => { heart.src = heart.src.includes('filled') ? asset('favorite.png') : asset('favorite-filled.png') }, 150)
  })
  if (data.hearted) heart.src = asset('favorite-filled.png')
  outerRoot.appendChild(heart)
  card.appendChild(holder)
}

const scan = () => document.querySelectorAll('.tile-root[data-key]').forEach(mount)
new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true })
scan()
`

export function writeFakeExtension(dir: string): string {
  mkdirSync(join(dir, 'assets'), { recursive: true })
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'fake maozi',
      version: '1.0.0',
      content_scripts: [{ matches: ['<all_urls>'], js: ['content.js'] }],
      web_accessible_resources: [{ resources: ['assets/*'], matches: ['<all_urls>'] }],
    }),
  )
  writeFileSync(join(dir, 'content.js'), CONTENT)
  for (const n of ['new.png', 'favorite.png', 'favorite-filled.png']) writeFileSync(join(dir, 'assets', n), PNG)
  return dir
}
