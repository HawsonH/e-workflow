import { createHash } from 'node:crypto'
import type { Page } from 'playwright'
import type { FieldSpec } from './schema'

export type Row = Record<string, string | string[] | null>

/**
 * Read fields out of the page. `list` is a CSS selector for repeated item roots;
 * with `null` the whole document is the single root (detail pages).
 * Regex and defaults are applied afterwards in Node so the in-page code stays tiny.
 */
export async function extractRows(
  page: Page,
  list: string | null,
  fields: Record<string, FieldSpec>,
): Promise<Row[]> {
  const raw = await page.evaluate(
    ({ list, specs }) => {
      const roots: ParentNode[] = list ? Array.from(document.querySelectorAll(list)) : [document]
      return roots.map((root) => {
        const row: Record<string, string | string[] | null> = {}
        for (const name of Object.keys(specs)) {
          const s = specs[name]
          const els: Element[] = s.selector
            ? Array.from(root.querySelectorAll(s.selector))
            : [root instanceof Document ? root.documentElement : (root as Element)]
          const vals = els.map((el) => {
            const a = s.attr || 'text'
            let v: string | null
            if (a === 'text') v = (el as HTMLElement).innerText || el.textContent
            else if (a === 'html') v = el.innerHTML
            else if (a === 'value') v = (el as HTMLInputElement).value
            else v = el.getAttribute(a)
            if (v != null) v = v.trim()
            if (v && s.absolute) {
              try {
                v = new URL(v, document.baseURI).href
              } catch {
                /* keep the raw value */
              }
            }
            return v
          })
          row[name] = s.multiple
            ? (vals.filter((v) => v != null && v !== '') as string[])
            : vals.length > 0
              ? vals[0]
              : null
        }
        return row
      })
    },
    { list, specs: fields },
  )
  return raw.map((r) => postProcess(r, fields))
}

function postValue(v: string | null, s: FieldSpec): string | null {
  if (v != null && s.regex) {
    const m = new RegExp(s.regex).exec(v)
    v = m ? (m[1] ?? m[0]) : null
  }
  if (v == null) return s.default ?? null
  if (v === '' && s.default !== undefined) return s.default
  return v
}

export function postProcess(raw: Row, fields: Record<string, FieldSpec>): Row {
  const out: Row = {}
  for (const [name, spec] of Object.entries(fields)) {
    const v = raw[name] ?? null
    if (Array.isArray(v)) {
      out[name] = v.map((x) => postValue(x, spec)).filter((x): x is string => x != null && x !== '')
    } else {
      out[name] = postValue(v, spec)
    }
  }
  return out
}

/** Identity of a list row: the chosen key field, else a hash of the whole row. */
export function keyOf(row: Row, keyField: string): string {
  const v = row[keyField]
  if (v != null && v !== '') return Array.isArray(v) ? v.join('|') : v
  return createHash('sha1').update(JSON.stringify(row)).digest('hex').slice(0, 16)
}
