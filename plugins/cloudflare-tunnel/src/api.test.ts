import { describe, expect, it } from 'vitest';
import {
  checkRule,
  createRule,
  deleteRule,
  getStatus,
  hostnameOf,
  isolationPolicy,
  listIsolation,
  listServices,
  parseServiceUrl,
  Request,
  routeName,
  saveSettings,
  saveToken,
  getConnector,
  scaleConnector,
  serviceUrl,
  setIsolation,
  setStackIsolation,
  STACK,
  throughTunnel,
  settingsData,
  splitHostname,
  toRoute,
  tunnelState,
  updateRule,
  Cluster,
  importRule,
  limitsEgress,
  listOtherTunnels,
  takeOver,
  toRule,
} from './api';

const zones = ['example.org', 'example.net'];
const ACCT = 'fb5d0e8640b72b5cf3da11b57995ec42';

function fake(responses: Record<string, any> = {}, notFound: string[] = []) {
  const calls: { path: string; init?: RequestInit }[] = [];
  const request: Request = async (path, init) => {
    calls.push({ path, init });
    if (notFound.some(p => path === p && (init?.method ?? 'GET') === 'PATCH')) throw Object.assign(new Error('nf'), { status: 404 });
    return responses[path] ?? {};
  };
  return { request, calls, body: (i: number) => JSON.parse(String(calls[i].init!.body)) };
}

describe('manager API', () => {
  it('goes through the API server service proxy', async () => {
    const { request, calls } = fake();
    await getStatus(request);
    expect(calls[0].path).toBe('/api/v1/namespaces/cloudflare-tunnel/services/http:cloudflare-tunnel-manager:http/proxy/api/status');
  });
});

describe('settings and token', () => {
  it('maps the form: an existing tunnel clears the name; adopt only when asked', () => {
    expect(settingsData({ accountId: ACCT.toUpperCase(), tunnelId: 'D1DBFDC1-52a5-454f-8f75-e5a415db2289', tunnelName: 'x', adopt: false })).toEqual({
      CLOUDFLARE_ACCOUNT_ID: ACCT,
      TUNNEL_ID: 'd1dbfdc1-52a5-454f-8f75-e5a415db2289',
      TUNNEL_NAME: '',
      TUNNEL_ADOPT: '',
    });
    expect(settingsData({ accountId: ACCT, tunnelId: '', tunnelName: ' prod-nyc1 ', adopt: true }).TUNNEL_NAME).toBe('prod-nyc1');
  });

  it('patches the settings ConfigMap, and creates it on 404', async () => {
    const cm = '/api/v1/namespaces/cloudflare-tunnel/configmaps';
    const { request, calls, body } = fake({}, [`${cm}/cloudflare-tunnel-settings`]);
    await saveSettings(request, { accountId: ACCT, tunnelId: '', tunnelName: 'prod', adopt: false });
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
    const { request, calls, body } = fake();
    const name = await createRule(request, { hostname: 'hl.example.org', service: serviceUrl('headlamp', 'headlamp', 4466) }, zones, []);
    expect(name).toBe('hl-example-org');
    expect(body(0).spec).toEqual({ hostname: 'hl.example.org', service: 'http://headlamp.headlamp.svc.cluster.local:4466' });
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

describe('connector', () => {
  it('scales through the scale subresource, 0..10 only', async () => {
    const { request, calls, body } = fake();
    await scaleConnector(request, 'cloudflared', 0);
    expect(calls[0].path).toBe('/apis/apps/v1/namespaces/cloudflare-tunnel/deployments/cloudflared/scale');
    expect(body(0)).toEqual({ spec: { replicas: 0 } });
    await expect(scaleConnector(request, 'cloudflared', 11)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it("takes the installer's own name before the usual one, which may be somebody else's tunnel", async () => {
    const at = (names: string[], status = 404) => async (path: string) => {
      const name = path.split('/').pop()!;
      if (names.includes(name)) return { spec: { replicas: 2 }, status: { readyReplicas: 1 } };
      throw Object.assign(new Error('no'), { status });
    };
    expect(await getConnector(at(['headlamp-cloudflared', 'cloudflared']))).toEqual({ name: 'headlamp-cloudflared', ours: false, replicas: 2, ready: 1 });
    expect((await getConnector(at(['cloudflared']))).name).toBe('cloudflared');
    await expect(getConnector(at(['cloudflared'], 500))).rejects.toThrow();
  });

  it('derives the tunnel state', () => {
    expect(tunnelState({ name: 'cloudflared', ours: true, replicas: 0, ready: 0 })).toBe('Stopped');
    expect(tunnelState({ name: 'cloudflared', ours: true, replicas: 2, ready: 0 })).toBe('Starting');
    expect(tunnelState({ name: 'cloudflared', ours: true, replicas: 2, ready: 1 })).toBe('Degraded');
    expect(tunnelState({ name: 'cloudflared', ours: true, replicas: 2, ready: 2 })).toBe('Running');
  });
});

describe('namespace isolation', () => {
  const policy = (namespace: string, name: string, ingress: unknown[]) => ({ metadata: { namespace, name }, spec: { podSelector: {}, ingress } });
  const nsPeer = (name: string) => ({ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': name } } });
  const list = (names: string[], policies: unknown[]) =>
    listIsolation(
      fake({
        '/api/v1/namespaces': { items: names.map(name => ({ metadata: { name } })) },
        '/apis/networking.k8s.io/v1/networkpolicies': { items: policies },
      }).request
    );

  it('turns on by creating one policy, off by deleting only that one', async () => {
    const { request, calls, body } = fake();
    await setIsolation(request, 'client-a', true);
    await setIsolation(request, 'client-a', false);
    const c = '/apis/networking.k8s.io/v1/namespaces/client-a/networkpolicies';
    expect(calls.map(x => `${x.init?.method} ${x.path}`)).toEqual([`POST ${c}`, `DELETE ${c}/isolate-namespace`]);
    expect(body(0)).toEqual(isolationPolicy('client-a'));
  });

  it('leaves the cluster namespaces and the bundle alone', async () => {
    const { request, calls } = fake();
    for (const ns of ['kube-system', 'headlamp', 'cloudflare-tunnel', 'keel', '../x']) await expect(setIsolation(request, ns, true)).rejects.toThrow();
    expect(calls).toHaveLength(0);
    expect((await list(['kube-system', 'headlamp', 'client-b', 'client-a'], [])).apps.map(n => n.name)).toEqual(['client-a', 'client-b']);
  });

  it('reports our policy, and only ours, as isolated', async () => {
    const foreign = policy('b', 'isolate-namespace', []);
    expect((await list(['a', 'b'], [isolationPolicy('a'), foreign])).apps).toEqual([
      { name: 'a', isolated: true, openedBy: [] },
      { name: 'b', isolated: false, openedBy: [] },
    ]);
  });

  it('names the policies that still let other traffic in', async () => {
    const policies = [
      isolationPolicy('a'),
      policy('a', 'default-deny', []),
      policy('a', 'same-ns', [{ from: [{ podSelector: {} }] }]),
      policy('a', 'tunnel', [{ from: [nsPeer('cloudflare-tunnel')] }]),
      policy('a', 'self', [{ from: [nsPeer('a')] }]),
      policy('a', 'everyone', [{}]),
      policy('a', 'all-namespaces', [{ from: [{ namespaceSelector: {} }] }]),
      policy('a', 'one-namespace', [{ from: [nsPeer('b')] }]),
      policy('a', 'addresses', [{ from: [{ ipBlock: { cidr: '10.0.0.0/8' } }] }]),
      policy('b', 'elsewhere', [{}]),
    ];
    expect((await list(['a'], policies)).apps[0].openedBy).toEqual(['everyone', 'all-namespaces', 'one-namespace', 'addresses']);
  });
});

describe("the stack's own isolation", () => {
  const NP = '/apis/networking.k8s.io/v1/networkpolicies';
  const CNP = '/apis/cilium.io/v2/ciliumnetworkpolicies';
  const names = { '/api/v1/namespaces': { items: ['headlamp', 'cloudflare-tunnel'].map(name => ({ metadata: { name } })) } };
  const at = (namespace: string, list: string[]) => ({ items: list.map(name => ({ metadata: { name, namespace } })) });

  it('is off on a fresh install, and only offers what is installed', async () => {
    const s = await listIsolation(fake(names).request);
    expect(s.stack.map(x => [x.id, x.on])).toEqual([['tunnel', false], ['headlamp', false]]);
    expect(s.cilium).toBe(true);
  });

  it('without Cilium says so; any other failure is not taken for that', async () => {
    const failing = (status: number): Request => async path => {
      if (path === CNP) throw Object.assign(new Error('x'), { status });
      return (names as Record<string, unknown>)[path] ?? {};
    };
    expect((await listIsolation(failing(404))).cilium).toBe(false);
    await expect(listIsolation(failing(403))).rejects.toThrow();
  });

  it("shows an older install's policies as on, and removes them without cutting Headlamp off in between", async () => {
    const { request, calls } = fake({
      ...names,
      [NP]: at('headlamp', ['allow-dns', 'default-deny', 'ingress-from-cloudflared', 'mine']),
      [CNP]: at('headlamp', ['headlamp-to-apiserver']),
    });
    const hl = (await listIsolation(request)).stack.find(x => x.id === 'headlamp')!;
    expect(hl.on).toBe(true);
    calls.length = 0;
    await setStackIsolation(request, hl, false);
    expect(calls.map(c => c.path.split('/').pop())).toEqual(['rtg-headlamp', 'rtg-headlamp', 'default-deny', 'allow-dns', 'ingress-from-cloudflared', 'headlamp-to-apiserver']);
    calls.length = 0;
    await setStackIsolation(request, hl, true);
    expect(calls.map(c => c.init!.method)).toEqual(['POST', 'POST', 'DELETE', 'DELETE', 'DELETE', 'DELETE']);
    expect(calls[0].path).toContain('ciliumnetworkpolicies');
  });

  it("leaves a default-deny alone that did not come with ours", async () => {
    const { request } = fake({ ...names, [NP]: at('cloudflare-tunnel', ['default-deny', 'allow-dns']) });
    expect((await listIsolation(request)).stack[0]).toMatchObject({ on: false, old: [] });
  });

  it('selects only pods with both of our labels', () => {
    for (const p of STACK.flatMap(s => s.policies)) {
      expect(Object.keys((p.spec.podSelector ?? p.spec.endpointSelector).matchLabels)).toEqual(['app.kubernetes.io/name', 'app.kubernetes.io/part-of']);
    }
  });

  it('knows whether this page came through our tunnel', () => {
    const route = (hostname: string, state: 'Ready' | 'Conflict' = 'Ready', ns = 'headlamp') => ({ name: 'x', hostname, service: serviceUrl(ns, 'rtg-headlamp', 4466), state, message: '' });
    const up = { name: 'cloudflared', ours: true, replicas: 2, ready: 1 };
    expect(throughTunnel('hl.example.org', [route('hl.example.org')], up)).toBe(true);
    expect(throughTunnel('hl.example.org', [route('*.example.org')], up)).toBe(true);
    expect(throughTunnel('localhost', [], null)).toBe(true);
    expect(throughTunnel('hl.example.org', [route('hl.example.org', 'Conflict')], up)).toBe(false);
    expect(throughTunnel('hl.example.org', [route('hl.example.org', 'Ready', 'apps')], up)).toBe(false);
    expect(throughTunnel('hl.example.org', [route('hl.example.org')], { ...up, ready: 0 })).toBe(false);
    expect(throughTunnel('old.example.org', [route('hl.example.org')], up)).toBe(false);
  });
});

describe('taking over a tunnel', () => {
  const svc = (namespace: string, name: string, port: number, clusterIP = '10.0.0.1') => ({ metadata: { namespace, name }, spec: { clusterIP, ports: [{ port }] } });
  const cluster: Cluster = { services: [svc('edge', 'shop', 80), svc('b', 'portal', 443, '10.0.0.2'), svc('b', 'db', 5432, '10.0.0.3')], netpols: [] };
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
    expect(as('http://shop', undefined, cluster, '').problem).toContain('Choose where');
    expect(as('https://portal.b', { caPool: '/x.pem' }).problem).toContain('/x.pem');
    const shut = { metadata: { namespace: 'edge', name: 'd' }, spec: { podSelector: {}, policyTypes: ['Ingress'] } };
    expect(as('http://shop', undefined, { ...cluster, netpols: [shut] }).problem).toContain('keep our tunnel out');
    expect(as('http://shop', undefined, { ...cluster, netpols: [shut, isolationPolicy('edge')] }).rule).toBeTruthy();
  });

  it('does not save a rule whose settings the installed definition drops', async () => {
    const { request, calls } = fake();
    const rule = { hostname: 'a.example.org', service: 'http://shop.edge.svc.cluster.local:80', originRequest: { noTLSVerify: true } };
    await expect(importRule(request, rule, zones, [])).rejects.toThrow('Update the bundle');
    expect(calls.map(c => c.path.split('?')[1])).toEqual(['dryRun=All']);
  });

  it('notices a policy that limits what the old cloudflared can reach', () => {
    const p = (spec: object) => [{ metadata: { namespace: 'edge' }, spec }];
    expect(limitsEgress('edge', p({ policyTypes: ['Ingress', 'Egress'] }))).toBe(true);
    expect(limitsEgress('edge', p({ egress: [] }))).toBe(true);
    expect(limitsEgress('edge', p({ ingress: [] }))).toBe(false);
    expect(limitsEgress('other', p({ egress: [] }))).toBe(false);
  });

  it('never lists the cloudflared in use as another tunnel', async () => {
    const d = (namespace: string, name: string, image = 'cloudflare/cloudflared:latest') => ({ metadata: { namespace, name }, spec: { replicas: 1, template: { spec: { containers: [{ image }] } } } });
    const at = (items: unknown[]) => listOtherTunnels(async () => ({ items }));
    const names = async (items: unknown[]) => (await at(items)).map(o => `${o.namespace}/${o.name}`);
    expect(await names([d('cloudflare-tunnel', 'cloudflared'), d('edge', 'cf'), d('edge', 'web', 'nginx')])).toEqual(['edge/cf']);
    expect(await names([d('cloudflare-tunnel', 'cloudflared'), d('cloudflare-tunnel', 'headlamp-cloudflared')])).toEqual(['cloudflare-tunnel/cloudflared']);
  });

  it('writes the routes before our cloudflared restarts, and changes nothing if they moved meanwhile', async () => {
    const rules = [{ hostname: 'app.example.org', service: 'http://shop' }, { service: 'http_status:404' }];
    const tunnel = { id: 'd1dbfdc1-52a5-454f-8f75-e5a415db2289', name: 'old', status: '', local: false, rules };
    const run = async (now: unknown[], connector: string | null) => {
      const writes: string[] = [];
      const pass = { lastPass: { ok: true, tunnel: { id: tunnel.id }, differences: [], waiting: [] } };
      const request: Request = async (path, init) => {
        const method = init?.method ?? 'GET';
        if (method !== 'GET' && !path.includes('dryRun')) writes.push(`${method} ${path.split('?')[0].split('/').pop()}`);
        if (path.includes('/api/routes')) return { ...tunnel, rules: now };
        return path.includes('/proxy/api/') ? pass : { items: [] };
      };
      const plan = { accountId: ACCT, tunnel, zones, rows: [{ rule: rules[0], choice: 'import' as const, as: as('http://shop').rule }] };
      const error = await takeOver(request, plan, connector, () => {}, async () => {}).then(() => '', e => e.message);
      return { writes, error };
    };
    const settings = 'PATCH cloudflare-tunnel-settings';
    expect(await run(rules, 'cloudflared')).toEqual({ error: '', writes: [settings, 'POST reconcile', 'POST tunnelroutes', 'POST reconcile', 'PATCH cloudflared'] });
    expect((await run(rules, null)).writes).not.toContain('PATCH cloudflared');
    const moved = await run([], 'cloudflared');
    expect(moved.error).toContain('changed since');
    expect(moved.writes).toEqual([]);
  });
});
