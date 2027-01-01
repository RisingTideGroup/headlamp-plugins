// The pure core: given the TunnelRoutes and what Cloudflare has now, decide what the
// tunnel's ingress should be, which DNS records to create or delete, and each route's
// status. No I/O here — main.ts does the calls; everything that decides is testable.
//
// Rules:
//   - Every route goes through one tunnel: the one it names, else the default. All routes of a
//     hostname use the same one, because its DNS record can point at only one.
//   - Order is decided here, never by creation time: exact hostnames before wildcards,
//     longer names first, a route with a path before the same host without one, and a
//     404 catch-all last. Rules already in Cloudflare keep their order. (A creation-order ingress lets a wildcard swallow every
//     newer hostname; this cannot.)
//   - Services must be cluster-internal (http(s), tcp, ssh, rdp, smb://<svc>.<ns>.svc.cluster.local:<port>) or
//     the http_status:404 sentinel: a route can never send traffic to an outside origin.
//   - Hostnames must fall in an allowed zone. (Both rules live in rules.ts, shared with the
//     Headlamp plugin.)
//   - Cloudflare's side is compared with what this manager last wrote (the base), so an edit made
//     in the dashboard is told apart from our own. A rule nobody here knows, or one changed or
//     removed there, is left as it is and reported as a Difference; the page offers the fixes.
//   - DNS ownership: a record is created only where none exists; an existing record is
//     used only if it already points at THIS tunnel; anything else is a Conflict and left
//     alone (hand-built records stay invisible to automation), unless the caller says it may
//     move (a hostname changing tunnels). Deletion touches only
//     records carrying the manager's comment AND pointing at this tunnel.

import { validateRoute, zoneFor, type RouteSpec } from './rules.ts'

export { validateRoute, zoneFor, type RouteSpec }

export const MANAGED_COMMENT = 'managed-by: cloudflare-tunnel-manager'

export interface DnsRecord {
  id: string
  zoneId: string
  name: string
  type: string
  content: string
  comment?: string | null
}

/** Cloudflare has something the TunnelRoutes don't say. Left alone until somebody picks a fix. */
export interface Difference {
  key: string
  /** unknown: no TunnelRoute has it. changed: edited in Cloudflare. missing: removed in Cloudflare. */
  kind: 'unknown' | 'changed' | 'missing'
  /** What Cloudflare has (null when missing). */
  cloudflare: IngressRule | null
  /** What the TunnelRoute says (null when unknown). */
  cluster: IngressRule | null
  route: string | null
}

/** Waiting: nothing is wrong, but the hostname does not load through its tunnel yet. */
export type RouteState = 'Ready' | 'Invalid' | 'Conflict' | 'Waiting'

export interface RouteStatus {
  state: RouteState
  message: string
}

export interface IngressRule {
  hostname?: string
  path?: string
  service: string
  originRequest?: Record<string, unknown>
}

/** What this manager last wrote, by ruleKey. */
export type Base = Record<string, string>

export interface Plan {
  ingress: IngressRule[]
  base: Base
  differences: Difference[]
  /** Existing records to be pointed at this tunnel. */
  moveDns: DnsRecord[]
  /** Routes whose hostname is a CNAME to somewhere else, which could be pointed here. */
  elsewhere: { route: string; hostname: string; content: string }[]
  createDns: { zoneId: string; name: string }[]
  deleteDns: DnsRecord[]
  statuses: Record<string, RouteStatus>
}

/** One managed tunnel after a pass. */
export interface TunnelResult {
  /** Empty if it could not be found or created. */
  id: string
  name: string
  status: string
  /** cloudflared processes connected to it, anybody's; null if Cloudflare didn't say. */
  connectors: number | null
  /** The key of its token in the token Secret, or null if it is not kept. */
  tokenKey: string | null
  error: string
  differences: Difference[]
  /** Rules written here whose TunnelRoute vanished with all the others: kept until somebody restores or removes them. */
  missing: { key: string; rule: IngressRule }[]
  /** Hostnames whose DNS still points at another tunnel. */
  waiting: string[]
  elsewhere: Plan['elsewhere']
}

const CATCH_ALL: IngressRule = { service: 'http_status:404' }

/** hostname + path: what Cloudflare matches on. The catch-all is ' '. */
export const ruleKey = (r: { hostname?: string; path?: string }): string => `${(r.hostname ?? '').toLowerCase()} ${r.path ?? ''}`

/** A rule's value as text, so that two can be compared whatever the order of their keys. */
export function ruleValue(r: IngressRule): string {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sorted)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)]))
        : v
  const origin = r.originRequest && Object.keys(r.originRequest).length ? sorted(r.originRequest) : null
  return JSON.stringify([r.service, origin])
}

/** A rule from its key and value: what a base knows about it. */
export function ruleOf(key: string, value: string): IngressRule {
  const at = key.indexOf(' ')
  const [service, originRequest] = JSON.parse(value) as [string, Record<string, unknown> | null]
  return {
    ...(at > 0 ? { hostname: key.slice(0, at) } : {}),
    ...(key.slice(at + 1) ? { path: key.slice(at + 1) } : {}),
    service,
    ...(originRequest ? { originRequest } : {}),
  }
}

/** Exact before wildcard (and no hostname last), longer before shorter, path before no path, then by name. */
function compareRules(a: IngressRule, b: IngressRule): number {
  const key = (r: IngressRule) => {
    const h = r.hostname ?? ''
    return [h === '' ? 2 : h.startsWith('*.') ? 1 : 0, -h.length, r.path ? 0 : 1, h, r.path ?? ''] as const
  }
  const ka = key(a)
  const kb = key(b)
  for (let i = 0; i < ka.length; i++) {
    if (ka[i]! < kb[i]!) return -1
    if (ka[i]! > kb[i]!) return 1
  }
  return 0
}

export function orderRules(rules: IngressRule[]): IngressRule[] {
  return [...rules].sort(compareRules)
}

/**
 * Three-way merge of the tunnel's rules. ours = the TunnelRoutes, theirs = Cloudflare now, base =
 * what we last wrote. A change on our side wins; otherwise a change on theirs stays and is reported.
 * Rules already there keep their order (Cloudflare takes the first match, so moving one could send
 * a hostname elsewhere); a new one goes before the first rule it has to precede.
 */
export function mergeRules(
  ours: { route: string; rule: IngressRule }[],
  theirs: IngressRule[],
  base: Base,
  hold: (hostname: string, key: string) => boolean = () => false,
): { ingress: IngressRule[]; base: Base; differences: Difference[] } {
  const wanted = new Map([...ours, { route: '', rule: CATCH_ALL }].map((o) => [ruleKey(o.rule), o]))
  const ingress: IngressRule[] = []
  const nextBase: Base = {}
  const differences: Difference[] = []
  const seen = new Set<string>()
  const decide = (key: string, there: IngressRule | null) => {
    const our = wanted.get(key) ?? null
    if (!our && key !== ' ' && hold(key.split(' ')[0]!, key)) {
      if (base[key] !== undefined) nextBase[key] = base[key]
      return there
    }
    const ourValue = our && ruleValue(our.rule)
    // The 404 catch-all is our default, not somebody's edit: one that is already there stays.
    const was = base[key] ?? (key === ' ' ? ruleValue(CATCH_ALL) : null)
    const now = there && ruleValue(there)
    if (key === ' ' && !there) {
      nextBase[key] = was!
      return CATCH_ALL
    }
    if (ourValue !== now && ourValue === was) {
      // Only Cloudflare's side moved. The base stays, so this is still a difference next time.
      if (was !== null) nextBase[key] = was
      differences.push({
        key,
        kind: !there ? 'missing' : our ? 'changed' : 'unknown',
        cloudflare: there,
        cluster: our?.rule ?? null,
        route: our?.route || null,
      })
      return there
    }
    if (ourValue !== null) nextBase[key] = ourValue
    // Equal: keep Cloudflare's own spelling.
    return ourValue === now ? there : (our?.rule ?? null)
  }
  for (const r of theirs) {
    const key = ruleKey(r)
    if (seen.has(key)) continue // a second rule for the same hostname and path never matches
    seen.add(key)
    const out = decide(key, r)
    if (out) ingress.push(out)
  }
  for (const key of new Set([...wanted.keys(), ...Object.keys(base)])) {
    if (seen.has(key)) continue
    const out = decide(key, null)
    if (!out) continue
    const at = ingress.findIndex((r) => compareRules(out, r) < 0)
    ingress.splice(at < 0 ? ingress.length : at, 0, out)
  }
  return { ingress, base: nextBase, differences }
}

/**
 * Which tunnel each route goes through. All routes of one hostname must agree: the first by name
 * decides, and one that says otherwise is Invalid.
 */
export function assignRoutes(
  routes: RouteSpec[],
  zones: string[],
  managed: string[],
  defaultId: string | null,
): { byTunnel: Map<string, RouteSpec[]>; statuses: Record<string, RouteStatus> } {
  const byTunnel = new Map<string, RouteSpec[]>()
  const statuses: Record<string, RouteStatus> = {}
  const taken = new Map<string, { tunnel: string; route: string }>()
  for (const r of [...routes].sort((a, b) => a.name.localeCompare(b.name))) {
    const id = r.tunnel || defaultId
    if (!id) continue // the default tunnel could not be read: nothing is known about its routes
    if (!managed.includes(id)) {
      statuses[r.name] = { state: 'Invalid', message: `tunnel ${id} is not one of the tunnels managed here` }
      continue
    }
    if (!validateRoute(r, zones)) {
      const first = taken.get(r.hostname)
      if (first && first.tunnel !== id) {
        statuses[r.name] = { state: 'Invalid', message: `route "${first.route}" already sends ${r.hostname} through another tunnel; all routes of a hostname use the same one` }
        continue
      }
      if (!first) taken.set(r.hostname, { tunnel: id, route: r.name })
    }
    byTunnel.set(id, [...(byTunnel.get(id) ?? []), r])
  }
  return { byTunnel, statuses }
}

export function planTunnel(input: {
  routes: RouteSpec[]
  zones: string[]
  /** <tunnel id>.cfargotunnel.com */
  target: string
  /** zone name -> zone id */
  zoneIds: Record<string, string>
  /** Existing records for every route hostname, plus every record pointing at the target. */
  dns: DnsRecord[]
  /** The tunnel's rules in Cloudflare now, and what we last wrote there. */
  current: IngressRule[]
  base: Base
  /** May this record, which points elsewhere, be pointed at this tunnel? */
  mayMove?: (d: DnsRecord) => boolean
  /** Hostnames that now belong to another tunnel, but whose requests can still arrive at this one. */
  hold?: Set<string>
  /** Keys of rules that stay although no route has them, with their DNS records. */
  keep?: Set<string>
  /** Hostnames that have a route on any tunnel: their records are not deleted. */
  routed?: Set<string>
}): Plan {
  const { routes, zones, target, zoneIds, dns } = input
  const statuses: Record<string, RouteStatus> = {}
  const rules: { route: string; rule: IngressRule }[] = []
  const moveDns: DnsRecord[] = []
  const elsewhere: Plan['elsewhere'] = []
  const createDns: { zoneId: string; name: string }[] = []
  const wanted = new Set<string>([...(input.routed ?? []), ...[...(input.keep ?? [])].map((k) => k.split(' ')[0]!)])
  const seen = new Map<string, string>() // hostname+path -> route name

  for (const r of [...routes].sort((a, b) => a.name.localeCompare(b.name))) {
    const invalid = validateRoute(r, zones)
    if (invalid) {
      statuses[r.name] = { state: 'Invalid', message: invalid }
      continue
    }
    const dupKey = `${r.hostname} ${r.path ?? ''}`
    const prior = seen.get(dupKey)
    if (prior) {
      statuses[r.name] = { state: 'Invalid', message: `same hostname and path as route "${prior}"` }
      continue
    }
    const zone = zoneFor(r.hostname, zones)!
    const zoneId = zoneIds[zone]
    if (!zoneId) {
      statuses[r.name] = { state: 'Invalid', message: `zone ${zone} was not found with this API token` }
      continue
    }
    const existing = dns.filter((d) => d.name === r.hostname)
    const here = (d: DnsRecord) => d.type === 'CNAME' && d.content === target
    const moves = (d: DnsRecord) => d.type === 'CNAME' && !here(d) && !!input.mayMove?.(d)
    const foreign = existing.find((d) => !here(d) && !moves(d))
    if (foreign) {
      if (foreign.type === 'CNAME') elsewhere.push({ route: r.name, hostname: r.hostname, content: foreign.content })
      statuses[r.name] = {
        state: 'Conflict',
        message: `DNS ${foreign.type} ${r.hostname} -> ${foreign.content} is not this tunnel's; left untouched`,
      }
      continue
    }
    seen.set(dupKey, r.name)
    wanted.add(r.hostname)
    if (existing.length === 0 && !createDns.some((c) => c.name === r.hostname)) {
      createDns.push({ zoneId, name: r.hostname })
    }
    for (const d of existing) if (moves(d) && !moveDns.includes(d)) moveDns.push(d)
    rules.push({
      route: r.name,
      rule: {
        hostname: r.hostname,
        ...(r.path ? { path: r.path } : {}),
        service: r.service,
        ...(r.originRequest && Object.keys(r.originRequest).length ? { originRequest: r.originRequest } : {}),
      },
    })
    statuses[r.name] = { state: 'Ready', message: `${r.hostname} -> ${r.service}` }
  }

  const merged = mergeRules(rules, input.current, input.base, (h, key) => !!input.hold?.has(h) || !!input.keep?.has(key))
  for (const r of merged.ingress) if (r.hostname) wanted.add(r.hostname)
  // A route that is here but not Ready says so itself.
  const notReady = new Set(routes.filter((r) => statuses[r.name]?.state !== 'Ready').map(ruleKey))
  const differences = merged.differences.filter((d) => !(d.kind === 'unknown' && notReady.has(d.key)))

  const deleteDns = dns.filter(
    (d) => d.type === 'CNAME' && d.content === target && d.comment === MANAGED_COMMENT && !wanted.has(d.name),
  )

  return { ingress: merged.ingress, base: merged.base, differences, createDns, moveDns, elsewhere, deleteDns, statuses }
}

/** Order matters in Cloudflare, so compare exactly. */
export function sameIngress(a: IngressRule[], b: IngressRule[]): boolean {
  const norm = (rs: IngressRule[]) => JSON.stringify(rs.map((r) => [ruleKey(r), ruleValue(r)]))
  return norm(a) === norm(b)
}
