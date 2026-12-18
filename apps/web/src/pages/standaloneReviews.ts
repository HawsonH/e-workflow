import { api, type ReviewState, type Run } from '../api'

export interface StandaloneReview { run: Run; state: ReviewState }

/** Include manually started and scheduled tasks, without duplicating workflow nodes. */
export async function loadStandaloneReviews(): Promise<StandaloneReview[]> {
  const runs = (await api.runs(200)).filter((run) => run.status === 'running' && run.trigger !== 'workflow')
  const states = await Promise.all(runs.map((run) => api.review(run.id).catch(() => null)))
  return runs.flatMap((run, i) => {
    const state = states[i]
    return state?.status === 'awaiting' && state.candidates.some((candidate) => candidate.decision === 'pending')
      ? [{ run, state }] : []
  })
}
