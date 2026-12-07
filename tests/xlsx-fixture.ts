import { crc32, deflateRawSync } from 'node:zlib'

export interface FixtureSheet {
  name: string
  rows: string[][]
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function colName(i: number): string {
  let n = i + 1
  let s = ''
  while (n > 0) {
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

function zip(entries: { name: string; data: Buffer; deflate: boolean }[]): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8')
    const body = e.deflate ? deflateRawSync(e.data) : e.data
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(e.deflate ? 8 : 0, 8)
    local.writeUInt32LE(crc32(e.data), 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(e.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, body)

    const head = Buffer.alloc(46)
    head.writeUInt32LE(0x02014b50, 0)
    head.writeUInt16LE(20, 4)
    head.writeUInt16LE(20, 6)
    head.writeUInt16LE(0x0800, 8)
    head.writeUInt16LE(e.deflate ? 8 : 0, 10)
    head.writeUInt32LE(crc32(e.data), 16)
    head.writeUInt32LE(body.length, 20)
    head.writeUInt32LE(e.data.length, 24)
    head.writeUInt16LE(name.length, 28)
    head.writeUInt32LE(offset, 42)
    central.push(head, name)
    offset += local.length + name.length + body.length
  }
  const dir = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(dir.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, dir, end])
}

/**
 * A small but real .xlsx: shared strings for most cells, an inline string for a few, and a deflated first sheet,
 * so the reader sees the same shapes Excel writes. Empty strings are left out as missing cells.
 */
export function buildXlsx(sheets: FixtureSheet[], opts: { deflate?: boolean } = {}): Buffer {
  return buildXlsxRaw(sheets, opts)
}

/** buildXlsx with the extra option of appending zip parts (images, drawings, their rels), used by buildXlsxWithImages. */
export function buildXlsxRaw(sheets: FixtureSheet[], opts: { deflate?: boolean; extraParts?: { name: string; data: Buffer; deflate: boolean }[] } = {}): Buffer {
  const deflate = opts.deflate ?? true
  const extraParts = opts.extraParts ?? []
  const shared: string[] = []
  const sharedIndex = new Map<string, number>()
  const share = (s: string) => {
    let at = sharedIndex.get(s)
    if (at === undefined) {
      at = shared.length
      shared.push(s)
      sharedIndex.set(s, at)
    }
    return at
  }

  const sheetXml = (rows: string[][]) => {
    const body = rows
      .map((cells, r) => {
        const cs = cells
          .map((v, c) => {
            if (v === '') return ''
            const ref = `${colName(c)}${r + 1}`
            // Every fifth cell is written inline, as some tools do.
            return (r + c) % 5 === 4
              ? `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`
              : `<c r="${ref}" t="s"><v>${share(v)}</v></c>`
          })
          .join('')
        return `<row r="${r + 1}">${cs}</row>`
      })
      .join('')
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="5" width="30" customWidth="1"/></cols><sheetData>${body}</sheetData></worksheet>`
  }

  const parts = sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from(sheetXml(s.rows), 'utf8'), deflate: i === 0 ? deflate : false }))
  const sst = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">${shared
    .map((s) => `<si><t xml:space="preserve">${esc(s)}</t></si>`)
    .join('')}</sst>`
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets
    .map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
    .join('')}</sheets></workbook>`
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
    .map((_s, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
    .join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`

  // Content types and the root relationship are what Excel needs to open the file without a repair prompt.
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets
    .map((_s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    .join('')}<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`

  return zip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8'), deflate: false },
    { name: '_rels/.rels', data: Buffer.from(rootRels, 'utf8'), deflate: false },
    { name: 'xl/workbook.xml', data: Buffer.from(workbook, 'utf8'), deflate },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(rels, 'utf8'), deflate },
    ...parts,
    { name: 'xl/sharedStrings.xml', data: Buffer.from(sst, 'utf8'), deflate },
    ...extraParts,
  ])
}

/** The same shape as a real "hot search words" workbook: title lines, then a header row, then data. */
export const TERMS_HEADER = ['序号', '核心俄语热搜词', '长尾俄语搜索词', '优先级', '风险级']
export const TERMS_ROWS: string[][] = [
  ['俄罗斯运动户外 热搜词表'],
  ['说明：S 为首批上架'],
  TERMS_HEADER,
  ['1', 'кроссовки', 'кроссовки мужские；кроссовки для бега;беговые кроссовки', 'S', '低'],
  ['2', 'палатка', 'палатка туристическая； палатка 4 местная', 'S', '中'],
  ['3', 'лыжи', 'лыжи беговые', 'S', '高'],
  ['4', 'коньки', 'коньки хоккейные', 'A', '低'],
  ['5', 'КРОССОВКИ', 'кроссовки мужские', 'S', '低'],
  ['6', 'рюкзак', '', 's', ' 中 '],
  ['7', 'гантели', 'гантели наборные；', 'S', '极高'],
  [],
  ['8', 'самокат', 'самокат детский', 'S', '低'],
]

/** A single pixel of each format, just enough bytes for the magic-number sniff and a real decode. */
export const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

export interface FixtureCellImage {
  /** 0-based row/col of the cell the picture belongs to. */
  row: number
  col: number
  /** "dispimg" writes `=DISPIMG("ID_...",1)` into the cell and lists the picture in cellimages.xml.
   *  "float" anchors a drawing picture at the cell instead, with no formula written into the cell. */
  kind: 'dispimg' | 'float'
  /** Image bytes; defaults to a 1x1 PNG. */
  data?: Buffer
  ext?: string
  /** Clockwise rotation in degrees (0/90/180/270), written as the drawing anchor's xfrm rot. */
  rotation?: number
  /** For kind "dispimg": when true, the id is left out of cellimages.xml but still given to the
   *  drawing anchor's own cNvPr name, exercising the anchor-name fallback lookup. */
  missingFromCellimages?: boolean
}

/**
 * Builds a workbook like buildXlsx, but one sheet (by index) can also carry cell pictures: WPS-style
 * DISPIMG cell images (xl/cellimages.xml) and/or floating drawing pictures (xl/drawings/). Mirrors just
 * enough of the real shapes (see xlsx-images.ts) for the extractor's three lookup paths to be exercised.
 */
export function buildXlsxWithImages(sheets: FixtureSheet[], imageSheetIndex: number, images: FixtureCellImage[]): Buffer {
  // xlsx-images.ts reads xfrm rot directly as the clockwise correction angle (in 60,000ths of a degree),
  // so this just scales the requested degrees without inverting direction.
  const rotTo60000ths = (deg: number) => String(((deg % 360) + 360) % 360 * 60_000)

  const media = images.map((img, i) => ({ name: `image${i + 1}.${img.ext ?? 'png'}`, data: img.data ?? TINY_PNG }))

  const dispimgEntries = images.filter((img) => img.kind === 'dispimg')
  const floatEntries = images.filter((img) => img.kind === 'float')

  const idOf = (i: number) => `ID_${i.toString(16).toUpperCase().padStart(32, '0')}`

  // Patch the target sheet's rows: write =DISPIMG(...) formulas into their cells.
  const patchedSheets = sheets.map((s, si) => {
    if (si !== imageSheetIndex) return s
    const rows = s.rows.map((r) => [...r])
    dispimgEntries.forEach((img, i) => {
      while (rows.length <= img.row) rows.push([])
      while (rows[img.row].length <= img.col) rows[img.row].push('')
      rows[img.row][img.col] = `=DISPIMG("${idOf(images.indexOf(img))}",1)`
    })
    return { ...s, rows }
  })

  // cellimages.xml + its rels: one <etc:cellImage> per dispimg entry not marked missingFromCellimages.
  const cellimagesRelsEntries: { id: string; target: string }[] = []
  const cellimagesBody = dispimgEntries
    .map((img) => {
      const i = images.indexOf(img)
      if (img.missingFromCellimages) return ''
      const rid = `rId${i + 1}`
      cellimagesRelsEntries.push({ id: rid, target: `media/${media[i].name}` })
      return `<etc:cellImage><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${i + 1}" name="${idOf(i)}"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="${rid}"/></xdr:blipFill></xdr:pic></etc:cellImage>`
    })
    .join('')
  const cellimagesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><etc:cellImages xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:etc="http://www.wps.cn/officeDocument/2017/etCustomData">${cellimagesBody}</etc:cellImages>`
  const cellimagesRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${cellimagesRelsEntries
    .map((r) => `<Relationship Id="${r.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${r.target}"/>`)
    .join('')}</Relationships>`

  // drawingN.xml + its rels: one anchor per float entry, plus one per dispimg entry missing from
  // cellimages.xml (so its cNvPr name can be found by the fallback path).
  const anchorEntries = [...floatEntries, ...dispimgEntries.filter((e) => e.missingFromCellimages)]
  const drawingRelsEntries: { id: string; target: string }[] = []
  const anchorsXml = anchorEntries
    .map((img, ai) => {
      const i = images.indexOf(img)
      const rid = `rId${ai + 1}`
      drawingRelsEntries.push({ id: rid, target: `../media/${media[i].name}` })
      const name = img.kind === 'dispimg' ? idOf(i) : `图片 ${ai + 1}`
      const rot = img.rotation ? ` rot="${rotTo60000ths(img.rotation)}"` : ''
      return (
        `<xdr:twoCellAnchor editAs="oneCell"><xdr:from><xdr:col>${img.col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${img.row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
        `<xdr:to><xdr:col>${img.col + 1}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${img.row + 1}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>` +
        `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${ai + 1}" name="${esc(name)}"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="${rid}"/></xdr:blipFill><xdr:spPr><a:xfrm${rot}><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></xdr:spPr></xdr:pic><xdr:clientData/></xdr:twoCellAnchor>`
      )
    })
    .join('')
  const hasDrawing = anchorEntries.length > 0
  const drawingXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${anchorsXml}</xdr:wsDr>`
  const drawingRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${drawingRelsEntries
    .map((r) => `<Relationship Id="${r.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${r.target}"/>`)
    .join('')}</Relationships>`

  const sheetRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>`

  return buildXlsxRaw(patchedSheets, {
    extraParts: [
      ...(dispimgEntries.some((e) => !e.missingFromCellimages)
        ? [
            { name: 'xl/cellimages.xml', data: Buffer.from(cellimagesXml, 'utf8'), deflate: false },
            { name: 'xl/_rels/cellimages.xml.rels', data: Buffer.from(cellimagesRelsXml, 'utf8'), deflate: false },
          ]
        : []),
      ...media.map((m) => ({ name: `xl/media/${m.name}`, data: m.data, deflate: false })),
      ...(hasDrawing
        ? [
            { name: `xl/worksheets/_rels/sheet${imageSheetIndex + 1}.xml.rels`, data: Buffer.from(sheetRelsXml, 'utf8'), deflate: false },
            { name: 'xl/drawings/drawing1.xml', data: Buffer.from(drawingXml, 'utf8'), deflate: false },
            { name: 'xl/drawings/_rels/drawing1.xml.rels', data: Buffer.from(drawingRelsXml, 'utf8'), deflate: false },
          ]
        : []),
    ],
  })
}
