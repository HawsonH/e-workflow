/**
 * Input types. An input is text unless its declaration says otherwise:
 *
 *   mode:        { type: choice, options: [fast, full], default: fast }
 *   priceFactor: { type: number, min: 0.01, max: 1000, step: 0.5, default: 3 }
 *   dryRun:      { type: boolean, default: false }
 *
 * Values are always carried as text (they end up in ${input.x} placeholders), the type only decides which
 * values are accepted and which control the console shows.
 *
 * `type: image` is still plain text underneath (a URL or a local path): the console offers a drag-and-drop
 * or file-picker upload button next to the text box, which fills the box with the uploaded file's local path.
 *
 * This file imports nothing on purpose: the web console shares it to check values while they are typed.
 */

export const INPUT_TYPES = ['text', 'number', 'choice', 'boolean', 'image'] as const
export type InputType = (typeof INPUT_TYPES)[number]

export const MAX_OPTIONS = 50

/** The parts of an input declaration that the type cares about. */
export interface TypedSpec {
  type?: InputType
  options?: string[]
  min?: number
  max?: number
  step?: number
}

/** Plain decimal numbers only: no exponent, no hex, no "Infinity". */
const NUMBER_TEXT = /^-?\d+(?:\.\d+)?$/

export type Problem =
  | { code: 'number' }
  | { code: 'min'; limit: number }
  | { code: 'max'; limit: number }
  | { code: 'choice'; options: string[] }
  | { code: 'boolean' }

/** Why `value` does not fit the type, or null when it does (text accepts everything). */
export function typedProblem(spec: TypedSpec, value: string): Problem | null {
  switch (spec.type) {
    case 'number': {
      const t = value.trim()
      if (!NUMBER_TEXT.test(t)) return { code: 'number' }
      const n = Number(t)
      if (!Number.isFinite(n)) return { code: 'number' }
      if (spec.min !== undefined && n < spec.min) return { code: 'min', limit: spec.min }
      if (spec.max !== undefined && n > spec.max) return { code: 'max', limit: spec.max }
      return null
    }
    case 'choice':
      return (spec.options ?? []).includes(value) ? null : { code: 'choice', options: spec.options ?? [] }
    case 'boolean': {
      const t = value.trim().toLowerCase()
      return t === 'true' || t === 'false' ? null : { code: 'boolean' }
    }
    default:
      return null
  }
}

/** The text a valid value is stored as: numbers lose their surrounding spaces, booleans are `true` or `false`. */
export function normalizeTyped(spec: TypedSpec, value: string): string {
  if (spec.type === 'number') return value.trim()
  if (spec.type === 'boolean') return value.trim().toLowerCase()
  return value
}

/** The problem as a sentence that continues `input "name" `. */
export function problemText(p: Problem): string {
  switch (p.code) {
    case 'number':
      return 'must be a number such as 3 or 0.5'
    case 'min':
      return `must be at least ${p.limit}`
    case 'max':
      return `must be at most ${p.limit}`
    case 'choice':
      return `must be one of: ${p.options.join(', ')}`
    case 'boolean':
      return 'must be true or false'
  }
}

/** The same problem, worded for the console. */
export function problemTextZh(p: Problem): string {
  switch (p.code) {
    case 'number':
      return '请填数字，例如 3 或 0.5'
    case 'min':
      return `不能小于 ${p.limit}`
    case 'max':
      return `不能大于 ${p.limit}`
    case 'choice':
      return '请从选项里选择'
    case 'boolean':
      return '只能是 true 或 false'
  }
}

/** What is wrong with a declaration itself (as opposed to a value), one message per problem. `picked` is true when the input has a `pick`. */
export function specProblems(spec: TypedSpec & { default?: string }, picked: boolean): string[] {
  const out: string[] = []
  const t = spec.type
  if (t !== undefined && picked) out.push('"type" cannot be combined with "pick"')
  if (spec.options !== undefined && t !== 'choice') out.push('"options" only goes with type: choice')
  if (t === 'choice') {
    if (!spec.options || spec.options.length === 0) out.push('type: choice needs a non-empty "options" list')
    else if (new Set(spec.options).size !== spec.options.length) out.push('"options" has a duplicate')
  }
  for (const k of ['min', 'max', 'step'] as const) {
    if (spec[k] !== undefined && t !== 'number') out.push(`"${k}" only goes with type: number`)
  }
  if (spec.min !== undefined && spec.max !== undefined && spec.min > spec.max) out.push('"min" must not be greater than "max"')
  if (spec.default !== undefined && t !== undefined && t !== 'text') {
    const p = typedProblem(spec, spec.default)
    if (p) out.push(`"default" ${problemText(p)}`)
  }
  return out
}
