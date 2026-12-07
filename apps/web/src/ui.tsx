import { LoaderCircle } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ApiError, type NodeStatus } from './api'

const LABEL: Record<NodeStatus, string> = {
  queued: '排队中',
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
  pending: '等待中',
  skipped: '已跳过',
}

export function StatusTag({ status }: { status: NodeStatus }) {
  return (
    <span className={`tag ${status}`}>
      {status === 'running' && <LoaderCircle size={12} className="spin" />}
      {LABEL[status]}
    </span>
  )
}

export interface ToastMsg {
  text: string
  bad?: boolean
}

export function Toast({ msg, onDone }: { msg: ToastMsg | null; onDone: () => void }) {
  useEffect(() => {
    if (!msg) return
    const t = window.setTimeout(onDone, msg.bad ? 7000 : 3000)
    return () => window.clearTimeout(t)
  }, [msg, onDone])
  if (!msg) return null
  return (
    <div className={`toast${msg.bad ? ' bad' : ''}`} role="status">
      {msg.text}
    </div>
  )
}

export function errorText(e: unknown): string {
  if (e instanceof ApiError) return e.details?.length ? `${e.message}: ${e.details.join('; ')}` : e.message
  return e instanceof Error ? e.message : String(e)
}

/**
 * Wraps `children` with a hover/focus tooltip shown in a portal, so it is never clipped by an
 * ancestor's `overflow` (the canvas and its nodes both clip). Renders only the children when
 * `text` is empty or null: most inputs have no description to show.
 */
export function Tip({ text, children }: { text: string | null | undefined; children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null)
  if (!text) return children
  const show = () => {
    const r = ref.current?.getBoundingClientRect()
    if (r) setPos({ x: r.left, y: r.bottom + 6 })
  }
  const hide = () => setPos(null)
  return (
    <span ref={ref} className="tip-trigger" onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide}>
      {children}
      {pos &&
        createPortal(
          <div className="tip-bubble" style={{ left: pos.x, top: pos.y }} role="tooltip">
            {text}
          </div>,
          document.body,
        )}
    </span>
  )
}

export function Dialog({
  title,
  children,
  onClose,
  actions,
  wide = false,
}: {
  title: string
  children: ReactNode
  onClose: () => void
  actions: ReactNode
  /** A roomy dialog for tables. */
  wide?: boolean
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="dialog-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`dialog${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        <div className="body">{children}</div>
        <footer>{actions}</footer>
      </div>
    </div>
  )
}

export const TEMPLATE = `name: 示例任务
site: example.com
headless: true
start: https://example.com/list

collect:
  list: ".item"
  fields:
    title: "h2"
    url: { selector: "h2 a", attr: href, absolute: true }
  next: "a.next"
  maxPages: 3
  detail:
    fields:
      price: ".price"

limits:
  maxItems: 100
  retries: 2
  delay: [300, 1200]
`

export const SHEET_TEMPLATE = `name: 表格取词

# 读取 sheets 文件夹里的 .xlsx，不打开浏览器。
# 输出一条结果：terms（用分隔符连起来的词）、count（词数）、rows（命中的行数）。
inputs:
  book: { label: 表格文件, default: demo-terms.xlsx, pick: workbook }
  tab: { label: 分表, pick: worksheet, of: book }

sheet:
  file: "\${input.book}"
  sheet: "\${input.tab}"
  columns: [核心俄语热搜词, 长尾俄语搜索词]
  where:
    优先级: S
    风险级: [中, 低]
  separator: "；"
`

export const OZON_TEMPLATE = `name: Ozon 选品

# 打开一个带真实插件的持久化浏览器窗口，依次检索每个词，读取插件注入到商品卡片里的数据，
# 匹配规则的商品先交人工复核，批准后才会点击卡片上的“商品采集”，把商品发送到大白鹅ERP。
# 窗口总是可见（插件在无界面模式下不可靠）。
# 首次使用：在 ozon-dbe 这个浏览器配置里手动登录一次 seller.ozonru.cn（插件的本地模式要读卖家后台登录态）。
inputs:
  terms: { label: 检索词, default: "示例词1；示例词2" }

ozon:
  plugin: dbe                     # dbe：大白鹅跨境（默认）；maozi：旧的毛子ERP插件
  terms: "\${input.terms}"
  separator: "；"
  extension: "extensions/dbe-1.0.9"   # 解压后的插件目录，里面要有 manifest.json
  profile: ozon-dbe               # 持久化登录态目录名，首次运行后手动登录一次即可复用
  erpLogin: dbe                   # 可选：profiles/dbe.json（pnpm cli login dbe https://erp.dbekuajing.com）
  rules:
    newBadge: true
    turnoverPositive: true
    monthlySalesMin: 200
  review: true                    # true：先列出候选，等人工在控制台批准/跳过；false：匹配后直接处理
  collect: false                  # true：点卡片上的“商品采集”，把商品发送到ERP；false：只记录不点击
  limits:
    maxCardsPerTerm: 60
    scrollTimes: 6
    reviewTimeout: 600000
`

export const PLUGIN_TEMPLATE = `name: 大白鹅插件调用

# 打开带大白鹅插件的持久化浏览器，按顺序调用插件的功能，每次调用写出一行结果。
# 可用的调用：ping、getOzonSellerList（需要 Ozon 可访问）、setOzonCurrency。
inputs:
  productId: { label: Ozon 商品ID, default: "1234567890" }

pluginCall:
  extension: "extensions/dbe-1.0.9"
  profile: ozon-dbe
  erpLogin: dbe
  calls:
    - { type: ping }
    - { type: getOzonSellerList, productId: "\${input.productId}" }
`

export const OZON_IMAGE_TEMPLATE = `name: Ozon 识图

# 在 ozon.ru 的识图接口上传一张图片，拿到结果页地址后打开它，不读取商品数据（交给下一个节点）。
# image 既可以是 http(s) 图片地址，也可以是本机的绝对路径。
inputs:
  image: { label: 图片地址或本机路径, type: image, default: "https://ir.ozone.ru/s3/multimedia-1-w/wc500/14465714900.jpg" }

ozonImage:
  image: "\${input.image}"
  profile: ozon-edge              # 和 Ozon 选品节点共用同一个持久化浏览器配置目录
  sorting: score
  # proxy: "http://127.0.0.1:7897" # 可选：不填则沿用系统代理，Ozon 需要俄罗斯出口
`

export const SHEET_IMAGES_TEMPLATE = `name: 表格图片清洗

# 从 sheets 目录下的 .xlsx 里取出每行的名称、进货价和图片，写成一份行清单，交给下一个节点（如"识图比价"）去逐行处理。
# nameColumn/costColumn/imageColumn 既可以写表头文字，也可以写列字母（如 A、G）；三项都写列字母时整张分表都当数据区，不找表头。
sheetImages:
  file: "货盘表.xlsx"
  sheet: "*"
  nameColumn: "产品名称"
  costColumn: "售价"
  imageColumn: "产品图片"
  # maxRows: 20            # 可选：先取前几行试跑
`

export const PRICE_MATCH_TEMPLATE = `name: 识图比价

# 读取"表格图片清洗"节点写出的行清单，逐行用图片在 ozon.ru 识图，筛出销量大于 salesAbove 的候选商品，
# 交给"识图标注"页面人工勾选同款，再算出最低价、销量前三商品价格、平均价（卢布和人民币）。
priceMatch:
  rows: "\${input.rows}"
  cards: "\${input.cards}"              # 每行识图结果保留多少个候选商品（同时是收集下限和上限）
  salesAbove: 10
  rubToCny: 0.08
  profile: ozon-edge               # 和 Ozon 选品、识图节点共用同一个持久化浏览器配置目录
  # proxy: "http://127.0.0.1:7897" # 可选：不填则沿用系统代理，Ozon 需要俄罗斯出口
inputs:
  rows: { label: 行清单文件（上游"表格图片清洗"节点的 rowsFile） }
  cards: { label: 候选卡片数量, type: number, min: 1, max: 500, step: 1, default: 25 }
`

export const ALI1688_PRICE_MATCH_TEMPLATE = `name: 1688 识图比价
inputs:
  clean: { label: 图片清洗运行 ID }
  cards: { label: 候选卡片数量, type: number, min: 1, max: 500, step: 1, default: 30 }
ali1688PriceMatch:
  rows: "\${input.clean}"
  cards: "\${input.cards}"
`

export const ALI1688_IMAGE_TEMPLATE = `name: 1688 识图搜索

# 打开 1688 的识图搜索页，通过页面自带的上传按钮提交图片，只打开结果页，不读取商品数据（交给"1688 商品信息爬取"节点）。
# image 既可以是 http(s) 图片地址，也可以是本机的绝对路径。
# 1688 默认直连，不用代理；遇到滑块/安全验证会暂停并等待人工在浏览器窗口里完成验证。
inputs:
  image: { label: 图片地址或本机路径, type: image, default: "https://example.com/sample.jpg" }

ali1688Image:
  image: "\${input.image}"
  profile: ali1688                # 独立的持久化浏览器配置目录，不要和 ozon-dbe 共用（插件会误触发）
`

export const ALI1688_DETAIL_TEMPLATE = `name: 1688 商品信息爬取

# 读取一个或多个 1688 链接：商品详情页按原样读取；结果页/识图结果页会先展开成前 maxItems 个商品链接再逐个读取。
# 多个链接之间用 separator 分隔（默认中文分号）。遇到滑块/安全验证会暂停并等待人工在浏览器窗口里完成验证。
inputs:
  urls: { label: 商品或结果页链接（用 ； 分隔） }

ali1688Detail:
  urls: "\${input.urls}"
  separator: "；"
  maxItems: 10
  delayMs: 1500
  profile: ali1688                # 和"1688 识图搜索"节点共用同一个持久化浏览器配置目录
`

export const OZON_SELLER_TEMPLATE = `name: 首次上架商品竞价改价

# 登录 seller.ozon.ru 卖家后台，读取当前店铺名称，筛出"在售"且价格指数"不利/无数值"的商品，
# 按竞对价格或"最高价格×0.49"规则算出新的最高价格和促销活动限制；approval 为"人工确认"时先在复核面板等待批准。
# 首次运行前，先用"登录站点"把 seller.ozon.ru 的登录态保存到 profile 对应的持久化浏览器配置目录里。
# selectors 均未在真实登录会话上验证过，首次真实运行请有人在旁看着。
inputs:
  shop: { label: 店铺, pick: sellerShop, default: "" }
  approval: { label: 改价方式, type: choice, options: ["人工确认", "自动确认"], default: "人工确认" }
  scope: { label: 执行范围, type: choice, options: ["选取一些", "轮询循环"], default: "选取一些" }
  maxItems: { label: 单轮最多处理商品数, type: number, min: 1, max: 500, default: "10" }

ozonSeller:
  mode: reprice
  shop: "\${input.shop}"
  approval: "\${input.approval}"
  scope: "\${input.scope}"
  maxItems: "\${input.maxItems}"
  rate: "12.8"
  profile: ozon-seller
  baseUrl: https://seller.ozon.ru
  headless: false
`

export const PRICING_TEMPLATE = `name: 定价

# 根据产品成本、单品重量、结算价，按"【内部】Ozon运费与定价核算"的公式算出利润、现毛利率、销售价和保底价。
# channel 选 rFBS 两套运费体系之一；tier 留"自动"按重量（OGL 还看结算价）自动选档位，也可以手动钉死某一档，
# 或选"自定义"用 headFee/perGram 自己填头程费和每克尾程价。margin/commission/damage 都可以在节点上调。
inputs:
  cost: { label: 产品成本, type: number, min: 0, step: 0.1 }
  weight: { label: 单品重量（g）, type: number, min: 0.1, max: 35000, step: 1 }
  settle: { label: 结算价, type: number, min: 0.01, step: 0.1 }
  channel: { label: 运费渠道, type: choice, options: ["rFBS 邮政直邮", "rFBS OGL"], default: "rFBS 邮政直邮" }
  tier: { label: 运费档位, type: choice, options: ["自动", "自定义", "邮政 500克内", "直邮 500克内", "直邮 501-1000克", "直邮 2KG以上", "超小件 500G内", "超500G-35000G", "小件 2000G内", "大件 2000-35000G", "高级大件 5000内", "高级大件 5000-35000G"], default: "自动" }
  margin: { label: 应得毛利率, description: "表格里超小件档默认 0.2，其余档默认 0.3", type: number, min: 0, max: 0.95, step: 0.01, default: 0.3 }
  commission: { label: 佣金率, type: number, min: 0, max: 0.9, step: 0.01, default: 0.15 }
  damage: { label: 货损率, description: "表格里邮政/直邮用 0.07，OGL 用 0.10", type: number, min: 0, max: 0.9, step: 0.01, default: 0.07 }
  headFee: { label: 固定头程费（仅自定义档位用）, type: number, min: 0, step: 0.01, default: 1.9 }
  perGram: { label: 每克尾程价（仅自定义档位用）, type: number, min: 0, step: 0.0001, default: 0.0191 }

pricing:
  cost: "\${input.cost}"
  weight: "\${input.weight}"
  settle: "\${input.settle}"
  channel: "\${input.channel}"
  tier: "\${input.tier}"
  margin: "\${input.margin}"
  commission: "\${input.commission}"
  damage: "\${input.damage}"
  headFee: "\${input.headFee}"
  perGram: "\${input.perGram}"
`
