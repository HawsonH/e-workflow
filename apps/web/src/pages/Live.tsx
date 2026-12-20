import { AppWindow, ArrowLeft, ArrowRight, CircleCheck, Globe, Info, KeyRound, RefreshCw, Send, TriangleAlert, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api, fmtTime, isActive, liveUrl, type Profile, type SessionInfo } from '../api'
import type { Shared } from '../App'
import { LAST_LIVE_KEY, recall, remember } from '../memory'
import { Dialog, errorText } from '../ui'
import { useEvents } from '../useEvents'
import { checkFailure, ERP_PROFILE, looksLikeLogin, noticeFor, type Saved, suggestedName } from './loginStatus'

interface Target {
  id: string
  label: string
  kind: 'session' | 'run'
}

/** Keeps the result of an explicit save visible while this console page remains open. */
const savedStore = new Map<string, Saved>()

export function Live({ runs, arg, go, toast }: Shared) {
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [loaded, setLoaded] = useState(false)
  const [saveOpen, setSaveOpen] = useState(false)
  const [page, setPage] = useState({ id: '', url: '' })
  const [loginSeen, setLoginSeen] = useState<string | null>(null)
  const [, redraw] = useState(0)

  const reloadSessions = useCallback(() => {
    api
      .sessions()
      .then((s) => {
        setSessions(s)
        setLoaded(true)
      })
      .catch(() => undefined)
  }, [])
  useEffect(reloadSessions, [reloadSessions, arg])
  useEffect(() => { const timer = window.setInterval(reloadSessions, 5000); return () => window.clearInterval(timer) }, [reloadSessions])
  useEvents({ onPage: reloadSessions })

  const targets: Target[] = [
    ...sessions.map((s) => ({ id: s.id, label: `会话 ${s.id}${s.profile ? ` (${s.profile})` : ''}`, kind: 'session' as const })),
    ...runs.filter((r) => r.status === 'running').map((r) => ({ id: r.id, label: `运行 ${r.task_name}`, kind: 'run' as const })),
  ]
  const current = targets.find((t) => t.id === arg) ?? null
  const session = current?.kind === 'session' ? sessions.find((s) => s.id === current.id) : undefined
  const persistentLogin = session?.profile === 'ali1688' || session?.profile === 'ozon-seller-16'
  const pageUrl = page.id === current?.id ? page.url : ''
  const saved = current ? (savedStore.get(current.id) ?? null) : null
  const leftLogin = current !== null && loginSeen === current.id && pageUrl !== '' && !looksLikeLogin(pageUrl)
  const notice = noticeFor(saved, leftLogin)

  const record = (s: Saved) => {
    savedStore.set(s.id, s)
    redraw((n) => n + 1)
  }
  const onSaved = (id: string, name: string) => {
    const base: Saved = { id, name, at: Date.now(), check: name === ERP_PROFILE ? { kind: 'checking' } : { kind: 'none' } }
    record(base)
    reloadSessions()
    toast(`已保存为 ${name}`)
    if (name !== ERP_PROFILE) return
    api.erpShops().then(
      (shops) => record({ ...base, check: { kind: 'ok', shops: shops.length } }),
      (e) => {
        const text = checkFailure(e)
        record({ ...base, check: { kind: 'bad', text } })
        toast(text, true)
      },
    )
  }

  // Coming back with nothing chosen reopens the page that was watched last, if it is still there.
  // A session or run is short-lived, so one that has ended is just not selected.
  useEffect(() => {
    if (current) return remember(LAST_LIVE_KEY, current.id)
    if (arg !== null || !loaded) return
    const last = recall(LAST_LIVE_KEY)
    if (last !== null && targets.some((t) => t.id === last)) location.replace(`#/live/${encodeURIComponent(last)}`)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id, arg, loaded, targets.length])

  const close = async (id: string) => {
    try {
      await api.closeSession(id)
      // Forget it first: the session list is still the old one when we leave, and would reopen it.
      if (recall(LAST_LIVE_KEY) === id) remember(LAST_LIVE_KEY, null)
      reloadSessions()
      go('live')
    } catch (e) {
      toast(errorText(e), true)
    }
  }

  // Automation windows open on-screen but are never focused on launch, so a running task does not pull
  // the keyboard away from whatever the person is doing. This lifts the real OS window to the front
  // (and back on-screen if it was moved or minimized) for someone who wants to use it directly, e.g. to
  // use a password manager or scan a QR code with another app on top, instead of this page's own view.
  const focusWindow = async (id: string) => {
    try {
      await api.focusLiveWindow(id)
      toast('已把浏览器窗口提到最前面')
    } catch (e) {
      toast(errorText(e), true)
    }
  }

  return (
    <>
      <div className="bar">
        <h1>实时画面</h1>
        <select
          className="field"
          value={current?.id ?? ''}
          onChange={(e) => go('live', e.target.value || undefined)}
          aria-label="选择要查看的页面"
          style={{ minWidth: 220 }}
        >
          <option value="">选择会话或运行中的任务…</option>
          {targets.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </select>
        <span className="grow" />
        {current && (
          <button
            className="btn"
            onClick={() => void focusWindow(current.id)}
            title="把这个浏览器窗口提到所有窗口最前面，方便直接手动操作"
          >
            <AppWindow size={15} /> 切到真实窗口
          </button>
        )}
        {current?.kind === 'session' && (
          <>
            <button className={`btn${saved ? '' : ' primary'}`} onClick={() => setSaveOpen(true)} title="把当前登录状态保存下来供任务使用">
              <KeyRound size={15} /> 保存登录态
            </button>
            <button className="btn icon danger" onClick={() => void close(current.id)} title="关闭会话" aria-label="关闭会话">
              <X size={15} />
            </button>
          </>
        )}
      </div>
      {current?.kind === 'session' && (
        <div className={`login-note ${notice.tone}`} role="status">
          {notice.tone === 'ok' ? <CircleCheck size={15} /> : notice.tone === 'warn' ? <TriangleAlert size={15} /> : <Info size={15} />}
          <span>{session?.saveError ? '保存失败：' + session.saveError : persistentLogin && saved ? '登录信息已保存并通过页面检查。关闭此会话后可运行工作流，或返回登录状态查看。' : saved ? notice.text : persistentLogin ? '登录完成后请点击“保存登录态”确认状态；浏览器配置也会保留登录信息。' : session?.savedAt ? '已自动保存（' + fmtTime(session.savedAt) + '），可点击“保存登录态”立即保存并检查。' : notice.text}</span>
        </div>
      )}
      <div className="content flush" style={{ flexDirection: 'column' }}>
        {current ? (
          <Viewer
            key={current.id}
            target={current}
            onEnded={reloadSessions}
            onMeta={(url) => {
              setPage({ id: current.id, url })
              if (looksLikeLogin(url)) {
                setLoginSeen(current.id)
                if (savedStore.delete(current.id)) redraw((n) => n + 1)
              }
            }}
          />
        ) : (
          <div className="empty">
            {targets.length === 0
              ? runs.some((r) => isActive(r.status))
                ? '任务正在排队，开始后可在此观看。'
                : (
                  <>
                    没有可查看的页面。运行任务，或去{' '}
                    <a href="#/tasks">任务页</a>
                    点击“登录站点”开一个会话。
                  </>
                )
              : '在上方选择要查看的页面。'}
          </div>
        )}
      </div>
      {saveOpen && current && (
        <SaveDialog
          id={current.id}
          initialName={session?.profile || suggestedName(pageUrl)}
          pageUrl={pageUrl}
          fixedName={!!persistentLogin}
          onClose={() => setSaveOpen(false)}
          onSaved={(name) => onSaved(current.id, name)}
          toast={toast}
        />
      )}
    </>
  )
}

function SaveDialog({ id, initialName, pageUrl, fixedName, onClose, onSaved, toast }: {
  id: string
  initialName: string
  pageUrl: string
  fixedName: boolean
  onClose: () => void
  onSaved: (name: string) => void
  toast: Shared['toast']
}) {
  const [name, setName] = useState(initialName)
  const [profiles, setProfiles] = useState<Profile[]>([])
  useEffect(() => { api.profiles().then(setProfiles).catch(() => undefined) }, [])
  const existing = profiles.find((p) => p.name === name)
  const ok = /^[\w\u4e00-\u9fa5][\w.\u4e00-\u9fa5-]{0,79}$/.test(name)
  const submit = async () => {
    try {
      await api.saveSession(id, name)
      onSaved(name)
      onClose()
    } catch (e) {
      toast(errorText(e), true)
    }
  }
  return (
    <Dialog title="保存登录态" onClose={onClose} actions={<><button className="btn" onClick={onClose}>取消</button><button className="btn primary" disabled={!ok} onClick={() => void submit()}>保存</button></>}>
      <label>名称<input className="field" list="saved-profiles" autoFocus value={name} readOnly={fixedName} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && ok && void submit()} />
        <datalist id="saved-profiles">{profiles.map((p) => <option key={p.name} value={p.name} />)}</datalist>
      </label>
      {looksLikeLogin(pageUrl) && <span className="bad-text">当前仍是登录页，请在登录成功、进入后台后再保存。</span>}
      <span className={existing ? 'warn-text' : 'muted'}>{existing ? `已有同名登录态（${fmtTime(existing.savedAt)} 保存），保存后会覆盖它。` : '会保存 Cookie 和 LocalStorage，供任务与工作流复用。'}</span>
    </Dialog>
  )
}

const BUTTONS = ['left', 'middle', 'right'] as const

function Viewer({ target, onEnded, onMeta }: { target: Target; onEnded: () => void; onMeta: (url: string) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const metaRef = useRef(onMeta)
  metaRef.current = onMeta
  const size = useRef({ w: 1280, h: 800 })
  const [state, setState] = useState<'connecting' | 'live' | 'ended'>('connecting')
  const [meta, setMeta] = useState({ url: '', title: '' })
  const [addr, setAddr] = useState('')
  const [readOnly, setReadOnly] = useState(target.kind === 'run')
  const [error, setError] = useState('')
  const editing = useRef(false)

  useEffect(() => {
    const ws = new WebSocket(liveUrl(target.id))
    wsRef.current = ws
    let latest: string | null = null
    let raf = 0
    const paint = () => {
      raf = 0
      const c = canvas.current
      if (!c || latest === null) return
      const data = latest
      latest = null
      const img = new Image()
      img.onload = () => {
        if (c.width !== img.naturalWidth || c.height !== img.naturalHeight) {
          c.width = img.naturalWidth
          c.height = img.naturalHeight
        }
        c.getContext('2d')?.drawImage(img, 0, 0)
      }
      img.src = `data:image/jpeg;base64,${data}`
    }
    ws.onmessage = (ev) => {
      let m: { t: string; data?: string; w?: number; h?: number; url?: string; title?: string; readOnly?: boolean; message?: string }
      try {
        m = JSON.parse(ev.data)
      } catch {
        return
      }
      if (m.t === 'frame' && m.data) {
        setState('live')
        size.current = { w: m.w ?? size.current.w, h: m.h ?? size.current.h }
        latest = m.data
        if (!raf) raf = requestAnimationFrame(paint)
      } else if (m.t === 'meta') {
        setMeta({ url: m.url ?? '', title: m.title ?? '' })
        metaRef.current(m.url ?? '')
        if (!editing.current) setAddr(m.url ?? '')
      } else if (m.t === 'hello') setReadOnly(m.readOnly === true)
      else if (m.t === 'error') setError(m.message ?? '')
      else if (m.t === 'ended') {
        setState('ended')
        onEnded()
      }
    }
    ws.onclose = () => setState((s) => (s === 'live' || s === 'connecting' ? 'ended' : s))
    return () => {
      if (raf) cancelAnimationFrame(raf)
      ws.close()
    }
  }, [target.id, onEnded])

  const send = (o: unknown) => {
    const ws = wsRef.current
    if (!readOnly && ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o))
  }

  // Canvas pixels are in page coordinates (the screencast is 1:1), CSS size may differ.
  const point = (e: { clientX: number; clientY: number }) => {
    const c = canvas.current as HTMLCanvasElement
    const r = c.getBoundingClientRect()
    return { x: ((e.clientX - r.left) / r.width) * c.width, y: ((e.clientY - r.top) / r.height) * c.height }
  }

  // React attaches wheel listeners as passive; a native one is needed so the page does not scroll under the canvas.
  useEffect(() => {
    const c = canvas.current
    if (!c) return
    const onWheel = (e: WheelEvent) => {
      if (readOnly) return
      e.preventDefault()
      const p = point(e)
      send({ t: 'wheel', x: p.x, y: p.y, dx: e.deltaX, dy: e.deltaY })
    }
    c.addEventListener('wheel', onWheel, { passive: false })
    return () => c.removeEventListener('wheel', onWheel)
  })

  const navTo = (to: 'back' | 'forward' | 'reload') => send({ t: 'nav', to })
  const submitAddr = () => {
    const v = /^https?:\/\//i.test(addr) ? addr : `https://${addr}`
    editing.current = false
    send({ t: 'goto', url: v })
    canvas.current?.focus()
  }

  const onKey = (e: React.KeyboardEvent, kind: 'down' | 'up') => {
    if (readOnly) return
    // Printable characters go through insertText on keypress-less "down" only when no modifier is held.
    e.preventDefault()
    if (kind === 'down' && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      send({ t: 'text', text: e.key })
      return
    }
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) return
    send({ t: 'key', kind, key: e.key === ' ' ? 'Space' : e.key })
  }

  return (
    <div className="live">
      <div className="urlbar">
        <button className="btn icon" onClick={() => navTo('back')} disabled={readOnly} title="后退" aria-label="后退">
          <ArrowLeft size={15} />
        </button>
        <button className="btn icon" onClick={() => navTo('forward')} disabled={readOnly} title="前进" aria-label="前进">
          <ArrowRight size={15} />
        </button>
        <button className="btn icon" onClick={() => navTo('reload')} disabled={readOnly} title="刷新" aria-label="刷新">
          <RefreshCw size={15} />
        </button>
        <Globe size={15} className="muted" />
        <input
          className="field mono"
          value={addr}
          disabled={readOnly}
          aria-label="地址"
          placeholder={readOnly ? '运行中的任务只能观看' : '输入网址后回车'}
          onFocus={() => (editing.current = true)}
          onBlur={() => (editing.current = false)}
          onChange={(e) => setAddr(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && submitAddr()}
        />
        <button className="btn icon" onClick={submitAddr} disabled={readOnly || !addr} title="前往" aria-label="前往">
          <Send size={15} />
        </button>
      </div>
      <div className="stage">
        {state === 'ended' ? (
          <span className="note">页面已关闭或连接已断开。</span>
        ) : (
          <canvas
            ref={canvas}
            width={1280}
            height={800}
            tabIndex={0}
            className={readOnly ? undefined : 'interactive'}
            aria-label="远程页面"
            onMouseDown={(e) => {
              if (readOnly) return
              canvas.current?.focus()
              const p = point(e)
              send({ t: 'mouse', kind: 'down', ...p, button: BUTTONS[e.button] ?? 'left' })
            }}
            onMouseUp={(e) => {
              if (readOnly) return
              const p = point(e)
              send({ t: 'mouse', kind: 'up', ...p, button: BUTTONS[e.button] ?? 'left' })
            }}
            onMouseMove={(e) => {
              if (readOnly || e.buttons === 0) return
              send({ t: 'mouse', kind: 'move', ...point(e) })
            }}
            onContextMenu={(e) => e.preventDefault()}
            onKeyDown={(e) => onKey(e, 'down')}
            onKeyUp={(e) => onKey(e, 'up')}
          />
        )}
      </div>
      <div className="statusline">
        <span>{state === 'connecting' ? '连接中…' : state === 'live' ? (readOnly ? '观看中（只读）' : '可操作') : '已结束'}</span>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{meta.title}</span>
        {error && <span style={{ color: 'var(--bad)' }}>{error}</span>}
      </div>
    </div>
  )
}
