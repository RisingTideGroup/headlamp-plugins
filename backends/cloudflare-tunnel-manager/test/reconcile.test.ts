import { test } from 'node:test'
import assert from 'node:assert/strict'
import { newMemory, reconcile, type Fix } from '../src/reconcile.ts'
import { makeCloudflare, type Cloudflare, type Tunnel } from '../src/cloudflare.ts'
import { makeKube, type Kube } from '../src/kube.ts'
import { MANAGED_COMMENT, ruleKey, ruleValue, type DnsRecord, type IngressRule, type RouteSpec, type RouteStatus } from '../src/plan.ts'

const C404: IngressRule = { service: 'http_status:404' }
const NS = 'tunnel.risingtidegroup.github.io'

/** An API server that holds one Secret, behind the real client. */
function fakeKube(secret: Record<string, any> | null = null) {
  const store = { secret, writes: 0 }
  const kube = makeKube({ server: 'https://k', namespace: 'cloudflare-tunnel', tokenFile: '/x' }, async (_url, init) => {
    if (init.body) {
      store.secret = JSON.parse(String(init.body))
      store.writes++
    }
    return store.secret ? new Response(JSON.stringify(store.secret)) : new Response('{}', { status: 404 })
  }, () => 'sa-token')
  return { kube, store }
}
const token = (store: { secret: any }, key = 'token') => Buffer.from(store.secret?.data?.[key] ?? '', 'base64').toString()

interface FakeTunnel { ingress?: IngressRule[]; connectors?: number; local?: boolean; broken?: boolean }

/** Cloudflare and a cluster. `go` runs a pass, `seconds` after the last one. */
function world(opts: { tunnels?: Record<string, FakeTunnel>; settings?: { id?: string; name?: string; run?: boolean }[]; routes?: RouteSpec[]; dns?: [string, string, string?][]; secret?: Record<string, any> }) {
  const tunnels = Object.fromEntries(Object.entries(opts.tunnels ?? {}).map(([id, t]) => [id, { ingress: [C404], connectors: 1, ...t }])) as Record<string, Required<Pick<FakeTunnel, 'ingress' | 'connectors'>> & FakeTunnel>
  const w = {
    tunnels,
    routes: opts.routes ?? [],
    listRoutes: async (): Promise<RouteSpec[]> => w.routes,
    settings: (opts.settings ?? [{ id: 't1', run: true }]).map((t) => ({ id: t.id ?? '', name: t.name ?? '', run: !!t.run })),
    dns: (opts.dns ?? []).map(([name, to, comment]) => ({ id: name, zoneId: 'z1', name, type: 'CNAME', content: `${to}.cfargotunnel.com`, comment })) as DnsRecord[],
    statuses: {} as Record<string, RouteStatus>,
    writes: [] as string[],
    ...fakeKube(opts.secret ?? null),
    at: 1e12,
    memory: newMemory(),
    hosts: (id: string) => tunnels[id]!.ingress.map((r) => r.hostname ?? '*'),
    dnsOf: (name: string) => w.dns.find((d) => d.name === name)?.content.split('.')[0],
    async go(seconds = 5, fix: Fix = {}) {
      w.at += seconds * 1000
      const kube = { ...w.kube, listRoutes: w.listRoutes, setStatus: async (n: string, s: RouteStatus) => void (w.statuses[n] = s) } as Kube
      return reconcile({ accountId: 'a'.repeat(32), tunnels: w.settings, tunnelId: '', tunnelName: '', zones: ['example.org'], tokenSecretName: 's' }, cf, kube, undefined, fix, w.memory, w.at)
    },
  }
  const get = (id: string): Tunnel => {
    const t = tunnels[id]
    if (!t || t.broken) throw new Error('Cloudflare GET failed (500)')
    return { id, name: `n-${id}`, config_src: t.local ? 'local' : 'cloudflare', status: 'healthy' }
  }
  const cf = {
    async findTunnel(name: string) { return tunnels[name.replace('n-', '')] ? get(name.replace('n-', '')) : null },
    async getTunnel(id: string) { return get(id) },
    async createTunnel(name: string) { w.writes.push(`tunnel ${name}`); tunnels[name] = { ingress: [], connectors: 0 }; return { id: name, name } },
    async tunnelToken(id: string) { return `tok-${id}` },
    async getIngress(id: string) { return tunnels[id]!.ingress },
    async putIngress(id: string, ing: IngressRule[]) { w.writes.push(`rules ${id}`); tunnels[id]!.ingress = ing },
    async listZones() { return [{ id: 'z1', name: 'example.org' }, { id: 'z2', name: 'example.net' }] },
    async recordsByName(_z: string, n: string) { return w.dns.filter((d) => d.name === n) },
    async recordsPointingAt(_z: string, t: string) { return w.dns.filter((d) => d.content === t) },
    async createCname(z: string, name: string, t: string) { w.writes.push(`create ${name}`); w.dns.push({ id: name, zoneId: z, name, type: 'CNAME', content: t, comment: MANAGED_COMMENT }) },
    async connectors(id: string) { return tunnels[id]!.connectors },
    async pointRecord(_z: string, id: string, t: string) { if (id.startsWith('locked')) throw new Error('Cloudflare PATCH failed (403)'); w.writes.push(`point ${id}`); w.dns = w.dns.map((d) => (d.id === id ? { ...d, content: t, comment: MANAGED_COMMENT } : d)) },
    async deleteRecord(_z: string, id: string) { w.writes.push(`delete ${id}`); w.dns = w.dns.filter((d) => d.id !== id) },
  } as unknown as Cloudflare
  return w
}

const route = (name: string, tunnel?: string, service = `http://${name}.apps.svc.cluster.local:80`): RouteSpec => ({ name, hostname: `${name}.example.org`, service, ...(tunnel ? { tunnel } : {}) })
const rule = (name: string, service = `http://${name}.apps.svc.cluster.local:80`): IngressRule => ({ hostname: `${name}.example.org`, service })
/** The token Secret as an earlier manager left it. */
const wrote = (id: string, rules: IngressRule[] | null, previous = '') => ({
  metadata: { resourceVersion: '1', annotations: { [`${NS}/tunnel-id`]: id, [`${NS}/previous-tunnel-ids`]: previous, ...(rules ? { [`${NS}/last-written`]: JSON.stringify(Object.fromEntries(rules.map((r) => [ruleKey(r), ruleValue(r)]))) } : {}) } },
  data: { token: Buffer.from(`tok-${id}`).toString('base64') },
})

test('first pass: creates the tunnel, stores its token, rules and DNS; a later pass changes nothing', async () => {
  const w = world({ settings: [{ name: 'dev', run: true }], routes: [route('portal'), { ...route('proxy'), hostname: '*.example.org' }] })
  const r = await w.go()
  assert.equal(token(w.store), 'tok-dev')
  assert.deepEqual(w.hosts('dev'), ['portal.example.org', '*.example.org', '*'])
  assert.deepEqual(w.dns.map((d) => d.name).sort(), ['*.example.org', 'portal.example.org'])
  assert.equal(w.statuses.portal!.state, 'Waiting', 'nothing serves it yet')
  assert.match(w.statuses.portal!.message, /no cloudflared is connected/)
  assert.equal(r.tunnels[0]!.tokenKey, 'token')
  w.tunnels.dev!.connectors = 1
  w.writes.length = w.store.writes = 0
  await w.go()
  assert.equal(w.statuses.portal!.state, 'Ready')
  assert.deepEqual([w.writes, w.store.writes], [[], 0])
})

test('removing a route removes its rule and its (managed) DNS record', async () => {
  const w = world({ tunnels: { t1: {} }, routes: [route('a'), route('b')] })
  await w.go()
  w.routes = [route('a')]
  await w.go()
  assert.deepEqual(w.hosts('t1'), ['a.example.org', '*'])
  assert.deepEqual(w.dns.map((d) => d.name), ['a.example.org'])
})

test('routes that cannot be read stop the pass with nothing changed', async () => {
  const w = world({ tunnels: { t1: {} }, routes: [route('a'), route('b')] })
  await w.go()
  const was = structuredClone([w.tunnels, w.dns, w.store.secret])
  w.writes.length = w.store.writes = 0
  // From here on the real client reads the answer of the API server.
  let answer: () => Response = () => new Response()
  w.listRoutes = makeKube({ server: 'https://k', namespace: 'n', tokenFile: '/x' }, async () => answer(), () => 'sa').listRoutes
  for (const [reply, why] of [
    [() => new Response('404 page not found\n', { status: 404 }), /TunnelRoute definition .* is missing.*nothing was changed/],
    [() => new Response('{"kind":"Status","code":404}', { status: 404 }), /TunnelRoute definition .* is missing/],
    [() => new Response('{"items":[{"meta'), /not a list.*nothing was changed/],
    [() => new Response('{}'), /not a list/],
    [() => new Response('{"items":null}'), /not a list/],
  ] as const) {
    answer = reply
    await assert.rejects(w.go(), why)
    assert.deepEqual([w.writes, w.store.writes], [[], 0])
    assert.deepEqual([w.tunnels, w.dns, w.store.secret], was)
  }
})

test('when every route is gone at once, what was written stays until it is restored or removed', async () => {
  const routes = [{ ...route('a'), path: '^/api', originRequest: { noTLSVerify: true } }, route('b'), route('c', 't2')]
  const w = world({ tunnels: { t1: { ingress: [rule('theirs'), C404] }, t2: {} }, settings: [{ id: 't1', run: true }, { id: 't2' }], routes })
  await w.go()
  const was = structuredClone([w.hosts('t1'), w.hosts('t2'), w.dns])
  const now = () => [w.hosts('t1'), w.hosts('t2'), w.dns]
  const missing = (r: { tunnels: { missing: { key: string }[] }[] }) => r.tunnels.map((t) => t.missing.map((m) => m.key))
  w.writes.length = 0
  w.routes = []
  for (let i = 0; i < 2; i++) {
    const r = await w.go()
    assert.deepEqual(missing(r), [['a.example.org ^/api', 'b.example.org '], ['c.example.org ']])
    assert.deepEqual(r.tunnels[0]!.missing[0]!.rule, { hostname: 'a.example.org', path: '^/api', service: routes[0]!.service, originRequest: { noTLSVerify: true } })
  }
  // One comes back, and a new one is added; a restart in between forgets nothing.
  w.memory = newMemory()
  w.routes = [routes[1]!, route('new')]
  assert.deepEqual(missing(await w.go()), [['a.example.org ^/api'], ['c.example.org ']])
  assert.deepEqual(w.writes, ['rules t1', 'create new.example.org'])
  // Removing one of the others is ordinary.
  w.routes = [routes[1]!]
  await w.go()
  assert.deepEqual(now(), was)
  // Somebody decides about one; the other is restored.
  assert.deepEqual(missing(await w.go(5, { drop: ['c.example.org '] })), [['a.example.org ^/api'], []])
  assert.deepEqual([w.hosts('t2'), w.dnsOf('c.example.org'), w.hosts('t1').length], [['*'], undefined, 4])
  w.routes = routes.slice(0, 2)
  w.writes.length = 0
  assert.deepEqual(missing(await w.go()), [[], []])
  assert.deepEqual([w.writes, w.statuses.a!.state], [[], 'Ready'])
  assert.equal(w.store.secret!.metadata.annotations[`${NS}/missing-routes`], undefined)
  // The last ones, removed on purpose: nothing asks again.
  w.routes = []
  await w.go(5, { drop: ['a.example.org ^/api', 'b.example.org '] })
  assert.deepEqual([w.hosts('t1'), w.dns], [['theirs.example.org', '*'], []])
  w.writes.length = 0
  assert.deepEqual([missing(await w.go()), w.writes], [[[], []], []])
})

test('a missing hostname stays untouched when its rule or its tunnel cannot be seen either', async () => {
  const w = world({ tunnels: { t1: {} }, routes: [route('a'), route('b')] })
  await w.go()
  w.routes = []
  w.tunnels.t1!.broken = true
  assert.equal((await w.go()).tunnels[0]!.missing.length, 2)
  w.tunnels.t1!.broken = false
  w.tunnels.t1!.ingress = [C404]
  w.routes = [route('b')]
  const r = await w.go()
  assert.deepEqual(r.tunnels[0]!.missing.map((m) => m.key), ['a.example.org '])
  assert.deepEqual(w.dns.map((d) => d.name).sort(), ['a.example.org', 'b.example.org'])
})

test('a hostname between two tunnels is missing from one of them only', async () => {
  const w = world({ tunnels: { t1: {}, t2: {} }, settings: [{ id: 't1' }, { id: 't2' }], routes: [route('a')] })
  await w.go()
  w.routes = [route('a', 't2')]
  await w.go()
  w.routes = []
  assert.deepEqual((await w.go()).tunnels.map((t) => t.missing.length), [1, 0])
  assert.equal(w.dnsOf('a.example.org'), 't1')
})

test('a tunnel keeps the routes it has, pass after pass, until somebody says otherwise', async () => {
  const theirs = [{ ...rule('app', 'http://web:80'), originRequest: { noTLSVerify: true } }, C404]
  const w = world({ tunnels: { t1: { ingress: theirs } } })
  for (let i = 0; i < 2; i++) assert.deepEqual((await w.go()).tunnels[0]!.differences.map((d) => [d.kind, d.key]), [['unknown', 'app.example.org ']])
  assert.deepEqual([w.hosts('t1'), w.writes], [['app.example.org', '*'], []])
  assert.equal(w.store.secret!.metadata.annotations[`${NS}/tunnel-id`], 'keep:t1', 'a manager that would overwrite them refuses it')
  await w.go(5, { useCluster: { tunnel: 't2', key: 'app.example.org ' } })
  assert.equal(w.tunnels.t1!.ingress.length, 2, 'not for another tunnel')
  await w.go(5, { useCluster: { tunnel: 't1', key: 'app.example.org ' } })
  assert.deepEqual(w.tunnels.t1!.ingress, [C404])
})

test('a token is fetched only for a tunnel we run, each under its own key', async () => {
  const w = world({ tunnels: { t1: { ingress: [rule('x'), C404] }, t2: {}, t3: {} }, settings: [{ id: 't1' }, { id: 't2', run: true }, { id: 't3', run: true }] })
  const r = await w.go()
  assert.deepEqual(Object.keys(w.store.secret!.data), ['token', 'token-t3'])
  assert.deepEqual([token(w.store), token(w.store, 'token-t3')], ['tok-t2', 'tok-t3'])
  assert.deepEqual(r.tunnels.map((t) => t.tokenKey), [null, 'token', 'token-t3'])
  // Running the first as well must not take the key away from the second's cloudflared.
  w.settings[0]!.run = true
  await w.go()
  assert.deepEqual([token(w.store), token(w.store, 'token-t1')], ['tok-t2', 'tok-t1'])
  // No longer managed: its token goes; the key that cloudflared pods were made with stays.
  w.settings = [{ id: 't1', name: '', run: true }]
  await w.go()
  assert.deepEqual(Object.keys(w.store.secret!.data), ['token', 'token-t1'])
  assert.deepEqual((await w.kube.secretState('s')).previous, ['t3'])
})

test('moving a hostname: every step leaves a tunnel that can answer', async () => {
  const w = world({ tunnels: { t1: {}, t2: {} }, settings: [{ id: 't1' }, { id: 't2' }], routes: [route('a'), { ...route('a'), name: 'a-api', path: '^/api' }, route('b')] })
  await w.go()
  await w.go()
  // Two routes, changed one after the other, with a pass in between.
  w.routes = [route('a', 't2'), w.routes[1]!, w.routes[2]!]
  await w.go()
  assert.equal(w.tunnels.t1!.ingress.filter((r) => r.hostname === 'a.example.org').length, 2)
  w.routes = [route('a', 't2'), { ...route('a', 't2'), name: 'a-api', path: '^/api' }, w.routes[2]!]
  const r = await w.go()
  assert.deepEqual([r.again, w.dnsOf('a.example.org'), w.statuses.a!.state], [true, 't1', 'Waiting'])
  assert.deepEqual(w.hosts('t2'), ['a.example.org', 'a.example.org', '*'])
  await w.go()
  assert.deepEqual([w.dnsOf('a.example.org'), w.statuses.a!.state], ['t2', 'Ready'])
  assert.deepEqual(w.hosts('t1'), ['a.example.org', 'a.example.org', 'b.example.org', '*'], 'requests may still arrive here')
  await w.go(30)
  assert.equal(w.hosts('t1').length, 4)
  const last = await w.go(40)
  assert.deepEqual(w.hosts('t1'), ['b.example.org', '*'])
  assert.deepEqual(last.tunnels.map((t) => t.differences), [[], []])
  assert.equal(w.dnsOf('b.example.org'), 't1')
})

test('moving to a tunnel nobody serves waits, and the hostname stays where it works', async () => {
  const w = world({ tunnels: { t1: {}, t2: { connectors: 0 } }, settings: [{ id: 't1' }, { id: 't2' }], routes: [route('a')] })
  await w.go()
  w.routes = [route('a', 't2')]
  for (let i = 0; i < 3; i++) await w.go(100)
  assert.deepEqual([w.dnsOf('a.example.org'), w.hosts('t1')], ['t1', ['a.example.org', '*']])
  assert.match(w.statuses.a!.message, /still on n-t1: it moves once a cloudflared is connected to tunnel n-t2/)
  w.tunnels.t2!.connectors = 1
  await w.go()
  assert.equal(w.dnsOf('a.example.org'), 't2')
})

test("after an older manager changed the cluster's tunnel, what it left behind follows", async () => {
  // The settings say t1, somebody else's cloudflared serves it, and our hostname is still on t0.
  const w = world({
    tunnels: { t1: { ingress: [rule('web'), rule('headlamp'), C404] }, t0: { ingress: [rule('headlamp'), C404], connectors: 0 } },
    secret: wrote('keep:t1', [rule('web'), rule('headlamp'), C404], 't0'), routes: [route('web'), route('headlamp')],
    dns: [['web.example.org', 't1'], ['headlamp.example.org', 't0', MANAGED_COMMENT]],
  })
  await w.go()
  assert.deepEqual([w.dnsOf('headlamp.example.org'), w.statuses.headlamp!.state, w.statuses.web!.state], ['t1', 'Ready', 'Ready'])
  assert.deepEqual(w.writes, ['point headlamp.example.org'], 'and nothing else changed')
})

test('the first pass after a manager that kept no record takes what is there for our own', async () => {
  const w = world({ tunnels: { t1: { ingress: [rule('old'), C404] } }, secret: wrote('t1', null), routes: [route('a')] })
  assert.deepEqual((await w.go()).tunnels[0]!.differences, [])
  assert.deepEqual(w.hosts('t1'), ['a.example.org', '*'])
})

test('one tunnel that fails, or keeps its routes in a file, does not stop the others', async () => {
  const w = world({ tunnels: { t1: { broken: true }, t2: {}, t3: { local: true } }, settings: [{ id: 't1', run: true }, { id: 't2' }, { id: 't3', run: true }], routes: [route('a'), route('b', 't2'), route('c', 't3')] })
  const r = await w.go()
  assert.match(r.tunnels[0]!.error, /500/)
  assert.match(r.tunnels[2]!.error, /configuration file/)
  assert.deepEqual(w.writes, ['rules t2', 'create b.example.org'])
  assert.deepEqual(Object.keys(w.statuses), ['b'])
  assert.deepEqual(w.store.secret!.data, {})
})

test("a record that is not ours blocks its route and is not touched, unless asked", async () => {
  const w = world({ tunnels: { t1: {} }, routes: [route('a')], dns: [['a.example.org', 'other']] })
  const r = await w.go()
  assert.deepEqual(r.tunnels[0]!.elsewhere, [{ route: 'a', hostname: 'a.example.org', content: 'other.cfargotunnel.com' }])
  assert.deepEqual([w.statuses.a!.state, w.writes], ['Conflict', []])
  assert.equal((await w.go(5, { pointHere: 'a.example.org' })).again, true, 'its rule first')
  await w.go()
  assert.deepEqual([w.dnsOf('a.example.org'), w.statuses.a!.state], ['t1', 'Ready'])
})

test('a new route does not take a hostname from another managed tunnel that serves it by hand', async () => {
  const w = world({ tunnels: { t1: { ingress: [rule('a', 'http://hand:80'), C404] }, t2: {} }, settings: [{ id: 't1' }, { id: 't2' }], routes: [route('a', 't2')], dns: [['a.example.org', 't1']] })
  for (let i = 0; i < 3; i++) await w.go()
  assert.deepEqual([w.dnsOf('a.example.org'), w.statuses.a!.state], ['t1', 'Conflict'])
})

test('a record that cannot be changed says so, and does not stop the others', async () => {
  const w = world({ tunnels: { t1: {} }, secret: wrote('t1', [C404], 't0'), routes: [route('locked'), route('a')], dns: [['locked.example.org', 't0', MANAGED_COMMENT], ['a.example.org', 't0', MANAGED_COMMENT]] })
  await w.go()
  await w.go()
  assert.match(w.statuses.locked!.message, /403/)
  assert.deepEqual([w.statuses.locked!.state, w.statuses.a!.state], ['Waiting', 'Ready'])
})

test("somebody else's token Secret is never written", async () => {
  const w = world({ tunnels: { t1: {} }, secret: { metadata: { labels: { app: 'theirs' } }, data: { token: 'eA==' } } })
  await assert.rejects(w.go(), /TOKEN_SECRET_NAME/)
  await assert.rejects(w.kube.saveToken('s', 't1', 'x'), /not created by this manager/)
  assert.deepEqual([w.writes, w.store.writes], [[], 0])
})

test('kube client: a base kept before the token moves to its key; an older definition gets Conflict for Waiting', async () => {
  const { kube, store } = fakeKube()
  await kube.saveBase('s', 't1', { 'a ': '1' })
  await kube.saveToken('s', 't1', 'x')
  assert.deepEqual((await kube.secretState('s')).bases, { t1: { 'a ': '1' } })
  assert.equal(store.secret!.metadata.annotations[`${NS}/last-written`], '{"a ":"1"}')
  const seen: string[] = []
  const old = makeKube({ server: 'https://k', namespace: 'n', tokenFile: '/x' }, async (_u, init) => {
    const { state } = JSON.parse(String(init.body)).status
    seen.push(state)
    return new Response('{}', { status: state === 'Waiting' ? 422 : 200 })
  }, () => 't')
  await old.setStatus('r', { state: 'Waiting', message: 'm' })
  assert.deepEqual(seen, ['Waiting', 'Conflict'])
})

// --- the HTTP clients ------------------------------------------------------------------

test('cloudflare client: bearer auth, Cloudflare errors surfaced without the token', async () => {
  const seen: { url: string; init: RequestInit }[] = []
  const cf = makeCloudflare({ token: 'SECRET-TOKEN', accountId: 'acct' }, async (url, init) => {
    seen.push({ url, init })
    if (url.includes('/configurations')) return new Response(JSON.stringify({ success: false, errors: [{ code: 1000, message: 'nope' }] }), { status: 403 })
    return new Response(JSON.stringify({ success: true, result: [{ id: 't1', name: 'dev-cluster' }] }))
  })
  assert.deepEqual(await cf.findTunnel('dev-cluster'), { id: 't1', name: 'dev-cluster' })
  assert.match(seen[0]!.url, /\/accounts\/acct\/cfd_tunnel\?is_deleted=false&name=dev-cluster$/)
  assert.equal((seen[0]!.init.headers as Record<string, string>).authorization, 'Bearer SECRET-TOKEN')
  await assert.rejects(cf.getIngress('t1'), (e: Error) => /403/.test(e.message) && /nope/.test(e.message) && !e.message.includes('SECRET-TOKEN'))
})
