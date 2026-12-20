import { KeyRound, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api, fmtTime, type LoginStatus, type Profile } from '../api'
import type { Shared } from '../App'
import { errorText } from '../ui'
import { LoginDialog } from './LoginDialog'
import { goToLogin } from './loginStatus'

export function LoginsPage({ go, toast }: Shared) {
  const [sites, setSites] = useState<LoginStatus[]>([])
  const [profiles, setProfiles] = useState<Profile[]>([])
  const [dialog, setDialog] = useState<string | null>(null)
  const [busy, setBusy] = useState('')
  const [aliStatus, setAliStatus] = useState<{ authenticated: boolean; reason: string | null } | null>(null)
  const [aliVerifiedAt, setAliVerifiedAt] = useState<string | null>(null)
  const load = useCallback(() => {
    api.logins().then((r) => { setSites(r.sites); setAliVerifiedAt(r.ali1688VerifiedAt) }).catch((e) => toast(errorText(e), true))
    api.profiles().then(setProfiles).catch(() => undefined)
  }, [toast])
  useEffect(load, [load])
  useEffect(() => { setAliStatus(null) }, [aliVerifiedAt])
  useEffect(() => {
    const timer = window.setInterval(load, 5000)
    const refresh = () => { if (document.visibilityState === 'visible') load() }
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => { window.clearInterval(timer); window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh) }
  }, [load])
  const open = async (site: LoginStatus) => {
    if (!site.url) { setDialog(site.profile); return }
    setBusy(site.profile)
    try { await goToLogin(site.profile, site.url) } catch (e) { toast(errorText(e), true) } finally { setBusy('') }
  }
  const check = async () => {
    setBusy('check')
    try { const r = await api.erpShops(); toast(`登录有效，读取到 ${r.length} 个店铺`) }
    catch (e) { toast(errorText(e), true) } finally { setBusy(''); load() }
  }
  const open1688 = async () => {
    setBusy('1688')
    try { const s = await api.open1688Login(); go('live', s.id) }
    catch (e) { toast(errorText(e), true) } finally { setBusy('') }
  }
  const check1688 = async () => {
    setBusy('check1688')
    try { setAliStatus(await api.check1688Login()) }
    catch (e) { toast(errorText(e), true) } finally { setBusy('') }
  }
  const openLotmi = async () => {
    setBusy('lotmi')
    try { const s = await api.openLotmiSellerLogin(); go('live', s.id) }
    catch (e) { toast(errorText(e), true) } finally { setBusy('') }
  }
  return <>
    <div className="bar"><h1>登录状态</h1><span className="grow" /><button className="btn" onClick={() => setDialog('')}><KeyRound size={15} /> 登录其他站点</button><button className="btn icon" title="刷新" aria-label="刷新" onClick={load}><RefreshCw size={15} /></button></div>
    <div className="content" style={{ display: 'block', padding: 16, overflow: 'auto' }}>
      <div className="bar" style={{ flexWrap: 'wrap', gap: 12 }}><strong>1688</strong><span className="muted">使用识图节点的浏览器配置</span><span className={'tag ' + (aliStatus?.authenticated || (!aliStatus && aliVerifiedAt) ? 'ok' : 'warn')}>{aliStatus ? (aliStatus.authenticated ? '已验证' : '待检查') : aliVerifiedAt ? '已保存（待重新检测）' : '待检测'}</span>{aliVerifiedAt && <span className="muted">保存于 {fmtTime(aliVerifiedAt)}</span>}{aliStatus?.reason && <span className="muted">{aliStatus.reason}</span>}<span className="grow" /><button className="btn" disabled={!!busy} onClick={() => void check1688()}>{busy === 'check1688' ? '检测中…' : '检测'}</button><button className="btn" disabled={!!busy} onClick={() => void open1688()}><KeyRound size={15} /> 登录 1688</button></div>
      {sites.map((s) => <div className="bar" key={s.profile} style={{ flexWrap: 'wrap', gap: 12 }}>
        <strong>{s.label}</strong><span className="muted">{s.profile}</span>
        <span className={`tag ${!s.saved || s.tokenOk === false ? 'warn' : 'ok'}`}>{s.persistent ? (s.verifiedAt ? '已保存（待重新检测）' : '待保存或验证') : !s.saved ? '未保存' : s.tokenOk === false ? '缺少登录信息' : '已保存（待检测）'}</span>
        {s.savedAt && <span className="muted">{s.persistent ? '刷新于' : '保存于'} {fmtTime(s.savedAt)}</span>}<span className="grow" />
        {s.profile === 'maozierp' && <button className="btn" disabled={!!busy} onClick={() => void check()}>检测</button>}
        {s.profile === 'ozon-seller-16' ? <button className="btn" disabled={!!busy} onClick={() => void openLotmi()}><KeyRound size={15} /> 登录 Lotmi</button> : <button className="btn" disabled={!!busy} onClick={() => void open(s)}><KeyRound size={15} /> {s.saved ? '重新登录' : '登录'}</button>}
      </div>)}
    </div>
    {dialog !== null && <LoginDialog profiles={profiles} initialProfile={dialog} onCancel={() => setDialog(null)} onOpened={(id) => { setDialog(null); go('live', id) }} toast={toast} />}
  </>
}
