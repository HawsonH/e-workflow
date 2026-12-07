import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RunFiles } from '../apps/server/src/output'
import { readReview, reviewBrief, submitReview, type ReviewCandidate, type ReviewState } from '../apps/server/src/ozon-runner'

let root: string
let n = 0

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'webspider-review-'))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const cand = (key: string, decision: ReviewCandidate['decision'] = 'pending'): ReviewCandidate => ({
  key,
  term: 'term',
  sku: key,
  title: null,
  url: null,
  sales: 10,
  turnover: null,
  isNew: false,
  listedAt: null,
  reasons: [],
  decision,
})

/** A run folder, with a review.json when `state` is given. */
function run(state?: Partial<ReviewState>): RunFiles {
  const files = new RunFiles(join(root, `r${++n}`))
  files.init()
  if (state) {
    const full: ReviewState = { status: 'awaiting', candidates: [], updatedAt: new Date().toISOString(), ...state }
    writeFileSync(join(files.dir, 'review.json'), JSON.stringify(full))
  }
  return files
}

describe('reviewBrief', () => {
  it('is null when the run has no review file', () => {
    expect(reviewBrief(run())).toBeNull()
  })

  it('is null while candidates are still being collected', () => {
    expect(reviewBrief(run({ status: 'collecting', candidates: [cand('a')] }))).toBeNull()
  })

  it('counts what is still undecided and carries the deadline', () => {
    const deadline = '2026-11-28T10:00:00.000Z'
    const files = run({ candidates: [cand('a'), cand('b', 'approved'), cand('c'), cand('d', 'skipped')], deadline })
    expect(reviewBrief(files)).toEqual({ pending: 2, total: 4, deadline })
  })

  it('has no deadline when none was written', () => {
    expect(reviewBrief(run({ candidates: [cand('a')] }))?.deadline).toBeNull()
  })

  it('is null once every candidate has a decision, and once the review is done', () => {
    expect(reviewBrief(run({ candidates: [cand('a', 'approved'), cand('b', 'skipped')] }))).toBeNull()
    expect(reviewBrief(run({ status: 'done', candidates: [cand('a')] }))).toBeNull()
  })
})

describe('submitReview', () => {
  it('applies a batch of decisions at once and leaves the other candidates alone', () => {
    const files = run({ candidates: [cand('a'), cand('b'), cand('c'), cand('d')] })
    const state = submitReview(files, { a: 'approved', b: 'skipped', c: 'approved' })
    expect(state?.candidates.map((c) => [c.key, c.decision])).toEqual([
      ['a', 'approved'],
      ['b', 'skipped'],
      ['c', 'approved'],
      ['d', 'pending'],
    ])
    // It is saved, not just returned.
    expect(readReview(files)?.candidates.map((c) => c.decision)).toEqual(['approved', 'skipped', 'approved', 'pending'])
    expect(reviewBrief(files)?.pending).toBe(1)
  })

  it('ignores keys that are not candidates', () => {
    const files = run({ candidates: [cand('a')] })
    const state = submitReview(files, { zzz: 'approved' })
    expect(state?.candidates.map((c) => c.decision)).toEqual(['pending'])
  })

  it('lets a person change their mind while the review is still open', () => {
    const files = run({ candidates: [cand('a')] })
    submitReview(files, { a: 'approved' })
    expect(submitReview(files, { a: 'skipped' })?.candidates[0].decision).toBe('skipped')
  })

  it('does not change a review that is no longer awaiting', () => {
    const files = run({ status: 'done', candidates: [cand('a')] })
    expect(submitReview(files, { a: 'approved' })?.candidates[0].decision).toBe('pending')
    expect(submitReview(run(), { a: 'approved' })).toBeNull()
  })
})
