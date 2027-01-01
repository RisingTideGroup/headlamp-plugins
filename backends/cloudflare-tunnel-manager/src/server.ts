// The manager's HTTP API, for the Headlamp plugin. The plugin reaches it only through the
// Kubernetes API server's service proxy, so every call is authorized by the caller's own RBAC
// (services/proxy on this Service); the NetworkPolicy admits nothing else.
//
//   GET  /healthz                      liveness
//   GET  /api/status                   settings (never the token), configured?, last pass
//   GET  /api/accounts                 accounts the saved token can act in
//   GET  /api/tunnels?account=<id>     that account's tunnels: status, routed hostnames
//   GET  /api/zones?account=<id>       that account's zones the token can see
//   GET  /api/routes?account=&tunnel=  one tunnel as it is in Cloudflare, before it is used
//   POST /api/reconcile                run a pass now (after Save), then return the status
//   POST /api/fix?tunnel=&useCluster=<key>  a difference: make Cloudflare match the TunnelRoutes
//   POST /api/fix?pointHere=<host>     point a hostname's CNAME at its route's tunnel
//   POST /api/fix?drop=<key>&drop=…    remove these rules from Cloudflare although every TunnelRoute is gone
//   POST /api/logs/test                send one event to the log collector, and say what became of it
//
// Cloudflare is called with the token saved in Secret `cloudflare-api`; the browser never
// sees it and api.cloudflare.com (which does not allow browser calls) is reached from here.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { CloudflareError, makeCloudflare, type Cloudflare, type Fetch } from './cloudflare.ts'
import type { Kube } from './kube.ts'
import type { Shipper } from './logs.ts'
import type { IngressRule, TunnelResult } from './plan.ts'
import { routedHostnames, type Fix } from './reconcile.ts'
import { isAccountId, isTunnelId, parseSettings, type LogState, type Settings } from './settings.ts'

export interface LastPass {
  at: string
  ok: boolean
  /** The default tunnel's, or what stopped the whole pass. */
  error: string
  /** The default tunnel. */
  tunnel: { id: string; name: string; status?: string } | null
  zones: string[]
  routes: number
  tunnels: TunnelResult[]
}

export interface TunnelRoutes {
  id: string
  name: string
  status: string
  /** Its routes are in a file beside its cloudflared, not here. */
  local: boolean
  rules: IngressRule[]
}

export interface Status {
  configured: boolean
  missing: string[]
  tokenSet: boolean
  /** The Secret that holds the tunnels' tokens: what a cloudflared made on the page reads. */
  tokenSecret: string
  settings: Settings
  lastPass: LastPass | null
  logs: LogState
}

export interface ServerDeps {
  logs: Pick<Shipper, 'state' | 'test'>
  kube: Pick<Kube, 'readSettings' | 'readApiToken'>
  tokenSecretName: string
  lastPass: () => LastPass | null
  /** Runs a reconcile pass (waits for one already running) and resolves when done. */
  kick: (fix?: Fix) => Promise<void>
  fetch?: Fetch
  cloudflare?: (cfg: { token: string; accountId: string }) => Cloudflare
}

class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function status(deps: ServerDeps): Promise<Status> {
  const parsed = parseSettings(await deps.kube.readSettings())
  const tokenSet = (await deps.kube.readApiToken()) !== null
  const missing = [...(tokenSet ? [] : ['the Cloudflare API token']), ...(parsed.ok ? [] : parsed.missing)]
  return { configured: missing.length === 0, missing, tokenSet, tokenSecret: deps.tokenSecretName, settings: parsed.settings, lastPass: deps.lastPass(), logs: await deps.logs.state() }
}

export function makeHandler(deps: ServerDeps) {
  const cfFor = async (accountId: string): Promise<Cloudflare> => {
    const token = await deps.kube.readApiToken()
    if (!token) throw new HttpError(409, 'Save the Cloudflare API token first.')
    const make = deps.cloudflare ?? ((c) => makeCloudflare(c, deps.fetch))
    return make({ token, accountId })
  }
  const account = (url: URL): string => {
    const a = (url.searchParams.get('account') ?? '').trim().toLowerCase()
    if (!isAccountId(a)) throw new HttpError(400, 'account must be a Cloudflare account id (32 hex characters)')
    return a
  }

  async function route(method: string, url: URL): Promise<unknown> {
    const key = `${method} ${url.pathname}`
    switch (key) {
      case 'GET /api/status':
        return status(deps)
      case 'GET /api/accounts':
        return (await cfFor('')).listAccounts()
      case 'GET /api/zones':
        return (await (await cfFor(account(url))).listZones()).map((z) => ({ id: z.id, name: z.name }))
      case 'GET /api/tunnels': {
        const cf = await cfFor(account(url))
        const tunnels = await cf.listTunnels()
        return Promise.all(
          tunnels.map(async (t) => ({
            id: t.id,
            name: t.name,
            status: t.status ?? '',
            local: t.config_src === 'local',
            hostnames: [...new Set(routedHostnames(await cf.getIngress(t.id).catch(() => [])))],
          })),
        )
      }
      case 'GET /api/routes': {
        const cf = await cfFor(account(url))
        const id = url.searchParams.get('tunnel') ?? ''
        if (!isTunnelId(id)) throw new HttpError(400, 'tunnel must be a tunnel id')
        const t = await cf.getTunnel(id)
        const out: TunnelRoutes = { id: t.id, name: t.name, status: t.status ?? '', local: t.config_src === 'local', rules: await cf.getIngress(id) }
        return out
      }
      case 'POST /api/fix': {
        const useCluster = url.searchParams.get('useCluster')
        const pointHere = url.searchParams.get('pointHere')
        const drop = url.searchParams.getAll('drop')
        if ([useCluster !== null, pointHere !== null, drop.length > 0].filter(Boolean).length !== 1) throw new HttpError(400, 'one of useCluster, pointHere and drop is needed')
        if (drop.length) await deps.kick({ drop })
        else if (useCluster !== null) {
          const tunnel = url.searchParams.get('tunnel') ?? deps.lastPass()?.tunnel?.id ?? ''
          if (!isTunnelId(tunnel)) throw new HttpError(400, 'tunnel must be a tunnel id')
          await deps.kick({ useCluster: { tunnel, key: useCluster } })
        } else await deps.kick({ pointHere: pointHere!.trim().toLowerCase() })
        return status(deps)
      }
      case 'POST /api/logs/test':
        return deps.logs.test()
      case 'POST /api/reconcile':
        await deps.kick()
        return status(deps)
      default:
        throw new HttpError(404, 'not found')
    }
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://manager')
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/healthz') {
      const last = deps.lastPass()
      // Liveness: the loop is alive. A failed pass is reported, not a reason to restart.
      return send(200, { ok: true, lastPassAt: last?.at ?? null })
    }
    try {
      send(200, await route(req.method ?? 'GET', url))
    } catch (e) {
      if (e instanceof HttpError) return send(e.status, { error: e.message })
      if (e instanceof CloudflareError) return send(502, { error: e.message })
      send(500, { error: 'internal error' })
    }
  }
}
