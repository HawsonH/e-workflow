import cron, { type ScheduledTask } from 'node-cron'
import type { ScheduleRow, Store } from './db'
import type { Manager } from './manager'
import { errMsg, HttpError } from './util'

export function assertCron(expr: string): void {
  if (typeof expr !== 'string' || !cron.validate(expr)) throw new HttpError(400, `invalid cron expression: ${String(expr).slice(0, 80)}`)
}

/** Keeps one node-cron job per enabled schedule row. Overlapping runs of the same task are skipped. */
export class Scheduler {
  private jobs = new Map<number, ScheduledTask>()

  constructor(
    private store: Store,
    private manager: Manager,
    private onLog: (msg: string) => void = () => undefined,
  ) {}

  start(): void {
    for (const s of this.store.listSchedules()) if (s.enabled === 1) this.arm(s)
  }

  private arm(s: ScheduleRow): void {
    this.disarm(s.id)
    const job = cron.schedule(
      s.cron,
      () => {
        if (this.manager.hasPending(s.task_file)) {
          this.onLog(`schedule ${s.id}: ${s.task_file} is still queued or running, skipping this tick`)
          return
        }
        try {
          this.manager.enqueue({ file: s.task_file, trigger: 'schedule' })
          this.store.touchSchedule(s.id)
        } catch (e) {
          this.onLog(`schedule ${s.id}: could not start ${s.task_file}: ${errMsg(e)}`)
        }
      },
      { name: `schedule-${s.id}`, noOverlap: true },
    )
    this.jobs.set(s.id, job)
  }

  private disarm(id: number): void {
    const job = this.jobs.get(id)
    if (!job) return
    this.jobs.delete(id)
    void Promise.resolve(job.destroy()).catch(() => undefined)
  }

  list(): (ScheduleRow & { next_run_at: string | null })[] {
    return this.store.listSchedules().map((s) => ({
      ...s,
      next_run_at: this.jobs.get(s.id)?.getNextRun()?.toISOString() ?? null,
    }))
  }

  create(file: string, expr: string, enabled = true): ScheduleRow {
    assertCron(expr)
    this.manager.tasks.load(file)
    const row = this.store.insertSchedule(file, expr, enabled)
    if (enabled) this.arm(row)
    return row
  }

  update(id: number, patch: { cron?: string; enabled?: boolean }): ScheduleRow {
    if (patch.cron !== undefined) assertCron(patch.cron)
    const row = this.store.updateSchedule(id, patch)
    if (!row) throw new HttpError(404, 'schedule not found')
    if (row.enabled === 1) this.arm(row)
    else this.disarm(id)
    return row
  }

  remove(id: number): void {
    if (!this.store.getSchedule(id)) throw new HttpError(404, 'schedule not found')
    this.disarm(id)
    this.store.deleteSchedule(id)
  }

  async stop(): Promise<void> {
    for (const id of [...this.jobs.keys()]) this.disarm(id)
  }
}
