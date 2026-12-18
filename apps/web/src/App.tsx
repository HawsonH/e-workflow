import { Database, History, KeyRound, MonitorPlay, UserCheck, Waypoints, Workflow } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api, type Run, type WorkflowRun } from './api'
import { LoginsPage } from './pages/Logins'
import { SkuPage } from './pages/Skus'
import { Live } from './pages/Live'
import { RunsPage } from './pages/Runs'
import { SchedulesPage } from './pages/Schedules'
import { TasksPage } from './pages/Tasks'
import { WorkflowsPage } from './pages/Workflows'
import { AnnotatePage } from './pages/Annotate'
import { PendingPage } from './pages/Pending'
import { loadStandaloneReviews } from './pages/standaloneReviews'
import { Toast, type ToastMsg } from './ui'
import { useEvents } from './useEvents'

export type View = 'tasks' | 'workflows' | 'runs' | 'live' | 'schedules' | 'annotate' | 'pending' | 'logins' | 'skus'

const TABS: { id: View; label: string; icon: typeof Waypoints }[] = [
  { id: 'workflows', label: '工作流', icon: Waypoints },
  { id: 'pending', label: '待处理', icon: UserCheck },
  { id: 'logins', label: '登录状态', icon: KeyRound },
  { id: 'skus', label: 'SKU 数据库', icon: Database },
  { id: 'runs', label: '运行记录', icon: History },
  { id: 'live', label: '实时画面', icon: MonitorPlay },
]

const ALL_VIEWS: View[] = ['tasks', 'workflows', 'runs', 'live', 'schedules', 'annotate', 'pending', 'logins', 'skus']

export function pendingCountOf(runs: WorkflowRun[]): number {
  return runs.filter((r) => r.status === 'running').reduce((n, r) => n + r.nodes.filter((node) => !!node.login || (!!node.review && !!node.run_id)).length, 0)
}

function viewFromHash(): View {
  const h = location.hash.replace(/^#\/?/, '').split('/')[0]
  return ALL_VIEWS.includes(h as View) ? (h as View) : 'workflows'
}

// "#/runs/<id>" -> "<id>"
function argFromHash(): string | null {
  const a = location.hash.replace(/^#\/?/, '').split('/')[1]
  return a ? decodeURIComponent(a) : null
}

export interface Shared {
  runs: Run[]
  refreshRuns: () => void
  go: (v: View, arg?: string) => void
  arg: string | null
  toast: (text: string, bad?: boolean) => void
}

export function App() {
  const [view, setView] = useState<View>(viewFromHash)
  const [arg, setArg] = useState<string | null>(argFromHash)
  const [runs, setRuns] = useState<Run[]>([])
  const [online, setOnline] = useState(true)
  const [toastMsg, setToastMsg] = useState<ToastMsg | null>(null)
  const [pendingCount, setPendingCount] = useState(0)
  const [loginCount, setLoginCount] = useState(0)
  const seenLogins = useRef(new Set<string>())

  const refreshRuns = useCallback(() => {
    api
      .runs()
      .then((r) => {
        setRuns(r)
        setOnline(true)
      })
      .catch(() => setOnline(false))
  }, [])

  const refreshPending = useCallback(() => {
    Promise.all([api.workflowRuns(undefined, 200), loadStandaloneReviews()])
      .then(([rs, standalone]) => {
        setPendingCount(pendingCountOf(rs) + standalone.length)
        const waiting = rs.filter((r) => r.status === 'running').flatMap((r) => r.nodes.filter((n) => n.login).map((n) => ({ key: `${r.id}:${n.id}:${n.login?.since}`, label: n.login?.label })))
        setLoginCount(waiting.length)
        if (waiting.some((n) => !seenLogins.current.has(n.key))) setToastMsg({ text: '工作流有节点等待登录，请到待处理页面查看' })
        seenLogins.current = new Set(waiting.map((n) => n.key))
      })
      .catch(() => undefined)
  }, [])

  useEffect(() => {
    refreshRuns()
    refreshPending()
    const t = window.setInterval(refreshPending, 5000)
    const onHash = () => {
      setView(viewFromHash())
      setArg(argFromHash())
    }
    window.addEventListener('hashchange', onHash)
    return () => {
      window.removeEventListener('hashchange', onHash)
      window.clearInterval(t)
    }
  }, [refreshRuns, refreshPending])

  useEvents({
    onRun: refreshRuns,
    onWorkflow: refreshPending,
    onReconnect: () => {
      refreshRuns()
      refreshPending()
    },
  })

  const go = useCallback((v: View, a?: string) => {
    location.hash = a ? `#/${v}/${encodeURIComponent(a)}` : `#/${v}`
  }, [])
  const toast = useCallback((text: string, bad?: boolean) => setToastMsg({ text, bad }), [])
  const shared: Shared = { runs, refreshRuns, go, arg, toast }
  const active = runs.filter((r) => r.status === 'queued' || r.status === 'running').length

  return (
    <div className="app">
      <nav className="nav" aria-label="主导航">
        <div className="brand">
          <Workflow size={18} />
          <span>富瑞宝 老黎工作台</span>
        </div>
        {TABS.map((t) => (
          <button key={t.id} aria-current={view === t.id ? 'page' : undefined} onClick={() => go(t.id)} title={t.label}>
            <t.icon size={16} />
            <span className="label">{t.label}</span>
            {t.id === 'runs' && active > 0 && <span className="count">{active}</span>}
            {t.id === 'pending' && pendingCount > 0 && <span className="count warn">{pendingCount}</span>}
            {t.id === 'logins' && loginCount > 0 && <span className="count warn">{loginCount}</span>}
          </button>
        ))}
        <div className="spacer" />
        <div className="conn">
          <span className={`dot${online ? '' : ' off'}`} />
          <span>{online ? '本机服务已连接' : '服务未连接'}</span>
        </div>
      </nav>
      <div className="main">
        {view === 'tasks' && <TasksPage {...shared} />}
        {view === 'workflows' && <WorkflowsPage {...shared} />}
        {view === 'runs' && <RunsPage {...shared} />}
        {view === 'live' && <Live {...shared} />}
        {view === 'schedules' && <SchedulesPage {...shared} />}
        {view === 'annotate' && <AnnotatePage {...shared} />}
        {view === 'pending' && <PendingPage {...shared} />}
        {view === 'logins' && <LoginsPage {...shared} />}
        {view === 'skus' && <SkuPage {...shared} />}
      </div>
      <Toast msg={toastMsg} onDone={() => setToastMsg(null)} />
    </div>
  )
}
