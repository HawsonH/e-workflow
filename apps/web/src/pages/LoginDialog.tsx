import { useState } from 'react'
import { api, type Profile } from '../api'
import type { Shared } from '../App'
import { LOGIN_HEADED_KEY, recall, remember } from '../memory'
import { Dialog, errorText } from '../ui'

const NAME_OK = /^[\w\u4e00-\u9fa5][\w.\u4e00-\u9fa5-]{0,79}$/

/** Opens a page to log in to, optionally preloaded with a saved profile; used from both the "任务" page
 *  and the "登录状态" page, which only differ in what they do once the session opens. */
export function LoginDialog({
  profiles,
  initialUrl,
  initialProfile,
  onCancel,
  onOpened,
  toast,
}: {
  profiles: Profile[]
  initialUrl?: string
  initialProfile?: string
  onCancel: () => void
  onOpened: (sessionId: string) => void
  toast: Shared['toast']
}) {
  const [url, setUrl] = useState(initialUrl || 'https://')
  const [profile, setProfile] = useState(initialProfile ?? '')
  // Logging in often needs a captcha or a password manager, so a real window is the default. Remembered between visits.
  const [headed, setHeaded] = useState(() => recall(LOGIN_HEADED_KEY) !== '0')
  const [busy, setBusy] = useState(false)
  const okUrl = /^https?:\/\/[^\s/]+/i.test(url)
  const okProfile = profile === '' || NAME_OK.test(profile)
  const submit = async () => {
    setBusy(true)
    try {
      remember(LOGIN_HEADED_KEY, headed ? '1' : '0')
      // The same page is also streamed into the Live page, whichever way it is opened.
      const s = await api.openSession({ url, profile: profile || undefined, headless: !headed })
      onOpened(s.id)
    } catch (e) {
      toast(errorText(e), true)
      setBusy(false)
    }
  }
  return (
    <Dialog
      title="登录站点"
      onClose={onCancel}
      actions={
        <>
          <button className="btn" onClick={onCancel}>
            取消
          </button>
          <button className="btn primary" disabled={!okUrl || !okProfile || busy} onClick={() => void submit()}>
            打开页面
          </button>
        </>
      }
    >
      <label>
        登录页地址
        <input className="field" autoFocus value={url} onChange={(e) => setUrl(e.target.value)} />
      </label>
      <label>
        登录态名称（任务里用 profile 引用；留空则不预载）
        <input className="field" list="profiles" value={profile} onChange={(e) => setProfile(e.target.value)} />
        <datalist id="profiles">
          {profiles.map((p) => (
            <option key={p.name} value={p.name} />
          ))}
        </datalist>
      </label>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <input type="checkbox" checked={headed} onChange={(e) => setHeaded(e.target.checked)} />
        同时打开浏览器窗口
      </label>
      <span className="muted">
        {headed
          ? '会在这台电脑上弹出一个浏览器窗口，实时画面里也能看到同一个页面。在任一处完成登录后，点击实时画面里的“保存登录态”。'
          : '页面只在“实时画面”里打开，在画面中完成登录后点击“保存登录态”。'}
      </span>
    </Dialog>
  )
}
