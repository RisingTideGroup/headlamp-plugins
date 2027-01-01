import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseSettings } from '../src/settings.ts'

const ACCT = 'fb5d0e8640b72b5cf3da11b57995ec42'

test('no ConfigMap: everything is missing, nothing throws', () => {
  const r = parseSettings(null)
  assert.equal(r.ok, false)
  assert.deepEqual(!r.ok && r.missing, ['CLOUDFLARE_ACCOUNT_ID', 'a tunnel'])
})

test('account + tunnel name, zones normalized: a list of one, which we run', () => {
  const r = parseSettings({ CLOUDFLARE_ACCOUNT_ID: ACCT.toUpperCase(), TUNNEL_NAME: 'prod-nyc1', TUNNEL_ZONES: ' Example.org, ,example.net', TUNNEL_ADOPT: 'yes' })
  assert.equal(r.ok, true)
  assert.deepEqual(r.settings, { accountId: ACCT, tunnelId: '', tunnelName: 'prod-nyc1', zones: ['example.org', 'example.net'], tunnels: [{ id: '', name: 'prod-nyc1', run: true }] })
})

test('a tunnel id is accepted; malformed ids and names are reported', () => {
  assert.equal(parseSettings({ CLOUDFLARE_ACCOUNT_ID: ACCT, TUNNEL_ID: 'd1dbfdc1-52a5-454f-8f75-e5a415db2289' }).ok, true)
  const bad = parseSettings({ CLOUDFLARE_ACCOUNT_ID: 'nis', TUNNEL_ID: 'nope' })
  assert.deepEqual(!bad.ok && bad.missing, ['CLOUDFLARE_ACCOUNT_ID (not a Cloudflare account id)', 'TUNNEL_ID (not a tunnel id)'])
  const name = parseSettings({ CLOUDFLARE_ACCOUNT_ID: ACCT, TUNNEL_NAME: 'has space' })
  assert.equal(name.ok, false)
})

test('TUNNELS: several, the first is the default; it wins over the older settings; a bad list is reported', () => {
  const id = 'd1dbfdc1-52a5-454f-8f75-e5a415db2289'
  const r = parseSettings({ CLOUDFLARE_ACCOUNT_ID: ACCT, TUNNEL_NAME: 'old', TUNNELS: JSON.stringify([{ id: id.toUpperCase() }, { name: 'second', run: true }, { id }]) })
  assert.equal(r.ok, true)
  assert.deepEqual(r.settings.tunnels, [{ id, name: '', run: false }, { id: '', name: 'second', run: true }])
  assert.deepEqual([r.settings.tunnelId, r.settings.tunnelName], [id, ''])
  for (const TUNNELS of ['{', '{}', '[{"id":"x"}]', '[{}]', '[null]', '[]']) {
    const bad = parseSettings({ CLOUDFLARE_ACCOUNT_ID: ACCT, TUNNEL_ID: id, TUNNELS })
    assert.equal(!bad.ok && bad.missing.length, 1, TUNNELS)
  }
})
