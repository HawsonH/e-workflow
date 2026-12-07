export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: unknown,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export const nowIso = (): string => new Date().toISOString()

/** Sleep that resolves early when the signal aborts. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

const pad = (n: number) => String(n).padStart(2, '0')

/** Run ids sort by time and stay readable: 20260101-083000-slug-a1b2 */
export function newRunId(taskName: string): string {
  const d = new Date()
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  const slug =
    taskName
      .toLowerCase()
      .replace(/[^\w\u4e00-\u9fa5]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 30) || 'task'
  const rand = Math.random().toString(36).slice(2, 6)
  return `${stamp}-${slug}-${rand}`
}
