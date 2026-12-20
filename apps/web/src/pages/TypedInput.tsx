import { Upload } from 'lucide-react'
import { X } from 'lucide-react'
import { type DragEvent, type ReactNode, useRef, useState } from 'react'
import { api, type InputInfo } from '../api'
import { errorText } from '../ui'
import { problemTextZh, typedProblem } from '../../../server/src/input-types'
import { isRef } from './SheetPicker'
import { parseRowsValue } from './rowsValue'
import { MAX_INPUT_LENGTH } from '../../../server/src/bindings'
import { parseOzonFilters } from '../../../server/src/ozon-filters'
import { OzonFiltersEditor } from './OzonFilters'

/** An input that is a number, a choice or a switch; text and picks are handled elsewhere. */
export const isTyped = (i: Pick<InputInfo, 'type' | 'pick'>): boolean =>
  i.pick === undefined && i.type !== undefined && i.type !== 'text' && i.type !== 'image'

/** What is wrong with the text typed for this input, in words for the console; null when it is fine or empty. */
export function valueProblem(info: InputInfo, value: string): string | null {
  if (value === '' || isRef(value)) return null
  if (info.name === 'filters' && info.label === '选品筛选条件') { try { parseOzonFilters(value); return null } catch { return '请检查筛选条件和数值范围' } }
  if (info.pick === 'rows') {
    const parsed = parseRowsValue(value)
    return parsed !== 'all' && parsed.length === 0 ? '至少选择一行' : null
  }
  if (info.pick === 'terms' && value !== 'all') {
    if (value.length > MAX_INPUT_LENGTH) return '所选关键词过多，请减少选择'
    try { const selected: unknown = JSON.parse(value); return Array.isArray(selected) && selected.length > 0 && selected.every((s) => typeof s === 'string' && s.trim()) ? null : '至少选择一个关键词' }
    catch { return '关键词选择格式不正确' }
  }
  if (info.pick !== undefined) return null
  const p = typedProblem(info, value)
  return p ? problemTextZh(p) : null
}

const placeholderOf = (info: InputInfo) => (info.default !== null ? `默认：${info.default}` : '必填')

/**
 * The control for one input: a text box, a number box, a drop-down of the options or a check box.
 * The value is always text, and an empty text means "use the default". A value bound to an upstream result
 * (`{{...}}`) is shown as text with a button that clears it, because a number box would hide it.
 */
export function TypedField({
  info,
  value,
  onChange,
  onEnter,
  autoFocus,
  mono = true,
  label,
}: {
  info: InputInfo
  value: string
  onChange: (text: string) => void
  onEnter?: () => void
  autoFocus?: boolean
  mono?: boolean
  /** The accessible name; defaults to the input's name. */
  label?: string
}) {
  const aria = label ?? `输入 ${info.name}`
  if (info.name === 'filters' && info.label === '选品筛选条件' && !isRef(value)) return <OzonFiltersEditor value={value || info.default || ''} onChange={onChange} />
  const cls = (bad: boolean) => `field${mono ? ' mono' : ''}${bad ? ' invalid' : ''}`
  const missing = info.required && value.trim() === ''
  const problem = valueProblem(info, value)
  const text = (
    <input
      className={cls(missing || problem !== null)}
      value={value}
      autoFocus={autoFocus}
      placeholder={placeholderOf(info)}
      aria-label={aria}
      aria-invalid={problem !== null || undefined}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => e.key === 'Enter' && onEnter?.()}
    />
  )
  const note = problem && <span className="bad-text">{problem}</span>
  if (info.type === 'image' && !isRef(value)) {
    return (
      <>
        <ImageDrop value={value} aria={aria} onChange={onChange}>
          {text}
        </ImageDrop>
        {note}
      </>
    )
  }
  if (!isTyped(info)) return text

  if (isRef(value)) {
    return (
      <>
        <span className="wf-row">
          {text}
          <button type="button" className="btn sm icon" title="清除引用，改成直接填写" aria-label={`清除 ${info.name} 的引用`} onClick={() => onChange('')}>
            <X size={13} />
          </button>
        </span>
      </>
    )
  }

  switch (info.type) {
    case 'number':
      return (
        <>
          <input
            className={cls(missing || problem !== null)}
            type="number"
            inputMode="decimal"
            value={value}
            autoFocus={autoFocus}
            min={info.min}
            max={info.max}
            step={info.step ?? 'any'}
            placeholder={placeholderOf(info)}
            aria-label={aria}
            aria-invalid={problem !== null || undefined}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && onEnter?.()}
          />
          {note}
        </>
      )
    case 'choice': {
      const options = info.options ?? []
      // A value that is not on the list (an old run, a hand-edited file) stays visible so it can be replaced.
      const stray = value !== '' && !options.includes(value)
      return (
        <>
          <select className={cls(missing)} value={value} autoFocus={autoFocus} aria-label={aria} onChange={(e) => onChange(e.target.value)}>
            <option value="">{info.default !== null ? `默认：${info.default}` : '选择…'}</option>
            {stray && <option value={value}>{value}（不在选项里）</option>}
            {options.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
          {stray && <span className="bad-text">不在选项里</span>}
        </>
      )
    }
    case 'boolean': {
      // Empty shows the default state; the first click writes an explicit true or false.
      // The check box sits in a span, not a label: the dialog and the side panel already wrap this control in a label of their own.
      const shown = (value === '' ? (info.default ?? 'false') : value).trim().toLowerCase() === 'true'
      return (
        <>
          <span className="check-row">
            <input type="checkbox" checked={shown} autoFocus={autoFocus} aria-label={aria} onChange={(e) => onChange(e.target.checked ? 'true' : 'false')} />
            <span className="muted">{shown ? '是' : '否'}</span>
          </span>
          {note}
        </>
      )
    }
    default:
      return text
  }
}

const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files')
const isImageFile = (f: File) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp)$/i.test(f.name)

/**
 * Wraps an `image` field's text box with a drag-and-drop zone and a file-picker button. Dropping or picking a
 * file uploads it to the server's images folder and writes the returned local path into the field, exactly
 * like typing that path by hand. The text box is kept so a URL can still be typed or pasted directly.
 */
function ImageDrop({ value, aria, onChange, children }: { value: string; aria: string; onChange: (text: string) => void; children: ReactNode }) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const depth = useRef(0)
  const send = async (f: File | undefined) => {
    if (!f) return
    if (!isImageFile(f)) return setError('只能上传图片（JPEG、PNG 或 WebP）')
    setBusy(true)
    setError(null)
    try {
      const { path } = await api.uploadImage(f)
      onChange(path)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <span
        className={`wf-row${over ? ' drop-over' : ''}`}
        onDragEnter={(e) => {
          if (!hasFiles(e)) return
          e.preventDefault()
          depth.current++
          setOver(true)
        }}
        onDragOver={(e) => {
          if (!hasFiles(e)) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
        }}
        onDragLeave={(e) => {
          if (!hasFiles(e)) return
          depth.current = Math.max(0, depth.current - 1)
          if (depth.current === 0) setOver(false)
        }}
        onDrop={(e) => {
          if (!hasFiles(e)) return
          e.preventDefault()
          e.stopPropagation()
          depth.current = 0
          setOver(false)
          void send(e.dataTransfer.files[0])
        }}
      >
        {children}
        <input
          ref={inputRef}
          type="file"
          hidden
          accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
          aria-label={`上传 ${aria} 的图片`}
          onChange={(e) => {
            void send(e.target.files?.[0])
            e.target.value = ''
          }}
        />
        <button type="button" className="btn sm icon" title="拖拽图片到此处，或点击选择图片上传" disabled={busy} onClick={() => inputRef.current?.click()}>
          <Upload size={14} />
        </button>
      </span>
      {value !== '' && !value.startsWith('http://') && !value.startsWith('https://') && (
        <span className="muted">已选择本机图片：{value.replace(/^.*[\\/]/, '')}</span>
      )}
      {error && <span className="bad-text">{error}</span>}
    </>
  )
}
