// The Kubernetes API calls the manager makes, in-cluster, with its own ServiceAccount:
//   - list TunnelRoutes in its namespace, and write their status;
//   - read its settings ConfigMap and the Cloudflare API token Secret (both by name);
//   - read the logs of the pods in its namespace, if they are to be sent to a log collector (logs.ts);
//   - read and write ONE Secret: the cloudflared tunnel tokens, and, as annotations, what was last
//     written to each tunnel. Key `token` is the first tunnel's (the bundle's cloudflared reads it)
//     and never becomes another's: a cloudflared reads its token only when it starts, so that would
//     take its hostnames away at some later restart. Every other tunnel's key is `token-<tunnel id>`.
// RBAC (deploy/cloudflare-tunnel-manager.yaml in this repo) grants exactly that. The cluster CA is trusted
// via NODE_EXTRA_CA_CERTS; the ServiceAccount token is re-read per request (rotated).

import { readFileSync } from 'node:fs'
import type { Fetch } from './cloudflare.ts'
import type { Base, RouteSpec, RouteStatus } from './plan.ts'
import type { LogTarget } from './logs.ts'
import { API_SECRET, API_SECRET_KEY, badAddress, LOGS_KEY, SETTINGS_CONFIGMAP } from './settings.ts'

export const GROUP = 'tunnel.risingtidegroup.github.io'
export const VERSION = 'v1alpha1'
/** On the cloudflared token Secret: the tunnel whose token key `token` holds. */
export const TUNNEL_ID_ANNOTATION = `${GROUP}/tunnel-id`

/** Beside it: what we last wrote to that tunnel (to another: with `-<tunnel id>`), and tunnels no longer managed. */
const BASE_ANNOTATION = `${GROUP}/last-written`
const PREVIOUS_ANNOTATION = `${GROUP}/previous-tunnel-ids`
/** And the rules whose TunnelRoutes vanished all at once, by tunnel id. */
const MISSING_ANNOTATION = `${GROUP}/missing-routes`

/** Keys of rules, by tunnel id. */
export type Missing = Record<string, string[]>

export interface SecretState {
  /** The Secret exists and something else made it: not to be written. */
  notOurs: boolean
  /** The tunnel of key `token`. */
  primary: string | null
  /** What was last written to each tunnel, by id. None for the primary: a manager that kept no base. */
  bases: Record<string, Base>
  previous: string[]
  missing: Missing
}

/** Where a tunnel's token is in the Secret. */
export const tokenKey = (id: string, primary: string | null): string => (primary === null || primary === id ? 'token' : `token-${id}`)

export interface KubeConfig {
  server: string
  namespace: string
  tokenFile: string
}

export function inClusterConfig(env: Record<string, string | undefined> = process.env): KubeConfig {
  const host = env.KUBERNETES_SERVICE_HOST
  const port = env.KUBERNETES_SERVICE_PORT ?? '443'
  if (!host) throw new Error('not running in a cluster (KUBERNETES_SERVICE_HOST unset)')
  const sa = '/var/run/secrets/kubernetes.io/serviceaccount'
  const namespace = env.POD_NAMESPACE ?? readFileSync(`${sa}/namespace`, 'utf8').trim()
  return { server: `https://${host.includes(':') ? `[${host}]` : host}:${port}`, namespace, tokenFile: `${sa}/token` }
}

export interface Pod {
  name: string
  uid: string
  containers: { name: string; image: string; restarts: number }[]
}

interface SecretObject {
  data?: Record<string, string>
  metadata?: { resourceVersion?: string; labels?: Record<string, string>; annotations?: Record<string, string> }
}

/**
 * Marks a tunnel whose own routes are kept. A manager from before that existed would overwrite every
 * route of a tunnel it takes for its own; it does not recognise this one, so it refuses it instead.
 */
const KEPT = 'keep:'
const baseKey = (id: string, primary: string | null) => (id === primary ? BASE_ANNOTATION : `${BASE_ANNOTATION}-${id}`)
const bareId = (annotation: string | undefined): string | null => annotation?.replace(KEPT, '') ?? null

/** A Secret of that name can be somebody else's: their own cloudflared's token. An empty one has nothing to lose. */
const madeHere = (s: SecretObject | null): boolean =>
  s?.metadata?.labels?.['app.kubernetes.io/managed-by'] === 'cloudflare-tunnel-manager' ||
  s?.metadata?.annotations?.[TUNNEL_ID_ANNOTATION] !== undefined ||
  Object.keys(s?.data ?? {}).length === 0

export function makeKube(cfg: KubeConfig, doFetch: Fetch = (u, i) => fetch(u, i), readToken = () => readFileSync(cfg.tokenFile, 'utf8').trim()) {
  async function send(method: string, path: string, body?: unknown, contentType = 'application/json'): Promise<Response> {
    return doFetch(`${cfg.server}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${readToken()}`,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': contentType }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
  }

  const failed = (method: string, path: string, res: Response, parsed: unknown) =>
    new Error(`kube ${method} ${path.split('?')[0]} failed (${res.status}): ${(parsed as { message?: string } | null)?.message ?? res.statusText}`)

  async function call<T>(method: string, path: string, body?: unknown, contentType = 'application/json'): Promise<{ status: number; body: T | null }> {
    const res = await send(method, path, body, contentType)
    const parsed = (await res.json().catch(() => null)) as T | null
    if (!res.ok && res.status !== 404) throw failed(method, path, res, parsed)
    return { status: res.status, body: parsed }
  }

  const ns = encodeURIComponent(cfg.namespace)
  const secretPath = (name: string) => `/api/v1/namespaces/${ns}/secrets/${encodeURIComponent(name)}`
  async function getSecret(name: string): Promise<SecretObject | null> {
    const r = await call<SecretObject>('GET', secretPath(name))
    return r.status === 404 ? null : (r.body ?? {})
  }

  /** Change the token Secret, creating it if need be. Writes, and returns true, only if something changed. */
  async function editSecret(name: string, edit: (s: { data: Record<string, string>; annotations: Record<string, string> }) => void): Promise<boolean> {
    const cur = await getSecret(name)
    if (cur && !madeHere(cur)) throw new Error(`Secret ${name} was not created by this manager; left untouched`)
    const was = { data: cur?.data ?? {}, annotations: cur?.metadata?.annotations ?? {} }
    const next = structuredClone(was)
    edit(next)
    if (JSON.stringify(next) === JSON.stringify(was)) return false
    await call(cur ? 'PUT' : 'POST', cur ? secretPath(name) : `/api/v1/namespaces/${ns}/secrets`, {
      apiVersion: 'v1',
      kind: 'Secret',
      type: 'Opaque',
      metadata: {
        name,
        namespace: cfg.namespace,
        labels: { ...cur?.metadata?.labels, 'app.kubernetes.io/managed-by': 'cloudflare-tunnel-manager' },
        annotations: next.annotations,
        ...(cur?.metadata?.resourceVersion ? { resourceVersion: cur.metadata.resourceVersion } : {}),
      },
      data: next.data,
    })
    return true
  }

  const routesPath = `/apis/${GROUP}/${VERSION}/namespaces/${ns}/tunnelroutes`

  return {
    /** Throws unless the answer is a list: whatever is missing from it loses its rules and DNS records. */
    async listRoutes(): Promise<RouteSpec[]> {
      const r = await call<{ items?: { metadata: { name: string }; spec?: { hostname?: string; service?: string; path?: string; tunnel?: string; originRequest?: Record<string, unknown> } }[] }>(
        'GET',
        routesPath,
      )
      if (r.status === 404) {
        throw new Error(`the TunnelRoute definition (tunnelroutes.${GROUP}) is missing from the cluster, so the hostnames could not be read and nothing was changed`)
      }
      const items = r.body?.items
      if (!Array.isArray(items)) throw new Error('the answer to listing the TunnelRoutes was not a list, so nothing was changed')
      return items.map((i) => ({
        name: i.metadata.name,
        hostname: String(i.spec?.hostname ?? '').toLowerCase(),
        service: String(i.spec?.service ?? ''),
        ...(i.spec?.path ? { path: String(i.spec.path) } : {}),
        ...(i.spec?.tunnel ? { tunnel: String(i.spec.tunnel).toLowerCase() } : {}),
        ...(i.spec?.originRequest ? { originRequest: i.spec.originRequest } : {}),
      }))
    },

    async setStatus(name: string, status: RouteStatus): Promise<void> {
      const write = (s: RouteStatus) =>
        call(
          'PATCH',
          `${routesPath}/${encodeURIComponent(name)}/status`,
          { status: { ...s, lastReconciled: new Date().toISOString() } },
          'application/merge-patch+json',
        )
      try {
        await write(status)
      } catch (e) {
        // A TunnelRoute definition from before Waiting existed.
        if (status.state !== 'Waiting' || !(e as Error).message.includes('(422)')) throw e
        await write({ ...status, state: 'Conflict' })
      }
    },

    /** The settings ConfigMap's data, or null if it does not exist. */
    async readSettings(): Promise<Record<string, string> | null> {
      const r = await call<{ data?: Record<string, string> }>('GET', `/api/v1/namespaces/${ns}/configmaps/${SETTINGS_CONFIGMAP}`)
      return r.status === 404 ? null : (r.body?.data ?? {})
    },

    /** The Cloudflare API token, or null if its Secret or key is missing. Never logged. */
    async readApiToken(): Promise<string | null> {
      const r = await call<{ data?: Record<string, string> }>('GET', `/api/v1/namespaces/${ns}/secrets/${API_SECRET}`)
      const b64 = r.status === 404 ? undefined : r.body?.data?.[API_SECRET_KEY]
      const token = b64 ? Buffer.from(b64, 'base64').toString('utf8').trim() : ''
      return token || null
    },

    /** Where logs go, or null if that is off. The key is never logged. */
    async readLogTarget(): Promise<LogTarget | null> {
      const b64 = (await getSecret(API_SECRET))?.data?.[LOGS_KEY]
      if (!b64) return null
      let saved: { url?: unknown; key?: unknown }
      try {
        saved = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as typeof saved
      } catch {
        throw new Error(`key ${LOGS_KEY} of Secret ${API_SECRET} is not JSON`)
      }
      const url = String(saved?.url ?? '').trim()
      const key = String(saved?.key ?? '').trim()
      const bad = badAddress(url) ?? (/^[\x21-\x7e]+$/.test(key) ? null : 'the API key is missing or has characters that no key has')
      if (bad) throw new Error(`The log collector: ${bad}`)
      const lines = (await this.readSettings())?.LOG_CLOUDFLARED
      return { url, key, cloudflared: lines === 'off' || lines === 'problems' ? lines : 'all' }
    },

    /** The pods of the manager's own namespace. */
    async listPods(): Promise<Pod[]> {
      const r = await call<{ items?: { metadata: { name: string; uid: string }; spec?: { containers?: { name: string; image?: string }[] }; status?: { containerStatuses?: { name: string; restartCount?: number }[] } }[] }>('GET', `/api/v1/namespaces/${ns}/pods`)
      return (r.body?.items ?? []).map((p) => ({
        name: p.metadata.name,
        uid: p.metadata.uid,
        containers: (p.spec?.containers ?? []).map((c) => ({
          name: c.name,
          image: c.image ?? '',
          restarts: p.status?.containerStatuses?.find((s) => s.name === c.name)?.restartCount ?? 0,
        })),
      }))
    },

    /** A container's log from a time on, each line with its time; `previous`: of the run before its last restart. */
    async podLog(pod: string, container: string, since: string, limitBytes: number, previous = false): Promise<string> {
      const q = new URLSearchParams({ container, timestamps: 'true', sinceTime: since, limitBytes: String(limitBytes), ...(previous ? { previous: 'true' } : {}) })
      const path = `/api/v1/namespaces/${ns}/pods/${encodeURIComponent(pod)}/log?${q}`
      const res = await send('GET', path)
      if (res.ok) return res.text()
      if (res.status === 404) return '' // gone meanwhile
      throw failed('GET', path, res, await res.json().catch(() => null))
    },

    async secretState(name: string): Promise<SecretState> {
      const r = await getSecret(name)
      const a = r?.metadata?.annotations ?? {}
      const primary = bareId(a[TUNNEL_ID_ANNOTATION])
      const bases: Record<string, Base> = {}
      for (const [k, v] of Object.entries(a)) {
        const id = k === BASE_ANNOTATION ? primary : k.startsWith(`${BASE_ANNOTATION}-`) ? k.slice(BASE_ANNOTATION.length + 1) : null
        if (id) bases[id] = JSON.parse(v) as Base
      }
      return { notOurs: r !== null && !madeHere(r), primary, bases, previous: (a[PREVIOUS_ANNOTATION] ?? '').split(',').filter(Boolean), missing: JSON.parse(a[MISSING_ANNOTATION] ?? '{}') as Missing }
    },

    /** Record what was written to a tunnel. Only if it changed. */
    saveBase(name: string, tunnelId: string, base: Base): Promise<boolean> {
      const text = JSON.stringify(Object.fromEntries(Object.entries(base).sort(([a], [b]) => (a < b ? -1 : 1))))
      return editSecret(name, (s) => void (s.annotations[baseKey(tunnelId, bareId(s.annotations[TUNNEL_ID_ANNOTATION]))] = text))
    },

    /** Remember which rules are kept without a TunnelRoute. Only if it changed. */
    saveMissing(name: string, missing: Missing): Promise<boolean> {
      return editSecret(name, ({ annotations: a }) => {
        if (Object.keys(missing).length) a[MISSING_ANNOTATION] = JSON.stringify(missing)
        else delete a[MISSING_ANNOTATION]
      })
    },

    /** Store a tunnel's token. True if it changed. `keep`: the tunnel has routes of its own (see KEPT). */
    saveToken(name: string, tunnelId: string, token: string, keep = false): Promise<boolean> {
      return editSecret(name, ({ data, annotations: a }) => {
        const primary = bareId(a[TUNNEL_ID_ANNOTATION])
        data[tokenKey(tunnelId, primary)] = Buffer.from(token, 'utf8').toString('base64')
        if (primary !== null) return
        a[TUNNEL_ID_ANNOTATION] = `${keep ? KEPT : ''}${tunnelId}`
        const base = a[baseKey(tunnelId, null)]
        if (base !== undefined) a[BASE_ANNOTATION] = base
        delete a[baseKey(tunnelId, null)]
      })
    },

    /** Drop what is kept for tunnels that are no longer managed. The primary's token stays: a cloudflared may run with it. */
    forgetOthers(name: string, managed: string[]): Promise<boolean> {
      return editSecret(name, ({ data, annotations: a }) => {
        const gone = new Set<string>()
        for (const [o, prefix] of [[data, 'token-'], [a, `${BASE_ANNOTATION}-`]] as const) {
          for (const k of Object.keys(o)) {
            const id = k.slice(prefix.length)
            if (k.startsWith(prefix) && !managed.includes(id)) (gone.add(id), delete o[k])
          }
        }
        if (gone.size) a[PREVIOUS_ANNOTATION] = [...new Set([...(a[PREVIOUS_ANNOTATION] ?? '').split(',').filter(Boolean), ...gone])].join(',')
      })
    },
  }
}

export type Kube = ReturnType<typeof makeKube>
