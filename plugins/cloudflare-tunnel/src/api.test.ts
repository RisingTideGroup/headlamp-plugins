import { describe, expect, it } from 'vitest';
import {
  changeTunnels,
  checkRule,
  Connector,
  connectorManifest,
  connectorState,
  createRule,
  deleteRule,
  dropRules,
  forgetTunnel,
  getStatus,
  hostnameOf,
  importRule,
  importTunnel,
  listConnectors,
  listServices,
  moveHostname,
  parseServiceUrl,
  Request,
  restoreRules,
  routeName,
  saveLogTarget,
  saveSettings,
  saveToken,
  scaleConnector,
  serviceUrl,
  settingsData,
  splitHostname,
  startHere,
  stopLogs,
  testLogs,
  throughTunnel,
  toRoute,
  toRule,
  tunnelInLog,
  TunnelResult,
  updateRule,
} from './api';
import type { Cluster } from './network';

const zones = ['example.org', 'example.net'];
const ACCT = 'fb5d0e8640b72b5cf3da11b57995ec42';
const T1 = 'd1dbfdc1-52a5-454f-8f75-e5a415db2289';
const T2 = '0aaaaaaa-52a5-454f-8f75-e5a415db2289';

function fake(responses: Record<string, any> = {}, notFound: string[] = []) {
  const calls: { path: string; init?: RequestInit }[] = [];
  const request: Request = async (path, init) => {
    calls.push({ path, init });
    if (notFound.some(p => path === p && (init?.method ?? 'GET') === 'PATCH')) throw Object.assign(new Error('nf'), { status: 404 });
    return responses[path] ?? {};
  };
  return { request, calls, body: (i: number) => JSON.parse(String(calls[i].init!.body)) };
}

/** An API server that answers a write with the object as written; `drops`: fields its definition does not know. */
function echo(responses: Record<string, any> = {}, drops: string[] = []) {
  const f = fake();
  const request: Request = async (path, init) => {
    await f.request(path, init);
    if (!init?.body) return responses[path.split('?')[0]] ?? {};
    const sent = JSON.parse(String(init.body));
    const spec = { ...(Array.isArray(sent) ? sent[0].value : sent.spec) };
    for (const d of drops) delete spec[d];
    return { spec };
  };
  return { ...f, request, writes: () => f.calls.filter(c => c.init?.method && c.init.method !== 'GET' && !c.path.includes('dryRun')).map(c => `${c.init!.method} ${c.path.split('?')[0].split('/').pop()}`) };
}

describe('manager API', () => {
  it('goes through the API server service proxy', async () => {
    const { request, calls } = fake();
    await getStatus(request);
    expect(calls[0].path).toBe('/api/v1/namespaces/cloudflare-tunnel/services/http:cloudflare-tunnel-manager:http/proxy/api/status');
  });
});

describe('settings and token', () => {
  it('lists the tunnels, and says the same about the first one to an older manager', () => {
    const run = [{ id: T1, name: '', run: false }, { id: '', name: 'new', run: true }];
    expect(settingsData(ACCT.toUpperCase(), run)).toEqual({
      CLOUDFLARE_ACCOUNT_ID: ACCT,
      TUNNELS: `[{"id":"${T1}"},{"name":"new","run":true}]`,
      TUNNEL_ID: T1,
      TUNNEL_NAME: '',
      TUNNEL_ADOPT: 'keep',
    });
    expect(settingsData(ACCT, run.slice(1)).TUNNEL_NAME).toBe('new');
  });

  it('patches the settings ConfigMap, and creates it on 404', async () => {
    const cm = '/api/v1/namespaces/cloudflare-tunnel/configmaps';
    const { request, calls, body } = fake({}, [`${cm}/cloudflare-tunnel-settings`]);
    await saveSettings(request, ACCT, [{ id: '', name: 'prod', run: true }]);
    expect(calls.map(c => `${c.init?.method} ${c.path}`)).toEqual([`PATCH ${cm}/cloudflare-tunnel-settings`, `POST ${cm}`]);
    expect(body(1).data.TUNNEL_NAME).toBe('prod');
  });

  it('writes the token without ever reading the Secret', async () => {
    const { request, calls, body } = fake();
    await saveToken(request, '  tok  ');
    expect(calls).toHaveLength(1);
    expect(calls[0].init!.method).toBe('PATCH');
    expect(body(0)).toEqual({ stringData: { CLOUDFLARE_API_TOKEN: 'tok' } });
    await expect(saveToken(request, '  ')).rejects.toThrow();
  });
});

describe('rules', () => {
  it('composes and splits hostnames against the zones', () => {
    expect(hostnameOf('Portal', 'example.org')).toBe('portal.example.org');
    expect(hostnameOf('', 'example.org')).toBe('example.org');
    expect(hostnameOf('*', 'example.org')).toBe('*.example.org');
    expect(splitHostname('a.b.example.org', zones)).toEqual({ subdomain: 'a.b', zone: 'example.org' });
    expect(splitHostname('example.net', zones)).toEqual({ subdomain: '', zone: 'example.net' });
  });

  it('names rules from their hostname, uniquely', () => {
    expect(routeName('*.example.org')).toBe('wildcard-example-org');
    expect(routeName('portal.example.org', ['portal-example-org'])).toBe('portal-example-org-2');
  });

  it('service URLs round-trip', () => {
    const u = serviceUrl('headlamp', 'headlamp', 4466);
    expect(u).toBe('http://headlamp.headlamp.svc.cluster.local:4466');
    expect(parseServiceUrl(u)).toEqual({ https: false, name: 'headlamp', namespace: 'headlamp', port: 4466 });
    expect(parseServiceUrl('http_status:404')).toBeNull();
  });

  it('uses the manager rules: cluster Services only, allowed zones only', () => {
    expect(checkRule({ hostname: 'a.example.org', service: serviceUrl('apps', 'portal', 3000) }, zones)).toBeNull();
    expect(checkRule({ hostname: 'a.example.org', service: 'http://evil.example.com:80' }, zones)).toMatch(/service/);
    expect(checkRule({ hostname: 'a.example.com', service: serviceUrl('apps', 'portal', 3000) }, zones)).toMatch(/zone/);
  });

  it('creates, updates (clearing a path) and deletes; invalid input never reaches the API', async () => {
    const { request, calls, body } = echo();
    const name = await createRule(request, { hostname: 'hl.example.org', service: serviceUrl('headlamp', 'headlamp', 4466), tunnel: T1 }, zones, []);
    expect(name).toBe('hl-example-org');
    expect(calls.splice(0, 1)[0].path).toContain('dryRun=All');
    expect(body(0).spec).toEqual({ hostname: 'hl.example.org', service: 'http://headlamp.headlamp.svc.cluster.local:4466', tunnel: T1 });
    await updateRule(request, name, { hostname: 'hl.example.org', service: serviceUrl('headlamp', 'headlamp', 4466), path: '' }, zones);
    expect(body(1)).toEqual({ spec: { hostname: 'hl.example.org', service: 'http://headlamp.headlamp.svc.cluster.local:4466', path: null } });
    await deleteRule(request, name);
    expect(calls[2].init!.method).toBe('DELETE');
    await expect(createRule(request, { hostname: 'x.example.com', service: 'http_status:404' }, zones, [])).rejects.toThrow();
    await expect(deleteRule(request, '../secrets/x')).rejects.toThrow();
    expect(calls).toHaveLength(3);
  });

  it('lists TCP ports of non-ExternalName Services, sorted', async () => {
    const { request } = fake({
      '/api/v1/services': {
        items: [
          { metadata: { namespace: 'z', name: 'b' }, spec: { ports: [{ port: 80, name: 'http' }, { port: 53, protocol: 'UDP' }] } },
          { metadata: { namespace: 'default', name: 'kubernetes' }, spec: { ports: [{ port: 443 }] } },
          { metadata: { namespace: 'a', name: 'ext' }, spec: { type: 'ExternalName', ports: [{ port: 80 }] } },
          { metadata: { namespace: 'a', name: 'c' }, spec: { ports: [{ port: 4466 }] } },
        ],
      },
    });
    expect(await listServices(request)).toEqual([
      { namespace: 'a', name: 'c', ports: [{ name: '', port: 4466 }] },
      { namespace: 'z', name: 'b', ports: [{ name: 'http', port: 80 }] },
    ]);
  });

  it('maps an object with no status to Pending', () => {
    expect(toRoute({ metadata: { name: 'x' }, spec: {} }).state).toBe('Pending');
  });
});

describe('the cloudflared of the cluster', () => {
  const dep = (namespace: string, name: string, o: { replicas?: number; key?: string; image?: string } = {}) => ({
    metadata: { namespace, name, labels: o.key ? { 'app.kubernetes.io/part-of': 'headlamp-plugins' } : {} },
    spec: {
      replicas: o.replicas ?? 1,
      selector: { matchLabels: { app: name } },
      template: { spec: { containers: [{ image: o.image ?? 'cloudflare/cloudflared:latest', env: o.key ? [{ name: 'TUNNEL_TOKEN', valueFrom: { secretKeyRef: { name: 's', key: o.key } } }] : [] }] } },
    },
    status: { readyReplicas: o.replicas ?? 1 },
  });
  const pod = (uid: string, owner: string) => ({ metadata: { name: `${owner}-x`, uid, ownerReferences: [{ name: `${owner}-abc12` }] }, spec: { containers: [{ name: 'c', image: 'cloudflare/cloudflared' }] }, status: { phase: 'Running' } });
  const tunnels = [{ id: T2, tokenKey: 'token' }] as TunnelResult[];

  it('finds them by image, and the tunnel each runs from the first lines of its log, once', async () => {
    const calls: string[] = [];
    const request: Request = async path => {
      calls.push(path);
      if (path === '/apis/apps/v1/deployments') return { items: [dep('edge', 'cf'), dep('edge', 'web', { image: 'nginx' }), dep('edge', 'off', { replicas: 0 }), dep('cloudflare-tunnel', 'cloudflared', { replicas: 0, key: 'token' })] };
      if (path.includes('/log?')) return { text: async () => `2026-12-31T01:00:00Z INF Starting tunnel tunnelID=${T1}\n` };
      // Another Deployment's pod, which the same labels select.
      return { items: [pod('u0', 'cf-canary'), pod('u1', 'cf')] };
    };
    const got = (await listConnectors(request, tunnels)).map(c => [`${c.namespace}/${c.name}`, c.ours, c.tunnelId]);
    expect(got).toEqual([['cloudflare-tunnel/cloudflared', true, T2], ['edge/cf', false, T1], ['edge/off', false, null]]);
    await listConnectors(request, tunnels);
    expect(calls.filter(p => p.includes('/log?'))).toEqual(['/api/v1/namespaces/edge/pods/cf-x/log?container=c&limitBytes=65536']);
    expect(calls.some(p => p.includes('/secrets'))).toBe(false);
  });

  it('reads both of its log formats', () => {
    expect(tunnelInLog(`{"level":"info","tunnelID":"${T1}","message":"Starting tunnel"}`)).toBe(T1);
    expect(tunnelInLog('INF Version 2026.12.0')).toBeNull();
  });

  it("shows an operator who may not list them the bundle's own", async () => {
    const request: Request = async path => {
      if (path.endsWith('/deployments/cloudflared')) return dep('cloudflare-tunnel', 'cloudflared', { replicas: 0, key: 'token' });
      throw Object.assign(new Error('no'), { status: path === '/apis/apps/v1/deployments' ? 403 : 404 });
    };
    expect((await listConnectors(request, tunnels)).map(c => c.name)).toEqual(['cloudflared']);
  });

  it('scales through the scale subresource, 0..10 only', async () => {
    const { request, calls, body } = fake();
    await scaleConnector(request, { namespace: 'edge', name: 'cf' }, 0);
    expect(calls[0].path).toBe('/apis/apps/v1/namespaces/edge/deployments/cf/scale');
    expect(body(0)).toEqual({ spec: { replicas: 0 } });
    await expect(scaleConnector(request, { namespace: 'edge', name: 'cf' }, 11)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it('derives the state', () => {
    expect([[0, 0], [2, 0], [2, 1], [2, 2]].map(([replicas, ready]) => connectorState({ replicas, ready }))).toEqual(['Stopped', 'Starting', 'Degraded', 'Running']);
  });

  it('runs a tunnel with the Deployment that reads its token, or makes one', async () => {
    const run = async (items: unknown[], tokenKey: string) => {
      const status = { settings: { accountId: ACCT, tunnels: [{ id: T1, name: '', run: false }] }, tokenSecret: 's', lastPass: { tunnels: [{ id: T1, name: 'a', error: '', tokenKey }] } };
      const e = echo();
      const request: Request = async (path, init) => (await e.request(path, init), path.includes('/proxy/api/') ? status : { items });
      await startHere(request, { id: T1 });
      return { writes: e.writes(), sent: e.calls.filter(c => c.init?.body).map(c => JSON.parse(String(c.init!.body))) };
    };
    const bundled = await run([dep('cloudflare-tunnel', 'cloudflared', { replicas: 0, key: 'token' })], 'token');
    expect(bundled.writes).toEqual(['PATCH cloudflare-tunnel-settings', 'POST reconcile', 'PATCH scale']);
    expect(JSON.parse(bundled.sent[0].data.TUNNELS)).toEqual([{ id: T1, run: true }]);
    const second = await run([dep('cloudflare-tunnel', 'cloudflared', { key: 'token' })], `token-${T1}`);
    expect(second.writes.slice(-1)[0]).toBe('POST deployments');
    expect(second.sent.slice(-1)[0]).toEqual(connectorManifest(T1, 's', `token-${T1}`));
  });

  it("keeps a tunnel found by name under its id; taking one off deletes only the cloudflared made for it", async () => {
    const status = { settings: { accountId: ACCT, tunnels: [{ id: '', name: 'a', run: true }, { id: T2, name: '', run: true }] }, lastPass: { tunnels: [{ id: T1, name: 'a' }, { id: T2, name: 'b' }] } };
    const e = echo();
    const request: Request = async (path, init) => (await e.request(path, init), status);
    await changeTunnels(request, x => x);
    expect(JSON.parse(e.body(1).data.TUNNELS)).toEqual([{ id: T1, run: true }, { id: T2, run: true }]);
    e.calls.length = 0;
    const c = (name: string) => ({ namespace: 'cloudflare-tunnel', name, ours: true }) as Connector;
    await forgetTunnel(request, T2, [c('cloudflared'), c('cloudflared-0aaaaaaa')]);
    expect(e.writes()).toEqual(['PATCH cloudflare-tunnel-settings', 'POST reconcile', 'DELETE cloudflared-0aaaaaaa']);
    await expect(changeTunnels(async () => ({ settings: { accountId: ACCT } }), x => x)).rejects.toThrow('older than this page');
  });
});

it('knows whether this page came through a tunnel', () => {
  const route = (hostname: string, state: 'Ready' | 'Waiting' = 'Ready', ns = 'headlamp') => ({ name: 'x', hostname, tunnel: '', service: serviceUrl(ns, 'rtg-headlamp', 4466), state, message: '' });
  expect(throughTunnel('hl.example.org', [route('hl.example.org')])).toBe(true);
  expect(throughTunnel('hl.example.org', [route('*.example.org')])).toBe(true);
  expect(throughTunnel('localhost', [])).toBe(true);
  expect(throughTunnel('hl.example.org', [route('hl.example.org', 'Waiting')])).toBe(false);
  expect(throughTunnel('hl.example.org', [route('hl.example.org', 'Ready', 'apps')])).toBe(false);
  expect(throughTunnel('old.example.org', [route('hl.example.org')])).toBe(false);
});

describe('bringing a tunnel in', () => {
  const svc = (namespace: string, name: string, port: number, clusterIP = '10.0.0.1') => ({ metadata: { namespace, name }, spec: { clusterIP, ports: [{ port }] } });
  const cluster: Cluster = { services: [svc('edge', 'shop', 80), svc('b', 'portal', 443, '10.0.0.2'), svc('b', 'db', 5432, '10.0.0.3')], netpols: [], deployments: [], pods: [], namespaces: {}, cilium: [], unread: [] };
  const as = (service: string, originRequest?: Record<string, unknown>, c = cluster, ns = 'edge') =>
    toRule({ hostname: 'App.example.org', service, ...(originRequest ? { originRequest } : {}) }, c, ns, zones);

  it('writes the address out in full and keeps the settings', () => {
    expect(as('http://shop').rule?.service).toBe('http://shop.edge.svc.cluster.local:80');
    expect(as('http://10.0.0.1').rule?.service).toBe('http://shop.edge.svc.cluster.local:80');
    expect(as('tcp://db.b:5432').rule?.service).toBe('tcp://db.b.svc.cluster.local:5432');
    expect(as('https://portal.b', { noTLSVerify: true }).rule?.originRequest).toEqual({ noTLSVerify: true });
    // The certificate is for the short name.
    expect(as('https://portal.b').rule?.originRequest).toEqual({ originServerName: 'portal.b' });
  });

  it('says why a rule cannot be one of ours', () => {
    for (const [service, why] of [['http://10.9.9.9', 'not a Service'], ['http://localhost:80', 'not a Service'], ['http://shop:81', 'no port 81'], ['tcp://db.b', 'has no port']]) {
      expect(as(service).problem).toContain(why);
    }
    expect(as('http://shop', undefined, cluster, '').problem).toContain('Choose which namespace');
  });

  it('does not save a rule whose settings the installed definition drops', async () => {
    const rule = { hostname: 'a.example.org', service: 'http://shop.edge.svc.cluster.local:80', tunnel: T1, originRequest: { noTLSVerify: true } };
    for (const field of ['originRequest', 'tunnel']) {
      const e = echo({}, [field]);
      await expect(importRule(e.request, rule, zones, [])).rejects.toThrow('older than this page');
      expect(e.writes()).toEqual([]);
    }
  });

  it('moves every rule of a hostname, and no other', async () => {
    const item = (name: string, hostname: string) => ({ metadata: { name }, spec: { hostname, service: 'http_status:404' } });
    const e = echo({ '/apis/tunnel.risingtidegroup.github.io/v1alpha1/namespaces/cloudflare-tunnel/tunnelroutes': { items: [item('a', 'a.example.org'), item('a-2', 'a.example.org'), item('b', 'b.example.org')] } });
    await moveHostname(e.request, 'a.example.org', T2);
    expect(e.writes()).toEqual(['PATCH a', 'PATCH a-2', 'POST reconcile']);
    expect(JSON.parse(String(e.calls[2].init!.body))).toEqual({ spec: { tunnel: T2 } });
  });

  it('creates the routes that are missing, on that tunnel, and changes nothing if it changed meanwhile', async () => {
    const rules = [{ hostname: 'app.example.org', service: 'http://shop' }, { hostname: 'old.example.org', service: 'http://shop' }, { service: 'http_status:404' }];
    const tunnel = { id: T1, name: 'old', status: '', local: false, rules };
    const run = async (now: unknown[], error = '') => {
      const status = { settings: { accountId: ACCT, tunnels: [{ id: T2, name: '', run: true }] }, lastPass: { tunnels: [{ id: T1, name: 'old', error }] } };
      const e = echo();
      const request: Request = async (path, init) => {
        const answer = await e.request(path, init);
        if (path.includes('/api/routes')) return { ...tunnel, rules: now };
        if (path.includes('/proxy/api/')) return status;
        return init?.body ? answer : { items: [{ metadata: { name: 'old' }, spec: { hostname: 'old.example.org', service: 'http_status:404' } }] };
      };
      const failed = await importTunnel(request, ACCT, tunnel, rules.slice(0, 2).map(x => toRule(x, cluster, 'edge', zones).rule!), zones, () => {}).then(() => '', x => x.message);
      const sent = e.calls.filter(c => c.init?.body).map(c => JSON.parse(String(c.init!.body)));
      return { failed, writes: e.writes(), sent };
    };
    const ok = await run(rules);
    expect([ok.failed, ok.writes]).toEqual(['', ['PATCH cloudflare-tunnel-settings', 'POST reconcile', 'POST tunnelroutes', 'POST reconcile']]);
    expect(JSON.parse(ok.sent[0].data.TUNNELS)).toEqual([{ id: T2, run: true }, { id: T1 }]);
    expect(ok.sent.slice(-1)[0].spec).toEqual({ hostname: 'app.example.org', service: 'http://shop.edge.svc.cluster.local:80', tunnel: T1 });
    expect(await run([])).toMatchObject({ failed: expect.stringContaining('changed since'), writes: [] });
    expect((await run(rules, 'routes in a file')).writes).toHaveLength(2);
  });
});

describe('hostnames that vanished from the cluster', () => {
  const svc = serviceUrl('apps', 'portal', 3000);
  const routes = '/apis/tunnel.risingtidegroup.github.io/v1alpha1/namespaces/cloudflare-tunnel/tunnelroutes';

  it('restores what is not here, as it was; one that fails does not stop the others', async () => {
    const { request, writes, calls } = echo({ [routes]: { items: [{ metadata: { name: 'b-example-org' }, spec: { hostname: 'b.example.org', service: svc } }] } });
    const rule = (hostname: string, more = {}) => ({ key: `${hostname} ${(more as { path?: string }).path ?? ''}`, rule: { hostname, service: svc, ...more } });
    const all = [rule('a.other.com'), rule('b.example.org'), rule('b.example.org', { path: '^/api', originRequest: { noTLSVerify: true } })];
    await expect(restoreRules(request, T1, all, zones)).rejects.toThrow(/^Not restored: a\.other\.com: .*zone[^;]*$/);
    expect(writes()).toEqual(['POST tunnelroutes', 'POST reconcile']);
    const sent = calls.filter(c => c.init?.body && !c.path.includes('dryRun')).map(c => JSON.parse(String(c.init!.body)));
    expect(sent.map(s => [s.metadata.name, s.spec])).toEqual([
      ['b-example-org-2', { hostname: 'b.example.org', service: svc, path: '^/api', tunnel: T1, originRequest: { noTLSVerify: true } }],
    ]);
  });

  it('names every rule to remove, a hundred at a time', async () => {
    const { request, calls } = fake();
    await dropRules(request, Array.from({ length: 101 }, (_, i) => `h${i}.example.org ^/a+b`));
    expect(calls).toHaveLength(2);
    expect(new URLSearchParams(calls[1].path.split('?')[1]).getAll('drop')).toEqual(['h100.example.org ^/a+b']);
    expect(calls[1].init!.method).toBe('POST');
  });
});

describe('log collector', () => {
  const secret = '/api/v1/namespaces/cloudflare-tunnel/secrets/cloudflare-api';
  it('writes address and key as one value, next to the Cloudflare token, and never reads them', async () => {
    const { request, calls, body } = fake();
    await saveLogTarget(request, ' https://logs.example.org/v1/ingest/1 ', ' lbk_x ');
    await stopLogs(request);
    expect(calls.map(c => `${c.init?.method} ${c.path}`)).toEqual([`PATCH ${secret}`, `PATCH ${secret}`]);
    expect(body(0)).toEqual({ stringData: { LOGS: '{"url":"https://logs.example.org/v1/ingest/1","key":"lbk_x"}' } });
    expect(body(1)).toEqual({ data: { LOGS: null } });
    await expect(saveLogTarget(request, 'https://logs.example.org', ' ')).rejects.toThrow(/key/);
    await expect(saveLogTarget(request, 'http://logs.example.org', 'k')).rejects.toThrow(/https/);
    expect(calls).toHaveLength(2);
  });

  it('says what the collector answered', async () => {
    const at = '/api/v1/namespaces/cloudflare-tunnel/services/http:cloudflare-tunnel-manager:http/proxy/api/logs/test';
    await expect(testLogs(fake({ [at]: { ok: false, message: 'answered 401', dropped: [] } }).request)).rejects.toThrow('answered 401');
    expect(await testLogs(fake({ [at]: { ok: true, message: '', dropped: ['message'] } }).request)).toEqual({ dropped: ['message'] });
  });
});
