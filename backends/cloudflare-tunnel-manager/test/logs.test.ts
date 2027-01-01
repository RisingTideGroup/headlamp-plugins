import { test } from 'node:test'
import assert from 'node:assert/strict'
import { badAddress } from '../src/settings.ts'
import { makeShipper, parseLine, type LogTarget, type Sent } from '../src/logs.ts'
import { makeKube, type Pod } from '../src/kube.ts'

const URL_ = 'https://logs.example.org/v1/ingest/1'

/** A collector, and a cluster with one cloudflared pod. */
function world() {
  const w = {
    target: { url: URL_, key: 'lbk_secret', cloudflared: 'all' } as LogTarget | null,
    got: [] as Sent[][],
    answer: () => new Response('{"accepted":1}', { status: 202 }),
    pods: [{ name: 'cf-1', uid: 'u1', containers: [{ name: 'cloudflared', image: 'cloudflare/cloudflared:latest', restarts: 0 }] }, { name: 'web', uid: 'u2', containers: [{ name: 'web', image: 'nginx', restarts: 0 }] }] as Pod[],
    podLog: async (_pod: string, _c: string, _since: string, _limit: number, _previous?: boolean) => '',
    reads: [] as string[],
    at: Date.parse('2027-01-01T12:00:00Z'),
  }
  const s = makeShipper(
    { readLogTarget: async () => w.target, listPods: async () => w.pods, podLog: async (...a) => { w.reads.push(`${a[0]} ${a[2]}${a[4] ? ' previous' : ''}`); return w.podLog(...a) } },
    async (url, init) => {
      assert.equal(url, URL_)
      assert.equal((init.headers as Record<string, string>).authorization, 'Bearer lbk_secret')
      w.got.push(JSON.parse(String(init.body)))
      return w.answer()
    },
    () => w.at,
  )
  return { w, s }
}

test('address: https only, or http inside the cluster; no password in it', () => {
  assert.equal(badAddress(URL_), null)
  assert.equal(badAddress('http://logbook.logs.svc.cluster.local:3000/v1/ingest/1'), null)
  for (const bad of ['http://logs.example.org/x', 'http://evil.svc.example.org', 'https://a:b@logs.example.org', 'file:///etc/passwd', 'x']) assert.ok(badAddress(bad), bad)
})

test("cloudflared's lines, text and JSON: what is fixed becomes the action, and query strings and debug lines stay here", () => {
  assert.deepEqual(parseLine('2027-01-01T12:00:00Z INF Registered tunnel connection connIndex=0 ip=198.41.200.13 location=ewr01'), {
    severity: 'info', action: 'cloudflared: Registered tunnel connection', message: 'Registered tunnel connection connIndex=0 ip=198.41.200.13 location=ewr01',
  })
  const err = parseLine('2027-01-01T12:00:00Z ERR  error="Unable to reach the origin service: dial tcp 10.0.0.1:80: connect: connection refused" connIndex=1 dest=https://a.example.org/reset?token=abc&x=1 type=http')!
  assert.equal(err.severity, 'error')
  assert.match(err.action, /^cloudflared: Unable to reach the origin service: dial/)
  assert.match(err.message, /dest=https:\/\/a\.example\.org\/reset\?… type=http$/)
  const json = parseLine('{"level":"warn","time":"2027-01-01T12:00:00Z","message":"Failed to dial","dest":"https://a.example.org/?token=abc","connIndex":2}')!
  assert.deepEqual(json, { severity: 'warning', action: 'cloudflared: Failed to dial', message: 'Failed to dial dest=https://a.example.org/?… connIndex=2' })
  assert.equal(parseLine('{"level":"debug","message":"GET https://a.example.org/ HTTP/1.1","headers":{"Cookie":["x"]}}'), null)
  assert.equal(parseLine('2027-01-01T12:00:00Z DBG GET https://a.example.org/ HTTP/1.1 header={"Cookie":["x"]}'), null)
  assert.equal(parseLine('panic: runtime error')!.message, 'panic: runtime error')
})

test('an ongoing problem is sent when it starts, changes and ends, not on every pass', async () => {
  const { w, s } = world()
  w.pods = []
  const pass = async (why: string | null, whole = true) => {
    if (why) s.note(why, { action: 'tunnel.failed', outcome: 'failure', resource_id: 'prod', ongoing: true })
    if (!whole) s.note('no answer', { action: 'pass.failed', ongoing: true })
    s.passEnded()
    await s.flush()
    return w.got.splice(0).flat().map((e) => `${e.action} ${e.message}`)
  }
  assert.deepEqual(await pass('a'), ['tunnel.failed a'])
  assert.deepEqual(await pass('a'), [])
  assert.deepEqual(await pass('b'), ['tunnel.failed b'])
  assert.deepEqual(await pass(null, false), ['pass.failed no answer'], 'a pass that failed does not say that the tunnel is fine')
  assert.deepEqual(await pass(null), ['tunnel.failed.resolved No longer: b', 'pass.failed.resolved No longer: no answer'])
  assert.deepEqual(await pass(null), [])
})

test('what cannot be sent waits, is tried again later each time, and the oldest goes first when there is too much', async () => {
  const { w, s } = world()
  w.pods = []
  w.answer = () => new Response('{"error":{"code":"unauthorized","message":"The key is not valid."}}', { status: 401 })
  s.note('first', { action: 'x' })
  await s.flush()
  await s.flush()
  assert.equal(w.got.length, 1, 'not hammered')
  const state = await s.state()
  assert.deepEqual([state.waiting, state.error], [1, 'logs.example.org answered 401: The key is not valid.'])
  assert.ok(!JSON.stringify(state).includes('lbk_secret'))
  for (let i = 0; i < 5_000; i++) s.note(`n${i}`, { action: 'x' })
  w.answer = () => new Response('{}', { status: 202 })
  w.got.length = 0
  w.at += 15_000
  await s.flush()
  const all = w.got.flat()
  assert.ok(w.got.every((b) => b.length <= 1000))
  assert.ok(!all.some((e) => e.message === 'first'))
  assert.equal(all.at(-1)!.action, 'logs.lost')
  assert.deepEqual([(await s.state()).waiting, (await s.state()).error], [0, ''])
})

test("cloudflared's log goes on where it stopped, across a restart, without half a line", async () => {
  const { w, s } = world()
  const line = (sec: string, text: string) => `2027-01-01T11:59:${sec}.000000001Z 2027-01-01T11:59:${sec}Z ${text}\n`
  const sent = () => w.got.splice(0).flat().map((e) => e.message)
  w.podLog = async () => line('01', 'INF one') + line('02', 'ERR two') + '2027-01-01T11:59:03.0000'
  await s.flush()
  const ids = w.got.flat().map((e) => e.id)
  assert.deepEqual(sent(), ['one', 'two'])
  // The API server rounds the time down to the second, so it repeats a line.
  w.podLog = async () => line('02', 'ERR two') + line('03', 'INF three')
  await s.flush()
  assert.deepEqual(sent(), ['three'])
  w.pods[0]!.containers[0]!.restarts = 1
  w.podLog = async (_p, _c, _s, _l, previous) => (previous ? line('04', 'FTL dying') : line('05', 'INF back'))
  await s.flush()
  assert.deepEqual(sent(), ['dying', 'back'])
  assert.deepEqual(w.reads, ['cf-1 2027-01-01T11:50:00.000Z', 'cf-1 2027-01-01T11:59:02.000000001Z', 'cf-1 2027-01-01T11:59:03.000000001Z previous', 'cf-1 2027-01-01T11:59:03.000000001Z'])
  // A restart of the manager sends some again, under the same ids.
  const again = world()
  again.w.podLog = async () => line('01', 'INF one') + line('02', 'ERR two')
  await again.s.flush()
  assert.deepEqual(again.w.got.flat().map((e) => e.id), ids)
})

test('only problems, no permission, and off', async () => {
  const { w, s } = world()
  w.target!.cloudflared = 'problems'
  w.podLog = async () => '2027-01-01T11:59:01.1Z 2027-01-01T11:59:01Z INF fine\n2027-01-01T11:59:02.1Z 2027-01-01T11:59:02Z WRN hm\n'
  await s.flush()
  assert.deepEqual(w.got.flat().map((e) => [e.severity, e.message, e.resource_id]), [['warning', 'hm', 'cf-1']])
  w.podLog = async () => { throw new Error('kube GET … failed (403): forbidden') }
  await s.flush()
  assert.match((await s.state()).error, /Stack upgrade/)
  w.target = null
  w.got.length = 0
  s.note('x', { action: 'x' })
  await s.flush()
  assert.deepEqual([w.got.length, await s.state()], [0, { url: null, cloudflared: 'all', lastSentAt: '2027-01-01T12:00:00.000Z', error: '', waiting: 0 }])
})

test('test: says what the collector said, and what it does not keep', async () => {
  const { w, s } = world()
  w.answer = () => new Response('{"accepted":1,"dropped_fields":["message"]}', { status: 202 })
  assert.deepEqual(await s.test(), { ok: true, message: '', dropped: ['message'] })
  w.answer = () => new Response('{"accepted":0,"rejected":[{"index":0,"reason":"no action"}]}', { status: 202 })
  assert.deepEqual(await s.test(), { ok: false, message: 'The collector refused the event: no action', dropped: [] })
  w.target = null
  assert.match((await s.test()).message, /Save the address/)
})

test('kube client: the target is one value of the token Secret; a pod log is text', async () => {
  const urls: string[] = []
  const b64 = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64')
  let logs = b64({ url: URL_, key: ' k ' })
  const kube = makeKube({ server: 'https://k', namespace: 'n', tokenFile: '/x' }, async (u) => {
    urls.push(u)
    if (u.includes('/configmaps/')) return new Response('{"data":{"LOG_CLOUDFLARED":"problems"}}')
    if (u.includes('/log?')) return new Response('a\nb\n')
    return new Response(JSON.stringify({ data: { LOGS: logs } }))
  }, () => 'sa')
  assert.deepEqual(await kube.readLogTarget(), { url: URL_, key: 'k', cloudflared: 'problems' })
  for (const bad of [{ url: 'http://logs.example.org', key: 'k' }, { url: URL_, key: '' }, { url: URL_, key: 'a\nb' }, 'nonsense']) {
    logs = b64(bad)
    await assert.rejects(kube.readLogTarget())
  }
  assert.equal(await kube.podLog('p', 'c', '2027-01-01T11:59:02.1+02:00', 10, true), 'a\nb\n')
  assert.match(urls.at(-1)!, /pods\/p\/log\?container=c&timestamps=true&sinceTime=2027-01-01T11%3A59%3A02\.1%2B02%3A00&limitBytes=10&previous=true$/)
})
