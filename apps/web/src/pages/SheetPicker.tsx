import { Upload } from 'lucide-react'
import { type DragEvent, useCallback, useEffect, useRef, useState } from 'react'
import { api, type InputInfo, type PickKind, type SheetFile } from '../api'
import { errorText } from '../ui'

export interface SheetsState {
  files: SheetFile[]
  reload: () => void
}

const SHEETS_CHANGED = 'webspider:sheets-changed'
const MAX_SHEET_UPLOAD_BYTES = 1024 * 1024 * 1024
const MAX_SHEET_UPLOAD_LABEL = '1 GB'

/** Tells every spreadsheet list on screen that the folder changed, so a file dropped on a node shows up in the node's own list. */
const announceSheets = () => window.dispatchEvent(new Event(SHEETS_CHANGED))

/** The spreadsheets in the sheets folder. Only fetched when something on screen needs them. */
export function useSheetFiles(enabled: boolean): SheetsState {
  const [files, setFiles] = useState<SheetFile[]>([])
  const reload = useCallback(() => {
    api.sheets().then(setFiles).catch(() => undefined)
  }, [])
  useEffect(() => {
    if (enabled) reload()
  }, [enabled, reload])
  useEffect(() => {
    if (!enabled) return
    window.addEventListener(SHEETS_CHANGED, reload)
    return () => window.removeEventListener(SHEETS_CHANGED, reload)
  }, [enabled, reload])
  return { files, reload }
}
export const isRef = (s: string) => s.includes('{{')

/** The spreadsheet formats the server accepts: xlsx/xlsm (zip), legacy xls (SheetJS), and csv. */
const isSheetFile = (f: File) => /\.(?:xlsx|xlsm|xls|csv)$/i.test(f.name)

/** Matches the server's SHEET_FILE rule (paths.ts): path characters, control characters, and a leading
 *  dot/tilde are replaced so a file dropped with an awkward name (from Windows, a download, etc.) still
 *  uploads instead of failing with a naming error the person cannot see a reason for. */
export function sanitizedSheetName(name: string): string {
  let cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
  cleaned = cleaned.replace(/^[.~]+/, '_')
  cleaned = cleaned.replace(/\.{2,}/g, '_')
  const dot = cleaned.lastIndexOf('.')
  const ext = dot >= 0 ? cleaned.slice(dot) : ''
  let base = (dot >= 0 ? cleaned.slice(0, dot) : cleaned).replace(/[ .]+$/, '') || '表格'
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base)) base = `_${base}`
  const maxBase = 120 - ext.length
  return (base.length > maxBase ? base.slice(0, Math.max(1, maxBase)) : base) + ext
}

/** Whether a drag carries files, so a dragged text selection does not light up the drop target. */
const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files')

/**
 * Lets a spreadsheet be dropped on an element: spread the returned props on it. Only a supported format is taken,
 * and the first one if several are dropped. `over` is true while a file is held above the element.
 */
export function useSheetDrop(onUploaded: (file: string) => void, onError: (text: string) => void) {
  const [over, setOver] = useState(false)
  const [busy, setBusy] = useState(false)
  const depth = useRef(0)
  const send = async (f: File) => {
    if (!isSheetFile(f)) return onError('只能上传 .xlsx/.xlsm/.xls/.csv 表格')
    if (f.size > MAX_SHEET_UPLOAD_BYTES) return onError(`表格超过 ${MAX_SHEET_UPLOAD_LABEL}，无法上传`)
    setBusy(true)
    try {
      const { file } = await api.uploadSheet(sanitizedSheetName(f.name), f)
      announceSheets()
      onUploaded(file)
    } catch (e) {
      onError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const props = {
    onDragEnter: (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth.current++
      setOver(true)
    },
    onDragOver: (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
    },
    onDragLeave: (e: DragEvent) => {
      if (!hasFiles(e)) return
      depth.current = Math.max(0, depth.current - 1)
      if (depth.current === 0) setOver(false)
    },
    onDrop: (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      e.stopPropagation()
      depth.current = 0
      setOver(false)
      const f = e.dataTransfer.files[0]
      if (f) void send(f)
    },
  }
  return { over, busy, props }
}

/** What an input holds: what was typed for it, else its default. */
export function valueOf(name: string | undefined, all: InputInfo[], values: Record<string, string>): string {
  if (!name) return ''
  const typed = (values[name] ?? '').trim()
  return typed !== '' ? typed : (all.find((i) => i.name === name)?.default ?? '')
}

/** Follows the `of` links from `info` up to the input that picks `kind`, starting with `info` itself:
 *  a worksheet input is its own answer to "which worksheet", not just an ancestor's. */
function upTo(info: InputInfo, all: InputInfo[], kind: PickKind): InputInfo | undefined {
  let at: InputInfo = info
  for (let hops = 0; hops < 8; hops++) {
    if (at.pick === kind) return at
    if (!at.of) return undefined
    const parent = all.find((i) => i.name === at.of)
    if (!parent) return undefined
    at = parent
  }
  return undefined
}

/** The workbook an input is read from, however many links up: a worksheet, or the columns of a worksheet. */
export function bookOf(info: InputInfo, all: InputInfo[], values: Record<string, string>): string {
  return valueOf(upTo(info, all, 'workbook')?.name, all, values)
}

/** The worksheet that columns or filters are read from. */
export function sheetOf(info: InputInfo, all: InputInfo[], values: Record<string, string>): string {
  return valueOf(upTo(info, all, 'worksheet')?.name, all, values)
}

/**
 * `values` without the inputs that were chosen from `name`: a tab means nothing for another workbook, columns
 * nothing for another tab, a warehouse nothing for another shop. A value that is a reference is left alone,
 * because it does not come from the choice.
 */
export function withoutDependents(name: string, all: InputInfo[], values: Record<string, string>): Record<string, string> {
  const next = { ...values }
  const walk = (parent: string, depth: number) => {
    if (depth > 8) return
    for (const d of all) {
      if (d.of !== parent || d.name === parent || isRef(next[d.name] ?? '')) continue
      delete next[d.name]
      walk(d.name, depth + 1)
    }
  }
  walk(name, 0)
  return next
}

/** The tab names of a stored workbook. `stamp` changes when the file is replaced, so the list is read again. */
function useWorksheets(file: string, stamp: string | undefined): { tabs: string[] | null; error: string | null } {
  const [res, setRes] = useState<{ key: string; tabs: string[] | null; error: string | null }>({ key: '', tabs: null, error: null })
  const key = `${file}\n${stamp ?? ''}`
  const skip = file === '' || isRef(file)
  useEffect(() => {
    if (skip) return
    let live = true
    api.worksheets(file).then(
      (r) => live && setRes({ key, tabs: r.worksheets, error: null }),
      (e) => live && setRes({ key, tabs: null, error: errorText(e) }),
    )
    return () => {
      live = false
    }
  }, [file, key, skip])
  return skip || res.key !== key ? { tabs: null, error: null } : res
}

function UploadButton({ onUploaded, onError }: { onUploaded: (file: string) => void; onError: (text: string) => void }) {
  const ref = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const send = async (f: File | undefined) => {
    if (!f) return
    if (!isSheetFile(f)) return onError('只能上传 .xlsx/.xlsm/.xls/.csv 表格')
    if (f.size > MAX_SHEET_UPLOAD_BYTES) return onError(`表格超过 ${MAX_SHEET_UPLOAD_LABEL}，无法上传`)
    setBusy(true)
    try {
      const { file } = await api.uploadSheet(sanitizedSheetName(f.name), f)
      announceSheets()
      onUploaded(file)
    } catch (e) {
      onError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <input
        ref={ref}
        type="file"
        hidden
        accept=".xlsx,.xlsm,.xls,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        aria-label="选择要上传的表格文件（.xlsx/.xlsm/.xls/.csv）"
        onChange={(e) => {
          void send(e.target.files?.[0])
          e.target.value = ''
        }}
      />
      <button type="button" className="btn sm icon" title={busy ? '正在上传表格' : '上传 .xlsx/.xlsm/.xls/.csv 到 sheets 文件夹'} aria-label="上传表格" disabled={busy} onClick={() => ref.current?.click()}>
        <Upload size={14} />
      </button>
      {busy && <span className="muted">正在上传…</span>}
    </>
  )
}

/** Picks a spreadsheet from the sheets folder, or uploads a new one. An empty choice means the input's default. */
export function WorkbookSelect({ info, value, sheets, onChange }: { info: InputInfo; value: string; sheets: SheetsState; onChange: (v: string) => void }) {
  const [error, setError] = useState<string | null>(null)
  const shown = sheets.files.some((f) => f.file === value) ? value : ''
  const custom = shown === '' && value.trim() !== ''
  const uploaded = (file: string) => {
    setError(null)
    sheets.reload()
    onChange(file)
  }
  const drop = useSheetDrop(uploaded, setError)
  return (
    <>
      <span className={`wf-row${drop.over ? ' drop-over' : ''}`} {...drop.props}>
        <select className="field" value={shown} aria-label={`选择 ${info.name} 的表格文件`} onChange={(e) => onChange(e.target.value)}>
          <option value="">{custom ? '手动填写的值' : info.default !== null ? `默认：${info.default}` : '选择表格…'}</option>
          {sheets.files.map((f) => (
            <option key={f.file} value={f.file}>
              {f.file}
            </option>
          ))}
        </select>
        <UploadButton onUploaded={uploaded} onError={setError} />
        {drop.busy && <span className="muted">正在上传…</span>}
      </span>
      {error && <span className="bad-text">{error}</span>}
    </>
  )
}

/** Picks one tab of the workbook named by `book`. */
export function WorksheetSelect({
  info,
  value,
  book,
  sheets,
  onChange,
}: {
  info: InputInfo
  value: string
  book: string
  sheets: SheetsState
  onChange: (v: string) => void
}) {
  const { tabs, error } = useWorksheets(book, sheets.files.find((f) => f.file === book)?.modifiedAt)
  const shown = tabs?.includes(value) ? value : ''
  const custom = shown === '' && value.trim() !== ''
  const hint = book === '' ? '先选择表格' : isRef(book) ? '表格来自上游结果，请直接填写分表名' : tabs === null && !error ? '读取分表…' : '选择分表…'
  return (
    <>
      <select
        className="field"
        value={shown}
        disabled={tabs === null}
        aria-label={`选择 ${info.name} 的分表`}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">{custom ? '手动填写的值' : info.default !== null ? `默认：${info.default}` : hint}</option>
        {tabs?.map((t) => (
          <option key={t} value={t}>
            {t}
          </option>
        ))}
      </select>
      {error && <span className="bad-text">{error}</span>}
    </>
  )
}
