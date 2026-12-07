import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
export type Trigger = 'manual' | 'schedule' | 'cli' | 'workflow'

export interface RunRow {
  id: string
  task_file: string
  task_name: string
  status: RunStatus
  trigger: Trigger
  headless: number
  items: number
  pages: number
  errors: number
  error: string | null
  options: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
}

export interface ScheduleRow {
  id: number
  task_file: string
  cron: string
  enabled: number
  last_run_at: string | null
  created_at: string
}

export interface WorkflowRunRow {
  id: string
  workflow_file: string
  workflow_name: string
  status: RunStatus
  trigger: Trigger
  options: string | null
  /** JSON: the workflow as it was when the run started. */
  definition: string
  /** JSON: one state object per node. */
  nodes: string
  error: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
}

export class Store {
  readonly db: DatabaseSync

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        task_file TEXT NOT NULL,
        task_name TEXT NOT NULL,
        status TEXT NOT NULL,
        trigger TEXT NOT NULL,
        headless INTEGER NOT NULL DEFAULT 1,
        items INTEGER NOT NULL DEFAULT 0,
        pages INTEGER NOT NULL DEFAULT 0,
        errors INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        options TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS runs_created ON runs (created_at DESC);
      CREATE TABLE IF NOT EXISTS schedules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_file TEXT NOT NULL,
        cron TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workflow_runs (
        id TEXT PRIMARY KEY,
        workflow_file TEXT NOT NULL,
        workflow_name TEXT NOT NULL,
        status TEXT NOT NULL,
        trigger TEXT NOT NULL,
        options TEXT,
        definition TEXT NOT NULL,
        nodes TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS workflow_runs_created ON workflow_runs (created_at DESC);
    `)
  }

  close(): void {
    this.db.close()
  }

  /** A server that died mid run leaves rows stuck in running/queued. */
  failInterrupted(): number {
    const r = this.db
      .prepare(
        `UPDATE runs SET status='failed', error='server stopped before the run finished', finished_at=?
         WHERE status IN ('queued','running')`,
      )
      .run(new Date().toISOString())
    return Number(r.changes)
  }

  /** Workflow runs that were live when the server died: unstarted nodes are cancelled, started ones failed. */
  failInterruptedWorkflows(): number {
    const rows = this.db
      .prepare(`SELECT id, nodes FROM workflow_runs WHERE status IN ('queued','running')`)
      .all() as unknown as { id: string; nodes: string }[]
    const now = new Date().toISOString()
    for (const r of rows) {
      const nodes = (JSON.parse(r.nodes) as { status: string; finished_at?: string | null }[]).map((n) => {
        if (n.status === 'pending') return { ...n, status: 'cancelled', finished_at: now, review: null }
        if (n.status === 'queued' || n.status === 'running') return { ...n, status: 'failed', finished_at: now, review: null }
        return n
      })
      this.db
        .prepare(`UPDATE workflow_runs SET status='failed', error=?, nodes=?, finished_at=? WHERE id=?`)
        .run('server stopped before the workflow finished', JSON.stringify(nodes), now, r.id)
    }
    return rows.length
  }

  insertRun(r: {
    id: string
    task_file: string
    task_name: string
    trigger: Trigger
    headless: boolean
    options?: unknown
  }): void {
    this.db
      .prepare(
        `INSERT INTO runs (id, task_file, task_name, status, trigger, headless, options, created_at)
         VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)`,
      )
      .run(
        r.id,
        r.task_file,
        r.task_name,
        r.trigger,
        r.headless ? 1 : 0,
        r.options ? JSON.stringify(r.options) : null,
        new Date().toISOString(),
      )
  }

  markRunning(id: string): void {
    this.db.prepare(`UPDATE runs SET status='running', started_at=? WHERE id=?`).run(new Date().toISOString(), id)
  }

  requeueRun(id: string): void {
    this.db
      .prepare(`UPDATE runs SET status='queued', error=NULL, finished_at=NULL, started_at=NULL WHERE id=?`)
      .run(id)
  }

  updateProgress(id: string, p: { items: number; pages: number; errors: number }): void {
    this.db.prepare(`UPDATE runs SET items=?, pages=?, errors=? WHERE id=?`).run(p.items, p.pages, p.errors, id)
  }

  finishRun(
    id: string,
    f: { status: RunStatus; items: number; pages: number; errors: number; error?: string },
  ): void {
    this.db
      .prepare(
        `UPDATE runs SET status=?, items=?, pages=?, errors=?, error=?, finished_at=? WHERE id=?`,
      )
      .run(f.status, f.items, f.pages, f.errors, f.error ?? null, new Date().toISOString(), id)
  }

  getRun(id: string): RunRow | undefined {
    return this.db.prepare('SELECT * FROM runs WHERE id=?').get(id) as RunRow | undefined
  }

  listRuns(limit = 100, taskFile?: string): RunRow[] {
    const sql = taskFile
      ? 'SELECT * FROM runs WHERE task_file=? ORDER BY created_at DESC, id DESC LIMIT ?'
      : 'SELECT * FROM runs ORDER BY created_at DESC, id DESC LIMIT ?'
    const stmt = this.db.prepare(sql)
    return (taskFile ? stmt.all(taskFile, limit) : stmt.all(limit)) as unknown as RunRow[]
  }

  deleteRun(id: string): void {
    this.db.prepare('DELETE FROM runs WHERE id=?').run(id)
  }

  /* schedules */

  listSchedules(): ScheduleRow[] {
    return this.db.prepare('SELECT * FROM schedules ORDER BY id').all() as unknown as ScheduleRow[]
  }

  getSchedule(id: number): ScheduleRow | undefined {
    return this.db.prepare('SELECT * FROM schedules WHERE id=?').get(id) as ScheduleRow | undefined
  }

  insertSchedule(task_file: string, cron: string, enabled: boolean): ScheduleRow {
    const r = this.db
      .prepare('INSERT INTO schedules (task_file, cron, enabled, created_at) VALUES (?, ?, ?, ?)')
      .run(task_file, cron, enabled ? 1 : 0, new Date().toISOString())
    return this.getSchedule(Number(r.lastInsertRowid)) as ScheduleRow
  }

  updateSchedule(id: number, patch: { cron?: string; enabled?: boolean }): ScheduleRow | undefined {
    const cur = this.getSchedule(id)
    if (!cur) return undefined
    this.db
      .prepare('UPDATE schedules SET cron=?, enabled=? WHERE id=?')
      .run(patch.cron ?? cur.cron, (patch.enabled ?? cur.enabled === 1) ? 1 : 0, id)
    return this.getSchedule(id)
  }

  touchSchedule(id: number): void {
    this.db.prepare('UPDATE schedules SET last_run_at=? WHERE id=?').run(new Date().toISOString(), id)
  }

  deleteSchedule(id: number): void {
    this.db.prepare('DELETE FROM schedules WHERE id=?').run(id)
  }

  /* workflow runs */

  insertWorkflowRun(r: {
    id: string
    workflow_file: string
    workflow_name: string
    trigger: Trigger
    options?: unknown
    definition: unknown
    nodes: unknown
  }): void {
    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO workflow_runs (id, workflow_file, workflow_name, status, trigger, options, definition, nodes, created_at, started_at)
         VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.id,
        r.workflow_file,
        r.workflow_name,
        r.trigger,
        r.options ? JSON.stringify(r.options) : null,
        JSON.stringify(r.definition),
        JSON.stringify(r.nodes),
        now,
        now,
      )
  }

  saveWorkflowNodes(id: string, nodes: unknown): void {
    this.db.prepare('UPDATE workflow_runs SET nodes=? WHERE id=?').run(JSON.stringify(nodes), id)
  }

  /** Put a finished workflow run back in progress, for rerunning one of its nodes. The clock restarts, so the shown duration is not padded by the time it sat finished. */
  reopenWorkflowRun(id: string, nodes: unknown): void {
    this.db
      .prepare(`UPDATE workflow_runs SET status='running', error=NULL, finished_at=NULL, started_at=?, nodes=? WHERE id=?`)
      .run(new Date().toISOString(), JSON.stringify(nodes), id)
  }

  finishWorkflowRun(id: string, f: { status: RunStatus; nodes: unknown; error?: string }): void {
    this.db
      .prepare('UPDATE workflow_runs SET status=?, nodes=?, error=?, finished_at=? WHERE id=?')
      .run(f.status, JSON.stringify(f.nodes), f.error ?? null, new Date().toISOString(), id)
  }

  getWorkflowRun(id: string): WorkflowRunRow | undefined {
    return this.db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(id) as WorkflowRunRow | undefined
  }

  listWorkflowRuns(limit = 100, workflowFile?: string): WorkflowRunRow[] {
    const sql = workflowFile
      ? 'SELECT * FROM workflow_runs WHERE workflow_file=? ORDER BY created_at DESC, id DESC LIMIT ?'
      : 'SELECT * FROM workflow_runs ORDER BY created_at DESC, id DESC LIMIT ?'
    const stmt = this.db.prepare(sql)
    return (workflowFile ? stmt.all(workflowFile, limit) : stmt.all(limit)) as unknown as WorkflowRunRow[]
  }

  deleteWorkflowRun(id: string): void {
    this.db.prepare('DELETE FROM workflow_runs WHERE id=?').run(id)
  }
}
