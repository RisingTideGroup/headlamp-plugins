// One reconcile pass: find (or create) the cluster's tunnel, keep its token in the cloudflared
// Secret, make its ingress and DNS match the TunnelRoutes, and report each route's status.
// Idempotent: a pass with nothing to change makes only reads.
//
// Takeover guard: a tunnel this cluster has never written (no matching tunnel-id annotation on
// the cloudflared token Secret) that already has routes belongs to someone else (EasyPanel,
// another cluster, a hand-built tunnel). The manager refuses it, BEFORE writing its token, so
// no cloudflared of ours ever joins it, unless the settings say TUNNEL_ADOPT=keep (its routes stay
// and are reported as differences) or =replace (they go). One whose routes are in a file beside its
// own cloudflared is always refused: writing to it would switch it over to an empty list.
//
// Changing tunnels: our hostnames' DNS (Headlamp's own among them) still points at the last tunnel.
// It is moved once a cloudflared that started after the new token was written is connected to the new
// one, or as soon as nothing serves the last one any more: from then on, staying is what breaks it.
// Until it has moved, its route is not Ready.

import { CloudflareError, type Cloudflare, type Tunnel } from './cloudflare.ts'
import type { Kube } from './kube.ts'
import { planTunnel, ruleKey, ruleValue, sameIngress, zoneFor, type Base, type Difference, type DnsRecord, type IngressRule, type Plan, type RouteStatus } from './plan.ts'
import type { Settings } from './settings.ts'

export interface ReconcileConfig extends Settings {
  tokenSecretName: string
}

export interface ReconcileResult {
  tunnel: Tunnel
  zones: string[]
  created: boolean
  tokenChanged: boolean
  ingressChanged: boolean
  dnsCreated: string[]
  dnsDeleted: string[]
  statuses: Record<string, RouteStatus>
  differences: Difference[]
  /** Hostnames still on the last tunnel, waiting for our connector on this one. */
  waiting: string[]
  elsewhere: Plan['elsewhere']
}

export class TakeoverRefused extends Error {
  constructor(tunnel: Tunnel, hostnames: string[]) {
    super(
      `tunnel "${tunnel.name}" (${tunnel.id}) already routes ${hostnames.length} hostname(s) ` +
        `(${hostnames.slice(0, 5).join(', ')}${hostnames.length > 5 ? ', …' : ''}) and was not created by this cluster; ` +
        `left untouched. Pick or create another tunnel, or take this one over with its routes (TUNNEL_ADOPT=keep).`,
    )
    this.name = 'TakeoverRefused'
  }
}

export class LocallyManaged extends Error {
  constructor(tunnel: Tunnel) {
    super(
      `tunnel "${tunnel.name}" (${tunnel.id}) keeps its routes in a configuration file beside its own cloudflared, not in Cloudflare, ` +
        'so they cannot be read from here; left untouched. Move it to remote management in Cloudflare first, or pick another tunnel.',
    )
    this.name = 'LocallyManaged'
  }
}

/** Every rule as its own base: what is there now counts as written by us. */
export const baseOf = (rules: IngressRule[]): Base => Object.fromEntries(rules.map((r) => [ruleKey(r), ruleValue(r)]))

/** Hostname rules of an ingress (the catch-all has none). */
export function routedHostnames(ingress: IngressRule[]): string[] {
  return ingress.filter((r) => r.hostname).map((r) => r.hostname as string)
}

/** What somebody picked on the page, for one pass. */
export interface Fix {
  /** A difference's key: make Cloudflare match the TunnelRoutes (put back, overwrite or remove). */
  useCluster?: string
  /** A hostname whose CNAME goes elsewhere: point it at this tunnel. */
  pointHere?: string
}

/** Does any cloudflared serve the tunnel a record points at? A deleted tunnel has none. */
async function isServed(cf: Cloudflare, target: string): Promise<boolean> {
  try {
    return (await cf.connectorStarts(target.split('.')[0]!)).length > 0
  } catch (e) {
    return !(e instanceof CloudflareError && e.status === 404)
  }
}

export async function reconcile(
  cfg: ReconcileConfig,
  cf: Cloudflare,
  kube: Kube,
  log: (m: string) => void = () => {},
  fix: Fix = {},
): Promise<ReconcileResult> {
  const state = await kube.tunnelState(cfg.tokenSecretName)
  if (state.notOurs) {
    throw new Error(
      `Secret ${cfg.tokenSecretName} was not created by this manager, so nothing was changed. Set TOKEN_SECRET_NAME on the manager's Deployment to another name.`,
    )
  }
  let tunnel: Tunnel | null = cfg.tunnelId ? await cf.getTunnel(cfg.tunnelId) : await cf.findTunnel(cfg.tunnelName)
  let created = false
  if (!tunnel) {
    tunnel = await cf.createTunnel(cfg.tunnelName)
    created = true
    log(`created tunnel ${tunnel.name} (${tunnel.id})`)
  }
  const target = `${tunnel.id}.cfargotunnel.com`

  const current = await cf.getIngress(tunnel.id)
  let base: Base
  if (created) base = {}
  else if (state.tunnelId === tunnel.id) {
    // A manager without a base overwrote whatever it did not know, so all of it is ours.
    base = state.base ?? baseOf(current)
  } else {
    if (tunnel.config_src === 'local') throw new LocallyManaged(tunnel)
    const foreign = routedHostnames(current)
    if (foreign.length > 0 && !cfg.adopt) throw new TakeoverRefused(tunnel, foreign)
    base = cfg.adopt === 'replace' ? baseOf(current) : {}
    const what = foreign.length ? `, ${cfg.adopt === 'replace' ? 'replacing' : 'keeping'} ${foreign.length} existing route(s)` : ''
    log(`taking over tunnel ${tunnel.name} (${tunnel.id})${what}`)
  }

  const tokenChanged = await kube.ensureTokenSecret(cfg.tokenSecretName, await cf.tunnelToken(tunnel.id), tunnel.id, cfg.adopt === 'keep')
  if (tokenChanged) log(`wrote the tunnel token to Secret ${cfg.tokenSecretName}`)
  // Before anything else can fail: otherwise the next pass would take foreign rules for our own.
  await kube.saveBase(cfg.tokenSecretName, base)
  const now = tokenChanged ? await kube.tunnelState(cfg.tokenSecretName) : state

  if (fix.useCluster !== undefined) {
    // Count what Cloudflare has as written by us: then only the cluster's side differs, and it wins.
    const there = current.find((r) => ruleKey(r) === fix.useCluster)
    if (there) base = { ...base, [fix.useCluster]: ruleValue(there) }
    else base = Object.fromEntries(Object.entries(base).filter(([k]) => k !== fix.useCluster))
  }

  const routes = await kube.listRoutes()

  // The zones routes may use: the allowlist if one is set, else every zone the token can see.
  const visible = await cf.listZones()
  const allowed = cfg.zones.length ? visible.filter((z) => cfg.zones.includes(z.name)) : visible
  const zones = allowed.map((z) => z.name)
  const zoneIds: Record<string, string> = Object.fromEntries(allowed.map((z) => [z.name, z.id]))

  // What DNS already has: each route hostname's records, and every record pointing at us.
  const dns: DnsRecord[] = []
  const seenIds = new Set<string>()
  const add = (rs: DnsRecord[]) => {
    for (const r of rs) if (!seenIds.has(r.id)) (seenIds.add(r.id), dns.push(r))
  }
  for (const r of routes) {
    const zone = zoneFor(r.hostname, zones)
    const zid = zone ? zoneIds[zone] : undefined
    if (zid) add(await cf.recordsByName(zid, r.hostname))
  }
  for (const zid of Object.values(zoneIds)) add(await cf.recordsPointingAt(zid, target))

  const plan = planTunnel({
    routes, zones, target, zoneIds, dns, current, base, previousTargets: now.previous.map((id) => `${id}.cfargotunnel.com`),
    pointHere: fix.pointHere ? [fix.pointHere] : [],
  })

  let ingressChanged = false
  if (!sameIngress(current, plan.ingress)) {
    await cf.putIngress(tunnel.id, plan.ingress)
    ingressChanged = true
    log(`tunnel ingress updated: ${plan.ingress.length - 1} route(s)`)
  }
  await kube.saveBase(cfg.tokenSecretName, plan.base)

  // A record that could not be changed is its own route's problem, and must not stop the others.
  const held = new Map<string, string>()
  const point = async (d: DnsRecord) => {
    try {
      await cf.pointRecord(d.zoneId, d.id, target)
      log(`DNS moved: ${d.name} -> ${target}`)
    } catch (e) {
      held.set(d.name, `DNS still points at ${d.content}, and could not be changed: ${(e as Error).message}`)
      log(`DNS not moved: ${d.name}: ${(e as Error).message}`)
    }
  }
  for (const d of plan.takeDns) await point(d)
  let waiting: string[] = []
  if (plan.moveDns.length) {
    // A minute of slack for clocks that differ.
    const starts = await cf.connectorStarts(tunnel.id)
    const joined = starts.some((t) => t >= now.since - 60_000)
    for (const d of plan.moveDns) {
      if (joined || (starts.length > 0 && !(await isServed(cf, d.content)))) await point(d)
      else {
        waiting.push(d.name)
        held.set(d.name, `DNS still points at the last tunnel (${d.content}); it moves once our cloudflared has restarted and connected to this one`)
      }
    }
  }

  const dnsCreated: string[] = []
  for (const c of plan.createDns) {
    await cf.createCname(c.zoneId, c.name, target)
    dnsCreated.push(c.name)
    log(`DNS created: ${c.name} -> ${target}`)
  }
  const dnsDeleted: string[] = []
  for (const d of plan.deleteDns) {
    await cf.deleteRecord(d.zoneId, d.id)
    dnsDeleted.push(d.name)
    log(`DNS deleted (no route any more): ${d.name}`)
  }

  for (const r of routes) {
    const why = held.get(r.hostname)
    if (why && plan.statuses[r.name]?.state === 'Ready') plan.statuses[r.name] = { state: 'Conflict', message: why }
  }
  for (const [name, status] of Object.entries(plan.statuses)) {
    await kube.setStatus(name, status).catch((e: unknown) => log(`status for ${name} not written: ${(e as Error).message}`))
  }

  return { tunnel, zones, created, tokenChanged, ingressChanged, dnsCreated, dnsDeleted, statuses: plan.statuses, differences: plan.differences, waiting, elsewhere: plan.elsewhere }
}
