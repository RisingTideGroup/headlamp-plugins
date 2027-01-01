import { describe, expect, it } from 'vitest';
import type { Connector, Request } from './api';
import { after, apply, Change, Cluster, deployedBy, diffOf, effect, inShort, isBlocked, isOpen, networkNote, parsePort, Path, pathOf, pathsOf, peersIn, Pick, planAllow, planBlock, planClean, planEdit, planOtherSide, planRule, planUnblock, portsIn, portText, readCluster, rowsOf, unchecked, withoutRule } from './network';

const NS = 'kubernetes.io/metadata.name';
const ns = (name: string) => ({ namespaceSelector: { matchLabels: { [NS]: name } } });
const policy = (namespace: string, name: string, spec: object, metadata = {}) => ({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { namespace, name, resourceVersion: '7', ...metadata }, spec });
const pod = (namespace: string, owner: string, labels: object, port: number, extra = {}) => ({
  metadata: { namespace, name: `${owner}-abc-x`, labels, ownerReferences: [{ kind: 'ReplicaSet', name: `${owner}-abc` }] },
  spec: { containers: [{ ports: [{ name: 'http', containerPort: port }] }], ...extra },
  status: { phase: 'Running', podIP: '10.1.0.9' },
});
const service = (namespace: string, name: string, port: number, targetPort: number | string, selector: object) => ({ metadata: { namespace, name }, spec: { clusterIP: '10.2.0.1', selector, ports: [{ port, targetPort }] } });
const tunnelDep = (namespace: string) => ({ metadata: { namespace, name: 'cloudflared' }, spec: { selector: { matchLabels: { app: 'cloudflared' } }, template: { metadata: { labels: { app: 'cloudflared' } } } } });
const INTERNET = { ipBlock: { cidr: '0.0.0.0/0', except: ['10.0.0.0/8', '172.16.0.0/12'] } };

/** As found on a real cluster: this cloudflared reaches the internet, and the api and web pods in public on 8080. */
const egress = policy('cloudflared', 'cloudflared-egress', {
  podSelector: { matchLabels: { app: 'cloudflared' } },
  policyTypes: ['Egress'],
  egress: [
    { to: [INTERNET], ports: [{ protocol: 'TCP', port: 7844 }, { protocol: 'UDP', port: 7844 }, { protocol: 'TCP', port: 443 }] },
    { to: [{ ...ns('public'), podSelector: { matchExpressions: [{ key: 'app', operator: 'In', values: ['api', 'web'] }] } }], ports: [{ protocol: 'TCP', port: 8080 }] },
  ],
});
const cluster = (netpols: unknown[] = [], more: Partial<Cluster> = {}): Cluster => ({
  services: [
    service('headlamp', 'headlamp', 80, 'http', { app: 'headlamp' }),
    service('public', 'web', 80, 8080, { app: 'web' }),
    service('public', 'admin', 80, 8080, { app: 'admin' }),
    service('public', 'web-metrics', 9090, 9090, { app: 'web' }),
  ],
  deployments: [tunnelDep('cloudflared'), tunnelDep('edge')],
  pods: [
    pod('headlamp', 'headlamp', { app: 'headlamp' }, 4466),
    pod('public', 'web', { app: 'web' }, 8080),
    pod('public', 'admin', { app: 'admin' }, 8080),
    pod('cloudflared', 'cloudflared', { app: 'cloudflared' }, 2000),
    pod('edge', 'cloudflared', { app: 'cloudflared' }, 2000),
  ],
  namespaces: Object.fromEntries(['headlamp', 'public', 'cloudflared', 'edge', 'kube-system'].map(n => [n, { [NS]: n }])),
  cilium: [],
  unread: [],
  netpols,
  ...more,
});
const from = { namespace: 'cloudflared', name: 'cloudflared' };
const url = (name: string, namespace: string, port = 80) => `http://${name}.${namespace}.svc.cluster.local:${port}`;
const HEADLAMP = url('headlamp', 'headlamp');
const path = (c: Cluster, to = HEADLAMP, x = from): Path => pathOf(c, 'a.example.org', to, x);
const names = (l: any[]) => l.map(p => p.metadata.name);
const text = (x: Change, sign: string) => diffOf(x).filter(l => l.sign === sign).map(l => l.text);

describe('who reaches what', () => {
  it('compares the pods and the pod port of a policy, not only its namespace', () => {
    const c = cluster([egress]);
    expect(names(path(c).egress)).toEqual(['cloudflared-egress']);
    expect(isBlocked(path(c, url('web', 'public')))).toBe(false);
    expect(isBlocked(path(c, url('admin', 'public')))).toBe(true); // another pod
    expect(isBlocked(path(c, url('web-metrics', 'public', 9090)))).toBe(true); // another port
    expect(isBlocked(path(c, HEADLAMP, { namespace: 'edge', name: 'cloudflared' }))).toBe(false);
  });

  it('reads port names, port ranges, namespace labels and addresses', () => {
    const into = (rule: object, more = {}) => isBlocked(path(cluster([policy('headlamp', 'p', { podSelector: {}, policyTypes: ['Ingress'], ingress: [rule] })], more)));
    const t = ns('cloudflared');
    expect(into({ from: [t], ports: [{ port: 'http' }] })).toBe(false);
    expect(into({ from: [t], ports: [{ port: 'metrics' }] })).toBe(true);
    expect(into({ from: [t], ports: [{ port: 4000, endPort: 5000 }] })).toBe(false);
    expect(into({ from: [t], ports: [{ protocol: 'UDP', port: 4466 }] })).toBe(true);
    expect(into({ from: [{ podSelector: {} }] })).toBe(true);
    expect(into({ from: [{ ...t, podSelector: { matchLabels: { app: 'other' } } }] })).toBe(true);
    expect(into({ from: [{ namespaceSelector: { matchExpressions: [{ key: 'role', operator: 'Exists' }] } }] }, { namespaces: { cloudflared: { role: 'x' } } })).toBe(false);
    expect(into({})).toBe(false);
    expect(into({ from: [INTERNET] })).toBe(true);
    expect(into({ from: [{ ipBlock: { cidr: '10.1.0.0/16' } }] })).toBe(false);
    // Cilium does not match pods by address.
    expect(into({ from: [{ ipBlock: { cidr: '10.1.0.0/16' } }] }, { cilium: [{ metadata: { name: 'x' } }] })).toBe(true);
  });

  it('adds policies up, and leaves out pods on the node network', () => {
    const deny = policy('headlamp', 'default-deny', { podSelector: {}, policyTypes: ['Ingress'] });
    expect(isBlocked(path(cluster([deny])))).toBe(true);
    expect(isBlocked(path(cluster([deny, policy('headlamp', 'in', { podSelector: {}, ingress: [{ from: [ns('cloudflared')] }] })])))).toBe(false);
    const host = cluster([deny]);
    host.pods[0] = pod('headlamp', 'headlamp', { app: 'headlamp' }, 4466, { hostNetwork: true });
    expect(isBlocked(path(host))).toBe(false);
  });

  it('says it in one sentence on the Tunnels tab, for the tunnel in question', () => {
    const on = [{ tunnelId: 't', namespace: 'cloudflared', name: 'cloudflared', replicas: 1 }] as Connector[];
    expect(networkNote(HEADLAMP, 't', on, cluster([egress]))).toContain('blocked from it by cloudflared/cloudflared-egress');
    for (const [tunnel, c] of [['other', cluster([egress])], ['t', cluster()], ['t', null]] as const) expect(networkNote(HEADLAMP, tunnel, on, c)).toBe('');
  });

  it("names Cilium's own policies that could change the answer, for that path", () => {
    const cilium = [{ metadata: { namespace: 'public', name: 'a' } }, { metadata: { namespace: 'headlamp', name: 'b' } }, { metadata: { name: 'everywhere' } }, { metadata: { namespace: 'headlamp', name: 'headlamp-to-apiserver' } }];
    expect(path(cluster([], { cilium })).unsure).toEqual(['b', 'everywhere']);
  });

  it('leaves out a Cilium policy that only forbids addresses', () => {
    const p = (spec: object) => ({ metadata: { name: 'x' }, spec });
    const deny = { enableDefaultDeny: { egress: false }, egressDeny: [{ toCIDR: ['169.254.169.254/32'] }] };
    expect(unchecked(cluster([], { cilium: [p(deny)] }))).toEqual([]);
    for (const spec of [{ egressDeny: deny.egressDeny }, { ...deny, egressDeny: [{ toEntities: ['world'] }] }, { ...deny, ingressDeny: [{}] }]) expect(unchecked(cluster([], { cilium: [p(spec)] }))).toHaveLength(1);
  });
});

describe('the rule table', () => {
  const say = (c: Cluster, n: string, d: 'Ingress' | 'Egress') =>
    rowsOf(c, n, d).map(r => `${r.action} ${[r.from, r.to].map(l => l.map(e => e.app + (e.namespace ? `@${e.namespace}` : '')).join('+')).join(' > ')} ${r.ports}${r.otherSide ? (r.otherSide.all ? ' half' : ' partly') : ''} ${names(r.policies).join()}`.trim());
  const deny = (n: string, ...d: string[]) => policy(n, 'default-deny', { podSelector: {}, policyTypes: d });

  it('has one row per rule, then what happens to the rest', () => {
    const c = cluster([egress, policy('public', 'web-in', { podSelector: { matchLabels: { app: 'web' } }, ingress: [{ from: [{ namespaceSelector: {} }], ports: [{ port: 8080 }, { protocol: 'UDP', port: 8080 }] }] })]);
    expect(say(c, 'public', 'Ingress')).toEqual(['Allow all apps@any namespace > web TCP/UDP 8080 web-in', 'Block anything else > web any web-in', 'Allow anything > admin any']);
    expect(say(c, 'cloudflared', 'Egress')).toEqual([
      'Allow cloudflared > the internet TCP/UDP 7844, TCP 443 cloudflared-egress',
      'Allow cloudflared > web@public TCP 8080 cloudflared-egress',
      'Block all apps > anything else any cloudflared-egress',
    ]);
    expect(say(c, 'cloudflared', 'Ingress')).toEqual(['Allow anything > all apps any']);
    expect(rowsOf(c, 'cloudflared', 'Egress').map(r => r.zones.to)).toEqual([['Internet'], ['public'], null]);
  });

  it('names the policy that closes, and counts one in a namespace without pods', () => {
    const c = cluster([deny('public', 'Ingress'), policy('public', 'in', { podSelector: {}, ingress: [{ from: [ns('edge')] }] }), deny('empty', 'Ingress')]);
    c.namespaces.empty = {};
    expect(say(c, 'public', 'Ingress').pop()).toBe('Block anything else > all apps any default-deny');
    expect(say(c, 'empty', 'Ingress')).toEqual(['Block anything > all apps any default-deny']);
    expect([isOpen(c, 'public'), isOpen(c, 'empty'), isOpen(c, 'headlamp')]).toEqual([false, false, true]);
  });

  it('finds the rules that change nothing, and a Block that an Allow undoes', () => {
    const p = (name: string, ingress: object[], podSelector: object = {}) => policy('public', name, { podSelector, ingress });
    const web = { matchLabels: { app: 'web' } };
    const beaten = (...l: unknown[]) => rowsOf(cluster(l), 'public', 'Ingress').map(r => `${r.action} ${r.beatenBy?.metadata.name ?? '-'}`);
    const edge = { from: [ns('edge')], ports: [{ port: 8080 }] };
    // Wider by namespace, by pods, by port; each alone is enough, and the wider one stays.
    for (const wide of [{ from: [{ namespaceSelector: {} }], ports: [{ port: 8080 }] }, { from: [ns('edge')] }, { from: [ns('edge')], ports: [{ port: 8000, endPort: 8100 }] }]) expect(beaten(p('a', [edge], web), p('b', [wide]))).toEqual(['Allow b', 'Allow -', 'Block -']);
    expect(beaten(p('a', [edge]), p('b', [edge]))).toEqual(['Allow -', 'Allow a', 'Block -']);
    // Not the same: other pods, another port, one of two sources, an address, the own namespace.
    for (const other of [p('b', [edge], web), p('b', [{ ...edge, ports: [{ port: 9090 }] }]), p('b', [{ ...edge, ports: [{ protocol: 'UDP', port: 8080 }] }]), p('b', [{ from: [INTERNET] }]), p('b', [{ from: [{ podSelector: {} }] }])]) expect(beaten(p('a', [{ from: [ns('edge'), ns('headlamp')], ports: [{ port: 8080 }] }]), other)[0]).toBe('Allow -');
    expect(beaten(deny('public', 'Ingress'), p('all', [{}]))).toEqual(['Allow -', 'Block all']);
    expect(beaten(deny('public', 'Ingress'), p('all', [{}], web))).toEqual(['Allow -', 'Block -']);
    expect(beaten(p('all', [{}], web))).toEqual(['Allow -', 'Block all', 'Allow -']);
  });

  it('sums a direction up', () => {
    const of = (...l: unknown[]) => inShort(rowsOf(cluster(l), 'public', 'Ingress'));
    const edge = (sel: object) => policy('public', 'in', { podSelector: sel, ingress: [{ from: [ns('edge')] }, { from: [ns('edge')], ports: [{ port: 1 }] }] });
    expect(of()).toEqual({ state: 'open', allows: 0, half: 0 });
    expect(of(deny('public', 'Ingress'))).toEqual({ state: 'blocked', allows: 0, half: 0 });
    expect(of(edge({}))).toEqual({ state: 'blocked', allows: 1, half: 0 });
    expect(of(edge({ matchLabels: { app: 'web' } }))).toEqual({ state: 'partly', allows: 1, half: 0 });
    expect(of(edge({}), deny('edge', 'Egress'))).toEqual({ state: 'blocked', allows: 0, half: 1 });
    expect(of(deny('public', 'Ingress'), policy('public', 'all', { podSelector: {}, ingress: [{}] })).state).toBe('open');
  });

  it('says when an Allow opens nothing, because the other end blocks it', () => {
    const rule = (n: string) => ({ from: [ns('cloudflared'), ns(n)], ports: [{ port: 4466 }] });
    const c = (n: string) => cluster([egress, policy('headlamp', 'in', { podSelector: {}, ingress: [rule(n)] })]);
    expect(say(c('cloudflared'), 'headlamp', 'Ingress')[0]).toContain(' half ');
    expect(say(c('edge'), 'headlamp', 'Ingress')[0]).toContain(' partly ');
    const anyPort = cluster([policy('headlamp', 'in', { podSelector: {}, ingress: [{ from: [ns('cloudflared')], ports: [{ port: 4466 }] }] }), policy('cloudflared', 'out', { podSelector: {}, policyTypes: ['Egress'], egress: [{ to: [ns('headlamp')] }, { to: [ns('public')] }] })]);
    expect(say(anyPort, 'cloudflared', 'Egress')[0]).not.toMatch(/half|partly/);
    const edge = c('edge');
    const [r] = rowsOf(edge, 'headlamp', 'Ingress');
    expect(r.otherSide).toMatchObject({ apps: [{ namespace: 'cloudflared', name: 'cloudflared' }] });
    const fixed = after(edge, planOtherSide(edge, r.policies[0], 'Ingress', 0));
    expect(say(fixed, 'headlamp', 'Ingress')[0]).not.toMatch(/half|partly/);
    expect(isBlocked(path(fixed))).toBe(false);
  });
});

describe('the rule form', () => {
  const at = (namespace: string, app = ''): Pick => ({ zone: 'namespace', namespace, app });
  const tcp = (port: number) => [{ protocol: 'TCP', port }];

  it('opens what was asked and nothing else, on every side that blocks', () => {
    const closed = policy('public', 'default-deny', { podSelector: {}, policyTypes: ['Ingress'] });
    const c = cluster([egress, closed]);
    const x = planRule(c, at('cloudflared', 'cloudflared'), at('public', 'admin'), tcp(8080));
    expect(x.map(y => [y.kind, y.after.metadata.name])).toEqual([['create', 'rules-cloudflared'], ['create', 'rules-admin']]);
    const then = after(c, x);
    expect(isBlocked(path(then, url('admin', 'public')))).toBe(false);
    expect(isBlocked(path(then, url('web', 'public')))).toBe(true);
    expect(isBlocked(path(then, url('admin', 'public'), { namespace: 'edge', name: 'cloudflared' }))).toBe(true);
    expect(planRule(then, at('cloudflared', 'cloudflared'), at('public', 'admin'), tcp(8080))).toEqual([]);
    expect(planRule(cluster(), at('edge'), at('public'), [])).toEqual([]);
  });

  it('takes the internet, addresses, whole namespaces and every port', () => {
    const c = cluster([policy('public', 'default-deny', { podSelector: {}, policyTypes: ['Ingress', 'Egress'] })]);
    const spec = (from: Pick, to: Pick, ports = tcp(443) as ReturnType<typeof portsIn>) => planRule(c, from, to, ports).map(x => x.after.spec);
    expect(spec(at('public', 'web'), { zone: 'internet' })).toMatchObject([{ podSelector: { matchLabels: { app: 'web' } }, egress: [{ to: [{ ipBlock: { cidr: '0.0.0.0/0' } }], ports: [{ port: 443 }] }] }]);
    expect(spec({ zone: 'range', cidr: '203.0.113.0/24' }, at('public'), [])).toEqual([{ podSelector: {}, policyTypes: ['Ingress'], ingress: [{ from: [{ ipBlock: { cidr: '203.0.113.0/24' } }] }] }]);
    expect(spec({ zone: 'any' }, at('public', 'web'), [{ protocol: 'UDP', port: '' }])).toMatchObject([{ ingress: [{ from: [{ namespaceSelector: {} }], ports: [{ protocol: 'UDP' }] }] }]);
    expect(() => spec({ zone: 'range', cidr: '203.0.113.0' }, at('public'))).toThrow('203.0.113.0/24');
    expect(() => spec({ zone: 'any' }, { zone: 'internet' })).toThrow('one side');
  });

  it('edits a rule in place, and keeps what was not touched', () => {
    const c = cluster([egress]);
    const peers = peersIn(c, egress, 'Egress', 1);
    const ports = portsIn(egress, 'Egress', 1);
    expect(peers.map(p => p.pick)).toEqual([at('public', 'web')]);
    expect(peersIn(c, egress, 'Egress', 0)[0].pick).toEqual({ zone: 'internet' });
    expect(planEdit(c, egress, 'Egress', 1, peers, ports)).toEqual([]);
    const [x] = planEdit(c, egress, 'Egress', 1, [...peers, { pick: at('headlamp', 'headlamp') }], [...ports, ...tcp(4466)]);
    expect(x.patch).toMatchObject([{ op: 'replace', path: '/spec/egress/1' }]);
    expect(x.after.spec.egress[1].to[0]).toBe(egress.spec && (egress.spec as any).egress[1].to[0]);
    expect(text(x, '-')).toEqual([]);
    expect(isBlocked(path(after(c, [x])))).toBe(false);
  });

  it('reads ports as people write them', () => {
    expect(['80', 'udp 53', '8000-8100', 'TCP http', 'UDP any'].map(x => portText(parsePort(x)!))).toEqual(['TCP 80', 'UDP 53', 'TCP 8000-8100', 'TCP http', 'UDP any']);
    for (const x of ['', '0', '70000', '90-80', 'a b', 'http://x']) expect(parsePort(x)).toBeNull();
  });
});

describe('allowing a tunnel', () => {
  it('puts the rules of one app into one policy made here, and leaves the others alone', () => {
    const c = cluster([egress]);
    const first = planAllow(c, path(c));
    expect(first.map(x => [x.kind, x.after.metadata.name, x.after.spec])).toEqual([
      ['create', 'rules-cloudflared', { podSelector: { matchLabels: { app: 'cloudflared' } }, policyTypes: ['Egress'], egress: [{ to: [{ ...ns('headlamp'), podSelector: { matchLabels: { app: 'headlamp' } } }], ports: [{ protocol: 'TCP', port: 4466 }] }] }],
    ]);
    const then = after(c, first);
    expect(then.netpols).toContain(egress);
    expect([path(then), path(then, url('admin', 'public')), path(then, url('web', 'public'))].map(isBlocked)).toEqual([false, true, false]);
    const [second, ...rest] = planAllow(then, path(then, url('admin', 'public')));
    expect(rest).toEqual([]);
    expect([second.kind, second.after.metadata.name, second.patch!.map(p => p.path)]).toEqual(['change', 'rules-cloudflared', ['/spec/egress/-']]);
    expect(text(second, '-')).toEqual([]);
  });

  it('keeps both directions of an app in that policy', () => {
    const closed = ['public', 'cloudflared'].map(n => policy(n, 'default-deny', { podSelector: {}, policyTypes: ['Ingress', 'Egress'] }));
    const at = (namespace: string, app: string): Pick => ({ zone: 'namespace', namespace, app });
    let c = cluster(closed);
    c = after(c, planRule(c, at('public', 'web'), at('public', 'admin'), []));
    const back = planRule(c, at('public', 'admin'), at('public', 'web'), []);
    expect(back.map(x => [x.kind, x.after.metadata.name, x.after.spec.policyTypes])).toEqual([['change', 'rules-admin', ['Ingress', 'Egress']], ['change', 'rules-web', ['Egress', 'Ingress']]]);
    expect(back[0].patch!.map(p => p.path)).toEqual(['/spec/policyTypes', '/spec/egress']);
    c = after(c, back);
    // The last rule of a direction takes the direction along; the last of all, the policy.
    const web = () => c.netpols.find(p => p.metadata.name === 'rules-web');
    const out = withoutRule(c, web(), 'Egress', 0);
    expect([out.kind, out.after.spec]).toMatchObject(['change', { policyTypes: ['Ingress'] }]);
    expect(out.after.spec.egress).toBeUndefined();
    c = after(c, [out]);
    expect(withoutRule(c, web(), 'Ingress', 0).kind).toBe('delete');
    // One policy for both ends is one change.
    const all = planRule(cluster(closed), at('public', ''), at('public', ''), []);
    expect(all.map(x => [x.kind, x.after.metadata.name, x.after.spec.policyTypes])).toEqual([['create', 'rules-all-apps', ['Egress', 'Ingress']]]);
  });

  it('does not close apps that nothing limited, and does not touch a policy that has its name', () => {
    const at = (namespace: string, app = ''): Pick => ({ zone: 'namespace', namespace, app });
    const c = cluster([policy('public', 'web-only', { podSelector: { matchLabels: { app: 'web' } }, policyTypes: ['Ingress'] }), policy('public', 'rules-web', { podSelector: {}, policyTypes: ['Egress'], egress: [{}] })]);
    const x = planRule(c, at('edge'), at('public'), []);
    expect(x.map(y => [y.kind, y.after.metadata.name])).toEqual([['create', 'rules-web-2']]);
    const open = (k: Cluster) => rowsOf(k, 'public', 'Ingress').filter(r => r.action === 'Allow' && !r.policies.length).map(r => r.to[0].app);
    expect([open(c), open(after(c, x))]).toEqual([['admin'], ['admin']]);
  });

  it('makes a policy of its own where the blocking one covers other pods, on both sides, with DNS if that is blocked too', () => {
    const deny = (n: string, d: string) => policy(n, 'default-deny', { podSelector: {}, policyTypes: [d] });
    const c = cluster([deny('cloudflared', 'Egress'), deny('public', 'Ingress')]);
    c.pods.push(pod('kube-system', 'coredns', { 'k8s-app': 'kube-dns' }, 53));
    const changes = planAllow(c, path(c, url('web', 'public')));
    expect(changes.map(x => [x.kind, x.after.metadata.namespace, x.after.metadata.name])).toEqual([
      ['create', 'cloudflared', 'rules-cloudflared'],
      ['create', 'public', 'rules-web'],
    ]);
    expect(JSON.stringify(changes[0].after.spec.egress[1])).toContain('kube-dns');
    const then = after(c, changes);
    expect(isBlocked(path(then, url('web', 'public')))).toBe(false);
    expect(isBlocked(path(then, url('admin', 'public')))).toBe(true);
    expect(isBlocked(path(then, url('web', 'public'), { namespace: 'edge', name: 'cloudflared' }))).toBe(true);
  });
});

describe('blocking other namespaces', () => {
  const hosts = [
    { hostname: 'web.example.org', service: url('web', 'public'), tunnel: 't' },
    { hostname: 'www.example.org', service: url('web', 'public'), tunnel: 't' },
    { hostname: 'hl.example.org', service: HEADLAMP, tunnel: 't' },
  ];
  const on = [{ tunnelId: 't', namespace: 'cloudflared', name: 'cloudflared', replicas: 1 }] as Connector[];

  it('only blocks, says what that cuts off, and keeps what is asked', () => {
    const c = cluster();
    const paths = pathsOf(c, hosts, on);
    const bare = planBlock(c, 'public', []);
    expect(bare.map(x => x.after.spec)).toEqual([{ podSelector: {}, policyTypes: ['Ingress'], ingress: [{ from: [{ podSelector: {} }] }] }]);
    const { closed } = effect(c, bare, paths);
    expect(closed.map(p => p.hostname)).toEqual(['web.example.org', 'www.example.org']);
    const kept = planBlock(c, 'public', closed);
    expect(names(kept.map(x => x.after))).toEqual(['rules-web', 'block-other-namespaces']);
    expect(effect(c, kept, paths).closed).toEqual([]);
    for (const n of ['kube-system', 'cloudflare-tunnel']) expect(() => planBlock(c, n, [])).toThrow();
  });

  it('undoes itself whole, so that no way in is left to block the rest', () => {
    const c = cluster();
    const blocked = after(c, planBlock(c, 'public', pathsOf(c, hosts.slice(0, 1), on)));
    expect(names(planUnblock(blocked, 'public').map(x => x.before))).toEqual(['block-other-namespaces', 'rules-web']);
    expect(after(blocked, planUnblock(blocked, 'public')).netpols).toEqual([]);
    // Somebody's own default-deny still needs it.
    const theirs = after(blocked, [{ kind: 'create', before: null, after: policy('public', 'default-deny', { podSelector: {}, policyTypes: ['Ingress'] }), why: '' }]);
    expect(names(planUnblock(theirs, 'public').map(x => x.before))).toEqual(['block-other-namespaces']);
  });

  it('removes one rule, and tells what that closes', () => {
    const c = cluster([egress]);
    const x = withoutRule(c, egress, 'Egress', 1);
    expect(x.patch).toEqual([{ op: 'remove', path: '/spec/egress/1' }]);
    expect(text(x, '+')).toEqual([]);
    expect(effect(c, [x], pathsOf(c, hosts, on)).closed.map(p => p.hostname)).toEqual(['web.example.org', 'www.example.org']);
  });

  it('deletes a policy made here with its last rule, but not when that would open its pods', () => {
    const closed = cluster([policy('public', 'default-deny', { podSelector: {}, policyTypes: ['Ingress'] })]);
    const made = after(closed, planAllow(closed, path(closed, url('web', 'public'))));
    const mine = made.netpols.find(p => p.metadata.name.startsWith('rules-'));
    expect(withoutRule(made, mine, 'Ingress', 0).kind).toBe('delete');
    expect(withoutRule({ ...made, netpols: [mine] }, mine, 'Ingress', 0).kind).toBe('change');
  });

  it("takes the rules added here along with the installer's policies, where they alone would block the rest", () => {
    const sel = { podSelector: { matchLabels: { app: 'headlamp' } } };
    let c = cluster([policy('headlamp', 'default-deny', { podSelector: {}, policyTypes: ['Ingress', 'Egress'] }), policy('headlamp', 'ingress-from-cloudflared', { ...sel, ingress: [] })]);
    c = after(c, [...planAllow(c, path(c)), ...planRule(c, { zone: 'namespace', namespace: 'headlamp', app: 'headlamp' }, { zone: 'internet' }, [])]);
    c = after(c, planRule(c, { zone: 'namespace', namespace: 'edge', app: '' }, { zone: 'namespace', namespace: 'headlamp', app: 'headlamp' }, []));
    const clean = planClean(c, 'headlamp');
    expect(clean.map(x => `${x.kind} ${(x.before ?? x.after).metadata.name}`)).toEqual(['delete default-deny', 'delete rules-headlamp', 'delete ingress-from-cloudflared']);
    expect(after(c, clean).netpols).toEqual([]);
    // Somebody else still limits what comes in, so those rules stay.
    const other = after(c, [{ kind: 'create', before: null, after: policy('headlamp', 'theirs', { podSelector: {}, policyTypes: ['Ingress'] }), why: '' }]);
    expect(names(after(other, planClean(other, 'headlamp')).netpols)).toContain('rules-headlamp');
  });

  it("removes the installer's policies default-deny first, and leaves one alone that did not come with them", () => {
    const old = ['ingress-from-cloudflared', 'allow-dns', 'keel-egress', 'default-deny', 'mine'].map(n => policy('keel', n, { podSelector: {} }));
    const cilium = [{ metadata: { namespace: 'keel', name: 'keel-to-apiserver' } }];
    expect(names(planClean(cluster(old, { cilium }), 'keel').map(x => x.before))).toEqual(['default-deny', 'allow-dns', 'ingress-from-cloudflared', 'keel-egress', 'keel-to-apiserver']);
    expect(planClean(cluster([policy('keel', 'default-deny', { podSelector: {} })]), 'keel')).toEqual([]);
  });
});

describe('sending it', () => {
  it('refuses a policy that changed meanwhile, and stops there', async () => {
    const calls: [string, string, any][] = [];
    const r: Request = async (p, init) => {
      calls.push([init!.method!, p, init!.body && JSON.parse(String(init!.body))]);
      if (init!.method === 'PATCH') throw Object.assign(new Error('test failed'), { status: 422 });
    };
    const c = cluster([egress]);
    const change = withoutRule(c, egress, 'Egress', 1);
    await expect(apply(r, [change, ...planBlock(c, 'public', [])])).rejects.toThrow('somebody else');
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toBe('/apis/networking.k8s.io/v1/namespaces/cloudflared/networkpolicies/cloudflared-egress');
    expect(calls[0][2][0]).toEqual({ op: 'test', path: '/metadata/resourceVersion', value: '7' });
  });

  it('knows who would deploy a policy again', () => {
    const by = (m: object) => deployedBy({ metadata: m });
    expect(by({ labels: { 'app.kubernetes.io/managed-by': 'Helm' } })).toBe('Helm');
    expect(by({ annotations: { 'argocd.argoproj.io/tracking-id': 'x' } })).toBe('Argo CD');
    expect(by({ annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{}' } })).toBe('kubectl apply');
    expect(by({ labels: { 'app.kubernetes.io/managed-by': 'headlamp-cloudflare-tunnel' } })).toBe('');
  });

  it('says what it could not read; a cluster without Cilium is no failure', async () => {
    const r = (status: number): Request => async p => {
      if (p.includes('cilium') || (status === 403 && p.endsWith('/pods'))) throw Object.assign(new Error('x'), { status: p.includes('cilium') ? 404 : 403 });
      return { items: [] };
    };
    expect((await readCluster(r(200))).unread).toEqual([]);
    expect((await readCluster(r(403))).unread).toEqual(['pods']);
  });
});
