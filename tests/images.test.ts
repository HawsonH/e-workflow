import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, type App } from '../apps/server/src/server'

// The well-known minimal 1x1 red PNG, the same fixture the Ozon image-search tests use: valid enough
// for the magic-byte sniff that both the upload route and a run's `loadImage` rely on.
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

let root: string
let app: App
let base: string

async function api(path: string, init: RequestInit = {}) {
  const res = await fetch(base + path, { ...init, headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) } })
  const text = await res.text()
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.status, json, text }
}
const uploadImage = (name: string, data: Buffer) =>
  api(`/api/images?name=${encodeURIComponent(name)}`, { method: 'POST', body: new Uint8Array(data), headers: { 'content-type': 'application/octet-stream' } })

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'webspider-images-'))
  app = await createApp(root, { concurrency: 1 })
  await app.app.listen({ host: '127.0.0.1', port: 0 })
  base = `http://127.0.0.1:${(app.app.server.address() as { port: number }).port}`
})

afterAll(async () => {
  await app?.close()
  rmSync(root, { recursive: true, force: true })
})

describe('images api (drag-and-drop / picker uploads on an `image` input)', () => {
  it('saves an uploaded image under a server-chosen name and lists it', async () => {
    const up = await uploadImage('截图.png', PNG_1X1)
    expect(up.status).toBe(201)
    expect(up.json.file).toMatch(/\.png$/i)
    expect(up.json.path).toContain(up.json.file)

    const list = await api('/api/images')
    expect(list.status).toBe(200)
    expect(list.json.map((i: { file: string }) => i.file)).toContain(up.json.file)
  })

  it('names two uploads with the same original name differently, so neither overwrites the other', async () => {
    const a = await uploadImage('same.png', PNG_1X1)
    const b = await uploadImage('same.png', PNG_1X1)
    expect(a.json.file).not.toBe(b.json.file)
  })

  it('serves the uploaded bytes back by its stored name', async () => {
    const up = await uploadImage('read-me.png', PNG_1X1)
    const res = await fetch(`${base}/api/images/${encodeURIComponent(up.json.file)}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG_1X1)
  })

  it('rejects bytes that are not a real JPEG/PNG/WebP, whatever the claimed name says', async () => {
    const res = await uploadImage('fake.png', Buffer.from('not actually an image'))
    expect(res.status).toBe(422)
  })

  it('rejects an empty body', async () => {
    const res = await uploadImage('empty.png', Buffer.alloc(0))
    expect(res.status).toBe(415)
  })

  it('deletes an uploaded image, and a second delete 404s', async () => {
    const up = await uploadImage('to-delete.png', PNG_1X1)
    expect((await api(`/api/images/${encodeURIComponent(up.json.file)}`, { method: 'DELETE' })).status).toBe(204)
    expect((await api(`/api/images/${encodeURIComponent(up.json.file)}`, { method: 'DELETE' })).status).toBe(404)
  })

  it('refuses a path that tries to leave the images folder', async () => {
    expect((await api('/api/images/%2e%2e%2fpackage.json')).status).toBe(400)
  })
})
