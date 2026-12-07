import { existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Paths, safeFile, SHEET_FILE } from './paths'
import { openWorkbook, type Workbook } from './sheet-formats'
import { errMsg, HttpError } from './util'
import { XlsxError } from './xlsx'

export interface SheetInfo {
  file: string
  size: number
  modifiedAt: string
}

/** The .xlsx files in the sheets folder: what a spreadsheet task reads, and what the console uploads into. */
export class SheetLibrary {
  constructor(private paths: Paths) {}

  pathOf(file: string): string {
    return safeFile(this.paths.sheets, file, SHEET_FILE)
  }

  list(): SheetInfo[] {
    if (!existsSync(this.paths.sheets)) return []
    return readdirSync(this.paths.sheets)
      .filter((f) => SHEET_FILE.test(f))
      .sort()
      .map((file) => {
        const st = statSync(join(this.paths.sheets, file))
        return { file, size: st.size, modifiedAt: new Date(st.mtimeMs).toISOString() }
      })
  }

  read(file: string): Buffer {
    const p = this.pathOf(file)
    if (!existsSync(p)) throw new HttpError(404, `找不到表格文件：${file}（把 .xlsx 放进 sheets 文件夹，或在控制台上传）`)
    return readFileSync(p)
  }

  /** Opens a stored spreadsheet. A damaged or unsupported file is reported as a 422 with the reason. */
  workbook(file: string): Workbook {
    try {
      return openWorkbook(file, this.read(file))
    } catch (e) {
      if (e instanceof XlsxError) throw new HttpError(422, `${file}：${e.message}`)
      throw e
    }
  }

  /** The cells of one worksheet. A missing worksheet is a 422 that lists the ones there are. */
  rows(file: string, sheet: string): string[][] {
    try {
      return this.workbook(file).rows(sheet)
    } catch (e) {
      if (e instanceof XlsxError) throw new HttpError(422, `${file}：${e.message}`)
      throw e
    }
  }

  /** Checks the bytes really are a readable workbook before keeping them. Replaces a file of the same name. */
  save(file: string, data: Buffer): void {
    const p = this.pathOf(file)
    try {
      openWorkbook(file, data)
    } catch (e) {
      throw new HttpError(422, e instanceof XlsxError ? e.message : `无法读取这个文件：${errMsg(e)}`)
    }
    const tmp = `${p}.tmp`
    try {
      writeFileSync(tmp, data)
      renameSync(tmp, p)
    } catch (e) {
      throw new HttpError(500, `保存表格失败，请检查磁盘空间和 sheets 目录权限：${errMsg(e)}`)
    }
  }

  remove(file: string): void {
    const p = this.pathOf(file)
    if (!existsSync(p)) throw new HttpError(404, `找不到表格文件：${file}`)
    unlinkSync(p)
  }
}
