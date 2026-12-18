import { AlertCircle, ClipboardCheck, ImageIcon, KeyRound } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api, fmtTime, type WorkflowRun } from '../api'
import type { Shared } from '../App'
import { errorText } from '../ui'
import { timeLeft } from './ReviewPanel'
import { LoginDialog } from './LoginDialog'
import { goToLogin } from './loginStatus'
import { ReviewPanel } from './ReviewPanel'
import { Dialog } from '../ui'
import { loadStandaloneReviews } from './standaloneReviews'

const POLL_MS = 4000

interface PendingItem {
  workflowRunId: string
  workflowName: string
  nodeId: string
  task: string
  runId: string
  kind: 'annotate' | 'review' | 'skuDuplicate'
  pending: number
  total: number
  deadline: string | null
  createdAt: string
}

function itemsFrom(runs: WorkflowRun[]): PendingItem[] {
  const out: PendingItem[] = []
  for (const run of runs) {
    if (run.status !== 'running') continue
    for (const node of run.nodes) {
      if (!node.review || !node.run_id) continue
      out.push({
        workflowRunId: run.id,
        workflowName: run.workflow_name || run.workflow_file,
        nodeId: node.id,
        task: node.task,
        runId: node.run_id,
        kind: node.review.kind === 'annotate' ? 'annotate' : node.review.kind === 'skuDuplicate' ? 'skuDuplicate' : 'review',
        pending: node.review.pending,
        total: node.review.total,
        deadline: node.review.deadline,
        createdAt: run.created_at,
      })
    }
  }
  return out
}

/** Everything in the running workflows right now that is waiting on a person: priceMatch rows
 *  waiting on 同款 annotation, and ozon candidates waiting on a 复核 decision. Both are surfaced
 *  here so this is the one place to check for anything that needs a human. */
export function PendingPage({ go, toast }: Shared) {
  const [runs, setRuns] = useState<WorkflowRun[] | null>(null)
  const [standalone, setStandalone] = useState<PendingItem[]>([])
  const [err, setErr] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [loginProfile, setLoginProfile] = useState<string | null>(null)
  const [skuReview, setSkuReview] = useState<string | null>(null)
  const [reviewItem, setReviewItem] = useState<PendingItem | null>(null)

  const load = useCallback(() => {
    Promise.all([api.workflowRuns(undefined, 200), loadStandaloneReviews()])
      .then(([r, reviews]) => {
        setRuns(r)
        setStandalone(reviews.map(({ run, state }) => ({
          workflowRunId: run.id, workflowName: run.task_name, nodeId: run.task_name, task: run.task_file,
          runId: run.id, kind: state.action === 'skuDuplicate' ? 'skuDuplicate' : 'review',
          pending: state.candidates.filter((candidate) => candidate.decision === 'pending').length,
          total: state.candidates.length, deadline: state.deadline ?? null, createdAt: run.created_at,
        })))
        setErr(null)
      })
      .catch((e) => setErr(errorText(e)))
  }, [])

  useEffect(load, [load])
  useEffect(() => {
    const t = window.setInterval(load, POLL_MS)
    return () => window.clearInterval(t)
  }, [load])
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [])

  if (err) return <div className="problems">{err}</div>
  if (runs === null) return <div className="empty">加载中…</div>

  const items = [...itemsFrom(runs), ...standalone].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const annotate = items.filter((i) => i.kind === 'annotate')
  const review = items.filter((i) => i.kind === 'review')
  const duplicates = items.filter((i) => i.kind === 'skuDuplicate')
  const logins = runs.filter((r) => r.status === 'running').flatMap((r) => r.nodes.filter((n) => n.login).map((n) => ({ run: r, node: n, login: n.login! })))

  const openAnnotate = (i: PendingItem) => go('annotate', i.runId)
  const closeReview = () => { setReviewItem(null); load() }

  return (
    <>
      <div className="bar">
        <h1>待处理</h1>
        <span className="muted">
          {items.length + logins.length === 0 ? '当前没有需要人工介入的节点' : `共 ${items.length + logins.length} 处需要你介入`}
        </span>
      </div>
      <div className="content" style={{ flexDirection: 'column', gap: 16, padding: 16, overflow: 'auto' }}>
        {items.length + logins.length === 0 && (
          <div className="empty">
            没有任务在等人工操作。需要标注或复核的任务会出现在这里。
          </div>
        )}
        {logins.length > 0 && <section>
          <h2 className="pending-group-title"><KeyRound size={15} /> 待登录（{logins.length}）</h2>
          <div className="pending-list">{logins.map(({ run, node, login }) => <button key={`${run.id}:${node.id}`} className="pending-card" onClick={() => {
            if (!/^https?:\/\//i.test(login.url)) { setLoginProfile(login.profile); return }
            void goToLogin(login.profile, login.url).catch((e) => toast(errorText(e), true))
          }}>
            <span className="pending-card-title">{run.workflow_name || run.workflow_file}</span>
            <span className="muted">{node.task} · {login.label}</span><span className="tag warn">去登录</span>
          </button>)}</div>
        </section>}
        {duplicates.length > 0 && <section>
          <h2 className="pending-group-title"><ClipboardCheck size={15} /> 重复 SKU 待确认（{duplicates.length}）</h2>
          <div className="pending-list">{duplicates.map((i) => <button key={i.workflowRunId + ':' + i.nodeId} className="pending-card" onClick={() => setSkuReview(i.runId)}><span className="pending-card-title">{i.workflowName}</span><span className="tag warn">{i.pending} 个商品待确认</span></button>)}</div>
        </section>}
        {annotate.length > 0 && (
          <section>
            <h2 className="pending-group-title">
              <ImageIcon size={15} /> 待标注或人工处理（{annotate.length}）
            </h2>
            <div className="pending-list">
              {annotate.map((i) => (
                <button key={`${i.workflowRunId}:${i.nodeId}`} className="pending-card" onClick={() => openAnnotate(i)}>
                  <span className="pending-card-title">{i.workflowName}</span>
                  <span className="muted">
                    {i.task} · {fmtTime(i.createdAt)}
                  </span>
                  <span className="tag warn">
                    待处理 {i.pending} 行 / 共 {i.total} 个商品
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}
        {review.length > 0 && (
          <section>
            <h2 className="pending-group-title">
              <ClipboardCheck size={15} /> 待复核候选商品（{review.length}）
            </h2>
            <div className="pending-list">
              {review.map((i) => {
                const left = timeLeft(i.deadline, now)
                return (
                  <button key={`${i.workflowRunId}:${i.nodeId}`} className="pending-card" onClick={() => setReviewItem(i)}>
                    <span className="pending-card-title">{i.workflowName}</span>
                    <span className="muted">
                      {i.task} · {fmtTime(i.createdAt)}
                    </span>
                    <span className="tag warn">
                      待复核 {i.pending} / {i.total} 条
                      {left && (
                        <>
                          {' '}
                          <AlertCircle size={12} /> 剩余 {left}
                        </>
                      )}
                    </span>
                  </button>
                )
              })}
            </div>
          </section>
        )}
      </div>
      {loginProfile !== null && <LoginDialog profiles={[]} initialProfile={loginProfile} onCancel={() => setLoginProfile(null)} onOpened={(id) => { setLoginProfile(null); go('live', id) }} toast={toast} />}
      {skuReview && <Dialog title="重复 SKU 确认" wide onClose={() => setSkuReview(null)} actions={<button className="btn" onClick={() => setSkuReview(null)}>关闭</button>}><ReviewPanel runId={skuReview} /></Dialog>}
      {reviewItem && <Dialog title={`复核 ${reviewItem.nodeId}`} wide onClose={closeReview} actions={<button className="btn" onClick={closeReview}>关闭</button>}><ReviewPanel key={reviewItem.runId} runId={reviewItem.runId} onPending={load} /></Dialog>}
    </>
  )
}
