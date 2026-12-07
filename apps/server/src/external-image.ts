import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

/** What a cell holding a picture reference (not an embedded picture) can look like: an http(s) link to
 *  fetch, or an absolute path on this machine to read as-is. Anything else is not a usable reference. */
export type ExternalImageRef = { kind: 'url'; value: string } | { kind: 'path'; value: string }

const MAX_EXTERNAL_IMAGE_BYTES = 15 * 1024 * 1024
const FETCH_TIMEOUT_MS = 20_000

const EXT_OF_CONTENT_TYPE: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
}

/** Recognizes an http(s) URL or an absolute filesystem path; a bare filename or relative path is neither
 *  (too easy to confuse with a stray product code), so it is left alone and counted as "no image". */
export function externalImageRefOf(cellText: string): ExternalImageRef | null {
  const text = cellText.trim()
  if (text === '') return null
  if (/^https?:\/\//i.test(text)) return { kind: 'url', value: text }
  if (isAbsolute(text)) return { kind: 'path', value: text }
  return null
}

/** Whether a reference is at least worth trying: used by the row picker, which does not fetch bytes. */
export function hasExternalImage(cellText: string): boolean {
  const ref = externalImageRefOf(cellText)
  return ref !== null && (ref.kind === 'url' || existsSync(ref.value))
}

export interface FetchedImage {
  bytes: Buffer
  ext: string
}

/** Downloads or reads the bytes a cell's link/path points at. Returns null (never throws) for anything
 *  that fails: a bad URL, a 404, a non-image response, a missing file, or one over the size limit -- the
 *  caller treats that the same as "no image" and keeps the row, so one bad link cannot fail the whole run. */
export async function fetchExternalImage(ref: ExternalImageRef): Promise<FetchedImage | null> {
  if (ref.kind === 'path') {
    try {
      if (!existsSync(ref.value) || statSync(ref.value).size > MAX_EXTERNAL_IMAGE_BYTES) return null
      const bytes = await readFile(ref.value)
      const ext = /\.([A-Za-z0-9]+)$/.exec(ref.value)?.[1]?.toLowerCase() ?? 'png'
      return { bytes, ext: ext === 'jpeg' ? 'jpg' : ext }
    } catch {
      return null
    }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(ref.value, { signal: controller.signal })
    if (!res.ok) return null
    const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    const ext = EXT_OF_CONTENT_TYPE[contentType]
    if (!ext) return null
    const normalizedExt = ext === 'jpeg' ? 'jpg' : ext
    if (!['jpg', 'png', 'webp', 'gif', 'bmp'].includes(normalizedExt)) return null
    if (Number(res.headers.get('content-length')) > MAX_EXTERNAL_IMAGE_BYTES || !res.body) return null
    const chunks: Buffer[] = []
    let size = 0
    const reader = res.body.getReader()
    for (;;) {
      const { done, value: chunk } = await reader.read()
      if (done) break
      size += chunk.length
      if (size > MAX_EXTERNAL_IMAGE_BYTES) { controller.abort(); return null }
      chunks.push(Buffer.from(chunk))
    }
    if (size === 0) return null
    const buf = Buffer.concat(chunks, size)
    return { bytes: buf, ext: normalizedExt }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}
