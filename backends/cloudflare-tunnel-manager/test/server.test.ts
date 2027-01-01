import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { CloudflareError, type Cloudflare } from '../src/cloudflare.ts'
import { makeHandler, type ServerDeps } from '../src/server.ts'

const ACCT = 'fb5d0e8640b72b5cf3da11b57995ec42'

async function serve(deps: ServerDeps): Promise<{ url: string; server: Server }> {
  const server = createServer(makeHandler(deps))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server }
}

function deps(opts: { token?: string | null; settings?: Record<string, string> | null; failCf?: boolean } = {}) {
  const seen: { token: string; accountId: string }[] = []
  let kicks = 0
  const fixes: unknown[] = []
  const d: ServerDeps = {
    kube: {
      async readSettings() { return opts.settings === undefined ? { CLOUDFLARE_ACCOUNT_ID: ACCT, TUNNEL_NAME: 'dev' } : opts.settings },
      async readApiToken() { return opts.token === undefined ? 'SECRET-TOKEN' : opts.token },
    },
    logs: {
      async state() { return { url: 'https://logs.example.org/x', cloudflared: 'all' as const, lastSentAt: null, error: '', waiting: 0 } },
      async test() { return { ok: false, message: 'refused', dropped: [] } },
    },
    tokenSecretName: 'cloudflared-token',
    lastPass: () => null,
    kick: async (fix) => { kicks++; if (fix) fixes.push(fix) },
    cloudflare: (c) => {
      seen.push(c)
      return {
        async listAccounts() { if (opts.failCf) throw new CloudflareError('Cloudflare GET /accounts failed (403): Authentication error', 403); return [{ id: ACCT, name: 'NIS' }] },
        async listZones() { return [{ id: 'z1', name: 'example.org' }] },
        async listTunnels() { return [{ id: 't-ours', name: 'dev', status: 'healthy' }, { id: 't-easypanel', name: 'EasyPanel', status: 'healthy' }] },
        async getIngress(id: string) { return id === 't-easypanel' ? [{ hostname: 'a.example.org', service: 'http://x:80' }, { service: 'http_status:404' }] : [] },
      } as unknown as Cloudflare
    },
  }
  return { d, seen, fixes, kicks: () => kicks }
}

test('status: never contains the token; reports what is missing', async () => {
  const { d } = deps({ token: null, settings: null })
  const { url, server } = await serve(d)
  try {
    const text = await (await fetch(`${url}/api/status`)).text()
    assert.ok(!text.includes('SECRET-TOKEN'))
    const s = JSON.parse(text)
    assert.equal(s.configured, false)
    assert.equal(s.tokenSet, false)
    assert.deepEqual(s.missing, ['the Cloudflare API token', 'CLOUDFLARE_ACCOUNT_ID', 'a tunnel'])
  } finally { server.close() }
})

test('accounts, zones and tunnels come from Cloudflare with the saved token; tunnels show their existing routes', async () => {
  const { d, seen } = deps()
  const { url, server } = await serve(d)
  try {
    assert.deepEqual(await (await fetch(`${url}/api/accounts`)).json(), [{ id: ACCT, name: 'NIS' }])
    assert.deepEqual(await (await fetch(`${url}/api/zones?account=${ACCT}`)).json(), [{ id: 'z1', name: 'example.org' }])
    const tunnels = await (await fetch(`${url}/api/tunnels?account=${ACCT}`)).json()
    assert.deepEqual(tunnels, [
      { id: 't-ours', name: 'dev', status: 'healthy', local: false, hostnames: [] },
      { id: 't-easypanel', name: 'EasyPanel', status: 'healthy', local: false, hostnames: ['a.example.org'] },
    ])
    assert.ok(seen.every((c) => c.token === 'SECRET-TOKEN'))
  } finally { server.close() }
})

test('bad input, no token and Cloudflare errors map to 400 / 409 / 502 without the token', async () => {
  const { url, server } = await serve(deps().d)
  const noToken = await serve(deps({ token: null }).d)
  const cfFails = await serve(deps({ failCf: true }).d)
  try {
    assert.equal((await fetch(`${url}/api/zones?account=nis`)).status, 400)
    assert.equal((await fetch(`${url}/api/nope`)).status, 404)
    assert.equal((await fetch(`${noToken.url}/api/accounts`)).status, 409)
    const r = await fetch(`${cfFails.url}/api/accounts`)
    assert.equal(r.status, 502)
    assert.ok(!(await r.text()).includes('SECRET-TOKEN'))
  } finally { server.close(); noToken.server.close(); cfFails.server.close() }
})

test('POST /api/reconcile runs a pass; GET does not', async () => {
  const { d, kicks } = deps()
  const { url, server } = await serve(d)
  try {
    assert.equal((await fetch(`${url}/api/reconcile`)).status, 404)
    assert.equal((await fetch(`${url}/api/reconcile`, { method: 'POST' })).status, 200)
    assert.equal(kicks(), 1)
    assert.deepEqual(await (await fetch(`${url}/api/logs/test`, { method: 'POST' })).json(), { ok: false, message: 'refused', dropped: [] })
    assert.equal((await (await fetch(`${url}/api/status`)).json() as { logs: { url: string } }).logs.url, 'https://logs.example.org/x')
  } finally { server.close() }
})

test('POST /api/fix names the tunnel of a difference', async () => {
  const { d, fixes } = deps()
  const { url, server } = await serve(d)
  const id = 'd1dbfdc1-52a5-454f-8f75-e5a415db2289'
  const post = async (q: Record<string, string>) => (await fetch(`${url}/api/fix?${new URLSearchParams(q)}`, { method: 'POST' })).status
  try {
    assert.equal(await post({ tunnel: id, useCluster: 'a.example.org ' }), 200)
    assert.equal(await post({ pointHere: 'A.example.org' }), 200)
    assert.equal(await post({ tunnel: 'x', useCluster: 'a ' }), 400)
    assert.equal(await post({}), 400)
    assert.equal(await post({ pointHere: 'a.example.org', drop: 'a.example.org ' }), 400)
    assert.equal((await fetch(`${url}/api/fix?drop=a.example.org+&drop=b.example.org+%5E%2Fapi`, { method: 'POST' })).status, 200)
    assert.deepEqual(fixes, [{ useCluster: { tunnel: id, key: 'a.example.org ' } }, { pointHere: 'a.example.org' }, { drop: ['a.example.org ', 'b.example.org ^/api'] }])
  } finally { server.close() }
})
