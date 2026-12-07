import { useEffect, useRef } from 'react'
import type { LogEntry } from './api'

export interface Handlers {
  onRun?: (id: string) => void
  onLog?: (id: string, entry: LogEntry) => void
  onPage?: (id: string) => void
  onWorkflow?: (id: string) => void
  onReconnect?: () => void
}

/** One server-sent-events stream for the whole console. Handlers are read through a ref, so they may change freely. */
export function useEvents(handlers: Handlers): void {
  const ref = useRef(handlers)
  ref.current = handlers
  useEffect(() => {
    let es: EventSource | null = null
    let timer: number | undefined
    let closed = false
    let first = true
    const connect = () => {
      es = new EventSource('/api/events')
      es.addEventListener('hello', () => {
        if (!first) ref.current.onReconnect?.()
        first = false
      })
      es.addEventListener('run', (e) => ref.current.onRun?.(JSON.parse((e as MessageEvent).data).id))
      es.addEventListener('page', (e) => ref.current.onPage?.(JSON.parse((e as MessageEvent).data).id))
      es.addEventListener('workflow', (e) => ref.current.onWorkflow?.(JSON.parse((e as MessageEvent).data).id))
      es.addEventListener('log', (e) => {
        const d = JSON.parse((e as MessageEvent).data)
        ref.current.onLog?.(d.id, d.entry)
      })
      es.onerror = () => {
        es?.close()
        if (!closed) timer = window.setTimeout(connect, 2000)
      }
    }
    connect()
    return () => {
      closed = true
      window.clearTimeout(timer)
      es?.close()
    }
  }, [])
}
