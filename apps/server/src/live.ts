import type { CDPSession, Page } from 'playwright'
import type { WebSocket } from 'ws'

/** Messages the browser console may send. Everything is validated before it touches the page. */
export type ClientMsg =
  | { t: 'mouse'; kind: 'move' | 'down' | 'up' | 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle' }
  | { t: 'wheel'; x: number; y: number; dx: number; dy: number }
  | { t: 'key'; kind: 'down' | 'up' | 'press'; key: string }
  | { t: 'text'; text: string }
  | { t: 'goto'; url: string }
  | { t: 'nav'; to: 'back' | 'forward' | 'reload' }

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const BUTTONS = new Set(['left', 'right', 'middle'])

export function parseClientMsg(raw: string): ClientMsg | null {
  let m: Record<string, unknown>
  try {
    m = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return null
  }
  if (!m || typeof m !== 'object') return null
  switch (m.t) {
    case 'mouse':
      if (['move', 'down', 'up', 'click'].includes(m.kind as string) && num(m.x) && num(m.y)) {
        const button = BUTTONS.has(m.button as string) ? (m.button as 'left' | 'right' | 'middle') : 'left'
        return { t: 'mouse', kind: m.kind as 'move' | 'down' | 'up' | 'click', x: m.x, y: m.y, button }
      }
      return null
    case 'wheel':
      return num(m.x) && num(m.y) && num(m.dx) && num(m.dy) ? { t: 'wheel', x: m.x, y: m.y, dx: m.dx, dy: m.dy } : null
    case 'key':
      return ['down', 'up', 'press'].includes(m.kind as string) && typeof m.key === 'string' && m.key.length > 0 && m.key.length <= 32
        ? { t: 'key', kind: m.kind as 'down' | 'up' | 'press', key: m.key }
        : null
    case 'text':
      return typeof m.text === 'string' && m.text.length > 0 && m.text.length <= 2000 ? { t: 'text', text: m.text } : null
    case 'goto':
      if (typeof m.url !== 'string') return null
      return isHttp(m.url) ? { t: 'goto', url: m.url } : null
    case 'nav':
      return ['back', 'forward', 'reload'].includes(m.to as string) ? { t: 'nav', to: m.to as 'back' | 'forward' | 'reload' } : null
    default:
      return null
  }
}

export function isHttp(u: string): boolean {
  try {
    const p = new URL(u).protocol
    return p === 'http:' || p === 'https:'
  } catch {
    return false
  }
}

async function apply(page: Page, m: ClientMsg): Promise<void> {
  switch (m.t) {
    case 'mouse':
      if (m.kind === 'move') return page.mouse.move(m.x, m.y)
      if (m.kind === 'down') {
        await page.mouse.move(m.x, m.y)
        return page.mouse.down({ button: m.button })
      }
      if (m.kind === 'up') {
        await page.mouse.move(m.x, m.y)
        return page.mouse.up({ button: m.button })
      }
      await page.mouse.move(m.x, m.y)
      return page.mouse.click(m.x, m.y, { button: m.button })
    case 'wheel':
      await page.mouse.move(m.x, m.y)
      return page.mouse.wheel(m.dx, m.dy)
    case 'key':
      if (m.kind === 'down') return page.keyboard.down(m.key)
      if (m.kind === 'up') return page.keyboard.up(m.key)
      return page.keyboard.press(m.key)
    case 'text':
      return page.keyboard.insertText(m.text)
    case 'goto':
      await page.goto(m.url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      return
    case 'nav':
      if (m.to === 'back') await page.goBack({ timeout: 15_000 })
      else if (m.to === 'forward') await page.goForward({ timeout: 15_000 })
      else await page.reload({ timeout: 30_000 })
      return
  }
}

interface Frame {
  data: string
  sessionId: number
  metadata: { deviceWidth: number; deviceHeight: number }
}

/**
 * Streams a page as JPEG frames over the socket (CDP screencast) and applies input events.
 * `getPage` is asked again on every message, so a viewer survives the page being swapped.
 */
export async function attachLive(ws: WebSocket, page: Page, opts: { readOnly?: boolean } = {}): Promise<void> {
  let cdp: CDPSession
  try {
    cdp = await page.context().newCDPSession(page)
  } catch {
    ws.close(1011, 'cannot attach to page')
    return
  }

  let closed = false
  let lastTitle = ''
  let lastUrl = ''
  let lastFrameAt = 0
  const send = (o: unknown) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(o))
  }

  const onFrame = (f: Frame) => {
    // Ack right away so Chromium keeps producing frames, but only forward while the socket is not backed up.
    void cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => undefined)
    if (closed || ws.bufferedAmount > 2_000_000) return
    lastFrameAt = Date.now()
    send({ t: 'frame', data: f.data, w: f.metadata.deviceWidth, h: f.metadata.deviceHeight })
  }
  cdp.on('Page.screencastFrame', onFrame)

  // Screencast only emits a frame when the page repaints, so a still page would show nothing.
  // Send a plain screenshot on connect and whenever the stream has been quiet for a moment.
  const snapshot = async () => {
    lastFrameAt = Date.now()
    try {
      const r = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 60 })
      const vp = page.viewportSize() ?? { width: 1280, height: 800 }
      if (!closed && ws.bufferedAmount <= 2_000_000) send({ t: 'frame', data: r.data, w: vp.width, h: vp.height })
    } catch {
      /* the page may be navigating or closing */
    }
  }
  const keepalive = setInterval(() => {
    if (!closed && Date.now() - lastFrameAt > 1500) void snapshot()
  }, 500)

  const poll = setInterval(async () => {
    if (closed || page.isClosed()) return
    const url = page.url()
    const title = await page.title().catch(() => '')
    if (url !== lastUrl || title !== lastTitle) {
      lastUrl = url
      lastTitle = title
      send({ t: 'meta', url, title })
    }
  }, 500)

  const stop = () => {
    if (closed) return
    closed = true
    clearInterval(poll)
    clearInterval(keepalive)
    cdp.off('Page.screencastFrame', onFrame)
    void cdp.send('Page.stopScreencast').catch(() => undefined)
    void cdp.detach().catch(() => undefined)
  }
  ws.on('close', stop)
  ws.on('error', stop)
  page.once('close', () => {
    send({ t: 'ended' })
    stop()
    ws.close(1000, 'page closed')
  })

  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 })
  send({ t: 'hello', readOnly: opts.readOnly === true })
  void snapshot()

  // Input must reach the page in the order it was sent: a click has to land before the typing that follows it.
  let inputQueue: Promise<void> = Promise.resolve()
  ws.on('message', (data) => {
    if (opts.readOnly || closed) return
    const m = parseClientMsg(data.toString())
    if (!m) return
    inputQueue = inputQueue.then(() =>
      apply(page, m).catch((e: unknown) =>
        send({ t: 'error', message: e instanceof Error ? e.message.split('\n')[0] : String(e) }),
      ),
    )
  })
}
