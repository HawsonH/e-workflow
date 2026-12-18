import { z } from 'zod'
import { clip, INPUT_NAME, MAX_INPUT_LENGTH } from './bindings'
import { INPUT_TYPES, type InputType, MAX_OPTIONS, normalizeTyped, problemText, specProblems, typedProblem } from './input-types'
import type {
  Ali1688DetailSpec,
  Ali1688ImageSpec,
  Collect,
  OzonImageSpec,
  OzonSellerSpec,
  PluginCallSpec,
  PriceMatchSpec,
  PricingSpec,
  RawOzonSpec,
  RawSheetSpec,
  SheetImagesSpec,
  Step,
  Task,
} from './schema'

/**
 * Task inputs. A task file declares them under `inputs:` and uses them as ${input.name}:
 *
 *   inputs:
 *     keyword: { default: hello, label: Search word }
 *   steps:
 *     - fill: { selector: "#q", value: "${input.keyword}" }
 *
 * `${input.name|url}` percent-encodes the value, for use inside a URL.
 * `${env.NAME}` reads an environment variable and is only expanded in `fill` values (use it for secrets).
 */

export class InputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InputError'
  }
}

export function isHttpUrl(u: string): boolean {
  try {
    const p = new URL(u).protocol
    return p === 'http:' || p === 'https:'
  } catch {
    return false
  }
}

/* ---------- declaration ---------- */

const inputValue = z
  .union([z.string(), z.number(), z.boolean()])
  .transform(String)
  .refine((s) => s.length <= MAX_INPUT_LENGTH, `at most ${MAX_INPUT_LENGTH} characters`)

/**
 * What the console offers instead of a text box:
 *   workbook   a spreadsheet in sheets/
 *   worksheet  one tab of the workbook named by `of`
 *   columns    header names of that tab (`of` is the worksheet input); the value is a JSON array of names
 *   column     one header name or column letter of that tab (`of` is the worksheet input); the value is plain text
 *   filters    column -> values to keep (`of` is the worksheet input); the value is a JSON object
 *   rows       data rows of that tab to run on (`of` is the worksheet input); the value is "all" or a JSON array of row numbers
 *   shop       a shop of the logged-in 毛子ERP account
 *   warehouse  a warehouse of the shop named by `of`
 *   sellerShop a shop of the logged-in seller.ozon.ru account (for ozonSeller tasks)
 */
export const PICKS = ['workbook', 'worksheet', 'columns', 'column', 'filters', 'rows', 'terms', 'shop', 'warehouse', 'sellerShop'] as const
export type Pick = (typeof PICKS)[number]

/** The kind of input a `pick` needs in its `of`. Picks that are not listed take no `of`. */
export const PICK_OF: Partial<Record<Pick, Pick>> = {
  worksheet: 'workbook',
  columns: 'worksheet',
  column: 'worksheet',
  filters: 'worksheet',
  rows: 'worksheet',
  terms: 'columns',
  warehouse: 'shop',
}

export interface InputSpec {
  default?: string
  label?: string
  /** Shown as a hover hint next to the input's label. */
  description?: string
  /** Lets a person choose the value from a list in the console instead of typing it. */
  pick?: Pick
  /** The input whose value the choices depend on, see PICKS. */
  of?: string
  /** What kind of value this is; text when absent. See input-types.ts. */
  type?: InputType
  /** The values a `choice` input accepts. */
  options?: string[]
  /** Bounds and spinner step of a `number` input. */
  min?: number
  max?: number
  step?: number
}

/** `name:` (required), `name: value` (default) or `name: { default, label, description, pick, of, type, options, min, max, step }`. */
const inputSpec: z.ZodType<InputSpec> = z.union([
  z.null().transform((): InputSpec => ({})),
  inputValue.transform((d): InputSpec => ({ default: d })),
  z
    .strictObject({
      default: inputValue.optional(),
      label: z.string().max(80).optional(),
      description: z.string().max(300).optional(),
      pick: z.enum(PICKS).optional(),
      of: z.string().regex(INPUT_NAME, 'invalid input name').optional(),
      type: z.enum(INPUT_TYPES).optional(),
      options: z.array(z.string().min(1).max(200)).max(MAX_OPTIONS).optional(),
      min: z.number().optional(),
      max: z.number().optional(),
      step: z.number().positive().optional(),
    })
    // A switch is never "required": without a default it starts off.
    .transform((s): InputSpec => (s.type === 'boolean' && s.default === undefined ? { ...s, default: 'false' } : s)),
])

export const inputSpecs = z
  .record(z.string().regex(INPUT_NAME, 'input names start with a letter and use letters, digits or underscore (max 40)'), inputSpec)
  .superRefine((r, ctx) => {
    if (Object.keys(r).length > 20) ctx.addIssue({ code: 'custom', message: 'at most 20 inputs' })
    for (const [name, s] of Object.entries(r)) {
      for (const message of specProblems(s, s.pick !== undefined)) ctx.addIssue({ code: 'custom', path: [name], message })
      const need = s.pick ? PICK_OF[s.pick] : undefined
      if (s.of !== undefined && need === undefined) {
        ctx.addIssue({ code: 'custom', path: [name, 'of'], message: '"of" only goes with pick: worksheet, columns, column, filters or warehouse' })
      }
      if (s.pick && need !== undefined) {
        if (s.of === undefined) ctx.addIssue({ code: 'custom', path: [name, 'of'], message: `pick: ${s.pick} needs "of", the input with pick: ${need}` })
        else if (r[s.of]?.pick !== need) ctx.addIssue({ code: 'custom', path: [name, 'of'], message: `"${s.of}" must be an input with pick: ${need}` })
      }
    }
  })

export interface InputInfo {
  name: string
  label: string | null
  description: string | null
  default: string | null
  required: boolean
  pick?: Pick
  of?: string
  type?: InputType
  options?: string[]
  min?: number
  max?: number
  step?: number
}

export function describeInputs(specs: Record<string, InputSpec>): InputInfo[] {
  return Object.entries(specs).map(([name, s]) => ({
    name,
    label: s.label ?? null,
    description: s.description ?? null,
    default: s.default ?? null,
    required: s.default === undefined,
    ...(s.pick ? { pick: s.pick } : {}),
    ...(s.of ? { of: s.of } : {}),
    ...(s.type ? { type: s.type } : {}),
    ...(s.options ? { options: s.options } : {}),
    ...(s.min !== undefined ? { min: s.min } : {}),
    ...(s.max !== undefined ? { max: s.max } : {}),
    ...(s.step !== undefined ? { step: s.step } : {}),
  }))
}

/* ---------- placeholders ---------- */

// One pattern for both kinds, so a value that was just inserted is never scanned again.
const TOKEN = /\$\{(?:input\.([A-Za-z]\w{0,39})(\|url)?|env\.([A-Za-z_]\w*))\}/g
const INPUT_LIKE = /\$\{input\.[^}]*\}/g
const INPUT_OK = /^\$\{input\.[A-Za-z]\w{0,39}(?:\|url)?\}$/

export function inputNamesIn(text: string): string[] {
  return [...text.matchAll(TOKEN)].filter((m) => m[1] !== undefined).map((m) => m[1])
}

/** Placeholders that start like an input but would not be expanded, e.g. a name with a dash. */
export function malformedIn(text: string): string[] {
  return [...text.matchAll(INPUT_LIKE)].map((m) => m[0]).filter((p) => !INPUT_OK.test(p))
}

export function expand(text: string, vars: { inputs: Record<string, string>; env: boolean }): string {
  return text.replace(TOKEN, (whole: string, input: string | undefined, url: string | undefined, env: string | undefined) => {
    if (input !== undefined) {
      if (!Object.hasOwn(vars.inputs, input)) throw new InputError(`input "${input}" has no value`)
      return url ? encodeURIComponent(vars.inputs[input]) : vars.inputs[input]
    }
    if (!vars.env) return whole
    const x = process.env[env as string]
    if (x === undefined) throw new Error(`environment variable ${env} is not set`)
    return x
  })
}

function mapStrings(v: unknown, f: (s: string) => string): unknown {
  if (typeof v === 'string') return f(v)
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f))
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, f)]))
  return v
}

function eachString(v: unknown, f: (s: string) => void): void {
  mapStrings(v, (s) => {
    f(s)
    return s
  })
}

/** Parse time check: every placeholder names a declared input, and none sits in page script. */
export function checkInputs(task: Task): string[] {
  const errors: string[] = []
  const declared = new Set(Object.keys(task.inputs))
  const scan = (where: string, v: unknown) =>
    eachString(v, (s) => {
      for (const p of malformedIn(s)) errors.push(`${where}: "${p}" is not a valid input placeholder, use \${input.name} or \${input.name|url}`)
      for (const name of inputNamesIn(s)) {
        if (!declared.has(name)) errors.push(`${where}: unknown input "${name}" (declare it under "inputs")`)
      }
    })
  scan('start', task.start)
  task.steps.forEach((s, i) => {
    const where = `steps[${i}].${s.action}`
    if (s.action === 'eval') {
      if (inputNamesIn(s.args).length > 0) errors.push(`${where}: page script cannot use \${input.*}, pass the value with fill, select or press instead`)
    } else scan(where, s.args)
  })
  scan('collect', task.collect)
  scan('sheet', task.sheet)
  scan('ozon', task.ozon)
  scan('ozonImage', task.ozonImage)
  scan('pluginCall', task.pluginCall)
  scan('sheetImages', task.sheetImages)
  scan('priceMatch', task.priceMatch)
  scan('ali1688PriceMatch', task.ali1688PriceMatch)
  scan('sheetMerge', task.sheetMerge)
  scan('skuCheck', task.skuCheck)
  scan('skuRecord', task.skuRecord)
  scan('ali1688Image', task.ali1688Image)
  scan('ali1688Detail', task.ali1688Detail)
  scan('ozonSeller', task.ozonSeller)
  scan('pricing', task.pricing)
  scan('lotmiOrders', task.lotmiOrders)
  scan('orderCost', task.orderCost)
  return [...new Set(errors)]
}

/* ---------- values ---------- */

/** Merge given values with defaults. Unknown names and missing required inputs are errors. */
export function resolveValues(declared: Record<string, InputSpec>, given: Record<string, string> = {}, what = 'input'): Record<string, string> {
  const names = Object.keys(declared)
  for (const name of Object.keys(given)) {
    if (!Object.hasOwn(declared, name)) {
      throw new InputError(`unknown ${what} "${name}" (${names.length > 0 ? `declared: ${names.join(', ')}` : 'none declared'})`)
    }
  }
  const out: Record<string, string> = {}
  for (const name of names) {
    const v = Object.hasOwn(given, name) ? given[name] : declared[name].default
    if (v === undefined) throw new InputError(`${what} "${name}" needs a value`)
    if (v.length > MAX_INPUT_LENGTH) throw new InputError(`${what} "${name}" is too long (${v.length} characters, the limit is ${MAX_INPUT_LENGTH})`)
    const bad = typedProblem(declared[name], v)
    if (bad) throw new InputError(`${what} "${name}" ${problemText(bad)} (got "${clip(v, 40)}")`)
    out[name] = normalizeTyped(declared[name], v)
  }
  return out
}

/** Request bodies and CLI flags: accept strings, numbers and booleans, nothing else. */
export function givenValues(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new InputError('inputs must be an object of name: value')
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') throw new InputError(`input "${k}" must be text, a number or a boolean`)
    out[k] = String(v)
  }
  return out
}

/**
 * Fill the placeholders of a task with its input values. `fill` values stay as they are: the runner expands them
 * together with ${env.*} in a single pass, so a value can never be read as another placeholder.
 * Page script (`eval`) is never touched.
 */
export function applyInputs(task: Task, inputs: Record<string, string>): Task {
  const sub = (s: string) => expand(s, { inputs, env: false })
  const steps = task.steps.map((s): Step => {
    if (s.action === 'eval') return s
    if (s.action === 'fill') return { action: 'fill', args: { selector: sub(s.args.selector), value: s.args.value } }
    return { action: s.action, args: mapStrings(s.args, sub) } as Step
  })
  const out: Task = { ...task, steps }
  if (task.start !== undefined) out.start = sub(task.start)
  if (task.collect) out.collect = mapStrings(task.collect, sub) as Collect
  if (task.sheet) out.sheet = mapStrings(task.sheet, sub) as RawSheetSpec
  if (task.ozon) out.ozon = mapStrings(task.ozon, sub) as RawOzonSpec
  if (task.ozonImage) out.ozonImage = mapStrings(task.ozonImage, sub) as OzonImageSpec
  if (task.pluginCall) out.pluginCall = mapStrings(task.pluginCall, sub) as PluginCallSpec
  if (task.sheetImages) out.sheetImages = mapStrings(task.sheetImages, sub) as SheetImagesSpec
  if (task.priceMatch) out.priceMatch = mapStrings(task.priceMatch, sub) as PriceMatchSpec
  if (task.ali1688PriceMatch) out.ali1688PriceMatch = mapStrings(task.ali1688PriceMatch, sub) as NonNullable<Task['ali1688PriceMatch']>
  if (task.sheetMerge) out.sheetMerge = mapStrings(task.sheetMerge, sub) as NonNullable<Task['sheetMerge']>
  if (task.skuCheck) out.skuCheck = mapStrings(task.skuCheck, sub) as NonNullable<Task['skuCheck']>
  if (task.skuRecord) out.skuRecord = mapStrings(task.skuRecord, sub) as NonNullable<Task['skuRecord']>
  if (task.ali1688Image) out.ali1688Image = mapStrings(task.ali1688Image, sub) as Ali1688ImageSpec
  if (task.ali1688Detail) out.ali1688Detail = mapStrings(task.ali1688Detail, sub) as Ali1688DetailSpec
  if (task.ozonSeller) out.ozonSeller = mapStrings(task.ozonSeller, sub) as OzonSellerSpec
  if (task.pricing) out.pricing = mapStrings(task.pricing, sub) as PricingSpec
  if (task.lotmiOrders) out.lotmiOrders = mapStrings(task.lotmiOrders, sub) as NonNullable<Task['lotmiOrders']>
  if (task.orderCost) out.orderCost = mapStrings(task.orderCost, sub) as NonNullable<Task['orderCost']>

  const urls: string[] = []
  if (out.start !== undefined) urls.push(out.start)
  for (const s of steps) if (s.action === 'goto') urls.push(typeof s.args === 'string' ? s.args : s.args.url)
  for (const u of urls) {
    if (!isHttpUrl(u)) throw new InputError(`address "${clip(u, 120)}" is not an absolute http(s) URL after filling in the inputs`)
  }
  return out
}

/** Validate the given values and produce the task a run should execute, plus the values it ran with. */
export function prepareTask(task: Task, given?: Record<string, string>): { task: Task; inputs: Record<string, string> } {
  const inputs = resolveValues(task.inputs, given)
  return { task: applyInputs(task, inputs), inputs }
}
