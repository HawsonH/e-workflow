import { Download, FolderOpen, RotateCcw, Square, Trash2, MonitorPlay } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api, type Artifact, fmtDuration, fmtTime, isActive, type LogEntry, type Run } from '../api'
import type { Shared } from '../App'
import { errorText, StatusTag } from '../ui'
import { useEvents } from '../useEvents'
import { ReviewPanel } from './ReviewPanel'

type Tab = 'items' | 'review' | 'logs' | 'files'

export function RunsPage({ runs, arg, go, toast, refreshRuns }: Shared) {
  const selected = arg && runs.some((r) => r.id === arg) ? arg : null
  const run = runs.find((r) => r.id === selected) ?? null

  const act = async (fn: () => Promise<unknown>, done?: string) => {
    try {
      await fn()
      if (done) toast(done)
      refreshRuns()
    } catch (e) {
      toast(errorText(e), true)
    }
  }

  return (
    <>
      <div className="bar">
        <h1>运行记录</h1>
        <span className="muted">{runs.length} 条</span>
      </div>
      <div className="content flush" style={{ flexDirection: 'column' }}>
        <div style={{ flex: run ? '0 0 38%' : 1, minHeight: 140, overflow: 'auto', background: 'var(--panel)' }}>
          <table className="grid">
            <thead>
              <tr>
                <th>任务</th>
                <th>状态</th>
                <th className="num">条目</th>
                <th className="num">列表页</th>
                <th className="num">错误</th>
                <th>开始</th>
                <th>耗时</th>
                <th>来源</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id} className={r.id === selected ? 'sel' : undefined} onClick={() => go('runs', r.id)} style={{ cursor: 'pointer' }}>
                  <td title={r.id}>{r.task_name}</td>
                  <td>
                    <StatusTag status={r.status} />
                  </td>
                  <td className="num">{r.items}</td>
                  <td className="num">{r.pages}</td>
                  <td className="num">{r.errors > 0 ? <span style={{ color: 'var(--bad)' }}>{r.errors}</span> : 0}</td>
                  <td>{fmtTime(r.started_at ?? r.created_at)}</td>
                  <td>{fmtDuration(r.started_at, r.finished_at)}</td>
                  <td className="muted">
                    {r.trigger === 'schedule' ? '定时' : r.trigger === 'cli' ? '命令行' : r.trigger === 'workflow' ? '工作流' : '手动'}
                  </td>
                  <td className="actions" onClick={(e) => e.stopPropagation()}>
                    {isActive(r.status) && (
                      <>
                        <button className="btn sm icon" title="查看实时画面" aria-label="查看实时画面" onClick={() => go('live', r.id)}>
                          <MonitorPlay size={14} />
                        </button>{' '}
                        <button className="btn sm icon danger" title="取消" aria-label="取消运行" onClick={() => void act(() => api.cancelRun(r.id))}>
                          <Square size={14} />
                        </button>
                      </>
                    )}
                    {(r.status === 'failed' || r.status === 'cancelled') && (
                      <button
                        className="btn sm icon"
                        title="继续运行（保留已抓条目）"
                        aria-label="继续运行"
                        onClick={() => void act(() => api.resumeRun(r.id), '已重新排队')}
                      >
                        <RotateCcw size={14} />
                      </button>
                    )}
                    {!isActive(r.status) && (
                      <>
                        {' '}
                        <button
                          className="btn sm icon danger"
                          title="删除记录和结果文件"
                          aria-label="删除运行"
                          onClick={() => {
                            if (!window.confirm(`删除这次运行及其结果文件？\n${r.id}`)) return
                            if (selected === r.id) go('runs')
                            void act(() => api.deleteRun(r.id))
                          }}
                        >
                          <Trash2 size={14} />
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {runs.length === 0 && <div className="empty">还没有运行记录。在“任务”里运行一个任务。</div>}
        </div>
        {run && <Detail key={run.id} run={run} go={go} />}
      </div>
    </>
  )
}

function Detail({ run, go }: { run: Run; go: Shared['go'] }) {
  const [tab, setTab] = useState<Tab>('items')
  const [reviewBadge, setReviewBadge] = useState(0)
  const [folderMsg, setFolderMsg] = useState<string | null>(null)
  const [mergedWorkbook, setMergedWorkbook] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    if (run.task_file !== 'sheet-merge.yaml') {
      setMergedWorkbook(null)
      return
    }
    api.artifacts(run.id).then((files) => {
      if (!live) return
      const result = files.find((file) => file.kind === 'downloads' && /_比价整合\.(?:xlsx|xlsm)$/i.test(file.name))
      setMergedWorkbook(result?.name ?? null)
    }).catch(() => { if (live) setMergedWorkbook(null) })
    return () => { live = false }
  }, [run.id, run.status, run.task_file])
  const openFolder = useCallback(
    (file?: string) => {
      setFolderMsg('正在打开文件夹…')
      api
        .openFolder(run.id, file)
        .then(() => setFolderMsg('已打开输出文件夹'))
        .catch((e: Error) => setFolderMsg(`打开失败：${e.message}`))
    },
    [run.id],
  )
  useEffect(() => {
    if (!folderMsg) return
    const t = setTimeout(() => setFolderMsg(null), 4000)
    return () => clearTimeout(t)
  }, [folderMsg])
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', borderTop: '1px solid var(--line)' }}>
      <div className="stats">
        <div>
          <b>{run.items}</b>
          <span>条目</span>
        </div>
        <div>
          <b>{run.pages}</b>
          <span>列表页</span>
        </div>
        <div>
          <b style={{ color: run.errors ? 'var(--bad)' : undefined }}>{run.errors}</b>
          <span>错误</span>
        </div>
        <div style={{ minWidth: 0 }}>
          <b style={{ fontSize: 13 }}>
            <StatusTag status={run.status} />
          </b>
          <span className="mono">{run.id}</span>
        </div>
        <span style={{ flex: 1 }} />
      </div>
      <div className="result-download">
        <div className="result-download-label">
          <Download size={16} />
          <span>{mergedWorkbook ? '下载整合后的原表' : '下载结果表格'}</span>
        </div>
        {mergedWorkbook && (
          <a
            className="btn primary"
            href={api.artifactUrl(run.id, { kind: 'downloads', name: mergedWorkbook })}
            download
            onClick={() => setTimeout(() => openFolder(`downloads/${mergedWorkbook}`), 300)}
          >
            <Download size={15} /> 下载整合 Excel
          </a>
        )}
        <a
          className={mergedWorkbook ? 'btn' : 'btn primary'}
          href={api.downloadUrl(run.id, 'csv')}
          download
          onClick={() => setTimeout(() => openFolder('items.csv'), 300)}
        >
          <Download size={15} /> {mergedWorkbook ? '下载节点记录 CSV' : '下载 CSV'}
        </a>
        <a className="btn" href={api.downloadUrl(run.id, 'jsonl')} download onClick={() => setTimeout(() => openFolder('items.jsonl'), 300)}>
          <Download size={15} /> 下载 JSONL
        </a>
        <button className="btn" onClick={() => openFolder(mergedWorkbook ? `downloads/${mergedWorkbook}` : 'items.csv')}>
          <FolderOpen size={15} /> 打开所在文件夹
        </button>
        {folderMsg && <span className="result-download-msg">{folderMsg}</span>}
      </div>
      {run.error && (
        <div className="problems" style={{ maxHeight: 60 }}>
          {run.error}
        </div>
      )}
      <div className="tabs" role="tablist">
        {(['items', 'review', 'logs', 'files'] as Tab[]).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
            {t === 'items' ? '结果' : t === 'review' ? `复核${reviewBadge > 0 ? ` (${reviewBadge})` : ''}` : t === 'logs' ? '日志' : '截图与文件'}
          </button>
        ))}
      </div>
      {tab === 'items' && <Items run={run} />}
      {tab === 'review' && (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          {run.trigger === 'workflow' && (
            <div className="statusline">
              <span>这次运行由工作流触发，请在工作流页点击黄色的节点来复核。</span>
              <button className="btn sm" onClick={() => go('workflows')}>
                打开工作流
              </button>
            </div>
          )}
          <ReviewPanel runId={run.id} readOnly={run.trigger === 'workflow'} onPending={setReviewBadge} />
        </div>
      )}
      {tab === 'logs' && <Logs run={run} />}
      {tab === 'files' && <Files run={run} />}
    </div>
  )
}

const PAGE = 200

function cell(v: unknown): string {
  if (v == null) return ''
  if (Array.isArray(v)) return v.join(' | ')
  return typeof v === 'object' ? JSON.stringify(v) : String(v)
}

function Items({ run }: { run: Run }) {
  const [rows, setRows] = useState<Record<string, unknown>[]>([])
  const [total, setTotal] = useState(0)
  const [offset, setOffset] = useState(0)
  const [err, setErr] = useState<string | null>(null)

  const load = useCallback(() => {
    api
      .items(run.id, offset, PAGE)
      .then((r) => {
        setRows(r.items)
        setTotal(r.total)
        setErr(null)
      })
      .catch((e) => setErr(errorText(e)))
  }, [run.id, offset])

  // Refresh while the run is going: whenever the counter moves, reload the visible page.
  useEffect(load, [load, run.items, run.status])

  const cols = Array.from(new Set(rows.flatMap((r) => Object.keys(r)))).filter((c) => !c.startsWith('_') || c === '_url')
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', background: 'var(--panel)' }}>
        {err && <div className="problems">{err}</div>}
        <table className="grid">
          <thead>
            <tr>
              <th className="num">#</th>
              {cols.map((c) => (
                <th key={c}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={offset + i}>
                <td className="num muted">{offset + i + 1}</td>
                {cols.map((c) => (
                  <td key={c} title={cell(r[c])}>
                    {cell(r[c])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && !err && <div className="empty">{isActive(run.status) ? '等待第一批结果…' : '这次运行没有结果。'}</div>}
      </div>
      {total > PAGE && (
        <div className="statusline">
          <span>
            {offset + 1} - {Math.min(total, offset + PAGE)} / {total}
          </span>
          <button className="btn sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
            上一页
          </button>
          <button className="btn sm" disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>
            下一页
          </button>
        </div>
      )}
    </div>
  )
}

function Logs({ run }: { run: Run }) {
  const [lines, setLines] = useState<LogEntry[]>([])
  const box = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  useEffect(() => {
    let alive = true
    api
      .logs(run.id)
      .then((l) => alive && setLines(l))
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [run.id])

  useEvents({
    onLog: (id, entry) => {
      if (id === run.id) setLines((l) => (l.length > 2000 ? [...l.slice(-1500), entry] : [...l, entry]))
    },
    onReconnect: () => void api.logs(run.id).then(setLines).catch(() => undefined),
  })

  useEffect(() => {
    const el = box.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [lines])

  return (
    <div
      ref={box}
      className="logbox"
      onScroll={(e) => {
        const el = e.currentTarget
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
      }}
    >
      {lines.length === 0 && <span className="ts">暂无日志</span>}
      {lines.map((l, i) => (
        <div key={i} className={l.level}>
          <span className="ts">{new Date(l.ts).toLocaleTimeString()}</span>
          {l.message}
        </div>
      ))}
    </div>
  )
}

function Files({ run }: { run: Run }) {
  const [files, setFiles] = useState<Artifact[]>([])
  useEffect(() => {
    api
      .artifacts(run.id)
      .then(setFiles)
      .catch(() => undefined)
  }, [run.id, run.status])
  const shots = files.filter((f) => f.kind === 'screenshots')
  const others = files.filter((f) => f.kind !== 'screenshots')
  return (
    <div style={{ flex: 1, minHeight: 0, overflow: 'auto', background: 'var(--panel)' }}>
      {files.length === 0 && <div className="empty">没有截图或文件。</div>}
      {shots.length > 0 && (
        <div className="thumbs">
          {shots.map((f) => (
            <a key={f.name} href={api.artifactUrl(run.id, f)} target="_blank" rel="noreferrer" title={f.name}>
              <img src={api.artifactUrl(run.id, f)} alt={f.name} loading="lazy" />
              <span>{f.name}</span>
            </a>
          ))}
        </div>
      )}
      {others.length > 0 && (
        <table className="grid">
          <tbody>
            {others.map((f) => (
              <tr key={f.kind + f.name}>
                <td className="muted" style={{ width: 90 }}>
                  {f.kind === 'html' ? '页面快照' : '下载文件'}
                </td>
                <td>
                  <a href={api.artifactUrl(run.id, f)} target="_blank" rel="noreferrer">
                    {f.name}
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
