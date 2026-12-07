import { describe, expect, it } from 'vitest'
import type { InputSpecs } from '../apps/web/src/api'
import { missingStartInputs } from '../apps/web/src/pages/WorkflowInputs'

describe('missingStartInputs', () => {
  it('is empty when every input has a default, so a run can launch without a dialog', () => {
    const specs: InputSpecs = { book: { pick: 'workbook', default: 'x.xlsx' }, limit: { default: '10' } }
    expect(missingStartInputs(specs)).toEqual([])
  })

  it('flags a required input with no default', () => {
    const specs: InputSpecs = { rows: {} }
    expect(missingStartInputs(specs).map((i) => i.name)).toEqual(['rows'])
  })

  it('does not flag a boolean or a "rows" pick with no default, neither blocks a run', () => {
    const specs: InputSpecs = { flag: { type: 'boolean' }, rows: { pick: 'rows', of: 'tab' } }
    expect(missingStartInputs(specs)).toEqual([])
  })

  it('flags a "rows" pick whose saved default is an empty selection', () => {
    const specs: InputSpecs = { rows: { pick: 'rows', of: 'tab', default: '[]' } }
    expect(missingStartInputs(specs).map((i) => i.name)).toEqual(['rows'])
  })
})
