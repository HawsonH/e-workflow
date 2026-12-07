import { Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api, fmtTime, type Schedule, type TaskInfo } from '../api'
import type { Shared } from '../App'
import { errorText } from '../ui'

const PRESETS: { label: string; cron: string }[] = [
  { label: '每小时', cron: '0 * * * *' },
  { label: '每天 08:00', cron: '0 8 * * *' },
  { label: '每天 23:30', cron: '30 23 * * *' },
  { label: '每周一 09:00', cron: '0 9 * * 1' },
]

export function SchedulesPage({ toast, go }: Shared) {
  const [list, setList] = useState<Schedule[]>([])
  const [tasks, setTasks] = useState<TaskInfo[]>([])
  const [file, setFile] = useState('')
  const [cron, setCron] = useState('0 8 * * *')

  const reload = useCallback(async () => {
    try {
      setList(await api.schedules())
    } catch (e) {
      toast(errorText(e), true)
    }
  }, [toast])

  useEffect(() => {
    void reload()
    api
      .tasks()
      .then((t) => {
        const valid = t.filter((x) => x.valid)
        setTasks(valid)
        setFile((f) => f || valid[0]?.file || '')
      })
      .catch(() => undefined)
  }, [reload])

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn()
      await reload()
    } catch (e) {
      toast(errorText(e), true)
    }
  }

  return (
    <>
      <div className="bar">
        <h1>定时</h1>
        <span className="muted">按本机时区执行；同一任务上次还没跑完时会跳过本次。</span>
      </div>
      <div className="content">
        <div className="panel" style={{ marginBottom: 16 }}>
          <header>新增定时</header>
          <div style={{ display: 'flex', gap: 8, padding: 12, flexWrap: 'wrap', alignItems: 'center' }}>
            <select className="field" value={file} onChange={(e) => setFile(e.target.value)} aria-label="任务">
              {tasks.length === 0 && <option value="">没有可用任务</option>}
              {tasks.map((t) => (
                <option key={t.file} value={t.file}>
                  {t.name ?? t.file}
                </option>
              ))}
            </select>
            <input className="field mono" value={cron} onChange={(e) => setCron(e.target.value)} aria-label="cron 表达式" style={{ width: 150 }} />
            <select className="field" value="" onChange={(e) => e.target.value && setCron(e.target.value)} aria-label="常用时间">
              <option value="">常用时间…</option>
              {PRESETS.map((p) => (
                <option key={p.cron} value={p.cron}>
                  {p.label}
                </option>
              ))}
            </select>
            <button className="btn primary" disabled={!file || !cron.trim()} onClick={() => void act(() => api.createSchedule(file, cron.trim()))}>
              <Plus size={15} /> 添加
            </button>
          </div>
        </div>

        <div className="panel">
          <table className="grid">
            <thead>
              <tr>
                <th>任务</th>
                <th>cron</th>
                <th>下次运行</th>
                <th>上次触发</th>
                <th>启用</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.map((s) => (
                <tr key={s.id}>
                  <td>{s.task_file}</td>
                  <td className="mono">{s.cron}</td>
                  <td>{s.next_run_at ? fmtTime(s.next_run_at) : '-'}</td>
                  <td>{fmtTime(s.last_run_at)}</td>
                  <td>
                    <input
                      type="checkbox"
                      checked={s.enabled === 1}
                      aria-label={`启用 ${s.task_file}`}
                      onChange={(e) => void act(() => api.patchSchedule(s.id, { enabled: e.target.checked }))}
                    />
                  </td>
                  <td className="actions">
                    <button className="btn sm" onClick={() => go('runs')}>
                      运行记录
                    </button>{' '}
                    <button
                      className="btn sm icon danger"
                      title="删除"
                      aria-label="删除定时"
                      onClick={() => window.confirm('删除这条定时？') && void act(() => api.deleteSchedule(s.id))}
                    >
                      <Trash2 size={14} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {list.length === 0 && <div className="empty">还没有定时任务。</div>}
        </div>
      </div>
    </>
  )
}
