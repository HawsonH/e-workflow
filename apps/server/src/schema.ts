import { parse as parseYaml } from 'yaml'
import { z } from 'zod'
import { checkInputs, inputSpecs, type InputSpec } from './inputs'

/**
 * The task file format. A task is either a browser-driven flow (`start`/`steps`/`collect`), a spreadsheet
 * read (`sheet`), or one of the special-purpose node kinds below (`ozon`, `ozonImage`, `pluginCall`,
 * `sheetImages`, `priceMatch`, `ali1688Image`, `ali1688Detail`, `ozonSeller`, `pricing`). Exactly one of these may be set; `parseTask` enforces that.
 */

/* ---------------------------------------------------------------- field spec (extract.ts) */

export interface FieldSpec {
  selector?: string
  attr?: string
  absolute?: boolean
  multiple?: boolean
  regex?: string
  default?: string
}

const fieldSpec: z.ZodType<FieldSpec> = z.strictObject({
  selector: z.string().min(1).optional(),
  attr: z.string().min(1).optional(),
  absolute: z.boolean().optional(),
  multiple: z.boolean().optional(),
  regex: z.string().optional(),
  default: z.string().optional(),
})

/** `name: selector` (shorthand for `{ selector: name }`) or the full object. */
const fieldSpecShort = z.union([z.string().min(1).transform((selector): FieldSpec => ({ selector })), fieldSpec])

function checkRegex(spec: FieldSpec, where: string, ctx: z.RefinementCtx): void {
  if (spec.regex === undefined) return
  try {
    new RegExp(spec.regex)
  } catch {
    ctx.addIssue({ code: 'custom', message: `${where}: "${spec.regex}" is not a valid regular expression` })
  }
}

/* ---------------------------------------------------------------- collect */

export interface Collect {
  list: string
  fields: Record<string, FieldSpec>
  next?: string
  maxPages: number
  detail?: {
    urlField: string
    fields: Record<string, FieldSpec>
    waitFor?: string
  }
  /** Field whose value is the de-duplication key; falls back to the detail urlField, then nothing. */
  key?: string
}

const collectDetail = z.strictObject({
  urlField: z.string().min(1).default('url'),
  fields: z.record(z.string().min(1), fieldSpecShort),
  waitFor: z.string().min(1).optional(),
})

const collect: z.ZodType<Collect> = z.strictObject({
  list: z.string().min(1),
  fields: z.record(z.string().min(1), fieldSpecShort),
  next: z.string().min(1).optional(),
  maxPages: z.number().int().min(1).max(10_000).default(5),
  detail: collectDetail.optional(),
  key: z.string().min(1).optional(),
})

/* ---------------------------------------------------------------- steps */

const gotoArgs = z.union([
  z.string().min(1),
  z.strictObject({ url: z.string().min(1), waitUntil: z.enum(['load', 'domcontentloaded', 'networkidle']).optional() }),
])

const clickArgs = z.union([
  z.string().min(1),
  z.strictObject({
    selector: z.string().min(1),
    optional: z.boolean().optional(),
    nth: z.number().int().min(0).optional(),
    timeout: z.number().int().min(1).optional(),
  }),
])

const fillArgs = z.strictObject({ selector: z.string().min(1), value: z.string() })
const pressArgs = z.strictObject({ selector: z.string().min(1).optional(), key: z.string().min(1) })
const selectArgs = z.strictObject({ selector: z.string().min(1), value: z.string() })
const waitArgs = z.number().int().min(0).max(600_000)
const waitForArgs = z.union([
  z.string().min(1),
  z.strictObject({
    selector: z.string().min(1),
    state: z.enum(['attached', 'detached', 'visible', 'hidden']).optional(),
    timeout: z.number().int().min(1).optional(),
  }),
])
const scrollArgs = z.union([
  z.enum(['top', 'bottom']),
  z.strictObject({
    to: z.enum(['top', 'bottom']).optional(),
    selector: z.string().min(1).optional(),
    times: z.number().int().min(1).max(100).optional(),
    delay: z.number().int().min(0).max(60_000).optional(),
  }),
])
const screenshotArgs = z.union([
  z.string().min(1),
  z.strictObject({ name: z.string().min(1).optional(), fullPage: z.boolean().optional() }),
])
const downloadArgs = z.strictObject({ click: z.string().min(1), saveAs: z.string().min(1).optional() })
const evalArgs = z.string().min(1)
const clickEachArgs = z.strictObject({
  row: z.string().min(1),
  condition: z.string().min(1),
  equals: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).transform((v) => (Array.isArray(v) ? v : [v])),
  target: z.string().min(1),
  confirm: z.string().min(1).optional(),
  maxRows: z.number().int().min(1).max(1000).default(200),
  required: z.boolean().optional(),
})
const fillScaledArgs = z.strictObject({
  selector: z.string().min(1),
  from: z.string().min(1),
  decimals: z.number().int().min(0).max(6).default(2),
  factor: z.union([z.number().positive().max(1000), z.string().min(1)]),
})

export interface ErpListArgs {
  skus: string
  source?: string
  shop: string
  warehouse: string
  priceFactor: number | string
  strikeFactor: number | string
  stock?: number | string
  finalButton: string
  settle: number
  verifyTimeout: number
  verifyInterval: number
}

const erpListArgs: z.ZodType<ErpListArgs> = z.strictObject({
  skus: z.string(),
  source: z.string().optional(),
  shop: z.string().min(1),
  warehouse: z.string().default('不选择仓库'),
  priceFactor: z.union([z.number(), z.string().min(1)]).default(3),
  strikeFactor: z.union([z.number(), z.string().min(1)]).default(4.5),
  stock: z.union([z.number(), z.string()]).default(20000),
  finalButton: z.string().min(1).default('确定上架到Ozon'),
  settle: z.number().int().min(0).max(60_000).default(2_000),
  verifyTimeout: z.number().int().min(0).max(300_000).default(90_000),
  verifyInterval: z.number().int().min(100).max(60_000).default(5_000),
})

export type Step =
  | { action: 'goto'; args: z.infer<typeof gotoArgs> }
  | { action: 'click'; args: z.infer<typeof clickArgs> }
  | { action: 'fill'; args: z.infer<typeof fillArgs> }
  | { action: 'press'; args: z.infer<typeof pressArgs> }
  | { action: 'select'; args: z.infer<typeof selectArgs> }
  | { action: 'wait'; args: z.infer<typeof waitArgs> }
  | { action: 'waitFor'; args: z.infer<typeof waitForArgs> }
  | { action: 'scroll'; args: z.infer<typeof scrollArgs> }
  | { action: 'screenshot'; args: z.infer<typeof screenshotArgs> }
  | { action: 'download'; args: z.infer<typeof downloadArgs> }
  | { action: 'eval'; args: z.infer<typeof evalArgs> }
  | { action: 'collect'; args: Collect }
  | { action: 'clickEach'; args: z.infer<typeof clickEachArgs> }
  | { action: 'fillScaled'; args: z.infer<typeof fillScaledArgs> }
  | { action: 'erpList'; args: ErpListArgs }

const STEP_ARGS: Record<Step['action'], z.ZodTypeAny> = {
  goto: gotoArgs,
  click: clickArgs,
  fill: fillArgs,
  press: pressArgs,
  select: selectArgs,
  wait: waitArgs,
  waitFor: waitForArgs,
  scroll: scrollArgs,
  screenshot: screenshotArgs,
  download: downloadArgs,
  eval: evalArgs,
  collect,
  clickEach: clickEachArgs,
  fillScaled: fillScaledArgs,
  erpList: erpListArgs,
}
const STEP_ACTIONS = Object.keys(STEP_ARGS) as Step['action'][]

/* ---------------------------------------------------------------- ozon */

export interface OzonRules {
  newBadge?: boolean
  turnoverPositive?: boolean
  monthlySalesMin?: number
  /** Only exclude a card when its known listing date is older than this many days. Zero disables it. */
  listedWithinDays?: number | string
}

const ozonRulesObject = z.strictObject({
  newBadge: z.boolean().optional(),
  turnoverPositive: z.boolean().optional(),
  monthlySalesMin: z.number().int().min(0).max(1_000_000).optional(),
  // Inputs are expanded after YAML parsing, so a workflow binding arrives here as text.
  listedWithinDays: z.union([z.number().int().min(0).max(3_650), z.string().regex(/^(?:\d+|\$\{input\.[A-Za-z]\w{0,39}\})$/)]).optional(),
})
const ozonRules = ozonRulesObject.optional().transform((v) => v ?? {})

const ozonLimitsObject = z.strictObject({
  maxCardsPerTerm: z.number().int().min(1).max(500).default(60),
  scrollTimes: z.number().int().min(0).max(50).default(6),
  scrollDelay: z.number().int().min(0).max(10_000).default(500),
  widgetTimeout: z.number().int().min(1_000).max(300_000).default(20_000),
  antibotTimeout: z.number().int().min(1_000).max(3_600_000).default(900_000),
  reviewTimeout: z.number().int().min(1_000).max(24 * 3_600_000).default(600_000),
})
const ozonLimitsRaw = ozonLimitsObject.optional().transform((v) => v ?? ozonLimitsObject.parse({}))

/** The raw ozon block as the schema parses it, before settleOzon's cross-field checks. */
export interface RawOzonSpec {
  plugin: 'dbe' | 'maozi'
  terms: string
  imageRows?: string
  maxPerImage?: string
  minCandidates?: string
  maxSearchPages?: string
  filters?: string
  reviewMode?: string
  separator: string
  searchUrl: string
  extension: string
  profile: string
  proxy?: string
  erpLogin?: string
  card: string
  rules: OzonRules
  review: boolean
  favorite: boolean
  collect: boolean
  limits: z.infer<typeof ozonLimitsRaw>
}

export type OzonSpec = RawOzonSpec

const rawOzonSpecObject = z.strictObject({
  plugin: z.enum(['dbe', 'maozi']).default('dbe'),
  terms: z.string().min(1),
  imageRows: z.string().min(1).optional(),
  maxPerImage: z.string().min(1).optional(),
  minCandidates: z.string().min(1).optional(),
  maxSearchPages: z.string().min(1).optional(),
  filters: z.string().min(1).optional(),
  reviewMode: z.string().min(1).optional(),
  separator: z.string().min(1).default('；'),
  searchUrl: z.string().min(1).default('https://www.ozon.ru/search/?text={term}'),
  extension: z.string().min(1),
  profile: z.string().min(1).default('ozon-edge'),
  proxy: z.string().min(1).optional(),
  erpLogin: z.string().min(1).optional(),
  card: z.string().min(1).default('.tile-root[data-key]'),
  rules: ozonRules,
  review: z.boolean().default(true),
  favorite: z.boolean().optional(),
  collect: z.boolean().default(false),
  limits: ozonLimitsRaw,
})
const rawOzonSpec: z.ZodType<RawOzonSpec> = rawOzonSpecObject
  .transform((v) => ({ ...v, favorite: v.favorite ?? v.plugin === 'maozi' }))
  .superRefine((v, ctx) => {
  // The maozi plugin injects a heart icon (favorite); the dbe plugin injects a "商品采集" button (collect).
  // Each plugin only supports its own action button, so asking for the other plugin's button is a config error.
  if (v.plugin === 'dbe' && v.favorite) {
    ctx.addIssue({ code: 'custom', path: ['favorite'], message: 'the dbe plugin has no favorite (heart) icon; use "collect" instead' })
  }
  if (v.plugin === 'maozi' && v.collect) {
    ctx.addIssue({ code: 'custom', path: ['collect'], message: 'the maozi plugin has no collect button; use "favorite" instead' })
  }
})

/**
 * Cross-field checks that do not fit zod's per-field validation: favorite and collect make sense for
 * different plugins, so only the one matching `plugin` is honoured. There is nothing to settle beyond
 * what the parser already filled in, but the ok/error wrapper mirrors resolveSheetSpec's shape so the
 * runner can handle both the same way.
 */
export function settleOzon(raw: RawOzonSpec): { ok: true; spec: OzonSpec } | { ok: false; error: string } {
  const value = raw.rules.listedWithinDays
  if (value === undefined || typeof value === 'number') return { ok: true, spec: raw }
  const listedWithinDays = Number(value)
  if (!Number.isSafeInteger(listedWithinDays) || listedWithinDays < 0 || listedWithinDays > 3_650) {
    return { ok: false, error: '最近上架天数必须是 0 到 3650 的整数' }
  }
  return { ok: true, spec: { ...raw, rules: { ...raw.rules, listedWithinDays } } }
}

/* ---------------------------------------------------------------- ozonImage */

export interface OzonImageSpec {
  image: string
  profile: string
  extension?: string
  sorting: string
  headless: boolean
  timeoutMs: number
  proxy?: string
  erpLogin?: string
  baseUrl: string
}

const ozonImageSchema: z.ZodType<OzonImageSpec> = z.strictObject({
  image: z.string().min(1),
  profile: z.string().min(1).default('ozon-edge'),
  extension: z.string().min(1).optional(),
  sorting: z.string().min(1).default('score'),
  headless: z.boolean().default(false),
  timeoutMs: z.number().int().min(1_000).max(600_000).default(60_000),
  proxy: z.string().min(1).optional(),
  erpLogin: z.string().min(1).optional(),
  baseUrl: z.string().min(1).default('https://www.ozon.ru'),
})

/* ---------------------------------------------------------------- ali1688Image (1688 识图搜索) */

const ali1688LimitsObject = z.strictObject({
  antibotTimeout: z.number().int().min(10_000).max(3_600_000).default(600_000),
})
const ali1688Limits = ali1688LimitsObject.optional().transform((v) => v ?? ali1688LimitsObject.parse({}))

export interface Ali1688ImageSpec {
  image: string
  profile: string
  extension?: string
  timeoutMs: number
  baseUrl: string
  headless: boolean
  proxy?: string
  limits: z.infer<typeof ali1688Limits>
}

const ali1688ImageSchema: z.ZodType<Ali1688ImageSpec> = z.strictObject({
  image: z.string().min(1),
  profile: z.string().min(1).default('ali1688'),
  extension: z.string().min(1).optional(),
  timeoutMs: z.number().int().min(1_000).max(600_000).default(60_000),
  baseUrl: z.string().min(1).default('https://s.1688.com'),
  headless: z.boolean().default(false),
  proxy: z.string().min(1).optional(),
  limits: ali1688Limits,
})

/* ---------------------------------------------------------------- ali1688Detail (1688 商品信息爬取) */

export interface Ali1688DetailSpec {
  urls: string
  separator: string
  maxItems: number
  delayMs: number
  profile: string
  extension?: string
  timeoutMs: number
  headless: boolean
  proxy?: string
  limits: z.infer<typeof ali1688Limits>
}

const ali1688DetailSchema: z.ZodType<Ali1688DetailSpec> = z.strictObject({
  urls: z.string().min(1),
  separator: z.string().min(1).default('；'),
  maxItems: z.number().int().min(1).max(200).default(10),
  delayMs: z.number().int().min(0).max(60_000).default(1_500),
  profile: z.string().min(1).default('ali1688'),
  extension: z.string().min(1).optional(),
  timeoutMs: z.number().int().min(1_000).max(600_000).default(60_000),
  headless: z.boolean().default(false),
  proxy: z.string().min(1).optional(),
  limits: ali1688Limits,
})

/* ---------------------------------------------------------------- ozonSeller (卖家后台竞价改价) */

/** Selector overrides for `seller.ozon.ru`'s own unstable, hashed class names. Every default here was
 *  read off the page structure the user pasted in; none of it has been checked against a logged-in
 *  session, so a real run may need to override some of these once the real selectors are confirmed. */
export interface OzonSellerSelectors {
  shopName: string
  shopItem: string
  listRow: string
  nextPage: string
  saveButton: string
}

const ozonSellerSelectorsObject = z.strictObject({
  shopName: z.string().min(1).default('[data-widget="currentSellerInfo"] .n2d-m2, [data-onboarding-target="headerCompanyName"] .n2d-p9'),
  shopItem: z.string().min(1).default('[data-widget="currentSellerInfo"] [role="menuitem"], [data-widget="currentSellerInfo"] li'),
  listRow: z.string().min(1).default('tbody tr'),
  nextPage: z.string().min(1).default('[aria-label="Следующая страница"], button[data-widget="pagination-next"]'),
  saveButton: z.string().min(1).default('button:has-text("Сохранить"), button:has-text("保存")'),
})
const ozonSellerSelectors = ozonSellerSelectorsObject.optional().transform((v) => v ?? ozonSellerSelectorsObject.parse({}))

export const OZON_SELLER_MODES = ['reprice', 'shops', 'order'] as const
export type OzonSellerMode = (typeof OZON_SELLER_MODES)[number]
export const OZON_SELLER_APPROVALS = ['人工确认', '自动确认'] as const
export type OzonSellerApproval = (typeof OZON_SELLER_APPROVALS)[number]
export const OZON_SELLER_SCOPES = ['单品测试', '批量巡店', '选取一些', '全店一次', '轮询循环'] as const
export type OzonSellerScope = (typeof OZON_SELLER_SCOPES)[number]

/**
 * A task file is parsed before its inputs are filled in, so an enum field that a `choice` input drives
 * cannot be checked against the enum until the run resolves it. These two accept either the literal
 * value or an `${input.name}` placeholder; the `choice` input's `options` are what actually restrict it.
 */
const INPUT_PLACEHOLDER = z.string().regex(/^\$\{input\.[A-Za-z]\w{0,39}\}$/)
const approvalOrInput = z.union([z.enum(OZON_SELLER_APPROVALS), INPUT_PLACEHOLDER])
const scopeOrInput = z.union([z.enum(OZON_SELLER_SCOPES), INPUT_PLACEHOLDER])

const ozonSellerLimitsObject = z.strictObject({
  loginTimeout: z.number().int().min(10_000).max(3_600_000).default(600_000),
  reviewTimeout: z.number().int().min(10_000).max(24 * 3_600_000).default(1_800_000),
  maxPages: z.number().int().min(1).max(500).default(50),
  delayMs: z.number().int().min(0).max(60_000).default(1_500),
  saveTimeout: z.number().int().min(1_000).max(300_000).default(15_000),
})
const ozonSellerLimits = ozonSellerLimitsObject.optional().transform((v) => v ?? ozonSellerLimitsObject.parse({}))

export interface OzonSellerSpec {
  mode: OzonSellerMode
  allowPromotionExitSku?: string
  rows?: string
  shop: string
  /** '人工确认' or '自动确认', or an ${input.*} placeholder that resolves to one. */
  approval: string
  /** '选取一些' or '轮询循环', or an ${input.*} placeholder that resolves to one. */
  scope: string
  rate: string
  maxItems: string
  intervalMinutes: string
  maxRounds: string
  profile: string
  extension?: string
  baseUrl: string
  headless: boolean
  proxy?: string
  selectors: OzonSellerSelectors
  limits: z.infer<typeof ozonSellerLimits>
}

const ozonSellerSchema: z.ZodType<OzonSellerSpec> = z.strictObject({
  mode: z.enum(OZON_SELLER_MODES).default('reprice'),
  allowPromotionExitSku: z.string().min(1).optional(),
  rows: z.string().min(1).optional(),
  shop: z.string().max(200).default(''),
  approval: approvalOrInput.default('人工确认'),
  scope: scopeOrInput.default('选取一些'),
  rate: z.string().min(1).default('12.8'),
  maxItems: z.string().min(1).default('10'),
  intervalMinutes: z.string().min(1).default('30'),
  maxRounds: z.string().min(1).default('0'),
  profile: z.string().min(1).default('ozon-seller'),
  extension: z.string().min(1).optional(),
  baseUrl: z.string().min(1).default('https://seller.ozon.ru'),
  headless: z.boolean().default(false),
  proxy: z.string().min(1).optional(),
  selectors: ozonSellerSelectors,
  limits: ozonSellerLimits,
})

/* ---------------------------------------------------------------- pluginCall */

export type PluginCall =
  | { type: 'ping' }
  | { type: 'getOzonSellerList'; productId: string }
  | { type: 'setOzonCurrency'; currencyCode: string }

const pluginCallItem: z.ZodType<PluginCall> = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ping') }),
  z.strictObject({ type: z.literal('getOzonSellerList'), productId: z.string().min(1) }),
  z.strictObject({ type: z.literal('setOzonCurrency'), currencyCode: z.string().min(1) }),
])

export interface PluginCallSpec {
  extension: string
  profile: string
  erpLogin?: string
  pageUrl: string
  callTimeout: number
  calls: PluginCall[]
}

const pluginCallSchema: z.ZodType<PluginCallSpec> = z.strictObject({
  extension: z.string().min(1),
  profile: z.string().min(1).default('ozon-edge'),
  erpLogin: z.string().min(1).optional(),
  pageUrl: z.string().min(1).default('https://www.ozon.ru/'),
  callTimeout: z.number().int().min(1_000).max(300_000).default(15_000),
  calls: z.array(pluginCallItem).min(1).max(50),
})

/* ---------------------------------------------------------------- sheetImages */

/** A bare spreadsheet column letter, "A" to "ZZ". */
export function isColumnLetter(s: string): boolean {
  return /^[A-Za-z]{1,2}$/.test(s)
}

export interface SheetImagesSpec {
  file: string
  sheet: string
  rows: string
  nameColumn: string
  costColumn: string
  imageColumn: string
  imageOnly?: boolean
  maxRows?: number
}

const sheetImagesSchema: z.ZodType<SheetImagesSpec> = z.strictObject({
  file: z.string().min(1),
  sheet: z.string().min(1).default('*'),
  rows: z.string().min(1).default('all'),
  nameColumn: z.string().min(1),
  costColumn: z.string().min(1),
  imageColumn: z.string().min(1),
  imageOnly: z.boolean().optional(),
  maxRows: z.number().int().min(1).max(1_000_000).optional(),
})

/* ---------------------------------------------------------------- priceMatch */

const priceMatchLimitsObject = z.strictObject({
  maxCards: z.number().int().min(1).max(200).default(60),
  // 至少滚到这么多张卡片才允许提前停（除非滚满 scrollTimes 轮也凑不够）：识图结果页刚打开时经常只渲染
  // 一小批卡片，给的候选太少会让人工标注和价格统计都不准，所以不能一看到两轮卡片数没变就收手。
  minCards: z.number().int().min(1).max(500).default(25),
  // 最多滚动几轮：结果页是无限滚动列表，每滚到底部算一轮；第一轮不按销量筛，第二轮起才按 salesAbove 过滤。
  scrollTimes: z.number().int().min(0).max(50).default(6),
  scrollDelay: z.number().int().min(0).max(10_000).default(500),
  widgetTimeout: z.number().int().min(1_000).max(300_000).default(8_000),
  annotateTimeout: z.number().int().min(1_000).max(24 * 3_600_000).default(7_200_000),
})
const priceMatchLimits = priceMatchLimitsObject.optional().transform((v) => v ?? priceMatchLimitsObject.parse({}))

export interface PriceMatchSpec {
  rows: string
  salesAbove: number
  rubToCny: number
  outlierFactor: number
  warnRatio: number
  prefetch: number
  maxRows?: number
  cards?: number | string
  plugin: 'dbe' | 'maozi'
  extension?: string
  profile: string
  erpLogin?: string
  proxy?: string
  headless: boolean
  timeoutMs: number
  baseUrl: string
  sorting: string
  limits: z.infer<typeof priceMatchLimits>
}

const priceMatchSchema: z.ZodType<PriceMatchSpec> = z.strictObject({
  rows: z.string().min(1),
  salesAbove: z.number().min(0).max(1_000_000).default(10),
  rubToCny: z.number().positive().max(1_000).default(0.08),
  outlierFactor: z.number().min(1.01).max(1_000).default(3),
  warnRatio: z.number().min(1).max(1_000_000).default(10),
  // 0 means no cap: keep searching rows back to back instead of pausing for annotation to catch up.
  prefetch: z.number().int().min(0).max(50).default(0),
  maxRows: z.number().int().min(1).max(1_000_000).optional(),
  // A node-face-friendly override of limits.minCards/maxCards: set either or both the same number, so
  // "how many cards to collect" is one plain field instead of nested under limits. Takes a `${input.x}`
  // string too (like priceFactor above), since a workflow input value is always text at parse time.
  cards: z.union([z.number().int().min(1).max(500), z.string().min(1)]).optional(),
  plugin: z.enum(['dbe', 'maozi']).default('dbe'),
  extension: z.string().min(1).optional(),
  profile: z.string().min(1).default('ozon-edge'),
  erpLogin: z.string().min(1).optional(),
  proxy: z.string().min(1).optional(),
  headless: z.boolean().default(false),
  timeoutMs: z.number().int().min(1_000).max(600_000).default(60_000),
  baseUrl: z.string().min(1).default('https://www.ozon.ru'),
  sorting: z.string().min(1).default('score'),
  limits: priceMatchLimits,
})
  // The dbe plugin is the one shipped in this repo, so a dbe run that names no folder still loads the plugin
  // instead of searching with no sales data at all, which would filter every card out.
  .transform(
    (s): PriceMatchSpec => ({ ...s, extension: s.extension ?? (s.plugin === 'dbe' ? 'extensions/dbe-1.0.9' : undefined) }),
  )

/* ---------------------------------------------------------------- pricing (pricing-calc.ts) */

const PRICING_CHANNELS = ['rFBS 邮政直邮', 'rFBS OGL'] as const
const PRICING_TIERS = [
  '自动',
  '自定义',
  '邮政 500克内',
  '直邮 500克内',
  '直邮 501-1000克',
  '直邮 2KG以上',
  '超小件 500G内',
  '超500G-35000G',
  '小件 2000G内',
  '大件 2000-35000G',
  '高级大件 5000内',
  '高级大件 5000-35000G',
] as const
const channelOrInput = z.union([z.enum(PRICING_CHANNELS), INPUT_PLACEHOLDER])
const tierOrInput = z.union([z.enum(PRICING_TIERS), INPUT_PLACEHOLDER])

export interface PricingSpec {
  rows?: string
  cost?: number | string
  weight?: number | string
  settle?: number | string
  channel: (typeof PRICING_CHANNELS)[number] | string
  tier: (typeof PRICING_TIERS)[number] | string
  margin: number | string
  commission: number | string
  damage: number | string
  headFee?: number | string
  perGram?: number | string
}

const pricingSchema: z.ZodType<PricingSpec> = z.strictObject({
  rows: z.string().min(1).optional(),
  cost: z.union([z.number(), z.string().min(1)]).optional(),
  weight: z.union([z.number(), z.string().min(1)]).optional(),
  settle: z.union([z.number(), z.string().min(1)]).optional(),
  channel: channelOrInput.default('rFBS 邮政直邮'),
  tier: tierOrInput.default('自动'),
  margin: z.union([z.number(), z.string().min(1)]).default(0.3),
  commission: z.union([z.number(), z.string().min(1)]).default(0.15),
  damage: z.union([z.number(), z.string().min(1)]).default(0.07),
  headFee: z.union([z.number(), z.string().min(1)]).optional(),
  perGram: z.union([z.number(), z.string().min(1)]).optional(),
}).superRefine((spec, ctx) => {
  if (!spec.rows) for (const name of ['cost', 'weight', 'settle'] as const) {
    if (spec[name] === undefined) ctx.addIssue({ code: 'custom', path: [name], message: name + ' is required for single-item pricing' })
  }
})

/* ---------------------------------------------------------------- sheet (sheet-runner.ts) */

export interface RawSheetSpec {
  file: string
  sheet: string
  columns: string[]
  where: string | Record<string, string[]>
  separator: string
  dedupe: boolean
  selectedTerms?: string
}

export interface SheetSpec {
  file: string
  sheet: string
  columns: string[]
  where: Record<string, string[]>
  separator: string
  dedupe: boolean
  /** True when `where`'s values came from the console's exact-match picker, not a hand-typed filter. */
  exact?: boolean
  selectedTerms?: string
}

const rawSheetSchema: z.ZodType<RawSheetSpec> = z.strictObject({
  file: z.string().min(1),
  sheet: z.string().min(1).default('*'),
  columns: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).transform((v) => (Array.isArray(v) ? v : [v])),
  where: z
    .union([z.string(), z.record(z.string(), z.union([z.string(), z.array(z.string())]))])
    .default({})
    .transform((v): string | Record<string, string[]> =>
      typeof v === 'string' ? v : Object.fromEntries(Object.entries(v).map(([k, val]) => [k, Array.isArray(val) ? val : [val]])),
    ),
  separator: z.string().min(1).default('；'),
  dedupe: z.boolean().default(true),
  selectedTerms: z.string().optional(),
})

/* ---------------------------------------------------------------- task */

export interface Task {
  name: string
  description?: string
  site?: string
  headless: boolean
  allowEval: boolean
  profile?: string
  inputs: Record<string, InputSpec>
  limits: { timeout: number; delay: [number, number]; retries: number; maxItems?: number; detailConcurrency: number }
  start?: string
  steps: Step[]
  collect?: Collect
  sheet?: RawSheetSpec
  ozon?: RawOzonSpec
  ozonImage?: OzonImageSpec
  pluginCall?: PluginCallSpec
  sheetImages?: SheetImagesSpec
  priceMatch?: PriceMatchSpec
  ali1688PriceMatch?: { rows: string; cards: number | string; mode: string; prefetch: number; maxRows?: number; profile: string; proxy?: string; extension?: string; headless: boolean; timeoutMs: number; baseUrl: string; limits: { scrollTimes: number; scrollDelay: number; annotateTimeout: number; antibotTimeout: number } }
  sheetMerge?: { clean: string; ozon: string; ali: string }
  skuCheck?: { source: string; shop: string; reviewMode?: string }
  skuRecord?: { listing: string; source: string }
  ali1688Image?: Ali1688ImageSpec
  ali1688Detail?: Ali1688DetailSpec
  ozonSeller?: OzonSellerSpec
  pricing?: PricingSpec
  lotmiOrders?: { baseUrl: string; profile: string; shop: string; scope: string; headless: boolean; proxy?: string; imageProxy?: string; loginTimeout: number; maxPages: number }
  orderCost?: { source: string; prepared?: string; match?: string; prepare?: boolean }
}

const taskLimitsObject = z.strictObject({
  timeout: z.number().int().min(1_000).max(600_000).default(30_000),
  delay: z.tuple([z.number().int().min(0).max(60_000), z.number().int().min(0).max(60_000)]).default([300, 1_200]),
  retries: z.number().int().min(0).max(10).default(2),
  maxItems: z.number().int().min(1).max(1_000_000).optional(),
  detailConcurrency: z.number().int().min(1).max(6).default(2),
})
const taskLimits = taskLimitsObject.optional().transform((v) => v ?? taskLimitsObject.parse({}))

const stepSchema = z
  .record(z.string(), z.unknown())
  .superRefine((raw, ctx) => {
    const present = STEP_ACTIONS.filter((a) => Object.hasOwn(raw, a))
    if (present.length === 0) {
      const keys = Object.keys(raw)
      ctx.addIssue({ code: 'custom', message: `unknown action "${keys[0] ?? ''}" (expected one of: ${STEP_ACTIONS.join(', ')})` })
    } else if (present.length > 1) {
      ctx.addIssue({ code: 'custom', message: `each step needs exactly one action (got: ${present.join(', ')})` })
    }
  })
  .transform((raw, ctx): Step => {
    const action = STEP_ACTIONS.find((a) => Object.hasOwn(raw, a)) as Step['action']
    const parsed = STEP_ARGS[action].safeParse(raw[action])
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: 'custom', path: [action, ...issue.path], message: issue.message })
      }
      return z.NEVER
    }
    return { action, args: parsed.data } as Step
  })

const taskSchema = z
  .strictObject({
    name: z.string().min(1).max(200),
    description: z.string().max(2_000).optional(),
    site: z.string().min(1).max(100).optional(),
    headless: z.boolean().default(true),
    allowEval: z.boolean().default(false),
    profile: z.string().min(1).optional(),
    inputs: inputSpecs.default({}),
    limits: taskLimits,
    start: z.string().min(1).optional(),
    steps: z.array(stepSchema).default([]),
    collect: collect.optional(),
    sheet: rawSheetSchema.optional(),
    ozon: rawOzonSpec.optional(),
    ozonImage: ozonImageSchema.optional(),
    pluginCall: pluginCallSchema.optional(),
    sheetImages: sheetImagesSchema.optional(),
    priceMatch: priceMatchSchema.optional(),
    ali1688PriceMatch: z.strictObject({
      rows: z.string().min(1),
      mode: z.string().refine((v) => ['web', 'assistant', '网页', '采购助手'].includes(v) || /^\$\{input\.[A-Za-z]\w{0,39}\}$/.test(v), '搜索方式必须是网页或采购助手').default('web'),
      cards: z.union([z.number().int().min(1).max(500), z.string().min(1)]).default(30),
      prefetch: z.number().int().min(0).max(50).default(0),
      maxRows: z.number().int().positive().optional(),
      profile: z.string().min(1).default('ali1688'),
      proxy: z.string().min(1).optional(),
      extension: z.string().min(1).optional(),
      headless: z.boolean().default(false),
      timeoutMs: z.number().int().min(1000).max(600000).default(60000),
      baseUrl: z.string().min(1).default('https://www.1688.com/'),
      limits: z.strictObject({
        scrollTimes: z.number().int().min(0).max(50).default(15),
        scrollDelay: z.number().int().min(0).max(10000).default(1000),
        annotateTimeout: z.number().int().min(1000).max(86400000).default(7200000),
        antibotTimeout: z.number().int().min(1000).max(86400000).default(600000),
      }).default({ scrollTimes: 15, scrollDelay: 1000, annotateTimeout: 7200000, antibotTimeout: 600000 }),
    }).optional(),
    sheetMerge: z.strictObject({ clean: z.string().min(1), ozon: z.string(), ali: z.string() }).optional(),
    skuCheck: z.strictObject({ source: z.string().min(1), shop: z.string().min(1), reviewMode: z.string().optional() }).optional(),
    skuRecord: z.strictObject({ listing: z.string(), source: z.string().min(1) }).optional(),
    ali1688Image: ali1688ImageSchema.optional(),
    ali1688Detail: ali1688DetailSchema.optional(),
    ozonSeller: ozonSellerSchema.optional(),
    pricing: pricingSchema.optional(),
    lotmiOrders: z.strictObject({ baseUrl: z.string().url().default('https://seller.lotmi-market.com'), profile: z.string().min(1).default('ozon-seller-16'), shop: z.string().default(''), scope: z.string().default('批量巡店'), headless: z.boolean().default(false), proxy: z.string().optional(), imageProxy: z.string().url().optional(), loginTimeout: z.number().int().min(1000).default(600000), maxPages: z.number().int().min(1).max(500).default(50) }).optional(),
    orderCost: z.strictObject({ source: z.string().min(1), prepared: z.string().min(1).optional(), match: z.string().min(1).optional(), prepare: z.boolean().optional() }).optional(),
  })
  .superRefine((t, ctx) => {
    const blocks: { name: string; present: boolean }[] = [
      { name: 'sheet', present: t.sheet !== undefined },
      { name: 'ozon', present: t.ozon !== undefined },
      { name: 'ozonImage', present: t.ozonImage !== undefined },
      { name: 'pluginCall', present: t.pluginCall !== undefined },
      { name: 'sheetImages', present: t.sheetImages !== undefined },
      { name: 'priceMatch', present: t.priceMatch !== undefined },
      { name: 'ali1688PriceMatch', present: t.ali1688PriceMatch !== undefined },
      { name: 'sheetMerge', present: t.sheetMerge !== undefined },
      { name: 'skuCheck', present: t.skuCheck !== undefined },
      { name: 'skuRecord', present: t.skuRecord !== undefined },
      { name: 'ali1688Image', present: t.ali1688Image !== undefined },
      { name: 'ali1688Detail', present: t.ali1688Detail !== undefined },
      { name: 'ozonSeller', present: t.ozonSeller !== undefined },
      { name: 'pricing', present: t.pricing !== undefined },
      { name: 'lotmiOrders', present: t.lotmiOrders !== undefined },
      { name: 'orderCost', present: t.orderCost !== undefined },
    ]
    const special = blocks.filter((b) => b.present)
    const hasNavigation = t.start !== undefined || t.steps.some((s) => s.action === 'goto')
    const hasBrowserFlow = hasNavigation || t.steps.length > 0 || t.collect !== undefined

    if (special.length > 0 && hasBrowserFlow) {
      const parts = [t.start !== undefined && 'start', t.steps.length > 0 && 'steps', t.collect !== undefined && 'collect'].filter(
        (x): x is string => typeof x === 'string',
      )
      if (special[0].name === 'sheet') {
        ctx.addIssue({ code: 'custom', message: `a "sheet" task is not a web page: remove ${parts.join(', ')}` })
      } else {
        ctx.addIssue({ code: 'custom', message: `a "${special[0].name}" task cannot also have ${parts.join('/')}; remove ${parts.join(', ')}` })
      }
    }
    if (special.length > 1) {
      for (let i = 1; i < special.length; i++) {
        ctx.addIssue({ code: 'custom', message: `a "${special[0].name}" task cannot also have "${special[i].name}"; remove ${special[i].name}` })
      }
    }
    if (special.length === 0 && !hasNavigation) {
      ctx.addIssue({ code: 'custom', message: 'a task needs a "start" URL or a "goto" step, or one of: sheet, ozon, ozonImage, pluginCall, sheetImages, priceMatch, ali1688PriceMatch, sheetMerge, ali1688Image, ali1688Detail, ozonSeller, pricing' })
    }

    if (t.start !== undefined && !t.start.includes('${input.') && !/^https?:\/\//i.test(t.start)) {
      ctx.addIssue({ code: 'custom', path: ['start'], message: 'start must be an absolute http(s) URL' })
    }
    for (const [i, s] of t.steps.entries()) {
      if (s.action === 'eval' && !t.allowEval) {
        ctx.addIssue({ code: 'custom', path: ['steps', i], message: `steps[${i}].eval needs "allowEval: true" at the top level` })
      }
      if (s.action === 'collect') checkCollect(s.args, `steps[${i}].collect`, ctx)
    }
    if (t.collect) checkCollect(t.collect, 'collect', ctx)
  }) as unknown as z.ZodType<Task>

function checkCollect(c: Collect, where: string, ctx: z.RefinementCtx): void {
  for (const [name, spec] of Object.entries(c.fields)) checkRegex(spec, `${where}.fields.${name}`, ctx)
  if (c.key !== undefined && !Object.hasOwn(c.fields, c.key) && c.key !== c.detail?.urlField) {
    ctx.addIssue({ code: 'custom', path: [where, 'key'], message: `collect.key "${c.key}" is not one of this collect's fields` })
  }
  if (c.detail && !Object.hasOwn(c.fields, c.detail.urlField)) {
    ctx.addIssue({
      code: 'custom',
      path: [where, 'detail'],
      message: `collect.detail's list fields must include "${c.detail.urlField}" (its urlField)`,
    })
  }
}

/* ---------------------------------------------------------------- plan */

/** start (as a goto), then the declared steps, then a trailing collect block if the task has one. */
export function buildPlan(task: Task): Step[] {
  const plan: Step[] = []
  if (task.start !== undefined) plan.push({ action: 'goto', args: task.start })
  plan.push(...task.steps)
  if (task.collect) plan.push({ action: 'collect', args: task.collect })
  return plan
}

/* ---------------------------------------------------------------- parse */

export type ParseResult = { ok: true; task: Task } | { ok: false; errors: string[] }

function zodIssuesToErrors(issues: z.ZodIssue[]): string[] {
  return issues.map((i) => {
    const path = i.path
      .map((p, idx) => (typeof p === 'number' ? `[${p}]` : idx === 0 ? String(p) : `.${String(p)}`))
      .join('')
    return path ? `${path}: ${i.message}` : i.message
  })
}

export function parseTask(text: string): ParseResult {
  let raw: unknown
  try {
    raw = parseYaml(text)
  } catch (e) {
    return { ok: false, errors: [`YAML: ${e instanceof Error ? e.message : String(e)}`] }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['a task file must be a YAML mapping (object) at the top level'] }
  }
  const parsed = taskSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, errors: [...new Set(zodIssuesToErrors(parsed.error.issues))] }
  const task = parsed.data
  const inputErrors = checkInputs(task)
  if (inputErrors.length > 0) return { ok: false, errors: [...new Set(inputErrors)] }
  return { ok: true, task }
}
