// One reconcile pass: for every tunnel in the settings, find (or create) it, keep its token where
// our cloudflared can read it, make its rules and DNS match the TunnelRoutes that go through it, and
// report each route's status. Idempotent: a pass with nothing to change makes only reads.
//
// A tunnel can have routes, and a cloudflared, of its own. Its routes stay as they are and are reported
// as differences; who serves it makes no difference here, and nothing here starts or stops a cloudflared.
// One whose routes are in a file beside its own cloudflared is refused: writing to it would switch it
// over to an empty list. What goes wrong with one tunnel does not stop the others.
//
// Changing a hostname's tunnel must not take it offline, so it happens in steps: its rules are added
// to the new tunnel; on a later pass, when cloudflared has had time to fetch them and one is connected,
// its DNS record moves; and the old tunnel's rules go only once requests have stopped arriving there.
// Until the record has moved, the route is Waiting, not Ready.
//
// When every TunnelRoute is gone at once, that is more likely an accident (their definition was deleted
// and installed again) than a wish. What was written for them then stays in Cloudflare, is remembered
// as missing, and goes only when somebody says so; a route that comes back is an ordinary one again.

import type { Cloudflare, Named, Tunnel } from './cloudflare.ts'
import { tokenKey, type Kube, type Missing } from './kube.ts'
import { assignRoutes, MANAGED_COMMENT, planTunnel, ruleKey, ruleOf, ruleValue, sameIngress, zoneFor, type Base, type DnsRecord, type IngressRule, type RouteSpec, type RouteStatus, type TunnelResult } from './plan.ts'
import type { Log } from './logs.ts'
import type { Settings, TunnelRef } from './settings.ts'

export interface ReconcileConfig extends Settings {
  tokenSecretName: string
}

export interface ReconcileResult {
  tunnels: TunnelResult[]
  zones: string[]
  statuses: Record<string, RouteStatus>
  /** Something is between two tunnels and only needs another pass. */
  again: boolean
}

/** Kept from pass to pass. Losing it (a restart) costs nothing but the wait it stands for. */
export interface Memory {
  /** Hostnames whose DNS left a tunnel a moment ago. */
  moved: Map<string, { from: string; at: number }>
  /** Hostnames somebody wants pointed at their route's tunnel, whoever made the record. */
  asked: Set<string>
}
export const newMemory = (): Memory => ({ moved: new Map(), asked: new Set() })

/** How long a tunnel keeps the rules of a hostname whose DNS has moved away. */
const LINGER_MS = 60_000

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
  /** A difference's key, and its tunnel: make Cloudflare match the TunnelRoutes (put back, overwrite or remove). */
  useCluster?: { tunnel: string; key: string }
  /** A hostname whose CNAME goes elsewhere: point it at its route's tunnel. */
  pointHere?: string
  /** Keys of rules to remove from Cloudflare although every TunnelRoute is gone. */
  drop?: string[]
}

const targetOf = (id: string) => `${id}.cfargotunnel.com`

/** A managed tunnel while the pass runs. */
interface Work {
  ref: TunnelRef
  out: TunnelResult
  created: boolean
  current: IngressRule[]
  base: Base
}

export async function reconcile(
  cfg: ReconcileConfig,
  cf: Cloudflare,
  kube: Kube,
  log: Log = () => {},
  fix: Fix = {},
  memory: Memory = newMemory(),
  now: number = Date.now(),
): Promise<ReconcileResult> {
  const secret = cfg.tokenSecretName
  const before = await kube.secretState(secret)
  if (before.notOurs) {
    throw new Error(`Secret ${secret} was not created by this manager, so nothing was changed. Set TOKEN_SECRET_NAME on the manager's Deployment to another name.`)
  }
  const routes = await kube.listRoutes()

  // The zones routes may use: the allowlist if one is set, else every zone the token can see.
  const visible = await cf.listZones()
  const allowed = cfg.zones.length ? visible.filter((z) => cfg.zones.includes(z.name)) : visible
  const zones = allowed.map((z) => z.name)

  const about = (out: TunnelResult) => ({ resource_type: 'tunnel', resource_id: out.name || out.id })
  const broken = (out: TunnelResult) => ({ action: 'tunnel.failed', outcome: 'failure', severity: 'error', ongoing: true, ...about(out) }) as const
  const work: Work[] = []
  for (const ref of cfg.tunnels) work.push(await open(ref))
  const failed = (w: Work, e: unknown) => {
    w.out.error = (e as Error).message
    log(`tunnel ${w.out.name || w.out.id}: ${w.out.error}`, broken(w.out))
  }

  /** Read one tunnel as it is, creating it if the settings name one that doesn't exist. */
  async function open(ref: TunnelRef): Promise<Work> {
    const out: TunnelResult = { id: ref.id, name: ref.name, status: '', connectors: null, tokenKey: null, error: '', differences: [], missing: [], waiting: [], elsewhere: [] }
    const w: Work = { ref, out, created: false, current: [], base: {} }
    try {
      let tunnel: Tunnel | null = ref.id ? await cf.getTunnel(ref.id) : await cf.findTunnel(ref.name)
      if (!tunnel) {
        tunnel = await cf.createTunnel(ref.name)
        w.created = true
        log(`created tunnel ${tunnel.name} (${tunnel.id})`, { action: 'tunnel.created', resource_type: 'tunnel', resource_id: tunnel.name })
      }
      Object.assign(out, { id: tunnel.id, name: tunnel.name, status: tunnel.status ?? '' })
      if (tunnel.config_src === 'local') throw new LocallyManaged(tunnel)
      w.current = await cf.getIngress(tunnel.id)
      // No base for the primary: a manager that kept none overwrote whatever it did not know, so all of
      // it is ours. For any other tunnel: never written, so nothing is.
      w.base = before.bases[tunnel.id] ?? (before.primary === tunnel.id ? baseOf(w.current) : {})
      out.connectors = await cf.connectors(tunnel.id).catch(() => null)
    } catch (e) {
      out.error = (e as Error).message
      log(`tunnel ${out.name || out.id}: ${out.error}`, broken(out))
    }
    return w
  }

  const ids = work.map((w) => w.out.id).filter(Boolean)
  const fallback = work[0]?.out.id || null
  const { byTunnel, statuses } = assignRoutes(routes, zones, ids, fallback)
  const tunnelOf = (r: RouteSpec) => r.tunnel || fallback

  // What DNS already has: each route hostname's records, and every record pointing at a tunnel of ours.
  const dns = await readDns(cf, routes, allowed, work.filter((w) => !w.out.error).map((w) => targetOf(w.out.id)))

  // Remembered before anything is written: from the next route on, nothing else tells these from removed ones.
  const missing = findMissing()
  if (Object.keys(missing).length || Object.keys(before.missing).length) await kube.saveMissing(secret, missing)

  function findMissing(): Missing {
    const have = new Set(routes.map(ruleKey))
    const found: Missing = {}
    for (const w of work) {
      const id = w.out.id
      const base = before.bases[id] ?? w.base
      const keys = (routes.length ? before.missing[id] ?? [] : Object.keys(base)).filter((k) => {
        if (k === ' ' || base[k] === undefined || have.has(k) || fix.drop?.includes(k)) return false
        // On its way between two tunnels: it is missing from the one its DNS record points at.
        const at = dns.find((d) => d.name === k.split(' ')[0] && d.type === 'CNAME')?.content
        return !at || at === targetOf(id) || !work.some((o) => targetOf(o.out.id) === at && (before.bases[o.out.id] ?? o.base)[k] !== undefined)
      })
      if (!id || !keys.length) continue
      found[id] = keys
      w.out.missing = keys.map((key) => ({ key, rule: ruleOf(key, base[key]!) }))
      if (!before.missing[id]) log(`tunnel ${w.out.name || id}: every TunnelRoute is gone; ${keys.length} rule(s) stay in Cloudflare until they are restored or removed in Headlamp`, { action: 'hostnames.missing', outcome: 'failure', severity: 'error', ...about(w.out) })
    }
    return found
  }

  // A record may move to its route's tunnel if it is ours and on a tunnel we use or used, if it is on
  // one whose rules for that hostname are ours, or if somebody asked for it.
  for (const h of memory.asked) if (!routes.some((r) => r.hostname === h)) memory.asked.delete(h)
  if (fix.pointHere) memory.asked.add(fix.pointHere)
  const known = new Set([...ids, ...before.previous, ...(before.primary ? [before.primary] : [])].map(targetOf))
  const ownRule = new Set(work.flatMap((w) => Object.keys(w.base).map((k) => `${targetOf(w.out.id)} ${k.split(' ')[0]}`)))
  const mayMove = (d: DnsRecord) =>
    memory.asked.has(d.name) || (d.comment === MANAGED_COMMENT && known.has(d.content)) || ownRule.has(`${d.content} ${d.name}`)

  for (const [h, m] of memory.moved) if (now - m.at > LINGER_MS) memory.moved.delete(h)

  let again = false
  for (const w of work) {
    if (w.out.error) continue
    try {
      await onePass(w)
    } catch (e) {
      failed(w, e)
    }
  }

  async function onePass(w: Work): Promise<void> {
    const { out } = w
    const id = out.id
    const target = targetOf(id)
    if (w.ref.run) {
      const keep = !w.created && routedHostnames(w.current).length > 0
      if (await kube.saveToken(secret, id, await cf.tunnelToken(id), keep)) log(`stored the token of tunnel ${out.name} (${id})`, { action: 'tunnel.token_stored', ...about(out) })
    }
    // Before anything else can fail: otherwise a later pass could take foreign rules for our own.
    await kube.saveBase(secret, id, w.base)
    let base = w.base
    if (fix.useCluster?.tunnel === id) {
      // Count what Cloudflare has as written by us: then only the cluster's side differs, and it wins.
      const { key } = fix.useCluster
      const there = w.current.find((r) => ruleKey(r) === key)
      base = there ? { ...base, [key]: ruleValue(there) } : Object.fromEntries(Object.entries(base).filter(([k]) => k !== key))
    }

    const elsewhereToo = new Set(routes.filter((r) => tunnelOf(r) !== id).map((r) => r.hostname))
    const hold = new Set(
      [...elsewhereToo].filter((h) => memory.moved.get(h)?.from === id || dns.some((d) => d.name === h && d.type === 'CNAME' && d.content === target)),
    )
    const mine = byTunnel.get(id) ?? []
    const plan = planTunnel({
      routes: mine, zones, target, zoneIds: Object.fromEntries(allowed.map((z) => [z.name, z.id])), dns, current: w.current, base,
      mayMove, hold, keep: new Set(missing[id]), routed: new Set(routes.map((r) => r.hostname)),
    })
    if (!sameIngress(w.current, plan.ingress)) {
      await cf.putIngress(id, plan.ingress)
      log(`tunnel ${out.name}: ${plan.ingress.length - 1} rule(s) written`)
      const [was, is] = [baseOf(w.current), baseOf(plan.ingress)]
      for (const k of new Set([...Object.keys(was), ...Object.keys(is)])) {
        if (k === ' ' || was[k] === is[k]) continue
        const change = was[k] === undefined ? 'added' : is[k] === undefined ? 'removed' : 'changed'
        const to = is[k] === undefined ? '' : ` -> ${ruleOf(k, is[k]).service}`
        log(`tunnel ${out.name}: ${change} ${k.trim()}${to}`, { action: `hostname.${change}`, resource_type: 'hostname', resource_id: k.trim() })
      }
    }
    await kube.saveBase(secret, id, plan.base)
    out.differences = plan.differences
    out.elsewhere = plan.elsewhere

    // A record that cannot be changed is its own route's problem, and must not stop the others.
    const held = new Map<string, string>()
    const nobody = `no cloudflared is connected to tunnel ${out.name}, so this hostname does not load`
    for (const d of plan.moveDns) {
      const was = d.content
      const rules = (rs: IngressRule[]) => JSON.stringify(rs.filter((r) => r.hostname?.toLowerCase() === d.name).map((r) => [ruleKey(r), ruleValue(r)]))
      const from = work.find((o) => targetOf(o.out.id) === was)?.out.name ?? was
      if (out.connectors && rules(w.current) === rules(plan.ingress)) {
        try {
          await cf.pointRecord(d.zoneId, d.id, target)
          log(`DNS moved: ${d.name} -> ${target} (was ${was})`, { action: 'dns.moved', resource_type: 'hostname', resource_id: d.name })
          memory.moved.set(d.name, { from: was.split('.')[0]!, at: now })
          memory.asked.delete(d.name)
          continue
        } catch (e) {
          held.set(d.name, `DNS still points at ${from}, and could not be changed: ${(e as Error).message}`)
          log(`DNS not moved: ${d.name}: ${(e as Error).message}`, { action: 'dns.move_failed', outcome: 'failure', severity: 'error', ongoing: true, resource_type: 'hostname', resource_id: d.name })
        }
      } else if (out.connectors) {
        again = true
        held.set(d.name, `moving here from ${from}`)
      } else {
        held.set(d.name, `still on ${from}: it moves once a cloudflared is connected to tunnel ${out.name}`)
      }
      out.waiting.push(d.name)
    }
    for (const c of plan.createDns) {
      await cf.createCname(c.zoneId, c.name, target)
      log(`DNS created: ${c.name} -> ${target}`, { action: 'dns.created', resource_type: 'hostname', resource_id: c.name })
    }
    for (const d of plan.deleteDns) {
      await cf.deleteRecord(d.zoneId, d.id)
      log(`DNS deleted (no route any more): ${d.name}`, { action: 'dns.deleted', resource_type: 'hostname', resource_id: d.name })
    }
    for (const r of mine) {
      const s = plan.statuses[r.name]
      if (!s) continue
      const why = held.get(r.hostname) ?? (out.connectors === 0 ? nobody : null)
      statuses[r.name] = s.state === 'Ready' && why ? { state: 'Waiting', message: why } : s
    }
  }

  const after = await kube.secretState(secret)
  for (const w of work) {
    const key = w.out.id ? tokenKey(w.out.id, after.primary) : null
    w.out.tokenKey = w.ref.run && !w.out.error ? key : null
  }
  // Only when every tunnel was found: one that failed is still managed.
  if (work.every((w) => w.out.id)) await kube.forgetOthers(secret, ids)

  for (const [name, status] of Object.entries(statuses)) {
    await kube.setStatus(name, status).catch((e: unknown) => log(`status for ${name} not written: ${(e as Error).message}`))
  }
  return { tunnels: work.map((w) => w.out), zones, statuses, again }
}

async function readDns(cf: Cloudflare, routes: RouteSpec[], zones: Named[], targets: string[]): Promise<DnsRecord[]> {
  const dns = new Map<string, DnsRecord>()
  const names = zones.map((z) => z.name)
  const add = (rs: DnsRecord[]) => rs.forEach((r) => dns.set(r.id, r))
  for (const h of new Set(routes.map((r) => r.hostname))) {
    const zone = zones.find((z) => z.name === zoneFor(h, names))
    if (zone) add(await cf.recordsByName(zone.id, h))
  }
  for (const z of zones) for (const t of targets) add(await cf.recordsPointingAt(z.id, t))
  return [...dns.values()]
}
