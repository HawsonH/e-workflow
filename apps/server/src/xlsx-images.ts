import { attrsOf, columnOf, partBytes, readZipDirectory, type Workbook, XlsxError } from './xlsx'

/** The minimal piece of `sheet-formats.ts`'s `Workbook` this module needs: whether a buffer is really an
 *  xlsx/xlsm zip. Importing the full type here would create a cycle (sheet-formats imports xlsx.ts). */
interface MaybeXlsxBuffer {
  kind?: 'xlsx' | 'xls' | 'csv'
}

/**
 * Finds a cell's picture in an .xlsx: a WPS-style embedded cell image (`=DISPIMG("ID_...")`) or a floating
 * drawing anchored at the cell's row/column. Both ultimately point at a file under xl/media/.
 *
 * WPS cell images: xl/cellimages.xml lists one <etc:cellImage> per picture, named "ID_<hex>" and pointing at
 * an r:embed id; xl/_rels/cellimages.xml.rels resolves that id to a xl/media/* target. A formula cell holds
 * =DISPIMG("ID_...",1) as its cached text.
 *
 * Floating drawings: a sheet's own rels (xl/worksheets/_rels/sheetN.xml.rels) points at its drawing part
 * (xl/drawings/drawingN.xml); each <xdr:twoCellAnchor>/<xdr:oneCellAnchor> there anchors one picture at a
 * zero-based column/row, resolved through the drawing's own rels (xl/drawings/_rels/drawingN.xml.rels) to a
 * media file. A drawing anchor's own <xdr:cNvPr name="..."> can also carry a WPS "ID_..." name, used as a
 * fallback when an id from DISPIMG is missing from cellimages.xml (seen in one of the two sample workbooks).
 */

export interface CellImage {
  /** Zip part, e.g. "xl/media/image12.png". */
  part: string
  /** 0, 90, 180 or 270: the clockwise rotation the drawing's xfrm records for this picture. */
  rotation: number
}

interface DrawingAnchor {
  col: number
  row: number
  name: string | null
  rId: string | null
  rotation: number
}

function normalizeRotation(rot: string | undefined): number {
  // OOXML rot is in 60,000ths of a degree, counterclockwise; the picture itself needs a clockwise
  // correction of the same size to display upright, so this returns the angle to rotate it by.
  const n = rot ? Math.round(Number(rot) / 60_000) : 0
  const normalized = ((n % 360) + 360) % 360
  if (normalized >= 315 || normalized < 45) return 0
  if (normalized < 135) return 90
  if (normalized < 225) return 180
  return 270
}

function relTargets(xml: string | null): Map<string, string> {
  const out = new Map<string, string>()
  if (!xml) return out
  for (const m of xml.matchAll(/<Relationship\b([^>]*)>/g)) {
    const a = attrsOf(m[1])
    if (a.Id && a.Target) out.set(a.Id, a.Target)
  }
  return out
}

/** Resolves a relationship Target against the part that declared it, e.g. "../media/image1.png" from xl/drawings/_rels/. */
function resolveTarget(fromPart: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1)
  const base = fromPart.split('/').slice(0, -1)
  for (const seg of target.split('/')) {
    if (seg === '..') base.pop()
    else if (seg !== '.') base.push(seg)
  }
  return base.join('/')
}

function parseAnchors(drawingXml: string): DrawingAnchor[] {
  const out: DrawingAnchor[] = []
  for (const m of drawingXml.matchAll(/<xdr:(?:twoCellAnchor|oneCellAnchor)\b[^>]*>([\s\S]*?)<\/xdr:(?:twoCellAnchor|oneCellAnchor)>/g)) {
    const body = m[1]
    const from = /<xdr:from>([\s\S]*?)<\/xdr:from>/.exec(body)?.[1] ?? ''
    const col = /<xdr:col>(\d+)<\/xdr:col>/.exec(from)
    const row = /<xdr:row>(\d+)<\/xdr:row>/.exec(from)
    if (!col || !row) continue
    const name = /<xdr:cNvPr\b[^>]*\bname="([^"]*)"/.exec(body)?.[1] ?? null
    const rId = /<a:blip\b[^>]*r:embed="([^"]+)"/.exec(body)?.[1] ?? null
    const rot = /<a:xfrm\b[^>]*\brot="(-?\d+)"/.exec(body)?.[1]
    out.push({ col: Number(col[1]), row: Number(row[1]), name, rId, rotation: normalizeRotation(rot) })
  }
  return out
}

/** One lookup table built once per workbook buffer and reused for every row/column probed. */
export class XlsxImageIndex {
  /** WPS cellimages id ("ID_...") -> media part. */
  private byDispimgId = new Map<string, string>()
  /** Drawing anchor's own cNvPr name ("ID_...") -> media part, a fallback when cellimages.xml lacks the id. */
  private byAnchorName = new Map<string, string>()
  /** Per sheet name: anchors of its floating drawing, if it has one. */
  private anchorsBySheet = new Map<string, DrawingAnchor[]>()
  /** Per sheet name: drawing part's own rels (rId -> media part), to resolve an anchor's r:embed. */
  private drawingRelsBySheet = new Map<string, Map<string, string>>()

  constructor(
    private buf: Buffer,
    wb: Workbook & MaybeXlsxBuffer,
  ) {
    // Only a real xlsx/xlsm zip has media/drawings to index; .xls and .csv workbooks simply have none,
    // so every lookup below returns null and the row/image pipeline falls back to the link/path reader.
    if (wb.kind !== undefined && wb.kind !== 'xlsx') return
    const parts = readZipDirectory(buf)
    const text = (name: string) => partBytes(buf, parts, name)?.toString('utf8') ?? null

    const cellimages = text('xl/cellimages.xml')
    if (cellimages) {
      const cellimagesRels = relTargets(text('xl/_rels/cellimages.xml.rels'))
      for (const m of cellimages.matchAll(/<etc:cellImage>([\s\S]*?)<\/etc:cellImage>/g)) {
        const body = m[1]
        const id = /<xdr:cNvPr\b[^>]*\bname="(ID_[0-9A-Fa-f]+)"/.exec(body)?.[1]
        const rId = /<a:blip\b[^>]*r:embed="([^"]+)"/.exec(body)?.[1]
        const target = rId ? cellimagesRels.get(rId) : undefined
        if (id && target) this.byDispimgId.set(id, resolveTarget('xl/cellimages.xml', target))
      }
    }

    for (const sheetName of wb.sheets) {
      const sheetPart = wb.partOf(sheetName)
      const relsPart = sheetPart.replace(/^(.*\/)([^/]+)$/, '$1_rels/$2.rels')
      const sheetRels = relTargets(text(relsPart))
      const drawingRel = [...sheetRels.values()].find((t) => /drawings\/drawing\d+\.xml$/i.test(t))
      if (!drawingRel) continue
      const drawingPart = resolveTarget(sheetPart, drawingRel)
      const drawingXml = text(drawingPart)
      if (!drawingXml) continue
      const anchors = parseAnchors(drawingXml)
      this.anchorsBySheet.set(sheetName, anchors)

      const drawingRelsPart = drawingPart.replace(/^(.*\/)([^/]+)$/, '$1_rels/$2.rels')
      const drawingRels = relTargets(text(drawingRelsPart))
      const resolved = new Map<string, string>()
      for (const [rId, target] of drawingRels) resolved.set(rId, resolveTarget(drawingPart, target))
      this.drawingRelsBySheet.set(sheetName, resolved)

      for (const a of anchors) {
        if (a.name?.startsWith('ID_') && a.rId) {
          const target = resolved.get(a.rId)
          if (target) this.byAnchorName.set(a.name, target)
        }
      }
    }
  }

  /** The `ID_...` a `=DISPIMG("ID_...",1)` formula cell holds, or null when the cell text is not one. */
  static dispimgId(cellText: string): string | null {
    return /DISPIMG\(\s*&quot;(ID_[0-9A-Fa-f]+)&quot;|DISPIMG\(\s*"(ID_[0-9A-Fa-f]+)"/.exec(cellText)?.slice(1).find(Boolean) ?? null
  }

  /** The picture for a DISPIMG id, trying cellimages.xml first and the matching drawing anchor's own name second. */
  byId(id: string): CellImage | null {
    const part = this.byDispimgId.get(id) ?? this.byAnchorName.get(id)
    if (!part) return null
    // A DISPIMG picture itself is never rotated by the anchor transform in either sample workbook; its
    // rotation, if any, would come from the image bytes' own EXIF, which this reader does not inspect.
    return { part, rotation: 0 }
  }

  /** The floating picture, if any, anchored at this zero-based row on this sheet, in this or an adjoining column. */
  atRow(sheetName: string, row: number, col: number, strictColumn = false): CellImage | null {
    const anchors = this.anchorsBySheet.get(sheetName)
    const rels = this.drawingRelsBySheet.get(sheetName)
    if (!anchors || !rels) return null
    const hit = anchors.find((a) => a.row === row && a.col === col) ?? (strictColumn ? undefined : anchors.find((a) => a.row === row))
    if (!hit?.rId) return null
    const part = rels.get(hit.rId)
    return part ? { part, rotation: hit.rotation } : null
  }

  lastRow(sheetName: string, col: number): number {
    return Math.max(-1, ...(this.anchorsBySheet.get(sheetName) ?? []).filter((a) => a.col === col).map((a) => a.row))
  }

  /** Raw bytes of a media part, read and decompressed lazily (only when a matched row is actually exported). */
  bytesOf(part: string): Buffer {
    const parts = readZipDirectory(this.buf)
    const bytes = partBytes(this.buf, parts, part)
    if (!bytes) throw new XlsxError(`图片文件缺失: ${part}`)
    return bytes
  }
}

/** File extension (without the dot) for a media part's own name, lowercased; "jpeg" is normalized to "jpg". */
export function extOf(part: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(part)
  const ext = (m?.[1] ?? 'png').toLowerCase()
  return ext === 'jpeg' ? 'jpg' : ext
}

/** `columnOf` re-exported so callers that already import from xlsx-images don't also need xlsx for it. */
export { columnOf }
