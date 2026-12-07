# Webspider

用 Playwright 控制浏览器、按 YAML 任务文件抓取和点击网页的本机平台。提供命令行和网页控制台两种用法。

- 任务是 `tasks/*.yaml` 文件，写步骤（打开、点击、填写、滚动、截图……）和抓取规则（列表、翻页、详情页）。
- 每次运行在 `runs/<id>/` 下生成 `items.jsonl`、`items.csv`、`meta.json`、`errors.jsonl`、`run.log`，以及 `screenshots/`、`html/`、`downloads/`。
- 登录态用 Playwright `storageState` 保存在 `profiles/<名称>.json`，任务里用 `profile:` 引用。
- 工作流是 `workflows/*.json`，在控制台的画布上把任务连成节点图，按成功或失败决定下一步。
- 控制台只监听 `127.0.0.1`，支持多任务排队（同时运行 2 个）、cron 定时、实时画面（可直接点击和输入）。

## 安装与启动

需要 Node 24 和 pnpm。

```powershell
pnpm install
pnpm build            # 类型检查并构建网页控制台
pnpm start            # 启动控制台 http://127.0.0.1:8787
```

Windows 上不用敲命令：装好依赖后，双击项目根目录的 `启动控制台.bat`。它会检查 Node 和依赖，前端比源码旧时自动重新构建，在后台启动控制台并打开浏览器，关掉窗口服务也不会停。控制台已经在运行时，它只会再打开一次页面。`停止控制台.bat` 用来停止，有任务在跑或开着实时会话时会先问一声。两个脚本都能带参数：`启动控制台.bat -Port 8788`、`启动控制台.bat -NoBrowser`、`停止控制台.bat -Force`。桌面快捷方式：运行 `powershell -ExecutionPolicy Bypass -File scripts\shortcuts.ps1`，会生成“Webspider 控制台”和“Webspider 停止”，项目挪了位置后重新运行一次，加 `-Remove` 删除。服务日志在 `.server.log` 和 `.server.err.log`，临时文件放在项目里的 `.tmp/`，系统盘空间紧张时也能运行。

从 GitHub 获取新版本时，双击根目录的 `一键更新项目.bat`。它会执行安全的 `git pull --ff-only origin main`，保留本机的表格、图片、登录态和运行记录；依赖变化时会自动更新依赖并重新构建。更新期间不会强行中断正在运行的任务；更新完成后，先双击 `停止控制台.bat`，再双击 `启动控制台.bat` 使新版本生效。

浏览器：优先用 Playwright 自带的 Chromium，其次用 Playwright 缓存目录里最新的 `chromium-*`，最后用系统 Chrome 或 Edge。没有可用浏览器时运行 `node node_modules/playwright/cli.js install chromium`，或用环境变量指定。

```powershell
pnpm cli doctor       # 查看会用哪个浏览器
```

| 环境变量 | 作用 |
| --- | --- |
| `WEBSPIDER_BROWSER` | 指定浏览器可执行文件的完整路径 |
| `WEBSPIDER_HOME` | 数据根目录，默认是项目目录（`tasks/`、`runs/`、`profiles/`、`data/` 都在其下） |
| `PORT` | 控制台端口，也可用 `--port` |
| `WEBSPIDER_RECORD` | 设为 `1` 时，每次运行都把浏览器页面录成 `.webm`，存到 `runs/<运行ID>/videos/`。默认关闭 |

`ozon`、`ozonImage`、`priceMatch`、`ozonSeller`、1688 这类要加载插件或过反爬页的任务必须开一个真实的有界面窗口。所有这些 Edge 窗口一律出现在主屏幕内（默认位于左上角偏移 80 像素处，`--window-position=80,80`），不会再被放到屏幕之外，随时可以直接看、直接点。浏览器配置目录会记住上一次的窗口位置，所以启动后还会检查一次：如果窗口落在屏幕之外或被最小化，就用 CDP 把它移回来。启动时窗口不会抢走你正在使用的程序的键盘焦点；同时关掉了 Windows 对「被遮挡窗口」的降帧限制，被别的窗口盖住时页面照常渲染、定时器照常跑，控制台「实时画面」不会卡。

这是「启动时不抢焦点」，不是「不能操作」：在「实时画面」里选中任意一个运行中的浏览器（任务、工作流节点、登录会话都一样），点「切到真实窗口」，窗口会被确保在主屏幕内并提到所有窗口最前面，之后可以直接用鼠标键盘操作。对应接口是 `POST /api/live/:id/focus`。窗口在屏幕内也可能被别的程序盖住，所以这一步还会通过 Win32 把该浏览器配置目录下的窗口置顶再取消置顶（见 `apps/server/src/window-raise.ts`）。

带插件的任务（`ozon` 节点）选浏览器的顺序是：`WEBSPIDER_BROWSER`，然后系统的 Microsoft Edge，最后才是 Playwright 的 Chromium。原因有两个：

- Google Chrome 137 起忽略 `--load-extension`，加载不了解压的插件。如果 `WEBSPIDER_BROWSER` 指向 Chrome，会直接报错，不会打开一个没有插件的窗口。
- 实测 Playwright 自带的 Chromium 145 会被 Ozon 拦下，连俄罗斯出口也一样；Edge 可以正常打开。原因没有进一步确认，推测和浏览器版本或指纹有关。

## 命令行

```powershell
pnpm cli validate demo-list.yaml           # 只检查任务文件
pnpm cli run demo-list.yaml                # 立即运行，默认无界面
pnpm cli run demo-list.yaml --headed       # 显示浏览器窗口
pnpm cli run demo-list.yaml --max-pages 2 --max-items 20
pnpm cli run demo-form.yaml --input text=你好   # 给任务的输入赋值，可重复
pnpm cli run demo-list.yaml --resume <run-id>   # 接着上次的结果继续
pnpm cli login shop https://example.com/login   # 打开窗口手动登录，回车保存
```

任务文件名不带路径时从 `tasks/` 里找。

## 试一试

`tasks/` 里有四个演示任务。前三个对应 `tests/fixture-server.ts` 这个本地小站点（分页列表、详情页、表单、登录墙），`demo-terms.yaml` 读 `sheets/demo-terms.xlsx`，不需要浏览器。

```powershell
pnpm fixture                                # 启动演示站点 http://127.0.0.1:8799
pnpm cli run demo-list.yaml                 # 列表翻页加详情页，抓 10 条
pnpm cli run demo-form.yaml                 # 填表、点击、等待、截图
pnpm cli login demo http://127.0.0.1:8799/login
pnpm cli run demo-login.yaml                # 带登录态访问 /private
pnpm cli run demo-terms.yaml                # 读表格，取 S 级、风险中低的检索词
```

## 任务文件

```yaml
name: shop-list              # 必填
site: shop                   # 可选，仅用于分组显示
description: 爬取店铺商品列表    # 可选，最长 300 字，鼠标悬停在工作流节点名称上会显示
profile: shop                # 可选，使用已保存的登录态
headless: true               # 默认 true
allowEval: false             # 默认 false，用 eval 步骤时必须设为 true
inputs:                      # 可选，任务的输入，运行时可以改，用 ${input.名称} 引用
  keyword: { default: 鞋, label: 搜索词, description: 支持中文和俄语 }   # 有 default 就不必填；写成 `keyword:` 则必填；description 可选，鼠标悬停在工作流节点的这个输入上会显示
start: https://example.com/list    # 起始页，可省略（改用 goto 步骤）
limits:
  maxItems: 200              # 可选，达到后停止
  retries: 2                 # 页面失败后的重试次数（0-10）
  timeout: 30000             # 单步超时，毫秒
  delay: [300, 1200]         # 除第一次外，每次打开页面（翻页、详情页）前随机等待的范围，毫秒
  detailConcurrency: 2       # 同时打开的详情页数（1-6）
steps:                       # 在抓取之前依次执行
  - click: ".cookie-accept"
collect:                     # 列表抓取规则，在 steps 之后执行
  list: li.item              # 每条记录的根元素选择器
  key: title                 # 可选，用哪个列表字段去重和断点续跑
  fields:
    title: h2                              # 写成字符串就是 CSS 选择器取文本
    url: { selector: "h2 a", attr: href, absolute: true }
  next: a.next               # 可选，翻页按钮
  maxPages: 5                # 默认 5，最大 1000
  detail:                    # 可选，逐条打开详情页
    urlField: url            # 列表里存详情页地址的字段，默认 url
    waitFor: .title          # 可选，等这个元素出现
    fields:
      price: { selector: .price, regex: '(\d+)' }
      tags: { selector: ".tags i", multiple: true }
```

字段写法：`selector`（缺省时取根元素本身）、`attr`（默认 `text`，也可用 `html`、`value` 或任意属性名）、`regex`（有捕获组时取第一组）、`absolute`（把链接补成绝对地址）、`multiple`（返回数组，CSV 里用 ` | ` 连接）、`default`（取不到时的默认值）。

### 输入

`inputs` 把任务里会变的值提出来，同一个脚本就能在不同场合复用。声明后用 `${input.名称}` 引用：

```yaml
inputs:
  keyword: { default: 鞋 }
start: https://example.com/search?q=${input.keyword|url}
steps:
  - fill: { selector: "#q", value: "${input.keyword}" }
```

- 可以用在 `start`、`goto` 的地址，以及 `click`、`fill`、`select`、`waitFor`、`collect` 等步骤的选择器和值里。`${input.名称|url}` 会做 URL 编码，用在地址里。
- `eval` 的 JS 代码里不能用，解析时会报错。需要把值交给页面，用 `fill`、`select` 或 `press`。
- 地址里用了输入，填入后会再检查一次必须是 `http(s)` 地址。
- 值只当作文本填入，不会被再次解释：值里即使写着 `${env.X}` 也只是普通文字。
- 没有默认值又没给值，运行会被拒绝（接口返回 422，命令行直接报错）。每个值最长 5000 个字符。
- 控制台点“运行”会弹出输入框。接口是 `POST /api/runs`，带 `{ "file": "...", "inputs": { "keyword": "伞" } }`。
- `${env.名称}` 读环境变量，仍然只在 `fill` 的值里生效，适合放密码。

输入默认是文本。加上 `type` 可以声明成数字、选项或开关，控制台会换成对应的控件，运行前也会检查值：

```yaml
inputs:
  mode:   { type: choice, options: [fast, full], default: fast }
  factor: { type: number, min: 0.5, max: 10, step: 0.5, default: 3 }
  dryRun: { type: boolean }
```

- `type` 取 `text`（默认）、`number`、`choice`、`boolean`。值在内部仍是文本，`${input.名称}` 照常替换。
- `choice` 必须带 `options`（字符串列表，不重复，最多 50 项），值只能是其中之一。
- `number` 只接受十进制数，如 `3`、`-2.5`，不接受 `1e3`、`.5`。`min`、`max` 限定范围，`step` 只决定控制台数字框的步长。
- `boolean` 的值是 `true` 或 `false`（不分大小写，统一成小写）。不写 `default` 时默认是 `false`，所以开关不会是必填。
- `type` 不能和 `pick` 同时写。`options` 只配 `choice`，`min`、`max`、`step` 只配 `number`，默认值也要符合自己的类型，否则解析时报错。
- 值不合法时，运行在开始前就被拒绝（接口返回 422，指出是哪个输入）。工作流节点里写死的值也会在控制台给出警告；引用上游结果的值要到那个节点运行时才能检查，不合格就让该节点失败。
- 没写 `type` 的旧文件行为不变。

### 步骤

每一步是只有一个动作的映射，例如 `- click: "#go"`。

| 动作 | 写法 |
| --- | --- |
| `goto` | `goto: https://…` 或 `{ url, waitUntil }` |
| `click` | `click: 选择器` 或 `{ selector, nth, timeout, optional }` |
| `fill` | `{ selector, value }` |
| `press` | `{ selector, key }`，`selector` 可省略 |
| `select` | `{ selector, value }` |
| `wait` | 毫秒数，例如 `wait: 1000` |
| `waitFor` | `waitFor: 选择器` 或 `{ selector, state, timeout }` |
| `scroll` | `top`、`bottom`，或 `{ to, selector, times, delay }` |
| `screenshot` | `screenshot: 名称` 或 `{ name, fullPage }` |
| `collect` | 与顶层 `collect` 相同，可在步骤中间抓取 |
| `download` | `{ click: 选择器, saveAs }`，保存到 `downloads/` |
| `eval` | `eval: "JS 代码"`，在页面里执行，需要 `allowEval: true` |
| `clickEach` | `{ row, condition, equals, target, confirm, maxRows, required }`，表格批处理：`row` 匹配的每一行里，若 `condition` 的文字等于 `equals`（可以是字符串或字符串数组），就点击同一行里的 `target`；全部处理完后可选点击一次 `confirm`。`required: true` 时一行都没匹配就让这一步失败。适合"状态格决定是否勾选复选框"这类表格批处理，Node 3 现在改用 `erpList` |
| `fillScaled` | `{ selector, from, factor, decimals }`：读 `from` 里的金额（例如 `¥124.77`），乘以 `factor`（数字，或 `"${input.名称}"`，范围 0 到 1000），按 `decimals` 位（默认 2）四舍五入后填进 `selector`。读不到金额或倍数不合法就让这一步失败。Node 3 现在用 `erpList`，不再用它，保留给别的页面 |
| `erpList` | `{ skus, shop, warehouse, priceFactor, strikeFactor, finalButton, settle, verifyTimeout, verifyInterval }`，只给毛子ERP收藏夹用（Node 3）：一次勾选多个 SKU，在"批量上架"弹窗里逐行按各自的原售价填售价和划线价，点 `finalButton`，再用 ERP 的上架记录核对。每个 SKU 写一条结果。不会重试。详见"Node 3 批量上架" |

### 表格节点

有 `sheet:` 的任务不开浏览器，而是读 `sheets/` 文件夹里的 `.xlsx`，按条件挑行，把几列里的检索词合成一段文字。它和别的任务一样能运行、看记录、下载 CSV，也能在工作流里当节点用。

导入表格后，取词的分表、列和筛选条件都从表格里选，不用手输。仓库里的 `tasks/sheet-terms.yaml` 就是这样写的：

```yaml
inputs:
  book: { label: 表格文件, pick: workbook }
  tab: { label: 分表, pick: worksheet, of: book }
  columns: { label: 取词的列, pick: columns, of: tab }
  filters: { label: 筛选条件, pick: filters, of: tab, default: "{}" }
sheet:
  file: "${input.book}"
  sheet: "${input.tab}"
  columns: "${input.columns}"
  where: "${input.filters}"
  separator: "；"
```

控制台里的操作顺序是：选表格，选分表，勾选取词的列，再按需添加筛选条件。每条条件先选一列，再勾选要保留的值（只列出取值不超过 30 种、且值里没有 `；;,，、` 的列）。多条条件要同时满足。选完会显示“命中 N 行，M 个词，共 X 字符”和几个样例词，字符数超过 5000 会标红。

手写 YAML 时也可以用固定的列和条件：

```yaml
inputs:
  book: { label: 表格文件, default: demo-terms.xlsx, pick: workbook }
  tab: { label: 分表, pick: worksheet, of: book }
sheet:
  file: "${input.book}"
  sheet: "${input.tab}"
  columns: [核心俄语热搜词, 长尾俄语搜索词]
  where:
    优先级: S
    风险级: [中, 低]
  separator: "；"
```

| 字段 | 含义 |
| --- | --- |
| `file` | `sheets/` 里的文件名，只支持 `.xlsx` |
| `sheet` | 分表（工作表）名 |
| `columns` | 要取词的列名，一个或多个，最多 10 个。可以写成 `"${input.columns}"`，值是 JSON 列表（如 `["核心俄语热搜词","长尾俄语搜索词"]`），会展开成多列。单元格里可以有多个词，用分隔符隔开 |
| `where` | 列名对应可接受的值，所有条件都满足的行才会取。可以写成记录，值可以是列表，也可以在一段文字里用 `；;,，、` 隔开。也可以写成 `"${input.filters}"`，值是 JSON 对象（如 `{"优先级":["S"],"风险级":["中","低"]}`），这时每个值整个匹配，不再按逗号拆开，每列最多 50 个值。比较时忽略首尾空格和大小写。不写则取所有行 |
| `separator` | 单元格里词与词的分隔符，默认 `；`，英文 `;` 也会被识别。输出也用它连接 |
| `dedupe` | 默认 `true`：重复的词只留第一次出现的（不分大小写） |

- 输入的 `pick` 有六种，控制台据此显示选择控件，不再是文本框：

  | `pick` | `of` | 控制台显示 | 值的形式 |
  | --- | --- | --- | --- |
  | `workbook` | 不写 | 表格文件下拉框，旁边有上传按钮 | 文件名 |
  | `worksheet` | 一个 `workbook` 输入 | 该文件的分表下拉框 | 分表名 |
  | `columns` | 一个 `worksheet` 输入 | 该分表的列，多选 | JSON 列表 |
  | `filters` | 一个 `worksheet` 输入 | 条件列表：选列，再勾选取值 | JSON 对象 |
  | `shop` | 不写 | 登录毛子ERP后读到的店铺下拉框 | 店铺名 |
  | `warehouse` | 一个 `shop` 输入 | 所选店铺名下的仓库，外加“不选择仓库” | 仓库名 |

  `of` 指错了类型会在校验时报错。上一级换了，下面依赖它的选择会被清空（换表格清分表、列和条件，换分表清列和条件，换店铺清仓库）。控件只是帮你填值，实际值仍是文字，所以工作流里照样可以写 `{{节点.first.字段}}` 或 `{{input.名称}}`。值里有 `{{` 时控件会提示“值来自引用，请直接填写”。
- 控制台读列和取值用 `GET /api/sheets/文件名/columns?sheet=分表名`，算命中数用 `POST /api/sheets/preview`（`{file, sheet, columns, where}`）。
- 表头行不用写行号：在前 100 行里找第一个包含所有用到的列名的行，列名里的空白会被忽略。找不到时报错会写出缺哪些列，以及最接近的一行。
- 优先级和风险级是表里两个不同的列。`where` 的键要和表头文字一致，是“风险级”，不是“风险集”。
- 把文件放进 `sheets/` 即可，也可以上传：`PUT /api/sheets/文件名.xlsx`，请求体是文件本身，`Content-Type: application/octet-stream`，上限 20 MB。`GET /api/sheets` 列出文件，`GET /api/sheets/文件名/worksheets` 列出分表，`DELETE /api/sheets/文件名` 删除。
- 输出只有一条数据：`terms`（用分隔符连起来的词）、`count`（词的个数）、`rows`（命中的行数）。下游节点写 `{{节点.first.terms}}`。
- 传给下游的值最长 5000 个字符。词太多时，下游节点会因为超长而失败，请拆成几个分表或收紧 `where`。
- 没有命中任何行时，这次运行成功但没有数据，引用它的下游节点会失败，错误里写明该节点没有数据。
- 命令行也能用：`pnpm cli run demo-terms.yaml --input tab=备用`。

### Ozon 选品节点

有 `ozon:` 的任务不走 `start`/`steps`/`collect`，而是自己开一个带真实浏览器插件的持久化窗口：依次检索每个词，
读取插件（例如毛子ERP）注入到商品卡片里的 SKU、月销量、月周转动态、"新品"标，按规则挑出候选商品，交人工复核
（可关），批准后点击心形收藏。因为要让 MV3 插件正常运行，这类任务**总是打开一个可见窗口**，不支持无界面运行。

```yaml
name: Ozon 选品
inputs:
  terms: { label: 检索词, default: "连衣裙；儿童玩具" }
ozon:
  terms: "${input.terms}"
  separator: "；"
  extension: "D:/Download/maozi-plugin-3.4.1/maozi-plugin-3.4.1"   # 解压后的插件目录，里面要有 manifest.json
  profile: ozon-edge              # 持久化浏览器配置目录名（ext-profiles/ozon-edge/），每次运行都复用
  erpLogin: maozierp              # 可选：启动时把 profiles/maozierp.json 里保存的毛子ERP登录态写进插件
  card: ".tile-root[data-key]"
  rules:
    newBadge: true
    turnoverPositive: true
    monthlySalesMin: 200
    listedWithinDays: 30
  review: true                    # true：先列出候选，等人工批准/跳过（工作流里点变黄的节点）；false：匹配后直接收藏
  favorite: true
  limits:
    maxCardsPerTerm: 60
    scrollTimes: 6
    widgetTimeout: 20000
    reviewTimeout: 600000
```

| 字段 | 含义 |
| --- | --- |
| `terms` | 检索词，一次检索一个词，用 `separator` 分隔（和表格节点一样，全角、半角分号都认） |
| `searchUrl` | 检索页地址模板，默认 `https://www.ozon.ru/search/?text={term}`，`{term}` 会被替换成已编码的检索词；测试时可指向本地站点 |
| `extension` | 解压后的插件目录（绝对路径），`manifest.json` 要直接在这个目录里 |
| `profile` | `ext-profiles/<名称>/` 持久化浏览器配置目录名，之后的运行都复用这份配置（不是 `profiles/` 那种 storageState，是完整浏览器配置）。插件被停用过的配置目录不会再加载插件，遇到这种情况换一个新目录名 |
| `erpLogin` | 可选。`profiles/` 下保存的毛子ERP登录态名称。启动时把里面的 ERP `accessToken` 写进插件的 `chrome.storage.local`，插件就自动登录，不用在自动化窗口里再登录。令牌不会写进日志 |
| `card` | 商品卡片的选择器，默认 `.tile-root[data-key]` |
| `rules.newBadge` | 卡片上有"新品"图标（按文件名 `new.png` 匹配） |
| `rules.turnoverPositive` | 月周转动态文字以 `+` 开头，或颜色是绿色 |
| `rules.monthlySalesMin` | 月销量不小于这个数。新品标、月周转和月销量三条规则是"或"的关系，满足任意一条就算候选 |
| `rules.listedWithinDays` | 只排除已知上架日期早于这个天数的商品；`0` 关闭日期限制。插件没有提供或无法识别日期时保留空白，仍可按候选规则入选 |
| `review` | `true`（默认）：候选先列出来等人工批准/跳过，运行会一直等到有人决定或超时；`false`：直接收藏匹配的商品 |
| `favorite` | 是否要点击收藏（心形图标），关掉就只记录候选不操作 |
| `limits.maxCardsPerTerm` | 每个检索词最多处理的卡片数 |
| `limits.scrollTimes` / `scrollDelay` | 检索后向下滚动几次、每次间隔，让更多卡片和插件数据加载出来 |
| `limits.widgetTimeout` | 等插件把卡片数据填好的最长时间（毫秒）。插件填数据很慢，`--` 占位符会持续 6 到 10 秒，所以不是固定等待：会轮询到占位符消失、数量连续两次不变为止，超时就记一条警告 |
| `limits.reviewTimeout` | 复核最长等待时间，超时后还没决定的候选按"跳过"处理 |

- 人工复核直接在工作流里做：节点运行到复核时会变黄并显示“待复核 N 条”，点击节点弹出复核浮窗，列出候选的检索词、SKU、商品、月销量、上架时间、命中的规则；只有插件实际给出新品标的商品才会显示“新品”。
- 浮窗支持搜索、按检索词筛选、只看待决定，表头可以全选，点行选择，Shift 连选，也能反选。底部有“批准所选”“跳过所选”“剩余全部跳过”。一次批准超过 20 个会二次确认，浮窗里显示剩余时间。
- 单独运行的任务（不经工作流）仍在运行记录页的“复核”标签里决定。由工作流触发的运行，在运行记录页只读，并提示去工作流页处理。接口 `GET`/`POST /api/runs/:id/review` 不变。
- 输出字段：`term`、`sku`、`title`、`url`、`sales`、`turnover`、`listedAt`、`isNew`、`reasons`、`favorited`、`reviewed`，下游节点可以用 `{{节点.first.sku}}` 之类引用。
- 网络出口必须是俄罗斯。新加坡出口会得到 403 和"Выключите VPN"页面；换成俄罗斯节点后，全新的浏览器配置也能直接打开 ozon.ru。
- 和表格节点、普通任务一样能看记录、下载 CSV，也能在工作流里当节点用，承接上游节点传来的检索词（例如表格节点的 `{{terms节点.first.terms}}`）。
- 仓库里有两个选品任务：`tasks/ozon-pick.yaml` 是只看不点的版本（`review: false`、`favorite: false`），`tasks/ozon-pick-review.yaml` 是闭环用的版本（`review: true`、`favorite: true`，命中的商品先等人工复核，批准的才点心形）。`workflows/maozi-flow.json` 把表格节点、`ozon-pick-review.yaml`、`maozi-batch-list.yaml` 串成三节点工作流。

### Ozon 卖家改价节点

有 `ozonSeller:` 的任务打开 `seller.ozon.ru/app/products`（卖家后台，不是 ozon.ru 买家站），读取当前登录的店铺名，
在商品列表里按"状态=在售 + 价格指数=不利/无数值"筛出要改价的商品，逐个打开详情页的价格管理面板，按下面的规则算出
新的"最高价格"和"促销活动限制"，交人工复核或自动写入。这类任务**总是打开一个可见窗口**：遇到登录页或验证码会
停下来等人工处理，不会自动过验证码。

```yaml
name: 卖家改价
inputs:
  shop: { label: 店铺, pick: sellerShop }
  approval: { label: 改价方式, type: choice, options: ["人工确认", "自动确认"], default: 人工确认 }
  scope: { label: 执行范围, type: choice, options: ["选取一些", "轮询循环"], default: 选取一些 }
  maxItems: { label: 单轮最多处理商品数, type: number, min: 1, max: 500, default: "10" }
ozonSeller:
  mode: reprice
  shop: "${input.shop}"
  approval: "${input.approval}"
  scope: "${input.scope}"
  maxItems: "${input.maxItems}"
  rate: "12.8"
```

| 字段 | 含义 |
| --- | --- |
| `mode` | `reprice`（默认）：筛选+改价；`shops`：只登录、读店铺名、写店铺缓存就结束，给店铺选择器用 |
| `shop` | 要操作的店铺名，对应页面"当前店铺"下拉里的一项；留空就用当前已登录/已选中的店铺 |
| `approval` | `人工确认`（默认）：算出改价方案后先列出来，工作流节点变黄，等人工在复核浮窗里批准/跳过；`自动确认`：算完直接写入，不等人 |
| `scope` | `选取一些`（默认）：本轮最多处理 `maxItems` 个就结束；`轮询循环`：处理完一轮后按 `intervalMinutes` 等待，再扫一轮，直到 `maxRounds`（`0` 表示不限轮数）用完或任务被取消 |
| `maxItems` | 单轮最多处理的商品数 |
| `rate` | 卢布换人民币的汇率，对应公式里的"汇率"；默认 `12.8` |
| `intervalMinutes` / `maxRounds` | 仅 `轮询循环` 用：每轮间隔分钟数、最多轮数（`0` = 不限） |
| `profile` | 持久化浏览器配置目录名（`ext-profiles/<名称>/`），保存登录态，下次运行复用。这是完整浏览器目录，跟控制台「打开站点登录」保存的 `profiles/*.json` 不是同一处，两边不能互相复用 |
| `baseUrl` | 卖家后台地址，默认 `https://seller.ozon.ru`，测试时可指向本地站点 |
| `selectors` | 页面选择器覆盖项，见下方"选择器未经真实验证"说明 |
| `limits.loginTimeout` | 等待人工登录/过验证码的最长时间（毫秒），默认 10 分钟 |
| `limits.reviewTimeout` | 等待人工复核的最长时间，默认 30 分钟，超时未决定的按"跳过"处理 |
| `limits.maxPages` | 商品列表最多翻几页 |
| `limits.saveTimeout` | 等保存结果返回的最长时间 |

**筛选规则**：只看"状态"列为"在售"的行；"价格指数"列标识为"有利"或"中等"的行直接忽略，标识"不利"或"无数值"
的才进详情页改价。

**改价公式**（`apps/server/src/ozon-seller-calc.ts` 里的 `planPrice`）：
1. 详情页"Ozon 上的竞争对手价格"（`#price-index-block`）有数值：`新最高价 = 该价格 / 汇率`。
2. 没有数值但"竞争对手在其他网站上的价格"（`#price-index-card-list`）有数值：用它代入同一个公式。
3. 两处都没有数值：`新最高价 = 当前最高价 * 0.49`（第一次按这个比例降价后，后续改价轮都基于最初那个原价算
   `*0.49`，不会对已经降过一次的价格再打折；这份"最初原价"记在 `data/ozon-seller-ledger.json` 里）。
4. 不管走哪条路径，`新促销活动限制 = 新最高价 * 0.95`。
5. 如果竞争对手价格单位明显不是卢布（比如看起来是人民币），或者汇率填得不对，这一条会被跳过，不写入，避免算出离谱的价格。

**人工复核**：approval 为"人工确认"时，工作流节点会变黄显示"待复核 N 条"，复核浮窗里能看到每个商品的店铺、
SKU、标题、价格指数、算出的新最高价/新促销限制，逐个或批量批准/跳过。批准前如果页面上的价格又变了（比如别人手
改过），会按"行情已变化，已跳过"处理，不会拿旧数据覆盖新数据。

**登录和验证码**：任务一启动就打开可见窗口导航到卖家后台；如果检测到登录页或验证码/人机验证，会在日志里提示
并一直等待（最长 `limits.loginTimeout`）。这是唯一一种控制台"实时画面"对运行中任务放开交互的情况：直接在
实时画面里登录/过验证码，任务检测到离开登录页/验证码页后会自动继续，不会帮你自动点过验证码。登录态写入这个
任务自己的 `ext-profiles/<profile>` 目录，下次运行同一个 `profile` 不用再登。

**写入后回读核对**：点保存之后，会重新读一次"最高价格"和"促销活动限制"两个输入框，跟算出来的值比对；对不上
就标记"写入未生效"，不计入 `data/ozon-seller-ledger.json`，避免把一次没生效的降价当成已完成。读取详情失败、
写入失败、回读不一致这三种情况都会在这次运行目录的 `screenshots/`、`html/` 里留一份截图和页面 HTML，方便拿
真实页面核对选择器哪里不对。

**店铺选择**：工作流里"店铺"这一项是下拉选择器，列出的是上一次`mode: shops`任务读到的店铺缓存
（`data/ozon-seller-shops.json`），选择器旁边有"刷新"按钮，点了会跑一次 `tasks/ozon-seller-shops.yaml`
重新登录读店铺名。

**已知限制**：`.n2d-m2`、`data-cell-name="th-status"/"th-sellerPrice"`、`#price-index-block`、
`#price-index-card-list`、"最高价格"/"促销活动限制"输入框、`Сохранить`保存按钮等选择器都是按用户贴的页面结构
写的默认值，**没有在真实登录会话里跑过验证**。首次正式使用务必用`人工确认`跑一轮，盯着浏览器窗口看每一步是否
选对了行、填对了价格，确认没问题后才考虑用`自动确认`在无人值守的情况下跑。如果 Ozon 改了页面结构，可以用
任务文件里的 `selectors` 字段覆盖对应选择器，不用改代码。

仓库里有 `tasks/ozon-seller-reprice.yaml`（改价任务）、`tasks/ozon-seller-shops.yaml`（`mode: shops`，只读店铺
缓存用）、`workflows/首次上架商品竞价改价.json`（单节点工作流，把上面四个输入放进工作流的快捷参数区）。

### Ozon 识图节点

有 `ozonImage:` 的任务不读 `start`/`steps`/`collect`，而是打开 ozon.ru、在页面内复刻搜索栏"以图搜图"按钮
发出的上传请求，拿到 `imageId` 后打开结果页 `https://www.ozon.ru/search-by-image?image_id=<id>&sorting=score`。
这个节点**只负责打开结果页**，不读取商品字段，也不依赖浏览器插件；商品数据交给下一个节点处理，例如把
`ozon` 节点的 `terms` 填成 `{{识图节点.first.url}}`（`ozon` 节点会认出这是完整的 ozon.ru 地址，直接打开它，
不再套用 `searchUrl` 模板）。因为要等反爬验证页自动过，默认打开一个可见窗口（`headless: false`）。

```yaml
name: Ozon 识图
inputs:
  image: { label: 图片地址或本机路径, default: "https://ir.ozone.ru/s3/multimedia-1-w/wc500/14465714900.jpg" }
ozonImage:
  image: "${input.image}"
  profile: ozon-edge        # 持久化浏览器配置目录名（ext-profiles/ozon-edge/），可以和 Ozon 选品节点共用
  sorting: score
```

| 字段 | 含义 |
| --- | --- |
| `image` | 图片来源：一个 http(s) 图片地址，或者本机的绝对路径。只接受 JPEG、PNG、WebP，大小不超过 10MB |
| `profile` | `ext-profiles/<名称>/` 持久化浏览器配置目录名，默认 `ozon-edge` |
| `extension` | 可选，解压后的插件目录。上传本身不需要插件，只有想在同一个窗口里顺带加载插件时才填 |
| `sorting` | 结果页的 `sorting` 查询参数，默认 `score` |
| `erpLogin` | 可选，含义和 `ozon` 节点一致 |
| `timeoutMs` | 等反爬验证页通过、等上传请求返回的最长时间（毫秒），默认 60000 |
| `headless` | 默认 `false`，打开可见窗口；设为 `true` 则隐藏窗口，但 Ozon 的反爬验证页在隐藏窗口里更容易不通过 |
| `proxy` | 可选，浏览器使用的代理，例如 `http://127.0.0.1:7897`。不填时沿用系统代理。Ozon 要求俄罗斯出口，出口不对时上传会返回 403 |
| `baseUrl` | 默认 `https://www.ozon.ru`，测试时可指向本地站点 |

- 图片来源是 URL 时，先用 Node 的 `fetch` 下载字节，再按文件上传；不是依赖插件源码里出现过、但没有实测过的 `url` 表单字段。
- 上传请求在页面上下文里用 `fetch` 发出，带着浏览器自己的 cookie，不需要插件注入的任何请求头。
- 输出字段：`url`（结果页地址）、`imageId`、`imageSrc`、`source`（`url` 或 `file`）、`input`（填的原始值），下游节点可以用 `{{节点.first.url}}` 引用。
- 网络出口必须是俄罗斯，和 `ozon` 节点一样；打不开 ozon.ru 或反爬验证页一直不过，会在 `timeoutMs` 后报错退出。
- 仓库里有示例任务 `tasks/ozon-image-search.yaml`。

**关于插件本身的安全提示**（基于项目内 `maozi-plugin-3.4.1-技术解析.md` 对 3.4.1 版本的静态分析，不构成"可安全使用"的结论）：

- 严重：插件会把 OZON 卖家后台的全部 Cookie 上传到 `api.maozierp.com/api.shop/set_cookies`，相当于把卖家会话凭证交给第三方服务器，一旦被滥用等同于账号被接管。
- 高：插件在运行时动态删除 OZON 主站响应头里的 `content-security-policy`（declarativeNetRequest 规则 9001），这条不在 manifest 的静态声明里，会削弱 OZON 页面防 XSS 的能力。
- 高：插件在卖家后台页面直接篡改 Vuex 里的会员状态字段，伪造 Premium 会员，绕过平台付费墙，违反平台条款。
- 中高：插件会截获并回放 OZON 的 `x-o3-*` 反爬请求头，用于规避平台的自动化检测。

**建议用专门的测试账号**配置 `profile`/`extension`，不要用主力店铺账号，具体可参考该文档的"账号安全建议"一节。

### 1688 识图搜索节点

有 `ali1688Image:` 的任务不读 `start`/`steps`/`collect`，而是打开 1688 的识图搜索页，通过页面自带的上传
按钮提交图片（而不是调用一个未公开、容易变化的内部接口），拿到结果页地址后就打开它。这个节点**只负责打开
结果页**，不读取商品数据，交给下一个节点（`ali1688Detail`）处理。1688 默认直连，不用代理；遇到滑块/安全
验证会暂停并等待人工在浏览器窗口里完成验证，所以默认打开一个可见窗口（`headless: false`）。

```yaml
name: 1688 识图搜索
inputs:
  image: { label: 图片地址或本机路径, default: "https://example.com/sample.jpg" }
ali1688Image:
  image: "${input.image}"
  profile: ali1688        # 独立的持久化浏览器配置目录，不要和 ozon-dbe 共用（插件会误触发）
```

| 字段 | 含义 |
| --- | --- |
| `image` | 图片来源：一个 http(s) 图片地址，或者本机的绝对路径。只接受 JPEG、PNG、WebP，大小不超过 10MB |
| `profile` | `ext-profiles/<名称>/` 持久化浏览器配置目录名，默认 `ali1688` |
| `extension` | 可选，解压后的插件目录。上传本身不需要插件 |
| `timeoutMs` | 等上传完成、等结果页跳转的最长时间（毫秒），默认 60000 |
| `headless` | 默认 `false`，打开可见窗口 |
| `proxy` | 可选，浏览器使用的代理。1688 默认直连，不需要配置代理 |
| `baseUrl` | 默认 `https://s.1688.com`，测试时可指向本地站点 |
| `limits.antibotTimeout` | 遇到滑块/安全验证页时，等待人工手动完成的最长时间（毫秒），默认 600000（10 分钟） |

- 输出字段：`url`（结果页地址）、`imageId`、`source`（`url` 或 `file`）、`input`（填的原始值）。
- 遇到安全验证页会记一条警告日志并暂停，直到页面标题/内容显示验证已通过，或超过 `limits.antibotTimeout`。
- 仓库里有示例任务 `tasks/ali1688-image-search.yaml`。

### 1688 商品信息爬取节点

有 `ali1688Detail:` 的任务读取一个或多个 1688 链接：商品详情页按原样读取；结果页/识图结果页（例如上面
`ali1688Image` 节点的输出）会先展开成前 `maxItems` 个商品链接，再逐个打开读取。多个链接写在 `urls` 里，用
`separator` 分隔；两个链接之间等待 `delayMs` 毫秒，避免请求过快。遇到滑块/安全验证同样会暂停等待人工处理。

```yaml
name: 1688 商品信息爬取
inputs:
  urls: { label: 商品或结果页链接（用 ； 分隔） }
ali1688Detail:
  urls: "${input.urls}"
  separator: "；"
  maxItems: 10
  delayMs: 1500
  profile: ali1688        # 和"1688 识图搜索"节点共用同一个持久化浏览器配置目录
```

| 字段 | 含义 |
| --- | --- |
| `urls` | 一个或多个链接，用 `separator` 分隔；可以是商品详情页，也可以是结果页/识图结果页 |
| `separator` | 链接之间的分隔符，默认中文分号 `；` |
| `maxItems` | 结果页展开成商品链接的最多条数，默认 10，最大 200 |
| `delayMs` | 两次请求之间的等待（毫秒），默认 1500 |
| `profile` | `ext-profiles/<名称>/` 持久化浏览器配置目录名，默认 `ali1688` |
| `headless` | 默认 `false`，打开可见窗口 |
| `proxy` | 可选，浏览器使用的代理。1688 默认直连 |
| `limits.antibotTimeout` | 同 `ali1688Image`，等待人工完成验证的最长时间（毫秒），默认 600000 |

- 输出字段：`url`、`offerId`、`title`、`priceTiers`（JSON 字符串，阶梯价）、`moq`（起批量）、`sales`（销量文案）、
  `shopName`、`shopUrl`、`mainImage`、`skuProps`（JSON 字符串，规格参数）、`skus`（JSON 字符串，SKU/规格价格表）、
  `source`（读取时用的链接）。
- 已经成功读过的链接（同一个运行文件夹里）不会重复读取，可以安全重跑。
- 一个链接读取失败不会中断其余链接，会记一条错误并继续；全部链接都失败时整个运行记为失败。
- 仓库里有示例任务 `tasks/ali1688-detail.yaml`，示例工作流 `workflows/ali1688-flow.json` 把两个节点串在一起。
- 真实站点的 DOM 结构、识图上传按钮的选择器、验证页的文案尚未经过与 1688 实站的逐项核对，首次使用前建议先用
  `--headed` 跑一次观察日志，必要时调整 `ali1688-image-runner.ts`/`ali1688-detail-runner.ts` 里的选择器。

### 大白鹅插件（dbe）

浏览器现在默认带的是 `extensions/dbe-1.0.9/`（大白鹅跨境 1.0.9，MV3，解压自 `D:/Download/大白鹅跨境-1.0.9.zip`，没有改过任何文件）。毛子插件仍然可用，在任务里写 `plugin: maozi` 即可，`maozi-flow.json` 和毛子ERP上架节点都没动。

`ozon:` 里新增两个字段：

| 字段 | 含义 |
| --- | --- |
| `plugin` | `dbe`（默认）或 `maozi`。决定怎么读卡片和怎么登录 |
| `collect` | 仅 `dbe`：命中且批准的商品，点卡片头部的"商品采集"图标，等页面出现"采集成功"提示。`favorite` 是毛子的心形，只能配 `maozi`；两者写反了会在解析任务时直接报错 |

`plugin: dbe` 时：

- 读卡片：大白鹅把数据放在每张卡片里的 `dbe-card-host` 的 shadow DOM 中，卡片选择器默认 `.tile-root`。月销量、月周转动态、"新品"标（`img[alt=newPRo]`）都从那里读。卡片上显示的是插件提示（例如未登录、无权限）而不是数据时，会作为警告写进日志，不会卡住。
- 登录：`erpLogin: dbe` 时，启动时把 `profiles/dbe.json` 里保存的 ERP 令牌写进插件的 `chrome.storage.local`（`token`，同时把 `show_card` 设成 `true`），写完再读回来核对。令牌不会进日志。
- 本地模式：平台不会设置 `goods_library_model`，也不会写 `auth_cookie_status`。检测到它是 `SERVER` 时会在日志里警告，因为那个模式会把卖家 Cookie 交给大白鹅的服务器。
- 输出字段多一个 `collected`（是否已点采集并看到成功提示）。采集失败或没看到提示时记 `false` 并写警告。

**插件调用任务**：有 `pluginCall:` 的任务不开检索页，只打开带插件的持久化浏览器，按顺序调用插件在后台提供的功能，每次调用写一行输出（`call`、`ok`、`error`、`count`、`result`）。只要有一次调用成功，整个运行就算成功。调用是白名单：

| `type` | 参数 | 作用 |
| --- | --- | --- |
| `ping` | 无 | 检查插件是否存活 |
| `getOzonSellerList` | `productId` | 取一个 Ozon 商品的跟卖卖家列表 |
| `setOzonCurrency` | `currencyCode` | 设置插件使用的 Ozon 币种 |

```yaml
pluginCall:
  extension: "extensions/dbe-1.0.9"
  profile: ozon-dbe
  erpLogin: dbe
  pageUrl: "https://www.ozon.ru/"      # 可选：在这个页面上调用，测试时可指向本地站点
  callTimeout: 30000                   # 可选：每次调用的超时（毫秒）
  calls:
    - { type: ping }
    - { type: getOzonSellerList, productId: "${input.productId}" }
```

插件调用节点和选品节点一样能在工作流里当节点用，`${input.*}` 也能写进 `calls`。

仓库里新增的任务和工作流：

| 文件 | 作用 |
| --- | --- |
| `tasks/dbe-pick.yaml` | 只记录候选，不点采集 |
| `tasks/dbe-pick-review.yaml` | 候选先等人工复核，批准的再点商品采集 |
| `tasks/dbe-seller-list.yaml` | 插件调用：`ping` 加跟卖卖家列表 |
| `workflows/dbe-flow.json` | 表格节点接 `dbe-pick-review.yaml` |

第一次使用：

1. `pnpm cli login dbe https://erp.dbekuajing.com`，在弹出的窗口里登录并回车，保存为 `profiles/dbe.json`。平台只读得了明文 JSON 的令牌；如果保存的是插件加密后的登录信息，运行时会提示读不到，这时在插件窗口里打开 `erp.dbekuajing.com` 让插件自己登录。
2. 在 `ext-profiles/ozon-dbe` 这份浏览器配置里，手动登录一次 `seller.ozonru.cn`。本地模式靠卖家后台的 `sc_company_id` Cookie 识别店铺。
3. 网络出口用俄罗斯，和毛子插件一样。

**关于大白鹅插件的安全提示**（基于对 1.0.9 版本 manifest 和代码的阅读，不构成"可安全使用"的结论）：

- 插件申请了 `<all_urls>` 主机权限、`cookies`、`tabs`、`scripting` 和 `declarativeNetRequestWithHostAccess`，能读取它能访问的任何站点的 Cookie，包括 `seller.ozonru.cn` 的卖家会话。
- 它的服务器模式（`goods_library_model: SERVER`）会把卖家 Cookie 上传到大白鹅的服务器，相当于把会话凭证交给第三方。本平台只用本地模式，也不会写 `auth_cookie_status`，但这只是平台这一侧的约束，无法保证插件本身在别的情况下不上传。
- 插件里的 AES 密钥是写死的占位串 `please-replace-me-with-your-own-key`，它加密保存的登录信息起不到保密作用。
- 建议用专门的测试账号和测试店铺，不要用主力店铺账号。

**还没有验证的部分**：这台机器的网络出口受限、也到不了 ozon.ru，所以没有在真实页面上跑过。平台测试用的是仿照大白鹅卡片结构写的假插件（`tests/fake-dbe-extension.ts`）。`token` 这个存储键（`background.js` 里的 `local:token`）和页面桥的 `plugin-ping`（`dbe.js`）只在代码里对过，没有在运行中的真实插件上验证；后台消息通道、服务器模式的 Cookie 上传是否真的发生、以及商品采集图标在真实页面上的位置，都还没有核对过。第一次用真实账号前，先用 `tasks/dbe-pick.yaml`（只记录，不点采集）看一遍日志。

## 表格识图比价

两个节点串起来，把表格里的商品图拿去 ozon.ru 识图比价，中间插一道人工标注。流程是：`sheetImages`（表格图片清洗）到 `priceMatch`（识图比价，含人工标注）。下游用 `{{清洗节点.first.rowsFile}}` 接上游的行清单。示例见 [tasks/sheet-images.yaml](tasks/sheet-images.yaml)、[tasks/price-match.yaml](tasks/price-match.yaml)、[workflows/price-match-flow.json](workflows/price-match-flow.json)。

### 节点一：`sheetImages`（表格图片清洗）

读取 `sheets/` 下的 xlsx，不打开浏览器，把每一行的名称、进货价、图片提取成一份行清单（`items.jsonl`），交给下游节点用。

字段：

- `file`：表格文件名，支持 `${input.*}`。
- `sheet`：分表名，默认 `*` 表示所有分表。
- `nameColumn`、`costColumn`、`imageColumn`：必填。可以写表头文字（如 `产品名称`），也可以写列字母（如 `A`、`G`）。
- `maxRows`：可选，用于先跑几行试一下。

找列的规则：先按表头文字匹配（和 `sheet` 节点共用 `findHeader`）；匹配不到、且写的是 1~2 个字母时按列字母取；三项都写列字母时不找表头，整张分表都当数据区。指定了具体分表却找不到列会报错；`sheet` 是 `*` 时，某张分表找不到列只记警告并跳过这张表。

名称为空的行跳过；图片解析不出来的行也跳过（日志里会统计跳过了多少行）。进货价原样保留，不做数值转换。图片来源支持三种：单元格内嵌图（`DISPIMG`）、浮动图片（按锚点对应到所在行列）、以及 `DISPIMG` 在 `cellimages.xml` 里找不到时按浮动图片的 `cNvPr name` 兜底查找；图片的旋转角度也会一并读出（`rotation`，取值 0/90/180/270）。

输出：每行一条记录，字段为 `sheet, row, name, cost, image, rotation, rowsFile`。图片另存为本次运行的 `downloads/img-0001.<ext>` 等；`rowsFile` 是本次运行 `items.jsonl` 的绝对路径，下游用 `{{节点.first.rowsFile}}` 引用。表格上限是 1 GB。超大表格会在上传和解析时占用较多内存，图片较多的工作簿建议在内存充足的机器上运行。

### 节点二：`priceMatch`（识图比价）

读取上一步的行清单，逐行用图片去 ozon.ru 识图，抓取候选商品卡片，交给人工标注同款，再计算价格统计。

字段：

- `rows`：行清单路径，通常写 `{{清洗节点.first.rowsFile}}`。
- `salesAbove`：月销量门槛，默认 10，严格大于才保留。只作用于第二轮及以后滚动出来的卡片；第一轮（还没滚动时页面上已有的那批）全部保留，不受销量限制，因为那是 Ozon 识图最贴近的结果。插件未登录读不到销量的卡片在第二轮起会被排除并记警告。
- `rubToCny`：卢布兑人民币汇率，默认 0.08，按需自行调整。
- `outlierFactor`：离群价剔除倍数，默认 3。
- `warnRatio`：价格相差数量级的告警阈值，默认 10。
- `prefetch`：已搜完但还没被标注的行最多保留几行，默认 0 表示不设上限，会连续搜完整张表；填正整数时搜太快会暂停，等人工标注跟上。
- `maxRows`：可选，用于先跑几行试一下。
- `plugin`：默认 `dbe`，也可以是 `maozi`，含义同 `ozon` 节点。
- `extension`、`profile`（默认 `ozon-edge`）、`erpLogin`、`proxy`、`headless`、`timeoutMs`、`baseUrl`、`sorting`：含义同 `ozonImage`/`ozon` 节点。
- `cards`：可选，一个数字，同时覆盖 `limits.minCards` 和 `limits.maxCards`（即"收多少就留多少"）。节点面上就能填这一个数，不用展开 `limits`；留空则用 `limits` 里各自的默认值。`tasks/price-match.yaml` 和工作流模板都把它接到一个 `inputs.cards`（`type: number`，默认 25），这样工作流节点卡片上会直接出现一个"候选卡片数量"输入框。
- `limits`：`maxCards`（默认 60）、`minCards`（默认 25，见下）、`scrollTimes`（默认 6，含义是"最多滚动几轮"）、`scrollDelay`（默认 500ms）、`widgetTimeout`（默认 8000ms）、`annotateTimeout`（默认 7200000ms，即人工超过 2 小时没动作就收尾）。设置了顶层的 `cards` 时，这里的 `minCards`/`maxCards` 会被覆盖。

运行方式：打开一个持久浏览器，登录插件、过一次反爬页，然后逐行上传图片、打开结果页。结果页是无限滚动列表，不是 `?page=N` 分页：先等第一轮卡片渲染稳定并整批收下（这一轮不按销量筛），再反复滚到底部、每次等 `scrollDelay` 毫秒；第二轮起新出现的卡片只在月销量严格大于 `salesAbove` 时保留。

卡片太少时（用户实际反馈"搜图加载的商品太少"），这个节点做了三层兜底：

1. **多轮累积扫描。** 结果页是虚拟滚动列表，滚出视野很远的卡片会被浏览器从 DOM 里移走，所以不能只在最后扫一次——那样只能拿到最后一屏。节点每滚一轮就扫一次，按 sku 合并，同一张卡片保留各轮里读到的最完整数据（标题、价格、图片、销量都取第一个非空值），所以整条滚动路径上出现过的卡片都会留下来。
2. **`minCards` 下限。** 节点至少要收集到 `minCards`（默认 25）张候选卡片才允许提前停止滚动；低于这个数量时滚动更耐心（要连续 3 轮卡片数不变才认输，而不是 2 轮），并且在 `scrollTimes` 轮之外再给一倍轮次、每轮内额外多轮询几次，专门等那些"滚动后稍晚才插入 DOM"的下一批卡片，避免把慢加载误判成"没有更多结果"。
3. **销量不足时回填。** 如果按销量筛完剩下的卡片不足 `minCards`，会从被销量门槛剔除的第 2 轮起卡片里按 Ozon 原排名顺序补足到 `minCards`（日志会写"候选不足 N 个，从后面的轮次补 M 个未达销量门槛的商品凑数"）；整页确实没有那么多卡片时保留全部可用卡片并提示"这一行只找到 N 个候选商品，不足 minCards 个"。第一轮卡片（Ozon 自己的最高相似度结果）始终全量保留，不受销量门槛影响。

dbe 插件（大白鹅）在价格比价节点里会启用一个更宽松的扫描：还没被插件打上 `dbe-id`、没用销量数据填充的卡片，只要有商品链接、价格和图片也会被收进候选，供人工对比；普通 `ozon` 选品节点仍然只读取插件已经标记并填好数据的卡片，行为不变。等插件数据填完、按 sku 去重后最多留 `maxCards` 张候选卡片。卡片缩略图经同一个代理下载到本次运行的 `downloads/`，文件名按行和卡片编号区分（如 `card-3-2.jpg`），下载失败就直接用卡片原图地址。一行搜完立即可以标注，不必等全表搜完；`prefetch` 为 0 时连续搜完所有行，否则 `ready` 但未标注的行数低于 `prefetch` 才继续搜下一行。单行失败（上传失败、403、没有候选卡片等）记为"搜索失败"并继续下一行；连续失败 3 行则整个节点失败。标注阶段结束的三种方式：所有行都有结果、用户在标注页点了"结束并导出"、或连续 `annotateTimeout` 毫秒没有新的标注决定也没有新搜完的行；这三种情况都会导出已处理的行。第一行的结果页会保存一份截图和 HTML 到运行产物里，方便核对选择器。

输出列：`名称, 进货价, 分表, 行号, 同款数, 剔除数, 最低价₽, 最高前三价₽, 平均价₽, 最低价¥, 最高前三价¥, 平均价¥, 同款价格₽, 提示, 状态, 同款链接, 搜索链接`。"最高前三价"是一格里放三个数，用 ` / ` 连接；"状态"取值为 `已核算 / 无同款 / 已跳过 / 搜索失败`；"提示"里会出现"同款不足 3 个""价格相差 N 个数量级""已剔除 k 个偏离中位数 f 倍以上的价格"这类话；"搜索链接"是这一行用来检索候选商品的 Ozon 识图结果页，方便回头核对，上传前就失败的行留空。只有真正处理过的行才会出现在输出里。

候选卡片的缩略图只是临时缓存：一行标注提交后，这一行的缩略图立刻删除（标注页改用 ozon 原图地址显示）；运行结束（成功、取消、失败、用户点"结束并导出"）时清掉所有剩余缩略图；服务重启时也会清理上次异常中断（比如被强制结束进程）遗留的缩略图。行自己的原图副本（标注页左侧显示的那张）不受影响，会一直保留在运行产物里。

### 识图标注页

`priceMatch` 搜到候选卡片后，工作流里这个节点会变黄，显示"待标注 N 行"；点它会跳转到 `#/annotate/<运行 ID>`，而不是打开复核弹窗。

页面布局：左侧是行列表，按状态分组（待标注、已核算、无同款、跳过）；中间上方是原图（按 `rotation` 用 CSS 转正）、这一行的名称、进货价，以及这一行的 Ozon 识图结果页链接（新标签页打开，方便溯源，没有链接的行不显示）；下方是候选商品网格，每张卡片显示缩略图、价格（₽ 和约 ¥）、月销量，标题可点开在新标签页跳到 ozon 商品页，点卡片本身是切换"同款"勾选。缩略图被清理后，页面会自动改用 ozon 原图地址显示，不影响标注。页面用和 runner 相同的 `price-stats` 逻辑实时预览最低价、最高前三价、平均价和提示，标注前就能看到计算结果。

快捷键：回车确认同款，`N` 选无同款，`S` 跳过，数字键 `1`-`9` 勾选对应卡片，方向键切换行。页头有进度条和"结束并导出"按钮，点击前会二次确认。**标注一旦提交就不能撤回**，页面上会提示。窄屏下原图区和候选卡片区改为上下排列。

## 1688 识图比价

表格识图比价工作流会将图片清洗结果交给 1688 节点，按识图结果顺序采集候选，不按销量过滤。候选数量在工作流节点上设置，默认 30；若页面实际结果不足，会保留已找到的候选并记录提示。遇到 1688 登录或验证时，需要在采集浏览器中完成验证。

在“人工操作”中打开 1688 待标注运行，选择商品会打开详情页。在标注页填写单件商品价及单件分摊运费，包邮时运费填 0；商品价留空代表放弃该候选。草稿会保存，确认后不可修改。平均成本等于各有效报价的商品价加分摊运费的算术平均值，结果写入 CSV 和整合工作簿的 1688 成本价列。点击“结束并导出”只导出已经处理的行。

## 定价节点

有 `pricing:` 的任务不打开浏览器，只按"【内部】Ozon运费与定价核算"表的公式算一次价格。输入产品成本、单品重量、
结算价，输出利润、现毛利率、销售价，以及保底价、佣金、货损等中间量。应得毛利率、佣金率、货损率、渠道、运费
档位都是节点上可调的锚定数据：选中这个节点，控制台会直接显示这些可改的输入框，不用展开 YAML。示例见
[tasks/pricing.yaml](tasks/pricing.yaml)。

```yaml
name: 定价
inputs:
  cost: { label: 产品成本, type: number, min: 0, step: 0.1 }
  weight: { label: 单品重量（g）, type: number, min: 0.1, max: 35000, step: 1 }
  settle: { label: 结算价, type: number, min: 0.01, step: 0.1 }
  channel: { label: 运费渠道, type: choice, options: ["rFBS 邮政直邮", "rFBS OGL"], default: "rFBS 邮政直邮" }
  tier: { label: 运费档位, type: choice, options: ["自动", "自定义", "..."], default: "自动" }
  margin: { label: 应得毛利率, type: number, min: 0, max: 0.95, step: 0.01, default: 0.3 }
  commission: { label: 佣金率, type: number, min: 0, max: 0.9, step: 0.01, default: 0.15 }
  damage: { label: 货损率, type: number, min: 0, max: 0.9, step: 0.01, default: 0.07 }
pricing:
  cost: "${input.cost}"
  weight: "${input.weight}"
  settle: "${input.settle}"
  channel: "${input.channel}"
  tier: "${input.tier}"
  margin: "${input.margin}"
  commission: "${input.commission}"
  damage: "${input.damage}"
```

公式（和表格原样一致）：

- 基础成本 `= 产品成本 + 固定头程费 + 单品重量 × 每克尾程价`
- 佣金 `= 结算价 × 佣金率`，货损 `= 结算价 × 货损率`（佣金和货损按**结算价**算，不是按销售价）
- 利润 `= 结算价 − 佣金 − 货损 − 基础成本`，现毛利率 `= 利润 / 结算价`
- 销售价 `= (基础成本 + 佣金 + 货损) / (1 − 应得毛利率)`
- 保底价 `= 基础成本 × (1 + 应得毛利率)`

`channel` 选两套运费体系之一；`tier` 留"自动"按下面的规则自动选档位，也可以手动钉死某一档，或选"自定义"配合
`headFee`/`perGram` 自己填头程费和每克尾程价：

| 渠道 | 档位 | 固定头程费 | 每克尾程价 | 自动选档条件 |
| --- | --- | --- | --- | --- |
| rFBS 邮政直邮 | 邮政 500克内 | 1.9 | 0.0191 | 重量 ≤ 500g |
| rFBS 邮政直邮 | 直邮 501-1000克 | 17.91 | 0.0281 | 501g ≤ 重量 ≤ 1000g |
| rFBS 邮政直邮 | 直邮 2KG以上 | 40.44 | 0.0281 | 重量 > 1000g |
| rFBS OGL | 超小件 500G内 | 2.9 | 0.0247 | 结算价 ≤ 135 且重量 ≤ 500g |
| rFBS OGL | 超500G-35000G | 22.25 | 0.0164 | 结算价 ≤ 135 且重量 > 500g |
| rFBS OGL | 小件 2000G内 | 15.48 | 0.0242 | 135 < 结算价 < 635 且重量 ≤ 2000g |
| rFBS OGL | 大件 2000-35000G | 34.82 | 0.0164 | 135 < 结算价 < 635 且重量 > 2000g |
| rFBS OGL | 高级大件 5000内 | 21.28 | 0.0242 | 结算价 ≥ 635 且重量 ≤ 5000g |
| rFBS OGL | 高级大件 5000-35000G | 59.97 | 0.0222 | 结算价 ≥ 635 且重量 > 5000g |

表格里"直邮 500克内"这一档（固定头程费 3.37，每克价 0.0281）不在自动选档里出现，因为它和"邮政 500克内"
重叠，自动模式按主区块取邮政；需要这一档时手动在 `tier` 里选它。

可调参数：`margin`（应得毛利率，表格里超小件档默认 0.2、其余档默认 0.3）、`commission`（佣金率，默认
0.15）、`damage`（货损率，表格里邮政/直邮用 0.07、OGL 用 0.10）。

输出列：`产品成本, 单品重量, 结算价, 渠道, 档位, 固定头程费, 每克尾程价, 头尾程总费用, 基础成本, 佣金, 货损,
利润, 现毛利率, 应得毛利率, 销售价, 保底价`。

这个节点只做单品计算，没有批量读表格；串联到上游时可以把 `cost` 绑定成 `{{清洗节点.first.cost}}`，但
`sheetImages` 输出的进货价是表格原文，不是纯数字时节点会报错。`weight`（单品重量）目前没有现成的上游字段，
需要手填或用工作流输入传入。

## 网页控制台

`pnpm start` 后打开 `http://127.0.0.1:8787`。

- 工作流：在画布上拖出节点和连线，运行时按节点显示状态。左右两侧栏都能收起展开（顶栏的折叠图标按钮），画布右下角的“+”展开右侧栏并显示“添加节点”列表，列表项既可以点击也可以直接拖到画布上放置；点节点或连线会自动展开右侧栏。
- 运行记录：状态、结果表格、日志、截图和文件，下载 CSV 或 JSONL，失败后可继续运行。
- 实时画面：查看运行中的任务或手动会话，可点击、输入、滚动和导航。

顶部导航只列工作流、运行记录、实时画面三项。"任务"（编辑 YAML，实时校验，保存、运行）和"定时"（为任务添加 cron 表达式）仍是完整页面，只是不在导航里，直接访问 `#/tasks`、`#/schedules` 就能打开；"登录站点"入口也在任务页里。

工作流和实时画面会记住上次打开的那个：回到页面时自动打开它，删除工作流或关闭会话后不再自动打开。记忆保存在浏览器的 localStorage，键为 `webspider.lastWorkflow`、`webspider.lastLive`、`webspider.lastInputs.<工作流文件>`（后者记每个工作流上次填的输入）。

### 保存登录态

1. 打开 `#/tasks`（任务页），点“登录站点”，填登录页地址和登录态名称（例如 `shop`）。“同时打开浏览器窗口”默认勾选（记住上次的选择）：会在这台电脑上弹出一个真实的浏览器窗口，可以直接在里面登录、过验证码、用密码管理器。不勾选就只在实时画面里打开。
2. 在浏览器窗口或“实时画面”里完成登录（两边是同一个页面，在任一处操作另一处都会同步），然后在“实时画面”里点“保存登录态”。**登录本身不会自动保存**：只有点了这个按钮才会写 `profiles/<名称>.json`（cookie 加 localStorage，同名覆盖）。在自己的 Edge 或 Chrome 标签页里登录的，不会进入这个会话，也不会被保存。关闭会话时，窗口会一起关掉。
3. 任务里写 `profile: shop`。

会话页顶部有一条提示，告诉你现在该做什么：没保存时写“登录不会自动保存”；页面离开登录页后提示“看起来登录成功了，点保存”，同时“保存登录态”按钮会高亮；保存后显示“已保存为 X（时间）”。保存弹窗里名称默认取会话的登录态名（打开的是毛子ERP就是 `maozierp`），已有同名登录态时会提示“保存后会覆盖”，当前页仍是登录页时再用红字警告。保存为 `maozierp` 时，控制台会立刻用它读一次店铺：成功显示“读到 N 个店铺”，ERP 不认这份登录则当场提示。每个会话最近一次保存的结果会记住，离开再回来仍能看到。

命令行用 `pnpm cli login shop <登录页地址>`，效果相同。登录态文件包含 cookie，不要提交到版本库（`.gitignore` 已排除 `profiles/`）。

## 工作流

每个任务 YAML 是一个脚本，工作流把脚本当作节点串起来。打开控制台的“工作流”页：

1. 点“新建工作流”，起个名字。
2. 在右侧“添加节点”里点任务，画布上出现一个节点。
3. 从节点右侧的圆点拖到另一个节点的左侧圆点，建立连线。点连线可以改触发条件。
4. 点“保存”，再点“运行”。画布会按节点显示等待、排队、运行、成功、失败、已跳过，点节点可看条数、错误，并跳到该次任务运行的结果和日志。

某个节点的任务文件缺失或配置有误，只在轮到它运行时让这一个节点失败（画布变红，点它能看到原因），其他节点照常运行；下游节点按连线条件决定接着跑还是跳过。这类问题在底部提示栏显示为黄色提示，不会禁用“运行”。真正拦住“运行”的是工作流本身有问题，比如名称没填、一个节点没有任何任务、或输入引用了不存在的节点。

`workflows/demo-flow.json` 是一个现成的例子：`demo-list` 成功后运行 `demo-form`，失败则改走 `demo-login`（先启动 `pnpm fixture`）。

### 在节点上选参数

- 节点只显示任务名称和固定的输入控件，不显示节点 ID、任务文件名或状态文字；节点状态改用边框颜色表达（排队、运行、成功、失败、已跳过、待复核各有自己的颜色）。默认显示表格文件和分表，侧栏每个输入旁的图钉按钮可以固定或取消固定任意输入。
- 鼠标悬停在节点名称或某个输入上，如果任务 YAML 给它写了 `description`，会弹出说明；没写就什么都不显示。
- 把 `.xlsx` 拖到节点上会上传并选中，只收 `.xlsx`，其他文件会提示“只能上传 .xlsx 表格”。
- 点节点，侧栏仍是完整的详细编辑（列、筛选条件和其余输入）。
- 默认参数（例如仓库）会记住上次所选，作为下次的默认值。
- 侧栏只显示与选中对象有关的内容：无选中时是“添加节点”和“工作流输入”，选节点是“节点属性”，选连线是“连线属性”，运行态是“节点详情”。运行记录不在侧栏里，顶栏的“历史运行”按钮打开历史，待复核的运行带黄色标签。
- 左右两侧栏的展开状态记在浏览器 localStorage（键 `webspider.wfLeftOpen`、`webspider.wfRightOpen`），刷新页面后保持。

### 文件格式

```json
{
  "name": "demo-flow",
  "nodes": [
    { "id": "list", "task": "demo-list.yaml", "join": "all", "x": 40, "y": 110 },
    { "id": "form", "task": "demo-form.yaml", "join": "all", "x": 340, "y": 40 }
  ],
  "edges": [{ "from": "list", "to": "form", "when": "success" }]
}
```

- `id`：节点名，只能用字母、数字、下划线和短横线。同一个任务可以放多个节点。
- `task`：`tasks/` 下的文件名。节点就是一次普通的任务运行，会出现在“运行记录”里，触发方式显示为“工作流”，同样受“同时运行 2 个”的限制。
- `when`：`success`（上游成功）、`failure`（上游失败）、`always`（无论成败，取消除外）。
- `join`：`all` 要求所有入线都触发，`any` 只要一条触发。用 `any` 可以把分支重新合并。
- `x`、`y`：画布位置，只影响显示。
- `quick`：可选，输入名数组，最多 20 项，不可重复。列出的输入显示在节点上。缺省时自动显示 `pick` 为 `workbook` 或 `worksheet` 的输入，空数组表示什么都不固定。它只影响控制台的显示，不影响运行。

### 运行规则

- 没有入线的节点一开始就运行，互不依赖的节点并行（受 2 个并发限制）。
- 所有入线的上游都结束后，才判断本节点是运行还是跳过。条件不满足时标为“已跳过”，它的下游按同样规则处理。
- 节点失败时，如果它有 `failure` 或 `always` 出线，就算被处理了，工作流可以仍然成功；否则整个工作流标为失败，但其余分支会继续跑完。
- 取消工作流会取消正在运行和排队的节点，尚未开始的节点标为“已取消”，已取消的节点不会触发任何连线。
- 开始运行时会记录当时的工作流快照，之后再编辑或删除工作流，不影响已有的运行记录。
- 服务重启时，没跑完的工作流会被标为失败。
- 不允许成环、自连和重复连线，保存和运行前都会校验。

### 节点之间传值

节点的输出是它抓到的数据（该次运行的 `items.jsonl`），下游节点用输入引用它。在画布上选中节点，“输入”里每个任务输入一行，可以直接写文字，也可以点“插入上游结果”选一个引用。

| 写法 | 含义 |
| --- | --- |
| `{{节点.count}}` | 该节点收集到的条数 |
| `{{节点.first.字段}}` | 第一条数据的这个字段 |
| `{{节点.all.字段}}` | 所有数据的这个字段，用 `, ` 连接 |
| `{{input.名称}}` | 工作流自己的输入，开始运行时填写 |

一段文字里可以混写多个引用，例如 `共 {{list.count}} 条，第一条是 {{list.first.title}}`。

```json
{
  "name": "demo-flow",
  "inputs": { "who": { "default": "anyone" } },
  "nodes": [
    { "id": "list", "task": "demo-list.yaml", "inputs": {}, "x": 40, "y": 110 },
    { "id": "form", "task": "demo-form.yaml", "inputs": { "text": "{{list.first.title}}" }, "x": 340, "y": 40 }
  ],
  "edges": [{ "from": "list", "to": "form", "when": "success" }]
}
```

`demo-flow` 里 `form` 的 `text` 绑定了 `{{list.first.title}}`，运行后页面上的 `#out` 是 `got:商品 1`（再加上任务里点“later”按钮追加的 ` later`）。

- 节点的 `inputs` 以任务的输入名为键。没写的输入用任务里的默认值，任务没有默认值就必须写。
- 只能引用上游节点：被引用的节点必须有连线（可以隔几个节点）通到当前节点，这样它一定先跑完。引用自己、引用不存在的节点、引用没有连线的节点，保存时就会报错。
- 被引用的节点没有成功（失败、跳过、取消）、没有数据、或没有这个字段时，当前节点标为失败，错误里写明原因，不会拿空值去运行。`{{节点.count}}` 在没有数据时是 `0`。
- 数组字段（`multiple: true`）用 `, ` 连成一段文字。以 `_` 开头的内部字段（`_key`、`_url` 等）不能引用。
- 工作流自己的 `inputs` 写法和任务相同。有声明时，点“运行”会先弹出输入框；接口是 `POST /api/workflow-runs`，带 `inputs`。
- 工作流 `inputs` 同样支持上面的 `type`。右侧栏的“工作流输入”里每个输入有类型下拉：文本、数字、选项、开关；选项一行一个，数字可填最小值、最大值、步长。
- 每个节点实际用到的输入值和输出的前 3 条会记在这次工作流运行里，点节点就能看到。完整数据在该节点对应的任务运行结果里。
- 取到的值最长 5000 个字符，超过会让该节点失败。

### 重跑单个节点

历史运行里点一个节点，侧栏的“重跑”区有“重跑此节点”按钮。常见用途：某个节点失败了，改好任务或账号后只重跑它，不用从头跑整个工作流。

- 在原来那条工作流运行里原地重跑，不会新增一条运行记录。运行状态会重新变成“进行中”，重跑结束后按全部节点重新算整体结果，例如原来是“失败”，重跑成功后变成“成功”。
- 用的是这次运行当时保存的工作流快照和启动参数，不是工作流文件现在的样子，所以之后在画布上改过节点连线或输入，不影响这次重跑。任务文件本身（`tasks/*.yaml`）则是按现在的内容运行，修好任务后重跑就是为了让这个修改生效。
- 节点需要的上游数据，读的是上游节点那次任务运行已经存在磁盘上的结果，不会重新跑上游。如果上游的任务运行记录已经被删除，这个节点会失败并写明“节点 X 的任务运行已被删除”，需要先重跑那个上游节点。
- 勾选“同时重跑后面的 N 个节点”，会把后面所有节点也重置，并在这个节点成功后按连线条件依次接着跑。不勾选时，后面的节点保持原来的结果和任务运行不变。
- 被替换掉的任务运行不会删除，会列在节点的“之前的运行”里（最多记 20 个），可以点开看当时的数据和日志。
- 条件限制：整条运行还在进行中不能重跑，要先等它结束或取消；从没执行过的（等待中）节点不能重跑；节点的上游没有按连线要求结束（例如这个节点因此被跳过）也不能重跑，接口会返回 409，不会悄悄把节点标成跳过。服务重启时被中断的运行已被标为失败，可以直接重跑。
- 点的这个节点本身，如果任务缺失或配置有误，重跑会被拒绝（422，说明原因），不会悄悄开始又立刻失败。勾了“同时重跑后面的 N 个节点”时，只检查被点的这个节点；后面节点即使任务有问题也不会拦住这次重跑请求，轮到它们时再各自失败。
- 含 `erpList` 步骤的节点（例如 `maozi-batch-list.yaml`）会真实提交毛子ERP上架，无法撤回。界面上这类节点的重跑按钮是红色，并且点击后会弹出确认，写明这一点。重跑时收藏夹里状态已是“已上架”的 SKU 会被识别并跳过，不会重复提交。标为“未确认”的 SKU（点了确定，但没查到新的上架记录）要先到毛子ERP的上架记录里确认有没有上架成功，再决定是否重跑，因为它可能已经上架了。
- 接口是 `POST /api/workflow-runs/:id/nodes/:node/rerun`，body 可带 `{ "downstream": true }`，成功返回 202 和更新后的工作流运行。

## 开发

```powershell
pnpm check            # 类型检查加全部测试（会启动真实浏览器）
pnpm dev:web          # 前端开发服务 http://127.0.0.1:5173，接口代理到 8787
node tests/smoke-ui.mjs <截图目录>   # 控制台冒烟测试，需先启动 pnpm start 和 pnpm fixture
```

## 已知限制

- 命令行 `run` 的结果只写入 `runs/`，不会出现在控制台的运行记录里。
- 节点之间传的是文字，不是整张表：一次只能取条数、第一条或某个字段的全部值。不支持“对上游每一条各跑一次”。登录态这类要共用的内容请用 `profile`。
- 表格只支持 `.xlsx`。公式单元格取文件里保存的结果，日期保持 Excel 里的序列数字，合并单元格不会展开。老的 `.xls`、`.csv` 请先另存为 `.xlsx`。
- 工作流目前只能在控制台里手动运行，不能用 cron 定时，也没有命令行子命令。
- 数据库使用 Node 内置的 `node:sqlite`，启动时会打印一条 ExperimentalWarning，可以忽略。
- 开发时只在本地演示站点上测试过。真实网站的选择器、反爬和登录流程需要你自己调试，请遵守目标网站的使用条款和 robots 规则。
- 实时画面是 CDP 截屏流，延迟和清晰度不如本机窗口。需要精细操作时用 `--headed`。
- `ozon` 任务（Node 2）和它的自动化测试总是打开一个可见浏览器窗口，不支持无界面运行：MV3 插件在无界面 Chromium 下不可靠。
- `ozon-runner.ts` 读取插件数据的选择器（`[data-mz-widget]`、"月销量"/"月周转动态"行文字、`new.png`/`favorite.png`/`favorite-filled.png` 文件名）已经在真实页面上跑通：俄罗斯出口、Edge、真实毛子插件，检索"кроссовки"等 10 个词，一次运行读到 115 条候选，月销量、月周转（含正负号）和命中的规则都读得出来，没有警告和错误。真实插件的行嵌套在 `[data-mz-widget]` 下三到四层，所以 `rowValue`/`turnoverIsPositive` 用不限层级的 `querySelectorAll('div')`。
- 收藏已经在真实页面上走通：开 `review: true` 和 `favorite: true`，9 个候选里批准 1 个、跳过 8 个，只有批准的那个被点了心形，随后在毛子ERP收藏夹里按 SKU 搜到它（状态"未上架"）。跳过的没有被收藏。
- 还有一处没有核对：`favorited` 的判断是"心形图标的 `src` 含 `filled`"。更早有一次运行没点任何东西，某个 SKU 却显示 `favorited=true`，不确定是判断有误，还是这个账号本来就收藏过它。
- Node 3 批量上架（`erpList` 步骤，代码在 `apps/server/src/erp-listing.ts`）：输入 `sku` 必填，没有默认值，可以填多个，用逗号、分号或空格隔开，最多 50 个，非数字会直接报错而不是跳过。在 `maozi-flow.json` 里它绑定 `{{ozon.all.sku}}`：节点 2 复核后点了"收藏"的全部商品一次交给节点 3，跳过的不会过来。一个都没批准时节点 2 没有输出，节点 3 会失败并说明原因。收藏夹每页只勾得住当页的勾选，翻页会丢，所以一批商品必须在同一页勾完：步骤先把每页改成 20 条，在第一个含目标的页勾选并校验勾选集合，弹窗最多 20 行。目标分散在几页时，分几轮提交，最多 5 轮、每轮最多翻 5 页。
- 商品标题取卡片里文字最长的商品链接。更早的版本取到过角标文字（例如"Чёрная пятница"）。
- 运行 `node node_modules/tsx/dist/cli.mjs apps/server/src/cli.ts run ...`（真实 CLI，而不是 vitest）时发现过一个和插件选择器无关的真实 bug：`tsx` 转译时会给每个 `page.evaluate(...)` 里用 `const name = () => {...}` 写的具名函数包一层 esbuild 的 `__name()`（`keepNames: true`），但 `page.evaluate` 只把函数体字符串发进浏览器、不带这个辅助函数所在的模块作用域，浏览器里就会报 `ReferenceError: __name is not defined`。已经把 `scanCards` 里的 `parseSales`/`rowValue`/`turnoverIsPositive` 改成用数组解构绑定（保持匿名），绕开这个问题；如果以后在别的 `page.evaluate`/`waitForFunction` 回调里新写 `const foo = (...) => {...}` 这种具名绑定，也会踩到同一个坑，最简单的避免方式就是用解构或者直接写成行内箭头函数参数，不要在传进浏览器的代码里用具名 `const` 绑定函数。
- `tasks/maozi-batch-list.yaml`（Node 3）的选择器已经在真实的 ozon.maozierp.com 收藏夹页面（真实店铺账户，已登录）上核对过，和 `tests/fixture-server.ts` 的模拟表格不一样的地方有：vxe-table 因为有固定的"操作"列会把每行渲染两遍（滚动区和固定列区，rowid 相同），所以只读 `.vxe-table--main-wrapper`；状态格和复选框格靠列位置（第 8 列、第 1 列）定位，因为内联宽度不唯一、`colid` 每次渲染还会变；复选框是 vxe 自己的 `.vxe-cell--checkbox`，点外层单元格不会勾选；"批量上架"、"搜索"、"客服"按钮的 class 完全相同，所以用 `:has-text("批量上架")` 区分。如果页面增删了列，需要改 `erp-listing.ts` 里的 `td:nth-child(N)`。弹窗里每个商品一行的选择器已在真实页面上跑通多 SKU：2026-11-29 先用"取 消"演练 4 个 SKU，再真实上架，见下面"核对上架结果"。
- Node 3 的上架弹窗"一键上架到OZON"：根节点是 `.follow-listing-modal`（不是 `.ant-modal`）。步骤先核对弹窗里的商品行和勾选的完全一致，再取消弹窗里预先勾上的店铺，只勾 `shop` 指定的那一家（按店铺名完全匹配，`Hiiot` 不会误选 `Hiiot Seven`），选 `warehouse`，点一次"一键生成"给所有行生成货号。然后每一行按自己的原售价算价：售价 = 原售价 x `priceFactor`（默认 3，保留两位小数），划线价 = 原售价 x `strikeFactor`（默认 4.5，取整），逐行填入。Tab 离开最后一个输入框触发校验，有校验错误就在提交前失败，再截 `listing-form-N.png`（N 是第几轮），最后点 `finalButton` 指定的按钮，等弹窗关闭，再截 `after-listing-N.png`。**划线价在弹窗里没标必填，但必须大于售价**，所以 `strikeFactor` 要大于 `priceFactor`，不满足时在打开任何页面操作之前就报错。**`finalButton` 默认是"确定上架到Ozon"，真的上架**，这是整个流程里唯一不可撤回的一步，所以这个任务 `retries: 0`，不会因为重试点两次。只接受"确定上架到Ozon"和"取 消"（也认"取消"），写错值在点任何东西之前就报错。填"取 消"是演练：整套照走，最后什么都不提交，演练只处理第一批。弹窗里的品牌（无品牌）、图片顺序、水印、币种（人民币）都用页面默认值，没有设置。
- **核对上架结果**：点了"确定上架到Ozon"不等于上架成功，弹窗关了也可能什么都没发生。所以真实上架前，步骤先用保存的登录态向 ERP 的 `import_logs` 接口取每个 SKU 已有记录的最大 id 作基线；点了之后每 `verifyInterval`（默认 5 秒）查一次，最多等 `verifyTimeout`（默认 90 秒），只认 id 比基线大、且 `import_status` 是 `all_imported` 的记录。基线读不到（没有登录态、令牌过期、网络不通）时，在点"确定"之前就失败，不会做一个查不了结果的上架。每个 SKU 写一条结果，状态有：`上架成功`、`已上架`（收藏夹里本来就是已上架，不重复提交）、`演练未提交`，这三个不算失败；`上架失败`（ERP 记录里带错误信息，会写进 detail）、`未确认`（点了确定但没查到新记录，或点了之后出错）、`未找到`（"未上架"列表里没有，也不是已上架）、`未提交`（出错前没轮到）。只要有一个 SKU 不是前三种，整个节点就失败，原因里列出前 5 个 SKU 和状态，其余结果照常写进输出。2026-11-28 的一次真实上架：SKU `177565588`（原售价 ¥114.37），店铺 `zqwanju shop`，仓库"不选择仓库"，售价 `343.11`，划线价 `515`，ERP 上架记录显示"上架成功"，收藏夹里状态变成"已上架"。 2026-11-29 的多 SKU 实测：一次勾选并提交 4 个 SKU（`2719868580`、`5590303049`、`6018787479`、`1724059030`，原售价 ¥56.62、¥35.4、¥12.64、¥67.15），店铺 `zqwanju shop`，仓库"不选择仓库"，每行按自己的原售价算价（售价 169.86、106.2、37.92、201.45，划线价 255、159、57、302），ERP 上架记录 #119577421 到 #119577424 都是 `all_imported`，价格与划线价和填入值一致。另一个 SKU `5942725217` 不在收藏夹的"未上架"列表里，被如实标为 `未找到`，节点按设计判失败。运行目录 `runs/20261129-050608-毛子erp批量上架-64eh`。
- 原始需求提到 hover 收藏图标时会出现 `class="ant-tooltip-on"` 的提示，这只是插件的一个视觉效果，代码里的收藏逻辑不依赖它出现与否，所以没有对这个 class 做额外的等待或校验。
- 毛子ERP 插件本身存在几项需要注意的安全行为（详见上面"Ozon 选品节点"一节和项目内 `maozi-plugin-3.4.1-技术解析.md`）：上传 OZON 卖家 Cookie 到第三方服务器（严重）、动态移除 OZON 的 CSP 响应头、客户端伪造 Premium 会员状态（均为高风险）、截获并回放反爬请求头。配置 `ozon` 任务的 `profile`/`extension` 时，建议用专门的测试账号，不要用主力店铺账号。

## 录制被操作的界面

`recordings/flow-4/console.webm` 录的是 webspider 控制台自己的页面，不是被操作的页面。`WEBSPIDER_RECORD=1` 产生的 `runs/<运行ID>/videos/*.webm` 是 Playwright 页面视频：只有浏览器视口，没有鼠标指针。

要看到真实窗口（带鼠标指针、插件面板、浏览器外框）和 Excel 这类文档，用屏幕区域录制，只录目标窗口所在的矩形，不录整个桌面（桌面上有聊天软件等个人窗口）。`recordings/screen-1` 就是这样录的：

- `01-文档-词表Excel.mp4`：Excel 打开 `sheets/demo-terms.xlsx`，在两个工作表之间翻页（节点 1 的输入）。
- `02-Ozon页面-毛子插件.mp4`：Edge 在 ozon.ru 逐个检索 3 个词条，卡片上注入了毛子ERP插件的数据面板（节点 2，只看不点，没有收藏）。录制时 Clash 临时切到 `俄罗斯` 节点，录完已切回 `新加坡 2`。
- `03-毛子ERP页面-演练.mp4`：毛子ERP收藏夹，筛选未上架、勾选、打开"一键上架到OZON"、选店铺、生成货号、填售价和划线价，最后点"取 消"（节点 3 的演练，没有提交）。

这三段是用 ffmpeg 的 `gdigrab` 配合窗口坐标录的（`-draw_mouse 1`）。屏幕录制需要窗口在最前面且不被遮挡。

## 使用教程：从词表到上架

这是 `workflows/maozi-flow.json`（"选品到上架"）的完整用法。三个节点首尾相接，每一步的输出自动成为下一步的输入。

```text
节点 1 terms   读 Excel，取出检索词             -> {{terms.first.terms}}
节点 2 ozon    在 ozon.ru 逐词检索，人工复核     -> {{ozon.all.sku}}
节点 3 erp     毛子ERP 里勾选并上架，价格自动算  -> 上架记录
```

### 一、准备（只做一次）

1. 网络出口切到俄罗斯。新加坡出口会被 Ozon 拦下，节点 2 打不开页面。节点 3 的毛子ERP不受影响。
2. 解压毛子插件到 `D:/Download/maozi-plugin-3.4.1/maozi-plugin-3.4.1`，里面要直接有 `manifest.json`。路径不同就改 `tasks/ozon-pick-review.yaml` 里的 `extension`。
3. 安装并启动：`pnpm install`、`pnpm build`、`pnpm start`，打开 http://127.0.0.1:8787。
4. 保存毛子ERP登录态：控制台"任务"页点"登录站点"，地址填 `https://ozon.maozierp.com/`，名称填 `maozierp`，保持“同时打开浏览器窗口”勾选，在弹出的窗口（或“实时画面”）里登录，再在“实时画面”里点"保存登录态"（不点不会保存，保存后提示条会显示“读到 N 个店铺”）。节点 2 的插件和节点 3 的页面都用这一份。
5. 把词表放进 `sheets/`（或在节点输入里点表格文件旁的上传按钮传 `.xlsx`）。不用改任何文件：节点 1 的分表、取词的列、筛选条件都在控制台里从表格本身选，列名换了也不用改。

### 二、运行

1. 打开"工作流"页，选"选品到上架"，画布上能看到三个节点和两条连线。
2. 在节点 1（`terms`）上直接选表格和分表，也可以把 `.xlsx` 拖到节点上。要改取词的列和筛选条件，点节点，在右侧勾选列、按需添加筛选。选的过程中会实时显示“命中 N 行，M 个词，共 X 字符”：超过 5000 字符会标红，下游放不下，要加条件收紧。预设的表格、分表、列和筛选以你保存的工作流为准，换了表格，下面的选择会被清空，重新选。
3. 点"运行"，填下面几项（店铺和仓库是下拉框，不是文本框）：
   - `shop`：上架店铺。下拉框里是登录毛子ERP后读到的店铺，没有默认值，必须选一个。
   - `warehouse`：仓库。选了店铺后，列出这个店铺名下的仓库，外加“不选择仓库”（默认）。换店铺会清掉已选的仓库。
   - `priceFactor`：售价是原售价的几倍，默认 `3`。
   - `strikeFactor`：划线价是原售价的几倍，默认 `4.5`，必须比 `priceFactor` 大，否则弹窗会拒绝提交。
   - `finalButton`：默认 `确定上架到Ozon`，会真的上架。想先看一遍整个过程但不提交，改成 `取 消`。
4. 节点 1 读表，几秒后变绿。点节点能看到取出的词条。
5. 节点 2 会弹出一个带插件的 Edge 窗口，逐词检索、滚动、等插件把卡片数据填满。命中规则的商品（有"新品"标、月周转为正、月销量 200 以上，三条满足任意一条）会进复核。
6. 回到工作流画布，节点 2 变黄并显示“待复核 N 条”，点击它弹出复核浮窗。每个候选都列着词、SKU、标题、月销量、月周转和命中的规则。用表头全选、点行或 Shift 连选，再点“批准所选”或“跳过所选”。只有被批准的会被点心形（毛子）或点商品采集（大白鹅）。
7. 节点 2 结束后，所有被批准的商品的 SKU 一次交给节点 3（`{{ozon.all.sku}}`）。节点 3 打开收藏夹，筛"未上架"，每页改成 20 条，勾选这些 SKU（分散在几页就分几轮），点"批量上架"，核对弹窗里的商品和勾选的一致，只勾你选的店铺，选你选的仓库（名字整个匹配，`ogl` 不会选成 `ozon ogl`），生成货号，每一行按自己的原售价算出售价和划线价填进去，截图 `listing-form-N.png`，最后点 `finalButton` 指定的按钮。
8. 每一轮的截图在 `runs/<运行ID>/screenshots/`：`listing-form-N.png` 是提交前的弹窗，确认店铺、仓库、货号、原售价、我的售价、划线价都对；`after-listing-N.png` 是提交后的页面。运行记录里每个 SKU 一行结果和状态。

价格怎么算：每个 SKU 用自己的原售价。原售价 ¥114.37、`priceFactor` 为 3 时，售价是 343.11（保留两位小数）；`strikeFactor` 为 4.5 时，划线价是 515（取整）。同一批里原售价是 ¥10 的另一个商品，售价 30、划线价 45。算价读的是弹窗里"原售价"那一列，所以以毛子ERP当时显示的价格为准。

### 店铺和仓库从哪来

控制台用你保存的 `maozierp` 登录态里的令牌，向毛子ERP读你账号下的店铺列表（`GET /api/erp/shops`），所以店铺和仓库是登录后动态读到的，不需要手输，也不会写在任务文件里。令牌只在服务端使用，不进日志，也不会出现在任何接口响应里。运行弹窗会预填上次选的店铺、仓库和表格，但只在它们仍然存在时才预填。

- 还没保存过登录态，下拉框旁会提示先登录毛子ERP并保存为 `maozierp`，旁边的“去登录毛子ERP”按钮会直接打开登录页的会话（窗口跟随你上次的选择），登录后在实时画面点“保存登录态”。
- 提示“登录已过期”：令牌失效了。重新登录一次并保存为 `maozierp`（名称一样会覆盖旧的），再点店铺下拉框旁的“重新读取店铺”按钮，不用刷新页面。
- 提示连不上或超时：多半是网络问题，稍后点“重新读取店铺”。读取失败时运行按钮保持不可用，不会带着空店铺名去跑。
- 店铺列表在页面里缓存约 60 秒，刚在毛子ERP里新增的店铺，点“重新读取店铺”就能看到。
- 仓库选项来自同一次读取：每个店铺名下的仓库，同名的只列一次。
- 工作流节点里的店铺写成引用（例如 `{{input.shop}}`）时，节点这一栏不显示下拉框，只提示“值来自引用，请直接填写”，选择发生在运行前的弹窗里。

### 三、结果怎么看

`finalButton` 默认就是真上架，这是整个流程里唯一不可撤回的一步。想先演练，把它改成 `取 消` 再运行，整套照走但什么都不提交，演练只处理第一批 SKU，其余的标为 `演练未提交`。

- 节点 3 设了 `retries: 0`，不会因为超时重试而点两次。
- 同一个商品上架成功后，收藏夹里状态变成"已上架"，再跑同一个 SKU 不会重复提交，结果是 `已上架`，不算失败。
- 节点会用毛子ERP的上架记录核对每个 SKU，结果是 `上架成功`、`已上架`、`上架失败`、`未确认`、`未找到` 之一（演练时是 `演练未提交`）。只要有一个不是成功或已上架，节点就标为失败，原因里写明是哪个 SKU，其余 SKU 的结果照常保留。你也可以在毛子ERP左侧"上架记录"里自己查，成功的会有货号（形如 `mz-26112804-820692`）。

### 四、常见问题

| 现象 | 原因和处理 |
| --- | --- |
| 节点 2 报 403 或"Выключите VPN" | 出口不是俄罗斯，换节点后重跑 |
| 节点 2 加载不了插件，或用了 Chrome | Chrome 137 起忽略 `--load-extension`。不设 `WEBSPIDER_BROWSER`（默认优先 Edge），或把它指向 Edge |
| 节点 2 里插件显示未登录 | 重新保存 `maozierp` 登录态。令牌过期后需要重新登录一次 |
| 店铺下拉框读不到，提示登录已过期或还没有登录态 | 点下拉框旁的“去登录毛子ERP”，登录后在实时画面点“保存登录态”（名称 `maozierp`），再点“重新读取店铺” |
| 登录了但没有任何反馈 | 登录不会自动保存。在“实时画面”点“保存登录态”才会写文件；在自己的 Edge 或 Chrome 里登录的不会进入控制台的浏览器 |
| 实时画面一直连不上，页面是空白 | 这个会话的页面已被关掉。关闭该会话，重新“登录站点”开一个 |
| 节点 1 报“没有名为“词表”的分表” | 用的是旧任务 `demo-terms.yaml`，分表没选。改用 `sheet-terms.yaml`，在控制台选分表 |
| 节点 1 报“筛选条件不是有效的 JSON” | 筛选条件被手改坏了。在节点输入里重新用控件勾选，会写出合法的值 |
| 节点 2 出现验证码 | 在"实时画面"里手动通过，脚本不处理验证码 |
| 节点 2 结束但节点 3 失败，说节点没有数据 | 复核时一个都没批准。重跑并至少批准一个 |
| 节点 3 报“没有可上架的 SKU” | 节点 2 没有批准任何商品，或单独运行时没填 `sku`。重跑并至少批准一个 |
| 节点 3 有 SKU 是 `未找到` | 它不在收藏夹的"未上架"列表里，可能没收藏成功、已被移出收藏夹，或已经在别处上架。在毛子ERP收藏夹里搜这个 SKU 确认 |
| 节点 3 有 SKU 是 `未确认` | 点了"确定上架到Ozon"，但 90 秒内没在毛子ERP上架记录里查到新记录。不要马上重跑：先在毛子ERP"上架记录"里按 SKU 查，确认没有再重跑，否则可能重复上架 |
| 节点 3 有 SKU 是 `上架失败` | 毛子ERP记录了失败，原因在结果的 detail 里（通常是 Ozon 拒绝了某个属性）。去 ERP 里改商品信息后再上架 |
| 节点 3 在点确定前报“登录已过期”或“还没有毛子ERP的登录态” | 核对结果要用登录态，所以没有它就不会去点上架。重新登录并保存为 `maozierp` 后重跑 |
| 节点 3 报“原售价读不出来” | 弹窗里的原售价读不到，多半是页面还没加载完或列顺序变了，改 `apps/server/src/erp-listing.ts` 里读弹窗第 4 列的 `td:nth-child(4)` |
| 提交前报“弹窗的表单还有校验错误”，或提交后弹窗不关 | 表单有校验错误，常见是划线价不大于售价。看 `listing-form-N.png` 和 `after-listing-N.png` |
| 控制台提示端口被占用 | 用 `pnpm start --port 8788`，或设环境变量 `PORT=8788` |
| `pnpm` 因 C 盘写满失败 | 把 `TEMP`、`TMP` 设到 D 盘，或直接用 `node --import tsx apps/server/src/cli.ts ...` |

### 五、不用控制台，用命令行逐个跑

```powershell
pnpm cli run demo-terms.yaml
pnpm cli run ozon-pick.yaml --input terms="кроссовки；палатка"
pnpm cli run sheet-terms.yaml --input book=词表.xlsx --input tab=主表 --input columns='["核心俄语热搜词"]' --input filters='{"优先级":["S"]}'
pnpm cli run maozi-batch-list.yaml --input shop="zqwanju shop" --input warehouse="不选择仓库" --input sku=3972167731,6018787479 --input finalButton="取 消"
```

命令行只能跑单个任务，没有下拉框，店铺、仓库、列和条件要自己写：`columns` 和 `filters` 是 JSON 文本，店铺和仓库要和毛子ERP里的名字一致。节点之间不会自动传值，SKU 要自己填进 `--input sku=...`，多个用逗号隔开。上面的例子带了 `finalButton="取 消"`，只演练；去掉这个参数就会真的上架。命令行的运行不会出现在控制台的运行记录里，所以没有"复核"标签：命令行里用 `ozon-pick.yaml`（只看不点），不要用 `ozon-pick-review.yaml`，后者会一直等人复核直到超时。

### 六、改规则和价格

- 筛选条件：`tasks/ozon-pick-review.yaml` 的 `rules`。`monthlySalesMin` 是月销量下限，`newBadge` 和 `turnoverPositive` 设为 `false` 就关掉对应规则。三条规则是"或"的关系；`listedWithinDays` 另外限制已知的上架日期，设为 `0` 关闭。
- 最多处理多少张卡片：`limits.maxCardsPerTerm`。滚动次数：`limits.scrollTimes`。
- 复核等多久：`limits.reviewTimeout`（毫秒，任务里不写时是 10 分钟，`ozon-pick-review.yaml` 设成了 30 分钟），超时没决定的按"跳过"处理。
- 价格倍数：工作流的 `priceFactor` 和 `strikeFactor`，运行时填。
- 想一次上架多个商品：不用改任务，`sku` 里直接填多个（最多 50 个）。工作流里 `{{ozon.all.sku}}` 已经把节点 2 批准的全部商品传过来了。
