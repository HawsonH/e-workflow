import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dbeTokenFromState, hasDbeLoginKey } from './dbe-plugin'
import { erpTokenFromState } from './ozon-runner'
import { SAFE_NAME, type Paths } from './paths'
import type { Task } from './schema'
import { readSellerShops } from './ozon-seller-store'

/**
 * The logins the workflow engine and the console care about: a Playwright storage state file under
 * profiles/, read by one of two plugins depending on which ERP the task talks to. This file has no
 * knowledge of task kinds beyond what `loginNeedsOf` needs to read off a loaded Task.
 */

export type LoginKind = 'maozi' | 'dbe' | 'seller'

export interface LoginSite {
  /** The profile name under profiles/<profile>.json. */
  profile: string
  kind: LoginKind
  label: string
  url: string
}

export interface LoginNeed {
  profile: string
  label: string
  url: string
  since: string
}

/** Sites the console always offers, even before anything has been saved for them. */
const KNOWN_SITES: LoginSite[] = [
  { profile: 'maozierp', kind: 'maozi', label: '毛子ERP', url: 'https://ozon.maozierp.com/' },
  { profile: 'dbe', kind: 'dbe', label: '大白鹅ERP', url: 'https://erp.dbekuajing.com' },
  { profile: 'ozon-seller-16', kind: 'seller', label: 'Lotmi 卖家后台', url: 'https://seller.lotmi-market.com/app/postings/fbs' },
]

export function persistentLoginVerifiedAt(paths: Paths, profile: string): string | null {
  try { const data = JSON.parse(readFileSync(join(paths.data, 'persistent-login-status.json'), 'utf8')) as Record<string, string>; return typeof data[profile] === 'string' ? data[profile] : null } catch { return null }
}
export function markPersistentLoginVerified(paths: Paths, profile: string): void {
  const file = join(paths.data, 'persistent-login-status.json')
  let data: Record<string, string> = {}
  try { data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string> } catch { /* first verification */ }
  data[profile] = new Date().toISOString()
  writeFileSync(file, JSON.stringify(data))
}

export interface LoginStatus {
  profile: string
  label: string
  url: string
  /** Whether profiles/<profile>.json exists at all. */
  saved: boolean
  savedAt: string | null
  /** Whether a usable login token could be read from the saved state. null when not applicable or not saved. */
  tokenOk: boolean | null
  /** Lotmi uses an ext-profiles browser directory, whose login is verified by a successful shop refresh. */
  persistent?: boolean
  verifiedAt?: string | null
}

function tokenOkFor(kind: LoginKind, stateFile: string): boolean | null {
  if (!existsSync(stateFile)) return null
  if (kind === 'maozi') return erpTokenFromState(stateFile) !== null
  if (kind === 'seller') return null
  // The dbe token may be encrypted and unreadable here; a present key still means "logged in" to the plugin.
  return dbeTokenFromState(stateFile) !== null || hasDbeLoginKey(stateFile)
}

/** Every known site plus any other saved profile that looks like a login (not matched to a known site). */
export function listLogins(paths: Paths): LoginStatus[] {
  const saved = new Map<string, string>()
  if (existsSync(paths.profiles)) {
    for (const f of readdirSync(paths.profiles)) {
      if (f.endsWith('.json')) saved.set(f.slice(0, -5), statSync(join(paths.profiles, f)).mtime.toISOString())
    }
  }
  const sellerCache = readSellerShops(paths)
  const out: LoginStatus[] = KNOWN_SITES.map((site) => {
    const savedAt = saved.get(site.profile) ?? null
    saved.delete(site.profile)
    if (site.kind === 'seller') {
      const profileDir = join(paths.extProfiles, site.profile)
      const verifiedAt = persistentLoginVerifiedAt(paths, site.profile) ?? (sellerCache?.shops.length ? sellerCache.updatedAt : null)
      return {
        profile: site.profile, label: site.label, url: site.url, saved: existsSync(profileDir),
        savedAt: verifiedAt, tokenOk: null, persistent: true, verifiedAt,
      }
    }
    return {
      profile: site.profile,
      label: site.label,
      url: site.url,
      saved: savedAt !== null,
      savedAt,
      tokenOk: savedAt !== null ? tokenOkFor(site.kind, join(paths.profiles, `${site.profile}.json`)) : null,
    }
  })
  for (const [profile, savedAt] of saved) {
    out.push({ profile, label: profile, url: '', saved: true, savedAt, tokenOk: null })
  }
  return out
}

/** The special task blocks that carry their own `erpLogin`, each naming the task field it lives on. */
const ERP_LOGIN_BLOCKS = ['ozon', 'ozonImage', 'pluginCall', 'priceMatch'] as const

function siteOf(profile: string): LoginSite | undefined {
  return KNOWN_SITES.find((s) => s.profile === profile)
}

/**
 * The login a task needs before it can run, if any. `ozonSeller` and the ali1688 blocks use their own
 * persistent browser profile and handle a login wall themselves, so they are not covered here.
 */
export function loginNeedsOf(task: Task): Omit<LoginNeed, 'since'> | null {
  if (task.lotmiOrders) return { profile: task.lotmiOrders.profile, label: 'Lotmi 卖家后台', url: new URL('/app/postings/fbs', task.lotmiOrders.baseUrl).href }
  for (const key of ERP_LOGIN_BLOCKS) {
    const block = task[key] as { erpLogin?: string; plugin?: 'dbe' | 'maozi' } | undefined
    if (!block) continue
    const profile = block.erpLogin ?? (block.plugin === 'dbe' ? 'dbe' : undefined)
    if (!profile) return null
    const site = siteOf(profile)
    return { profile, label: site?.label ?? profile, url: site?.url ?? '' }
  }
  if (task.ozonSeller || task.ali1688Image || task.ali1688Detail) return null
  if (task.profile) {
    const site = siteOf(task.profile)
    return { profile: task.profile, label: site?.label ?? task.profile, url: site?.url ?? task.start ?? task.site ?? '' }
  }
  return null
}

/** Whether a given profile's saved login currently reads back a usable token. */
export function loginIsReady(paths: Paths, need: Omit<LoginNeed, 'since'>): boolean {
  return SAFE_NAME.test(need.profile) && existsSync(join(paths.profiles, `${need.profile}.json`))
}
