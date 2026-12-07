import { mkdirSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { HttpError } from './util'

export interface Paths {
  root: string
  tasks: string
  workflows: string
  sheets: string
  images: string
  profiles: string
  extProfiles: string
  runs: string
  data: string
  web: string
  db: string
}

export function createPaths(root: string): Paths {
  const r = resolve(root)
  return {
    root: r,
    tasks: join(r, 'tasks'),
    workflows: join(r, 'workflows'),
    sheets: join(r, 'sheets'),
    // Images uploaded from the console (drag-and-drop or file-picker on an `image` input), named by upload time.
    images: join(r, 'images'),
    profiles: join(r, 'profiles'),
    // One Chromium user-data-dir per ozon task profile, so a manual login survives between runs.
    // Separate from `profiles/`, which holds Playwright storageState JSON, not a full browser profile.
    extProfiles: join(r, 'ext-profiles'),
    runs: join(r, 'runs'),
    data: join(r, 'data'),
    web: join(r, 'apps', 'web', 'dist'),
    db: join(r, 'data', 'webspider.db'),
  }
}

/** apps/server/src -> project root */
export const defaultRoot = process.env.WEBSPIDER_HOME ?? resolve(import.meta.dirname, '..', '..', '..')

export function ensureDirs(p: Paths): void {
  for (const d of [p.tasks, p.workflows, p.sheets, p.images, p.profiles, p.extProfiles, p.runs, p.data]) mkdirSync(d, { recursive: true })
}

export const SAFE_NAME = /^[\w\u4e00-\u9fa5][\w.\u4e00-\u9fa5-]{0,79}$/

/** A path from a task file: absolute stays as it is, a relative one is read from the project folder, not from wherever the server was started. */
export function fromRoot(paths: Paths, p: string): string {
  return isAbsolute(p) ? p : resolve(paths.root, p)
}
export const TASK_FILE = /^[\w\u4e00-\u9fa5][\w.\u4e00-\u9fa5-]{0,79}\.ya?ml$/i
export const WORKFLOW_FILE = /^[\w\u4e00-\u9fa5][\w.\u4e00-\u9fa5-]{0,79}\.json$/i
/** A spreadsheet in the sheets folder. Spaces and brackets are fine (Excel files have them); path characters, a leading dot and Excel's "~$" lock files are not. */
export const SHEET_FILE = /^[^\\/:*?"<>|\u0000-\u001f.~][^\\/:*?"<>|\u0000-\u001f]{0,119}\.(?:xlsx|xlsm|xls|csv)$/i
/** An uploaded image in the images folder: same rules as a spreadsheet name, common bitmap extensions only. */
export const IMAGE_FILE = /^[^\\/:*?"<>|\u0000-\u001f.~][^\\/:*?"<>|\u0000-\u001f]{0,119}\.(?:jpe?g|png|webp|gif|bmp)$/i

/** Join a user supplied name onto a base directory, refusing anything that could leave it. */
export function safeFile(base: string, name: string, pattern: RegExp): string {
  if (typeof name !== 'string' || !pattern.test(name) || name.includes('..')) {
    throw new HttpError(400, `invalid name: ${String(name).slice(0, 80)}`)
  }
  const full = resolve(base, name)
  if (!full.startsWith(resolve(base) + sep)) throw new HttpError(400, 'invalid path')
  return full
}
