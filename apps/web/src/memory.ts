/** What the console remembers between visits, kept in this browser. Remembering is a convenience: failures are ignored. */

export const LAST_WORKFLOW_KEY = 'webspider.lastWorkflow'
export const LAST_LIVE_KEY = 'webspider.lastLive'
/** "1" or "0": whether the login dialog opens a real browser window next to the live view. */
export const LOGIN_HEADED_KEY = 'webspider.loginHeaded'
/** "1" or "0": whether the workflow list (left) and node (right) side panels are open. Both default to open. */
export const WF_LEFT_OPEN_KEY = 'webspider.wfLeftOpen'
export const WF_RIGHT_OPEN_KEY = 'webspider.wfRightOpen'

export function recall(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function remember(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    // Private mode or a full quota.
  }
}
