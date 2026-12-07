import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { rowsToCsv } from './csv'

export type Item = Record<string, unknown>

export function safeArtifactName(name: string): string {
  const cleaned = name.replace(/[^\w.\u4e00-\u9fa5-]+/g, '_').replace(/^\.+/, '')
  return cleaned.slice(0, 80) || 'file'
}

/**
 * Build a `Content-Disposition` header value for a possibly non-ASCII file name.
 * HTTP header values must stay ASCII, so this keeps an ASCII fallback in `filename`
 * (for old clients) and carries the real name, percent-encoded, in `filename*`
 * (RFC 5987) so browsers still show the original Chinese name when saving.
 */
export function contentDisposition(name: string, disposition: 'attachment' | 'inline' = 'attachment'): string {
  const asciiFallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'") || 'file'
  const encoded = encodeURIComponent(name).replace(/['()]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`
}

export const ARTIFACT_KINDS = ['screenshots', 'html', 'downloads'] as const
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]

/** Everything a run writes lives in one directory. */
export class RunFiles {
  constructor(readonly dir: string) {}

  get itemsPath() {
    return join(this.dir, 'items.jsonl')
  }
  get csvPath() {
    return join(this.dir, 'items.csv')
  }
  get metaPath() {
    return join(this.dir, 'meta.json')
  }
  get errorsPath() {
    return join(this.dir, 'errors.jsonl')
  }
  get logPath() {
    return join(this.dir, 'run.log')
  }

  init(): void {
    for (const k of ARTIFACT_KINDS) mkdirSync(join(this.dir, k), { recursive: true })
  }

  artifactPath(kind: ArtifactKind, name: string): string {
    mkdirSync(join(this.dir, kind), { recursive: true })
    return join(this.dir, kind, safeArtifactName(name))
  }

  listArtifacts(): { kind: ArtifactKind; name: string }[] {
    const out: { kind: ArtifactKind; name: string }[] = []
    for (const kind of ARTIFACT_KINDS) {
      const d = join(this.dir, kind)
      if (!existsSync(d)) continue
      for (const name of readdirSync(d).sort()) out.push({ kind, name })
    }
    return out
  }

  appendItem(item: Item): void {
    appendFileSync(this.itemsPath, JSON.stringify(item) + '\n')
  }

  readItems(): Item[] {
    if (!existsSync(this.itemsPath)) return []
    const items: Item[] = []
    for (const line of readFileSync(this.itemsPath, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        items.push(JSON.parse(line) as Item)
      } catch {
        /* a half written last line after a crash is skipped */
      }
    }
    return items
  }

  /** Keys of items finished in an earlier attempt of this run. */
  loadKeys(): Set<string> {
    const keys = new Set<string>()
    for (const it of this.readItems()) if (typeof it._key === 'string') keys.add(it._key)
    return keys
  }

  appendError(err: { where: string; message: string; url?: string }): void {
    appendFileSync(this.errorsPath, JSON.stringify({ at: new Date().toISOString(), ...err }) + '\n')
  }

  appendLog(level: string, message: string): void {
    appendFileSync(this.logPath, JSON.stringify({ ts: Date.now(), level, message }) + '\n')
  }

  readLog(tail = 500): { ts: number; level: string; message: string }[] {
    if (!existsSync(this.logPath)) return []
    const lines = readFileSync(this.logPath, 'utf8').split('\n').filter(Boolean)
    const out: { ts: number; level: string; message: string }[] = []
    for (const l of lines.slice(-tail)) {
      try {
        out.push(JSON.parse(l))
      } catch {
        /* ignore */
      }
    }
    return out
  }

  writeMeta(meta: unknown): void {
    writeFileSync(this.metaPath, JSON.stringify(meta, null, 2))
  }

  finalizeCsv(): void {
    writeFileSync(this.csvPath, rowsToCsv(this.readItems()))
  }
}
