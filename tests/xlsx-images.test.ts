import { describe, expect, it } from 'vitest'
import { extOf, XlsxImageIndex } from '../apps/server/src/xlsx-images'
import { readWorkbook } from '../apps/server/src/xlsx'
import { buildXlsxWithImages, TINY_PNG, type FixtureCellImage } from './xlsx-fixture'

const RED_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMDAwMDAwMDAwMEBAMEBQgFBQUFCAoHBwgKCgsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwv/2wBDAQQEBAQEBAUFBQUHBwcHCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQn/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/AN+9iT//2Q==',
  'base64',
)

function fixture(images: FixtureCellImage[]) {
  const buf = buildXlsxWithImages([{ name: 'S1', rows: [['名称', '价格', '图片'], ['A', '10', ''], ['B', '20', ''], ['C', '30', ''], ['D', '40', '']] }], 0, images)
  const wb = readWorkbook(buf)
  return { buf, wb }
}

describe('XlsxImageIndex', () => {
  it('finds a DISPIMG picture via cellimages.xml', () => {
    const img: FixtureCellImage = { row: 1, col: 2, kind: 'dispimg', data: TINY_PNG, ext: 'png' }
    const { buf, wb } = fixture([img])
    const index = new XlsxImageIndex(buf, wb)
    const rows = wb.rows('S1')
    const cellText = rows[1][2]
    const id = XlsxImageIndex.dispimgId(cellText)
    expect(id).toMatch(/^ID_/)
    const hit = index.byId(id!)
    expect(hit).not.toBeNull()
    expect(hit!.rotation).toBe(0)
    expect(extOf(hit!.part)).toBe('png')
    expect(index.bytesOf(hit!.part)).toEqual(TINY_PNG)
  })

  it('falls back to the drawing anchor name when the id is missing from cellimages.xml', () => {
    const img: FixtureCellImage = { row: 2, col: 2, kind: 'dispimg', data: RED_JPEG, ext: 'jpg', missingFromCellimages: true }
    const { buf, wb } = fixture([img])
    const index = new XlsxImageIndex(buf, wb)
    const rows = wb.rows('S1')
    const id = XlsxImageIndex.dispimgId(rows[2][2])
    expect(id).toMatch(/^ID_/)
    const hit = index.byId(id!)
    expect(hit).not.toBeNull()
    expect(extOf(hit!.part)).toBe('jpg')
    expect(index.bytesOf(hit!.part)).toEqual(RED_JPEG)
  })

  it('finds a plain floating picture anchored at a row, including its rotation', () => {
    const img: FixtureCellImage = { row: 3, col: 2, kind: 'float', data: TINY_PNG, ext: 'png', rotation: 90 }
    const { buf, wb } = fixture([img])
    const index = new XlsxImageIndex(buf, wb)
    const hit = index.atRow('S1', 3, 2)
    expect(hit).not.toBeNull()
    expect(hit!.rotation).toBe(90)
    expect(index.bytesOf(hit!.part)).toEqual(TINY_PNG)
  })

  it('returns null when a row has no picture', () => {
    const { buf, wb } = fixture([{ row: 1, col: 2, kind: 'float', data: TINY_PNG }])
    const index = new XlsxImageIndex(buf, wb)
    expect(index.atRow('S1', 4, 2)).toBeNull()
    expect(index.byId('ID_doesnotexist')).toBeNull()
  })

  it('resolves all three kinds together in one workbook without cross-contamination', () => {
    const cellimg: FixtureCellImage = { row: 1, col: 2, kind: 'dispimg', data: TINY_PNG, ext: 'png' }
    const fallbackImg: FixtureCellImage = { row: 2, col: 2, kind: 'dispimg', data: RED_JPEG, ext: 'jpg', missingFromCellimages: true }
    const floatImg: FixtureCellImage = { row: 3, col: 2, kind: 'float', data: TINY_PNG, ext: 'png', rotation: 180 }
    const { buf, wb } = fixture([cellimg, fallbackImg, floatImg])
    const index = new XlsxImageIndex(buf, wb)
    const rows = wb.rows('S1')

    const id1 = XlsxImageIndex.dispimgId(rows[1][2])!
    expect(index.byId(id1)?.rotation).toBe(0)

    const id2 = XlsxImageIndex.dispimgId(rows[2][2])!
    expect(index.byId(id2)).not.toBeNull()
    expect(index.bytesOf(index.byId(id2)!.part)).toEqual(RED_JPEG)

    const floatHit = index.atRow('S1', 3, 2)
    expect(floatHit?.rotation).toBe(180)
    expect(index.bytesOf(floatHit!.part)).toEqual(TINY_PNG)
  })
})
