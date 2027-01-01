import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assignRoutes, MANAGED_COMMENT, mergeRules, orderRules, planTunnel, ruleValue, sameIngress, validateRoute, zoneFor, type DnsRecord } from '../src/plan.ts'

const ZONES = ['example.org', 'example.net']
const TARGET = 'tun-1.cfargotunnel.com'
const ZONE_IDS = { 'example.org': 'z-ops', 'example.net': 'z-net' }
const svc = (n: string, ns = 'apps', p = 3000) => `http://${n}.${ns}.svc.cluster.local:${p}`

test('zoneFor: longest allowed zone, wildcards, outsiders', () => {
  assert.equal(zoneFor('portal.example.org', ZONES), 'example.org')
  assert.equal(zoneFor('*.example.org', ZONES), 'example.org')
  assert.equal(zoneFor('cluster.example.net', [...ZONES, 'x.example.net']), 'example.net')
  assert.equal(zoneFor('a.x.example.net', [...ZONES, 'x.example.net']), 'x.example.net')
  assert.equal(zoneFor('evil-example.org', ZONES), null)
  assert.equal(zoneFor('example.com', ZONES), null)
})

test('validateRoute: services must be cluster-internal; hostnames valid and in a zone', () => {
  assert.equal(validateRoute({ name: 'a', hostname: 'portal.example.org', service: svc('portal') }, ZONES), null)
  assert.equal(validateRoute({ name: 'a', hostname: 'x.example.org', service: 'http_status:404' }, ZONES), null)
  for (const service of ['http://evil.example.com:80', 'http://portal:3000', 'http://169.254.169.254:80', 'ftp://portal.apps.svc.cluster.local:22', 'http://portal.apps.svc.cluster.local']) {
    assert.match(validateRoute({ name: 'a', hostname: 'p.example.org', service }, ZONES) ?? '', /svc\.cluster\.local/, service)
  }
  assert.match(validateRoute({ name: 'a', hostname: 'p.example.org', service: svc('kubernetes', 'default', 443) }, ZONES) ?? '', /API server/)
  assert.match(validateRoute({ name: 'a', hostname: 'p.example.com', service: svc('p') }, ZONES) ?? '', /allowed zone/)
  assert.match(validateRoute({ name: 'a', hostname: 'Bad_Host', service: svc('p') }, ZONES) ?? '', /valid DNS/)
})

test('order: exact before wildcard, longer first, path before no path; catch-all last', () => {
  const plan = planTunnel({
    routes: [
      { name: 'wild', hostname: '*.example.org', service: svc('proxy', 'apps', 8080) },
      { name: 'portal', hostname: 'portal.example.org', service: svc('portal') },
      { name: 'api', hostname: 'portal.example.org', path: '^/api', service: svc('api') },
      { name: 'hl', hostname: 'cluster.example.net', service: svc('headlamp', 'headlamp', 4466) },
    ],
    zones: ZONES, target: TARGET, zoneIds: ZONE_IDS, dns: [], current: [], base: {},
  })
  assert.deepEqual(plan.ingress.map((r) => `${r.hostname ?? '*'}${r.path ?? ''}`), [
    'cluster.example.net',
    'portal.example.org^/api',
    'portal.example.org',
    '*.example.org',
    '*',
  ])
  assert.equal(plan.ingress.at(-1)!.service, 'http_status:404')
  // A newer exact hostname can never land behind the wildcard.
  assert.deepEqual(orderRules([{ hostname: '*.a.com', service: 's' }, { hostname: 'z.a.com', service: 's' }]).map((r) => r.hostname), ['z.a.com', '*.a.com'])
})

test('DNS: create when absent, reuse when it is ours, Conflict (untouched) when foreign', () => {
  const dns: DnsRecord[] = [
    { id: 'd1', zoneId: 'z-ops', name: 'portal.example.org', type: 'CNAME', content: TARGET, comment: MANAGED_COMMENT },
    { id: 'd2', zoneId: 'z-ops', name: 'legacy.example.org', type: 'CNAME', content: 'other-tunnel.cfargotunnel.com' },
    { id: 'd3', zoneId: 'z-ops', name: 'time.example.org', type: 'A', content: '1.2.3.4' },
  ]
  const plan = planTunnel({
    routes: [
      { name: 'portal', hostname: 'portal.example.org', service: svc('portal') },
      { name: 'ninja', hostname: 'legacy.example.org', service: svc('x') },
      { name: 'time', hostname: 'time.example.org', service: svc('x') },
      { name: 'new', hostname: 'new.example.org', service: svc('x') },
    ],
    zones: ZONES, target: TARGET, zoneIds: ZONE_IDS, dns, current: [], base: {},
  })
  assert.deepEqual(plan.createDns, [{ zoneId: 'z-ops', name: 'new.example.org' }])
  assert.equal(plan.statuses.portal!.state, 'Ready')
  assert.equal(plan.statuses.ninja!.state, 'Conflict')
  assert.equal(plan.statuses.time!.state, 'Conflict')
  assert.equal(plan.statuses.new!.state, 'Ready')
  assert.ok(!plan.ingress.some((r) => r.hostname === 'legacy.example.org'), 'a conflicting route is not routed')
  assert.deepEqual(plan.deleteDns, [])
})

test('DNS cleanup: only our own records (comment AND target) for hostnames with no route', () => {
  const dns: DnsRecord[] = [
    { id: 'gone', zoneId: 'z-ops', name: 'old.example.org', type: 'CNAME', content: TARGET, comment: MANAGED_COMMENT },
    { id: 'hand', zoneId: 'z-ops', name: 'hand.example.org', type: 'CNAME', content: TARGET, comment: null },
    { id: 'kept', zoneId: 'z-ops', name: 'portal.example.org', type: 'CNAME', content: TARGET, comment: MANAGED_COMMENT },
  ]
  const plan = planTunnel({
    routes: [{ name: 'portal', hostname: 'portal.example.org', service: svc('portal') }],
    zones: ZONES, target: TARGET, zoneIds: ZONE_IDS, dns, current: [], base: {},
  })
  assert.deepEqual(plan.deleteDns.map((d) => d.id), ['gone'])
})

test('invalid and duplicate routes are reported, not routed', () => {
  const plan = planTunnel({
    routes: [
      { name: 'a', hostname: 'dup.example.org', service: svc('a') },
      { name: 'b', hostname: 'dup.example.org', service: svc('b') },
      { name: 'c', hostname: 'x.example.com', service: svc('c') },
    ],
    zones: ZONES, target: TARGET, zoneIds: ZONE_IDS, dns: [], current: [], base: {},
  })
  assert.equal(plan.statuses.a!.state, 'Ready')
  assert.match(plan.statuses.b!.message, /same hostname and path as route "a"/)
  assert.equal(plan.statuses.c!.state, 'Invalid')
  assert.equal(plan.ingress.length, 2)
  assert.equal(plan.createDns.length, 1)
})

test('sameIngress is order-sensitive and ignores empty paths', () => {
  const a = [{ hostname: 'a', service: 's' }, { service: 'http_status:404' }]
  assert.ok(sameIngress(a, [{ hostname: 'a', path: '', service: 's' }, { service: 'http_status:404' }]))
  assert.ok(!sameIngress(a, [...a].reverse()))
})

test('a route may target a Service in any namespace, with nothing to set up there first', () => {
  const plan = planTunnel({
    routes: [
      { name: 'a', hostname: 'a.example.org', service: svc('web', 'client-a') },
      { name: 'b', hostname: 'b.example.org', service: svc('web', 'client-b') },
    ],
    zones: ZONES, target: TARGET, zoneIds: ZONE_IDS, dns: [], current: [], base: {},
  })
  assert.equal(plan.statuses.a!.state, 'Ready')
  assert.equal(plan.statuses.b!.state, 'Ready')
  assert.deepEqual(plan.ingress.map((r) => r.service), [svc('web', 'client-a'), svc('web', 'client-b'), 'http_status:404'])
})

const C404 = { service: 'http_status:404' }
const merge = (ours: Record<string, string>, theirs: Record<string, string>, base: Record<string, string>, wild?: string) =>
  mergeRules(
    Object.entries(ours).map(([h, s]) => ({ route: `r-${h}`, rule: { hostname: h, service: s } })),
    [...Object.entries(theirs).map(([h, s]) => ({ hostname: h, service: s })), { service: wild ?? 'http_status:404' }],
    Object.fromEntries(Object.entries(base).map(([h, s]) => [`${h} `, ruleValue({ service: s })])),
  )
const at = (m: ReturnType<typeof merge>, h: string) => m.ingress.find((r) => r.hostname === h)?.service

test('merge: our change wins, a change in Cloudflare stays and is reported, until it is settled', () => {
  const both = merge({ a: 'new', b: 'x', c: 'x' }, { a: 'x', b: 'edited', d: 'stranger' }, { a: 'x', b: 'x', c: 'x' })
  assert.equal(at(both, 'a'), 'new')
  assert.equal(at(both, 'b'), 'edited')
  assert.equal(at(both, 'c'), undefined)
  assert.equal(at(both, 'd'), 'stranger')
  assert.deepEqual(both.differences.map((d) => [d.key.trim(), d.kind, d.route]), [['b', 'changed', 'r-b'], ['d', 'unknown', null], ['c', 'missing', 'r-c']])
  // The next pass says the same: nothing is forgotten.
  const again = mergeRules(
    [{ route: 'r-b', rule: { hostname: 'b', service: 'x' } }, { route: 'r-c', rule: { hostname: 'c', service: 'x' } }, { route: 'r-a', rule: { hostname: 'a', service: 'new' } }],
    both.ingress,
    both.base,
  )
  assert.deepEqual(again.differences, both.differences)
  // Settled by taking Cloudflare's value over into the cluster.
  assert.deepEqual(merge({ b: 'edited', d: 'stranger' }, { b: 'edited', d: 'stranger' }, { b: 'x' }).differences, [])
})

test('merge: a deleted route leaves the tunnel; one we never wrote does not', () => {
  const m = merge({}, { mine: 'x', theirs: 'y' }, { mine: 'x' })
  assert.deepEqual(m.ingress.map((r) => r.hostname ?? '*'), ['theirs', '*'])
})

test('merge: rules already there keep their order; a new exact hostname goes before the wildcard', () => {
  const m = merge({ 'new.a.com': 'n' }, { '*.a.com': 'w', 'old.a.com': 'o' }, {})
  assert.deepEqual(m.ingress.map((r) => r.hostname ?? '*'), ['new.a.com', '*.a.com', 'old.a.com', '*'])
})

test("merge: somebody's own catch-all stays, and is reported", () => {
  const m = merge({}, {}, {}, 'http://everything:80')
  assert.equal(m.ingress.at(-1)!.service, 'http://everything:80')
  assert.deepEqual(m.differences.map((d) => d.kind), ['changed'])
  assert.deepEqual(mergeRules([], [], {}).ingress, [C404])
})

test('per-route settings are passed on, and compared whatever the order of their keys', () => {
  const originRequest = { noTLSVerify: true, access: { required: true, teamName: 't', audTag: ['x'] } }
  const plan = planTunnel({
    routes: [{ name: 'a', hostname: 'a.example.org', service: svc('a'), originRequest }],
    zones: ZONES, target: TARGET, zoneIds: ZONE_IDS, dns: [], current: [], base: {},
  })
  assert.deepEqual(plan.ingress[0]!.originRequest, originRequest)
  const turned = { access: { audTag: ['x'], teamName: 't', required: true }, noTLSVerify: true }
  assert.ok(sameIngress(plan.ingress, [{ ...plan.ingress[0]!, originRequest: turned }, C404]))
  assert.ok(!sameIngress(plan.ingress, [{ hostname: 'a.example.org', service: svc('a') }, C404]))
})

test('each route goes through the tunnel it names, else the default; one hostname uses one tunnel', () => {
  const r = (name: string, hostname: string, tunnel?: string, path?: string) => ({ name, hostname, service: svc('a'), ...(tunnel ? { tunnel } : {}), ...(path ? { path } : {}) })
  const routes = [r('a', 'a.example.org'), r('b', 'b.example.org', 't2'), r('b2', 'b.example.org', undefined, '^/x'), r('c', 'c.example.org', 't9')]
  const { byTunnel, statuses } = assignRoutes(routes, ZONES, ['t1', 't2'], 't1')
  assert.deepEqual([...byTunnel].map(([t, rs]) => [t, rs.map((x) => x.name)]), [['t1', ['a']], ['t2', ['b']]])
  assert.match(statuses.b2!.message, /route "b" already sends b\.example\.org through another tunnel/)
  assert.match(statuses.c!.message, /not one of the tunnels managed here/)
  assert.deepEqual(assignRoutes(routes, ZONES, ['t2'], null).statuses, { c: statuses.c }, 'nothing is said about the routes of a default tunnel that could not be read')
})

test('merge: a hostname that is leaving keeps its rules here, unreported, until it has left', () => {
  const theirs = [{ hostname: 'gone.a.com', service: 'edited' }, C404]
  const base = { 'gone.a.com ': ruleValue({ service: 'x' }) }
  const held = mergeRules([], theirs, base, (h) => h === 'gone.a.com')
  assert.deepEqual([held.ingress, held.differences, held.base['gone.a.com ']], [theirs, [], base['gone.a.com ']])
  assert.deepEqual(mergeRules([], theirs, held.base).ingress, [C404])
})
