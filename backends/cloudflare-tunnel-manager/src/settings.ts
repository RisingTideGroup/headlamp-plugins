// The manager's settings, written by the Headlamp plugin (or kubectl) into ConfigMap
// `cloudflare-tunnel-settings` and read live on every pass, so a change applies within one
// interval and needs no restart. The bundle (deploy/) ships this ConfigMap and the token Secret
// empty (no data field), so re-applying it never resets what was saved from the UI.
//
//   CLOUDFLARE_ACCOUNT_ID  the account the tunnel lives in (32 hex characters)
//   TUNNELS                the tunnels to manage, as a JSON list; the first is the default, used by a
//                          TunnelRoute that names none. Each is {"id": "<tunnel id>"} or
//                          {"name": "<found or created>"}, plus "run": true where a cloudflared of ours
//                          serves it: only then is its token fetched
//   TUNNEL_ID, TUNNEL_NAME without TUNNELS: a list of one, with "run": true
//   TUNNEL_ZONES           optional comma-separated allowlist; empty = every zone the token can see
//
// The routes a tunnel already has always stay as they are. (TUNNEL_ADOPT=keep says so to managers
// from before this was the only way; it is not read any more.)
//
//   LOG_CLOUDFLARED        which lines of cloudflared's log go to the log collector: all (default),
//                          problems or off
//
// The API token is not here: it is Secret `cloudflare-api`, key CLOUDFLARE_API_TOKEN. Beside it, key
// LOGS is the log collector, {"url": "https://…", "key": "<its API key>"}: one value, so that
// whoever may write it but not read it cannot have the saved key sent to another address.

export const SETTINGS_CONFIGMAP = 'cloudflare-tunnel-settings'
export const API_SECRET = 'cloudflare-api'
export const API_SECRET_KEY = 'CLOUDFLARE_API_TOKEN'
export const LOGS_KEY = 'LOGS'

export interface TunnelRef {
  /** Empty: the tunnel is found, or created, by name. */
  id: string
  name: string
  /** A cloudflared of ours serves it, so its token is kept in the cluster. */
  run: boolean
}

export interface Settings {
  accountId: string
  tunnels: TunnelRef[]
  /** The default tunnel as the older settings name it. */
  tunnelId: string
  tunnelName: string
  zones: string[]
}

export type ParsedSettings = { ok: true; settings: Settings } | { ok: false; missing: string[]; settings: Settings }

const ACCOUNT_RE = /^[0-9a-f]{32}$/
const TUNNEL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const TUNNEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/

function parseTunnels(text: string): TunnelRef[] | null {
  let list: unknown
  try {
    list = JSON.parse(text)
  } catch {
    return null
  }
  if (!Array.isArray(list)) return null
  const out: TunnelRef[] = []
  for (const t of list as { id?: unknown; name?: unknown; run?: unknown }[]) {
    const id = String(t?.id ?? '').trim().toLowerCase()
    const name = id ? '' : String(t?.name ?? '').trim()
    if (id ? !TUNNEL_ID_RE.test(id) : !TUNNEL_NAME_RE.test(name)) return null
    if (!out.some((o) => o.id === id && o.name === name)) out.push({ id, name, run: t.run === true })
  }
  return out
}

/** Parse the ConfigMap data (null = no ConfigMap). Never throws; reports what is missing or bad. */
export function parseSettings(data: Record<string, string | undefined> | null): ParsedSettings {
  const d = data ?? {}
  const listed = (d.TUNNELS ?? '').trim()
  const tunnels = listed ? parseTunnels(listed) : null
  const settings: Settings = {
    accountId: (d.CLOUDFLARE_ACCOUNT_ID ?? '').trim().toLowerCase(),
    tunnelId: (d.TUNNEL_ID ?? '').trim().toLowerCase(),
    tunnelName: (d.TUNNEL_NAME ?? '').trim(),
    zones: (d.TUNNEL_ZONES ?? '').split(',').map((z) => z.trim().toLowerCase()).filter(Boolean),
    tunnels: tunnels ?? [],
  }
  if (tunnels?.[0]) Object.assign(settings, { tunnelId: tunnels[0].id, tunnelName: tunnels[0].name })
  const missing: string[] = []
  if (!settings.accountId) missing.push('CLOUDFLARE_ACCOUNT_ID')
  else if (!ACCOUNT_RE.test(settings.accountId)) missing.push('CLOUDFLARE_ACCOUNT_ID (not a Cloudflare account id)')
  if (listed) {
    if (!tunnels) missing.push('TUNNELS (not a list of tunnel ids and names)')
    else if (!tunnels.length) missing.push('a tunnel')
    return missing.length ? { ok: false, missing, settings } : { ok: true, settings }
  }
  if (!settings.tunnelId && !settings.tunnelName) missing.push('a tunnel')
  if (settings.tunnelId && !TUNNEL_ID_RE.test(settings.tunnelId)) missing.push('TUNNEL_ID (not a tunnel id)')
  if (!settings.tunnelId && settings.tunnelName && !TUNNEL_NAME_RE.test(settings.tunnelName)) {
    missing.push('TUNNEL_NAME (letters, digits, . _ -; at most 63)')
  }
  if (!missing.some((m) => m.includes('unnel') || m.includes('TUNNEL'))) {
    settings.tunnels = [{ id: settings.tunnelId, name: settings.tunnelId ? '' : settings.tunnelName, run: true }]
  }
  return missing.length ? { ok: false, missing, settings } : { ok: true, settings }
}

export function isAccountId(s: string): boolean {
  return ACCOUNT_RE.test(s)
}

export function isTunnelId(s: string): boolean {
  return TUNNEL_ID_RE.test(s)
}

/** Which of cloudflared's lines are sent. */
export type CloudflaredLines = 'all' | 'problems' | 'off'
export interface LogState {
  /** null: off. Never the key. */
  url: string | null
  cloudflared: CloudflaredLines
  lastSentAt: string | null
  error: string
  waiting: number
}

/** Why this address cannot be used, or null. Plain http only inside the cluster: the key goes with every request. */
export function badAddress(text: string): string | null {
  let u: URL
  try {
    u = new URL(text)
  } catch {
    return 'the address is not a URL'
  }
  if (u.username || u.password) return 'the address must not contain a password'
  if (u.protocol === 'https:' || (u.protocol === 'http:' && /\.svc(\.cluster\.local)?$/.test(u.hostname))) return null
  return 'the address must start with https://'
}
