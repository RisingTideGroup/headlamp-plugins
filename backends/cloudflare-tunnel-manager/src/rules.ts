// The route rules: what a TunnelRoute may say. Shared, unchanged, by the manager (plan.ts
// marks a route that breaks them Invalid) and by the Headlamp plugin (plugins/cloudflare-tunnel,
// whose form refuses the same input). No imports, so both a Node and a browser build use it.
// The CRD's patterns (deploy/cloudflare-tunnel-manager.yaml) are the server-side backstop.

export interface RouteSpec {
  name: string
  hostname: string
  service: string
  path?: string
}

/**
 * A route may send traffic only to a namespace carrying this label (value "true"). Only people
 * who may label namespaces (normally cluster-admins) can make a namespace publishable, so a
 * route author cannot expose an arbitrary namespace. deploy/ labels `headlamp`.
 */
export const EXPOSABLE_LABEL = 'tunnel.risingtidegroup.github.io/exposable'
export const EXPOSABLE_SELECTOR = `${EXPOSABLE_LABEL}=true`

const HOST_RE = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const SERVICE_RE = /^https?:\/\/[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\.[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\.svc\.cluster\.local:\d{1,5}$/

/** The zone a hostname belongs to, from the allowed list (longest match), or null. */
export function zoneFor(hostname: string, zones: string[]): string | null {
  const bare = hostname.startsWith('*.') ? hostname.slice(2) : hostname
  let best: string | null = null
  for (const z of zones) {
    if ((bare === z || bare.endsWith(`.${z}`)) && (!best || z.length > best.length)) best = z
  }
  return best
}

/** The namespace a route's service URL points into, or null (http_status:404, or not a service URL). */
export function serviceNamespace(service: string): string | null {
  return SERVICE_RE.test(service) ? (service.split('//')[1]!.split('.')[1] ?? null) : null
}

export function validateRoute(r: RouteSpec, zones: string[]): string | null {
  if (!HOST_RE.test(r.hostname)) return `hostname "${r.hostname}" is not a valid DNS name`
  if (!zoneFor(r.hostname, zones)) return `hostname "${r.hostname}" is not in an allowed zone (${zones.join(', ')})`
  if (r.service !== 'http_status:404' && !SERVICE_RE.test(r.service)) {
    return `service "${r.service}" must be http(s)://<service>.<namespace>.svc.cluster.local:<port>`
  }
  if (r.path !== undefined && r.path !== '' && (r.path.length > 200 || /[\s]/.test(r.path))) {
    return 'path must be a regular expression without whitespace, at most 200 characters'
  }
  return null
}
