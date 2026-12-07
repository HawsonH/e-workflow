import { existsSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAX_IMAGE_BYTES, sniffMime } from './image-sniff'
import { IMAGE_FILE, type Paths, safeFile } from './paths'
import { HttpError } from './util'

export interface ImageInfo {
  file: string
  size: number
  modifiedAt: string
}

const EXT_OF_MIME: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }

/**
 * The images uploaded from the console (drag-and-drop or the file picker on an `image` input). Each upload is
 * sniffed by its bytes, same as `loadImage` does when a run later reads the file, so a rejected format never
 * gets to look like a successful upload. Saved under a timestamped name so repeated drops never collide.
 */
export class ImageLibrary {
  constructor(private paths: Paths) {}

  pathOf(file: string): string {
    return safeFile(this.paths.images, file, IMAGE_FILE)
  }

  list(): ImageInfo[] {
    if (!existsSync(this.paths.images)) return []
    return readdirSync(this.paths.images)
      .filter((f) => IMAGE_FILE.test(f))
      .sort()
      .map((file) => {
        const st = statSync(join(this.paths.images, file))
        return { file, size: st.size, modifiedAt: new Date(st.mtimeMs).toISOString() }
      })
  }

  /** Checks the bytes are really a JPEG/PNG/WebP, then saves under a name derived from the original one. */
  save(originalName: string, data: Buffer): ImageInfo {
    if (data.length > MAX_IMAGE_BYTES) throw new HttpError(413, `图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB`)
    const mime = sniffMime(data)
    if (!mime) throw new HttpError(422, '不支持的图片格式，只接受 JPEG、PNG 或 WebP')
    const stem = originalName.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 60) || 'image'
    const file = `${Date.now()}-${stem}${EXT_OF_MIME[mime]}`
    const p = safeFile(this.paths.images, file, IMAGE_FILE)
    writeFileSync(p, data)
    const st = statSync(p)
    return { file, size: st.size, modifiedAt: new Date(st.mtimeMs).toISOString() }
  }

  remove(file: string): void {
    const p = this.pathOf(file)
    if (!existsSync(p)) throw new HttpError(404, `找不到图片文件：${file}`)
    unlinkSync(p)
  }
}
