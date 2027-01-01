// The cluster's network policies: who can connect to what, which policy says so, and changes to
// them. Every change is a plan first, so that the page can show its YAML before it is sent.
import { Connector, json, NAMESPACE, Request } from './api';

const MANAGED_BY = 'app.kubernetes.io/managed-by';
const PLUGIN = 'headlamp-cloudflare-tunnel';
const NS_NAME = 'kubernetes.io/metadata.name';
/** Ours, one per namespace. The second is what earlier versions called it; that one also let the tunnels' namespaces in. */
export const BLOCK_POLICY = 'block-other-namespaces';
const BLOCK_POLICIES = [BLOCK_POLICY, 'isolate-namespace'];
/** The cluster's own, and the manager's: this page reaches the manager through the API server, which a block would stop. */
export const NO_BLOCK = ['kube-system', 'kube-public', 'kube-node-lease', NAMESPACE];

const NETPOLS = '/apis/networking.k8s.io/v1/networkpolicies';
const collectionOf = (kind: string, namespace: string) =>
  kind === 'CiliumNetworkPolicy'
    ? `/apis/cilium.io/v2/namespaces/${namespace}/ciliumnetworkpolicies`
    : `/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies`;

// --- reading ------------------------------------------------------------------------------------

export interface Cluster {
  services: any[];
  netpols: any[];
  deployments: any[];
  pods: any[];
  /** Labels by namespace: a policy can choose namespaces by any of them. */
  namespaces: Record<string, Record<string, string>>;
  /** Cilium's own kinds, which are listed but not evaluated. Those for the whole cluster have no namespace. */
  cilium: any[];
  /** What could not be read, in words. */
  unread: string[];
}

export async function readCluster(r: Request): Promise<Cluster> {
  const unread: string[] = [];
  const list = (path: string, what: string, mayBeMissing = false) =>
    r(path).then(
      x => (x?.items ?? []) as any[],
      e => {
        if (!mayBeMissing || (e as { status?: number })?.status !== 404) unread.push(what);
        return [] as any[];
      }
    );
  const [services, netpols, deployments, pods, namespaces, cnp, ccnp] = await Promise.all([
    r('/api/v1/services').then(x => (x?.items ?? []) as any[]),
    list(NETPOLS, 'network policies'),
    list('/apis/apps/v1/deployments', 'Deployments'),
    list('/api/v1/pods', 'pods'),
    list('/api/v1/namespaces', 'namespaces'),
    list('/apis/cilium.io/v2/ciliumnetworkpolicies', "Cilium's network policies", true),
    list('/apis/cilium.io/v2/ciliumclusterwidenetworkpolicies', "Cilium's cluster-wide policies", true),
  ]);
  return {
    services,
    netpols,
    deployments,
    pods,
    namespaces: Object.fromEntries(namespaces.map(n => [n.metadata.name, n.metadata.labels ?? {}])),
    cilium: [...cnp, ...ccnp],
    unread,
  };
}

/** Pods that are alike: same owner, same labels. */
export interface Workload {
  namespace: string;
  name: string;
  labels: Record<string, string>;
  /** Its named ports. */
  ports: Record<string, number>;
  /** Every port it says it listens on. */
  listens: { protocol: string; port: number; name?: string }[];
  ips: string[];
  /** On the node's own network, where network policies do not apply. */
  host: boolean;
  /** Not pods at all, but these addresses outside the cluster. */
  address?: string;
}

const known = new WeakMap<Cluster, Workload[]>();
export function workloads(c: Cluster): Workload[] {
  const had = known.get(c);
  if (had) return had;
  const all = new Map<string, Workload>();
  const add = (namespace: string, name: string, labels: Record<string, string>, spec: any, ip?: string) => {
    const key = JSON.stringify([namespace, name, Object.entries(labels).sort()]);
    const listens = ((spec?.containers ?? []) as any[]).flatMap(x => x.ports ?? []).map(p => ({ protocol: p.protocol ?? 'TCP', port: p.containerPort, ...(p.name ? { name: p.name } : {}) }));
    const w: Workload = all.get(key) ?? { namespace, name, labels, ports: Object.fromEntries(listens.filter(p => p.name).map(p => [p.name, p.port])), listens, ips: [], host: !!spec?.hostNetwork };
    if (ip) w.ips.push(ip);
    all.set(key, w);
  };
  for (const p of c.pods) {
    if (['Succeeded', 'Failed'].includes(p.status?.phase)) continue;
    const owner = (p.metadata.ownerReferences ?? [])[0];
    const name = owner?.kind === 'ReplicaSet' ? owner.name.replace(/-[^-]+$/, '') : owner?.name ?? p.metadata.name;
    add(p.metadata.namespace, name, p.metadata.labels ?? {}, p.spec, p.status?.podIP);
  }
  // A Deployment without pods now can have some later.
  for (const d of c.deployments) {
    const { namespace, name } = d.metadata;
    if (![...all.values()].some(w => w.namespace === namespace && w.name === name)) add(namespace, name, d.spec?.template?.metadata?.labels ?? {}, d.spec?.template?.spec);
  }
  const list = [...all.values()].sort((a, b) => a.name.localeCompare(b.name));
  known.set(c, list);
  return list;
}

// --- what a policy says -------------------------------------------------------------------------

export type Direction = 'Ingress' | 'Egress';
const KEYS = { Ingress: ['ingress', 'from'], Egress: ['egress', 'to'] } as const;
const rulesOf = (p: any, d: Direction): any[] => p.spec?.[KEYS[d][0]] ?? [];
const peersOf = (rule: any, d: Direction): any[] => rule?.[KEYS[d][1]] ?? [];

function selects(selector: any, labels: Record<string, string>): boolean {
  return (
    Object.entries(selector?.matchLabels ?? {}).every(([k, v]) => labels[k] === v) &&
    ((selector?.matchExpressions ?? []) as any[]).every(e => {
      const v = labels[e.key];
      if (e.operator === 'In') return v !== undefined && e.values.includes(v);
      if (e.operator === 'NotIn') return v === undefined || !e.values.includes(v);
      return (e.operator === 'Exists') === (v !== undefined);
    })
  );
}
const everything = (selector: any) => !Object.keys(selector?.matchLabels ?? {}).length && !(selector?.matchExpressions ?? []).length;

const types = (p: any): Direction[] => p.spec?.policyTypes ?? ['Ingress', ...(p.spec?.egress ? ['Egress'] : [])];

/** The policies that limit this direction for these pods. None: nothing is limited. */
const limiting = (c: Cluster, d: Direction, w: Workload) =>
  w.host
    ? []
    : c.netpols.filter(
        p =>
          p.metadata.namespace === w.namespace &&
          types(p).includes(d) &&
          selects(p.spec?.podSelector, w.labels)
      );

const EVERYWHERE = '0.0.0.0/0';
const ipv4 = (ip: string) => ip.split('.').reduce((n, x) => n * 256 + Number(x), 0);
function inRange(ip: string, cidr: string): boolean {
  const [base, bits] = cidr.split('/');
  if (!/^[\d.]+$/.test(ip) || !/^[\d.]+$/.test(base)) return false;
  const size = 2 ** (32 - Number(bits));
  return Math.floor(ipv4(ip) / size) === Math.floor(ipv4(base) / size);
}

function peerIs(c: Cluster, peer: any, of: string, w: Workload): boolean {
  if (w.address) {
    if (!peer.ipBlock) return false;
    const [ip, bits] = w.address.split('/');
    const [, theirs] = peer.ipBlock.cidr.split('/');
    // The private ranges that a rule for the internet leaves out are not the internet.
    const left = w.address === EVERYWHERE ? [] : ((peer.ipBlock.except ?? []) as string[]);
    return Number(theirs) <= Number(bits) && inRange(ip, peer.ipBlock.cidr) && !left.some(x => inRange(ip, x));
  }
  if (peer.ipBlock) {
    // Cilium never matches a pod by address; others do.
    const { cidr, except = [] } = peer.ipBlock;
    return !c.cilium.length && w.ips.length > 0 && w.ips.every(ip => inRange(ip, cidr) && !(except as string[]).some(x => inRange(ip, x)));
  }
  const inNamespace = peer.namespaceSelector ? selects(peer.namespaceSelector, { [NS_NAME]: w.namespace, ...c.namespaces[w.namespace] }) : w.namespace === of;
  return inNamespace && selects(peer.podSelector, w.labels);
}

/** `port` is the pod's, not the Service's; undefined (not known) counts as allowed, null is every port. */
function portIs(rule: any, to: Workload, port: number | undefined | null, protocol: string): boolean {
  const ports = (rule.ports ?? []) as any[];
  if (port === null) return !ports.length;
  return (
    !ports.length ||
    ports.some(p => {
      if ((p.protocol ?? 'TCP') !== protocol) return false;
      if (p.port === undefined || port === undefined) return true;
      if (typeof p.port === 'string') return to.ports[p.port] === port;
      return p.endPort ? port >= p.port && port <= p.endPort : port === p.port;
    })
  );
}

/** The policies that stop this, on each side; both empty: it gets through. */
function stoppedBy(c: Cluster, from: Workload, to: Workload, port: number | undefined | null, protocol = 'TCP'): { egress: any[]; ingress: any[] } {
  const side = (d: Direction, own: Workload, other: Workload) => {
    const here = limiting(c, d, own);
    const open = here.some(p => rulesOf(p, d).some(rule => portIs(rule, to, port, protocol) && (!peersOf(rule, d).length || peersOf(rule, d).some(x => peerIs(c, x, own.namespace, other)))));
    return open ? [] : here;
  };
  return { egress: side('Egress', from, to), ingress: from.host && !from.address ? [] : side('Ingress', to, from) };
}

// --- from a tunnel to an app ---------------------------------------------------------------------

/** A hostname on its way from one cloudflared to its app. */
export interface Path {
  hostname: string;
  service: string;
  from: { namespace: string; name: string };
  to: { namespace: string; name: string } | null;
  /** The policies that block it: where the cloudflared runs, and where the app runs. */
  egress: any[];
  ingress: any[];
  /** Cilium policies on either side, which could change the answer. */
  unsure: string[];
}

const union = (lists: any[][]) => [...new Set(lists.flat())];

function ends(c: Cluster, service: string, from: { namespace: string; name: string }) {
  const m = /^[a-z]+:\/\/([a-z0-9-]+)\.([a-z0-9-]+)\.svc\.cluster\.local:(\d+)$/.exec(service);
  const svc = m && c.services.find(s => s.metadata.name === m[1] && s.metadata.namespace === m[2]);
  const dep = c.deployments.find(d => d.metadata.namespace === from.namespace && d.metadata.name === from.name);
  // Without a selector its addresses are written by hand, and can be anywhere.
  if (!m || !svc?.spec?.selector || !dep) return null;
  const selector = { matchLabels: svc.spec.selector as Record<string, string> };
  const pods = workloads(c).filter(w => w.namespace === m[2] && selects(selector, w.labels));
  const apps = pods.length ? pods : [{ namespace: m[2], name: m[1], labels: selector.matchLabels, ports: {}, listens: [], ips: [], host: false }];
  const port = Number(m[3]);
  const target = svc.spec.clusterIP === 'None' ? port : ((svc.spec.ports ?? []) as any[]).find(p => p.port === port)?.targetPort ?? port;
  const tunnel = workloads(c).filter(w => w.namespace === from.namespace && selects(dep.spec?.selector, w.labels));
  return { svc, dep, selector, apps, tunnel, portOf: (w: Workload): number | undefined => (typeof target === 'number' ? target : w.ports[target]) };
}

export function pathOf(c: Cluster, hostname: string, service: string, from: { namespace: string; name: string }): Path {
  const e = ends(c, service, from);
  const stops = e ? e.tunnel.flatMap(t => e.apps.map(a => stoppedBy(c, t, a, e.portOf(a)))) : [];
  const to = e && { namespace: e.svc.metadata.namespace as string, name: e.svc.metadata.name as string };
  return {
    hostname,
    service,
    from,
    to,
    egress: union(stops.map(s => s.egress)),
    ingress: union(stops.map(s => s.ingress)),
    unsure: to ? c.cilium.filter(p => !isInstallers(p) && !onlyOutside(p) && [from.namespace, to.namespace, undefined].includes(p.metadata.namespace)).map(p => p.metadata.name) : [],
  };
}
/** A Cilium policy that only forbids addresses, and leaves the rest as it was. In Cilium an address never means a pod. */
function onlyOutside(p: any): boolean {
  return [p.spec, ...(p.specs ?? [])].filter(Boolean).every(
    (x: any) =>
      !x.ingress?.length &&
      !x.egress?.length &&
      !x.ingressDeny?.length &&
      x.enableDefaultDeny?.egress === false &&
      ((x.egressDeny ?? []) as any[]).every(r => Object.keys(r).every(k => ['toCIDR', 'toCIDRSet', 'toPorts'].includes(k)))
  ) && !!(p.spec || p.specs?.length);
}
/** Cilium policies that could make the tables wrong. */
export const unchecked = (c: Cluster) => c.cilium.filter(p => !isInstallers(p) && !onlyOutside(p));
export const isBlocked = (p: Path) => p.egress.length + p.ingress.length > 0;

const serving = (connectors: Connector[], tunnel: string) => connectors.filter(x => x.tunnelId === tunnel && x.replicas > 0);

/** Every hostname with every cloudflared that serves its tunnel. */
export const pathsOf = (c: Cluster, hosts: { hostname: string; service: string; tunnel: string }[], connectors: Connector[]): Path[] =>
  hosts.flatMap(h => serving(connectors, h.tunnel).map(x => pathOf(c, h.hostname, h.service, { namespace: x.namespace, name: x.name })));

/** One sentence if a policy is in the way, or nothing. */
export function networkNote(service: string, tunnel: string, connectors: Connector[], c: Cluster | null): string {
  const blocked = c ? pathsOf(c, [{ hostname: '', service, tunnel }], connectors).filter(isBlocked) : [];
  if (!blocked.length) return '';
  const names = union(blocked.map(p => [...p.egress, ...p.ingress])).map(p => `${p.metadata.namespace}/${p.metadata.name}`);
  return `The cloudflared in ${[...new Set(blocked.map(p => p.from.namespace))].join(' and ')} is blocked from it by ${names.join(', ')}, so it probably loads forever. Allow it under Network policies.`;
}

// --- a namespace as a rule table ------------------------------------------------------------------

function selectorText(s: any): string {
  return [
    ...Object.entries(s?.matchLabels ?? {}).map(([k, v]) => `${k}=${v}`),
    ...((s?.matchExpressions ?? []) as any[]).map(e => (e.values?.length ? `${e.key} ${e.operator === 'NotIn' ? 'not in' : 'in'} (${e.values.join(', ')})` : `${e.operator === 'Exists' ? 'with' : 'without'} ${e.key}`)),
  ].join(', ');
}

/** One end of a rule, by the names of the apps it means now. */
export interface End {
  app: string;
  /** Not set: the app that the policy is about, or something outside the cluster. */
  namespace?: string;
  /** What the policy itself says, where that is more than the names. */
  selector: string;
}

const distinct = (l: string[]) => [...new Set(l)];

function podsEnd(selector: any, here: Workload[]): string {
  if (everything(selector)) return 'all apps';
  const names = distinct(here.filter(w => selects(selector, w.labels)).map(w => w.name));
  return names.join(', ') || `no app now (${selectorText(selector)})`;
}

function peerEnd(c: Cluster, peer: any, of: string): End {
  if (peer.ipBlock) {
    const { cidr, except } = peer.ipBlock;
    const all = ['0.0.0.0/0', '::/0'].includes(cidr);
    return { app: all ? (except?.length ? 'the internet' : 'any address') : cidr, selector: except?.length ? `${cidr} except ${except.join(', ')}` : cidr };
  }
  const selector = [peer.namespaceSelector && !everything(peer.namespaceSelector) && `namespace: ${selectorText(peer.namespaceSelector)}`, !everything(peer.podSelector) && `pods: ${selectorText(peer.podSelector)}`]
    .filter(Boolean)
    .join('; ');
  const all = workloads(c);
  if (!peer.namespaceSelector) return { app: podsEnd(peer.podSelector, all.filter(w => w.namespace === of)), namespace: 'this namespace', selector };
  if (everything(peer.namespaceSelector)) return { app: podsEnd(peer.podSelector, all), namespace: 'any namespace', selector };
  const names = Object.keys(c.namespaces).filter(n => selects(peer.namespaceSelector, { [NS_NAME]: n, ...c.namespaces[n] }));
  return {
    app: podsEnd(peer.podSelector, all.filter(w => names.includes(w.namespace))),
    namespace: names.join(', ') || `no namespace now (${selectorText(peer.namespaceSelector)})`,
    selector,
  };
}

/** TCP and UDP of one port together. */
function portsText(rule: any): string {
  const by = new Map<string, string[]>();
  for (const p of (rule?.ports ?? []) as any[]) {
    const port = p.port === undefined ? 'any' : `${p.port}${p.endPort ? `–${p.endPort}` : ''}`;
    by.set(port, [...(by.get(port) ?? []), p.protocol ?? 'TCP']);
  }
  return [...by].map(([port, protocols]) => `${distinct(protocols).sort().join('/')} ${port}`).join(', ') || 'any';
}

/** What the filters and the form call everything outside the cluster. */
export const INTERNET_ZONE = 'Internet';

export interface Row {
  direction: Direction;
  action: 'Allow' | 'Block';
  from: End[];
  to: End[];
  ports: string;
  /** None: this is how it is without a policy. */
  policies: any[];
  /** The rule's place in its policy, if the row is one. */
  index: number | null;
  /** Apps at the other end whose own policies still stop this; `all`: every one, so the rule alone opens nothing. */
  otherSide: { all: boolean; apps: { namespace: string; name: string }[]; policies: any[] } | null;
  /** A policy that makes this row change nothing: it allows the same and more, or, for a Block, everything. */
  beatenBy: any | null;
  /** The namespaces at either end, and INTERNET; null: any. */
  zones: { from: string[] | null; to: string[] | null };
}

/** A connection inside the cluster needs the policies of both its ends. */
function otherSide(c: Cluster, policy: any, d: Direction, rule: any): Row['otherSide'] {
  const all = workloads(c);
  const own = all.filter(w => w.namespace === policy.metadata.namespace && limiting(c, d, w).includes(policy));
  const peers = all.filter(w => !peersOf(rule, d).length || peersOf(rule, d).some(x => peerIs(c, x, policy.metadata.namespace, w)));
  // Without a port: one that gets through is enough, so look at those the app says it listens on.
  const portsFor = (to: Workload): any[] => (rule.ports?.length ? rule.ports : to.listens.length ? to.listens : [{}]);
  const stopped = new Map<string, any[]>();
  let open = false;
  for (const peer of peers) {
    for (const w of own) {
      const [from, to] = d === 'Ingress' ? [peer, w] : [w, peer];
      const by = portsFor(to).map(p => stoppedBy(c, from, to, typeof p.port === 'string' ? to.ports[p.port] : p.port ?? null, p.protocol ?? 'TCP')[d === 'Ingress' ? 'egress' : 'ingress']);
      const key = `${peer.namespace}/${peer.name}`;
      if (by.every(l => l.length)) stopped.set(key, union([stopped.get(key) ?? [], ...by]));
      else open = true;
    }
  }
  // An address is outside the cluster, so it has no policies.
  const outside = !peersOf(rule, d).length || peersOf(rule, d).some(x => x.ipBlock);
  return stopped.size ? { all: !open && !outside, apps: [...stopped.keys()].map(k => ({ namespace: k.split('/')[0], name: k.split('/')[1] })), policies: union([...stopped.values()]) } : null;
}

const like = (a: any, b: any) => toYaml(a ?? {}).join() === toYaml(b ?? {}).join();
const noPeer = (rule: any, d: Direction) => !peersOf(rule, d).length;

/** Does rule `b` allow all that rule `a` does? By what they say, not by the pods of this moment; in doubt, no. */
function within(a: { policy: any; rule: any }, b: { policy: any; rule: any }, d: Direction): boolean {
  const pods = (x: any, y: any) => everything(y) || like(x, y);
  const peer = (x: any, y: any) => {
    if (x.ipBlock || y.ipBlock) return !!x.ipBlock && !!y.ipBlock && (like(x.ipBlock, y.ipBlock) || (y.ipBlock.cidr === EVERYWHERE && !y.ipBlock.except?.length && !x.ipBlock.cidr.includes(':')));
    const where = y.namespaceSelector ? everything(y.namespaceSelector) || (!!x.namespaceSelector && like(x.namespaceSelector, y.namespaceSelector)) : !x.namespaceSelector;
    return where && pods(x.podSelector, y.podSelector);
  };
  const port = (x: any, y: any) =>
    (x.protocol ?? 'TCP') === (y.protocol ?? 'TCP') &&
    (y.port === undefined || x.port === y.port && !x.endPort && !y.endPort || (typeof x.port === 'number' && typeof y.port === 'number' && x.port >= y.port && (x.endPort ?? x.port) <= (y.endPort ?? y.port)));
  return (
    pods(a.policy.spec?.podSelector, b.policy.spec?.podSelector) &&
    (noPeer(b.rule, d) || (!noPeer(a.rule, d) && peersOf(a.rule, d).every(x => peersOf(b.rule, d).some(y => peer(x, y))))) &&
    (!b.rule.ports?.length || (!!a.rule.ports?.length && a.rule.ports.every((x: any) => b.rule.ports.some((y: any) => port(x, y)))))
  );
}

/**
 * What a namespace lets in or out, as a firewall would list it. Policies have no order and no deny
 * rules: every rule is an Allow, and a pod that any policy covers loses the rest. That rest is the
 * Block row after them; for pods that no policy covers it is an Allow row.
 */
export function rowsOf(c: Cluster, namespace: string, d: Direction): Row[] {
  const here = workloads(c).filter(w => w.namespace === namespace);
  const policies = c.netpols.filter(p => p.metadata.namespace === namespace && types(p).includes(d));
  const row = (action: Row['action'], own: End, peers: End[], rest: Partial<Row>): Row => ({
    direction: d,
    action,
    from: d === 'Ingress' ? peers : [own],
    to: d === 'Ingress' ? [own] : peers,
    ports: 'any',
    policies: [],
    index: null,
    otherSide: null,
    beatenBy: null,
    zones: d === 'Ingress' ? { from: null, to: [namespace] } : { from: [namespace], to: null },
    ...rest,
  });
  const zoneOf = (x: any): string[] | null =>
    x.ipBlock
      ? [INTERNET_ZONE]
      : !x.namespaceSelector
      ? [namespace]
      : everything(x.namespaceSelector)
      ? null
      : Object.keys(c.namespaces).filter(n => selects(x.namespaceSelector, { [NS_NAME]: n, ...c.namespaces[n] }));
  const every = policies.flatMap(policy => rulesOf(policy, d).map((rule, index) => ({ policy, rule, index })));
  // Of two that say the same, the first one counts.
  const beats = (b: number, a: number) => a !== b && within(every[a], every[b], d) && (b < a || !within(every[b], every[a], d));
  const rules = every.map(({ policy, rule, index }, i) => {
      const selector = policy.spec?.podSelector;
      const peers = peersOf(rule, d).map(x => peerEnd(c, x, namespace));
      const zones = peersOf(rule, d).map(zoneOf);
      const other = !zones.length || zones.includes(null) ? null : zones.flatMap(z => z!);
      return row('Allow', { app: podsEnd(selector, here), selector: everything(selector) ? '' : `pods: ${selectorText(selector)}` }, peers.length ? peers : [{ app: 'anything', selector: '' }], {
        ports: portsText(rule),
        policies: [policy],
        index,
        otherSide: otherSide(c, policy, d, rule),
        beatenBy: every.find((_, j) => beats(j, i))?.policy ?? null,
        zones: d === 'Ingress' ? { from: other, to: [namespace] } : { from: [namespace], to: other },
      });
  });
  const wide = policies.filter(p => everything(p.spec?.podSelector));
  const covered = here.filter(w => limiting(c, d, w).length);
  const free = here.filter(w => !limiting(c, d, w).length);
  const some = (l: Workload[], all: boolean): End => ({ app: all ? 'all apps' : distinct(l.map(w => w.name)).join(', '), selector: '' });
  const rest: Row[] = [];
  if (covered.length || wide.length) {
    // The ones that only close say it best.
    const by = wide.length ? wide : union(covered.map(w => limiting(c, d, w)));
    const closing = by.filter(p => !rulesOf(p, d).length);
    const open = every.filter(x => noPeer(x.rule, d) && !x.rule.ports?.length).map(x => x.policy);
    const openFor = (w: Workload) => open.find(p => selects(p.spec?.podSelector, w.labels));
    // Pods that come later count too, where a policy covers them already.
    const beatenBy = open.find(p => everything(p.spec?.podSelector)) ?? (!wide.length && covered.every(openFor) ? openFor(covered[0]) : null);
    rest.push(row('Block', some(covered, !free.length), [{ app: rules.length ? 'anything else' : 'anything', selector: '' }], { policies: closing.length ? closing : by, beatenBy }));
  }
  if (free.length || (!here.length && !wide.length)) rest.push(row('Allow', some(free, !covered.length), [{ app: 'anything', selector: '' }], {}));
  return [...rules, ...rest];
}
/** One direction of a namespace in a few words. */
export function inShort(rows: Row[]): { state: 'open' | 'partly' | 'blocked'; allows: number; half: number } {
  const block = rows.find(x => x.action === 'Block' && !x.beatenBy);
  const allows = rows.filter(x => x.index !== null && !x.beatenBy);
  const half = allows.filter(x => x.otherSide?.all).length;
  return { state: !block ? 'open' : rows.some(x => x.action === 'Allow' && x.index === null) ? 'partly' : 'blocked', allows: allows.length - half, half };
}
/** Is there a pod, or could one come, that anything can connect to? */
export const isOpen = (c: Cluster, namespace: string) => rowsOf(c, namespace, 'Ingress').some(r => r.action === 'Allow' && !r.policies.length);

/** Something that deploys a policy again would undo a change made here. */
export function deployedBy(p: any): string {
  const { labels = {}, annotations = {} } = p?.metadata ?? {};
  if (labels[MANAGED_BY] === PLUGIN) return '';
  if (annotations['argocd.argoproj.io/tracking-id'] || labels['argocd.argoproj.io/instance']) return 'Argo CD';
  if (Object.keys(labels).some(k => k.includes('toolkit.fluxcd.io'))) return 'Flux';
  if (labels[MANAGED_BY] === 'Helm') return 'Helm';
  return annotations['kubectl.kubernetes.io/last-applied-configuration'] ? 'kubectl apply' : '';
}

// --- changes ------------------------------------------------------------------------------------

export interface Change {
  kind: 'create' | 'change' | 'delete';
  before: any | null;
  after: any | null;
  /** Of a change. */
  patch?: { op: string; path: string; value?: unknown }[];
  /** Why this object, for the person. */
  why: string;
}
const nameOfPolicy = (x: Change) => (x.after ?? x.before).metadata;

const policyName = (name: string) => name.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').slice(0, 200).replace(/[^a-z0-9]+$/, '');
/** "The internet" is every address minus the private ranges: never a pod, a node or cloud metadata. */
const INTERNET = { ipBlock: { cidr: EVERYWHERE, except: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '169.254.0.0/16'] } };

function newPolicy(namespace: string, name: string, podSelector: unknown, d: Direction, rules: unknown[]) {
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name, namespace, labels: { [MANAGED_BY]: PLUGIN } },
    spec: { podSelector, policyTypes: [d], [KEYS[d][0]]: rules },
  };
}

/** Made here to let something through, in this version or an earlier one. */
const isMade = (p: any) => isOurs(p) && /^(rules|allow)-/.test(p.metadata.name);

function withRules(policy: any, d: Direction, add: any[]): Change {
  const key = KEYS[d][0];
  const had = rulesOf(policy, d);
  const now = types(policy);
  const other = now.includes(d) ? [] : [{ op: 'replace', path: '/spec/policyTypes', value: [...now, d] }];
  return {
    kind: 'change',
    before: policy,
    after: { ...policy, spec: { ...policy.spec, ...(other.length ? { policyTypes: [...now, d] } : {}), [key]: [...had, ...add] } },
    patch: [...other, ...(had.length ? add.map(value => ({ op: 'add', path: `/spec/${key}/-`, value })) : [{ op: 'add', path: `/spec/${key}`, value: add }])],
    why: '',
  };
}

/** A policy made here without one direction, so that it no longer limits it; without its last one it is deleted. */
function withoutDirection(policy: any, d: Direction, why: string): Change {
  const left = types(policy).filter(t => t !== d);
  if (!left.length) return { kind: 'delete', before: policy, after: null, why };
  const key = KEYS[d][0];
  const { [key]: had, ...spec } = policy.spec;
  return {
    kind: 'change',
    before: policy,
    after: { ...policy, spec: { ...spec, policyTypes: left } },
    patch: [{ op: 'replace', path: '/spec/policyTypes', value: left }, ...(had ? [{ op: 'remove', path: `/spec/${key}` }] : [])],
    why,
  };
}

/** Take one rule away. With the last one, a policy made here stops limiting that direction, unless its pods would then be open to everything. */
export function withoutRule(c: Cluster, policy: any, d: Direction, index: number): Change {
  const key = KEYS[d][0];
  const left = rulesOf(policy, d).filter((_, i) => i !== index);
  if (!left.length && isMade(policy)) {
    const next = { ...c, netpols: c.netpols.filter(p => p !== policy) };
    const pods = workloads(next).filter(w => w.namespace === policy.metadata.namespace && selects(policy.spec.podSelector, w.labels));
    if (pods.length && pods.every(w => limiting(next, d, w).length)) return withoutDirection(policy, d, 'This was its last rule.');
  }
  return {
    kind: 'change',
    before: policy,
    after: { ...policy, spec: { ...policy.spec, [key]: left } },
    patch: [{ op: 'remove', path: `/spec/${key}/${index}` }],
    why: '',
  };
}

/** One end of a rule as the form has it. */
export type Pick =
  | { zone: 'namespace'; namespace: string; app: string /* '' is all of them */ }
  | { zone: 'any' } // every namespace
  | { zone: 'internet' }
  | { zone: 'range'; cidr: string }
  | { zone: 'as-is'; end: End }; // what the policy says, where the form has no words for it
export interface Port {
  protocol: string;
  /** '' is every port of that protocol. */
  port: number | string;
  endPort?: number;
}

/** "80", "UDP 53", "8000-8100", "TCP http", "UDP any"; null if it is none of these. */
export function parsePort(text: string): Port | null {
  const m = /^(?:(tcp|udp|sctp)\s+)?(?:(\d{1,5})(?:\s*[-–]\s*(\d{1,5}))?|([a-z0-9]([a-z0-9-]{0,13}[a-z0-9])?))$/i.exec(text.trim());
  if (!m) return null;
  const protocol = (m[1] ?? 'TCP').toUpperCase();
  if (m[4] && /^any$/i.test(m[4])) return { protocol, port: '' };
  if (m[4]) return /[a-z]/i.test(m[4]) ? { protocol, port: m[4].toLowerCase() } : null;
  const [port, endPort] = [Number(m[2]), m[3] ? Number(m[3]) : undefined];
  if (port < 1 || port > 65535 || (endPort !== undefined && (endPort < port || endPort > 65535))) return null;
  return { protocol, port, ...(endPort ? { endPort } : {}) };
}
export const portText = (p: Port) => `${p.protocol} ${p.port === '' ? 'any' : p.port}${p.endPort ? `-${p.endPort}` : ''}`;
export const isRange = (cidr: string) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
  return !!m && m.slice(1, 5).every(x => Number(x) < 256) && Number(m[5]) <= 32;
};

interface Side {
  /** Where its policies are; null: nowhere, or in every namespace. */
  namespace: string | null;
  pods: Workload[];
  selector: any;
  peer: any;
  /** For the name of a policy. */
  name: string;
}
const nsPeer = (namespace: string, selector: any) => ({ namespaceSelector: { matchLabels: { [NS_NAME]: namespace } }, ...(everything(selector) ? {} : { podSelector: selector }) });
/** Labels that change with every release, or differ from pod to pod. */
const PASSING = ['pod-template-hash', 'controller-revision-hash', 'pod-template-generation', 'statefulset.kubernetes.io/pod-name', 'apps.kubernetes.io/pod-index', 'batch.kubernetes.io/controller-uid', 'controller-uid', 'batch.kubernetes.io/job-name', 'job-name'];

function selectorOf(c: Cluster, namespace: string, app: string): any {
  const d = c.deployments.find(x => x.metadata.namespace === namespace && x.metadata.name === app);
  if (d?.spec?.selector && !everything(d.spec.selector)) return d.spec.selector;
  const all = workloads(c).filter(w => w.namespace === namespace && w.name === app);
  // What its pods have in common.
  const labels = Object.entries(all[0]?.labels ?? {}).filter(([k, v]) => !PASSING.includes(k) && all.every(w => w.labels[k] === v));
  if (!labels.length) throw new Error(`The pods of ${app} have no label of their own, so a policy can't name them.`);
  return { matchLabels: Object.fromEntries(labels) };
}
const address = (cidr: string): Workload => ({ namespace: '', name: cidr, labels: {}, ports: {}, listens: [], ips: [], host: true, address: cidr });

function sideOf(c: Cluster, x: Pick): Side {
  switch (x.zone) {
    case 'namespace': {
      const selector = x.app ? selectorOf(c, x.namespace, x.app) : {};
      return { namespace: x.namespace, pods: workloads(c).filter(w => w.namespace === x.namespace && selects(selector, w.labels)), selector, peer: nsPeer(x.namespace, selector), name: x.app || 'all' };
    }
    case 'any':
      return { namespace: null, pods: workloads(c), selector: null, peer: { namespaceSelector: {} }, name: 'any-namespace' };
    case 'internet':
      return { namespace: null, pods: [address(EVERYWHERE)], selector: null, peer: INTERNET, name: 'internet' };
    case 'range':
      if (!isRange(x.cidr)) throw new Error('Write the addresses like 203.0.113.0/24, or 203.0.113.7/32 for one.');
      return { namespace: null, pods: [address(x.cidr)], selector: null, peer: { ipBlock: { cidr: x.cidr } }, name: `address-${x.cidr.replace(/[^0-9]+/g, '-')}` };
    default:
      throw new Error('Choose both ends.');
  }
}

const portsOf = (ports: Port[]) => (ports.length ? { ports: ports.map(p => (p.port === '' ? { protocol: p.protocol } : p)) } : {});

/** One app has one policy made here, however the rule names its pods. */
function managed(c: Cluster, own: Side): { name: string; selector: any } {
  const names = distinct(own.pods.map(w => w.name));
  if (everything(own.selector)) return { name: 'rules-all-apps', selector: {} };
  if (names.length === 1) {
    try {
      const selector = selectorOf(c, own.namespace!, names[0]);
      const pods = workloads(c).filter(w => w.namespace === own.namespace && selects(selector, w.labels));
      if (pods.length === own.pods.length && pods.every(w => own.pods.includes(w))) return { name: policyName(`rules-${names[0]}`), selector };
    } catch {
      // No label of its own: as the rule names it.
    }
  }
  return { name: policyName(`rules-${own.name}`), selector: own.selector };
}

/**
 * Open one way, on each side where something blocks it now. The rule goes into the policy that is
 * made here for that app, never into somebody else's: policies add up, so the two cannot conflict,
 * and a new deployment of theirs does not take the rule away.
 */
function open(c: Cluster, from: Side, to: Side, ports: Port[], more: any[] = []): Change[] {
  const checks = (w: Workload): { port: number | undefined | null; protocol: string }[] =>
    ports.length
      ? ports.flatMap(p => [p.port, p.endPort].filter(x => x !== undefined).map(x => ({ port: x === '' ? null : typeof x === 'string' ? w.ports[x] : x, protocol: p.protocol })))
      : [{ port: null, protocol: 'TCP' }];
  const stops = from.pods.flatMap(a => to.pods.flatMap(b => checks(b).map(x => stoppedBy(c, a, b, x.port, x.protocol))));
  let changes: Change[] = [];
  const place = (d: Direction, own: Side, rules: any[]): void => {
    // A policy limits every pod it covers, so one for pods that nothing limits yet would close them.
    const pods = own.pods.filter(w => !w.host);
    const limited = pods.filter(w => limiting(c, d, w).length);
    const all = everything(own.selector) ? c.netpols.some(p => p.metadata.namespace === own.namespace && types(p).includes(d) && everything(p.spec?.podSelector)) : limited.length === pods.length;
    if (!all) return distinct(limited.map(w => w.name)).forEach(app => place(d, sideOf(c, { zone: 'namespace', namespace: own.namespace!, app }), rules));
    const now = after(c, changes);
    const { name: wanted, selector } = managed(c, own);
    const named = (n: string) => now.netpols.find(x => x.metadata.namespace === own.namespace && x.metadata.name === n);
    let name = wanted;
    // Taken by another policy, or by one for other pods.
    for (let i = 2; named(name) && !(isOurs(named(name)) && like(named(name).spec?.podSelector, selector)); i++) name = `${wanted}-${i}`;
    const existing = named(name);
    const change: Change = existing ? withRules(existing, d, rules) : { kind: 'create', before: null, after: newPolicy(own.namespace!, name, selector, d, rules), why: 'Rules added here for this app go into this policy.' };
    changes = merge([...changes, change]);
  };
  if (from.namespace && stops.some(x => x.egress.length)) place('Egress', from, [{ to: [to.peer], ...portsOf(ports) }, ...more]);
  if (to.namespace && stops.some(x => x.ingress.length)) place('Ingress', to, [{ from: [from.peer], ...portsOf(ports) }]);
  return changes;
}

/** A rule from the form. Nothing to change means that nothing blocks it now. */
export function planRule(c: Cluster, from: Pick, to: Pick, ports: Port[]): Change[] {
  if (from.zone !== 'namespace' && to.zone !== 'namespace') throw new Error('Choose a namespace on one side at least: policies belong to one.');
  return open(c, sideOf(c, from), sideOf(c, to), ports);
}

/** Let one cloudflared reach one app. */
export function planAllow(c: Cluster, p: Path): Change[] {
  const e = ends(c, p.service, p.from);
  if (!e || !p.to) return [];
  const ports = [...new Set(e.apps.map(e.portOf))].filter((x): x is number => x !== undefined).map(port => ({ protocol: 'TCP', port }));
  // Without DNS it could not find the app either.
  const dns = workloads(c).filter(w => w.namespace === 'kube-system' && w.labels['k8s-app'] === 'kube-dns');
  const noDns = dns.length > 0 && e.tunnel.some(t => dns.every(w => stoppedBy(c, t, w, 53, 'UDP').egress.length));
  return open(
    c,
    { namespace: p.from.namespace, pods: e.tunnel, selector: e.dep.spec.selector, peer: nsPeer(p.from.namespace, e.dep.spec.selector), name: p.from.name },
    { namespace: p.to.namespace, pods: e.apps, selector: e.selector, peer: nsPeer(p.to.namespace, e.selector), name: p.to.name },
    ports,
    noDns ? [{ to: [nsPeer('kube-system', { matchLabels: { 'k8s-app': 'kube-dns' } })], ports: ['UDP', 'TCP'].map(protocol => ({ protocol, port: 53 })) }] : []
  );
}

/** A rule that is open on its own side only: open the other one for the apps that still block it. */
export function planOtherSide(c: Cluster, policy: any, d: Direction, index: number): Change[] {
  const rule = rulesOf(policy, d)[index];
  const { namespace } = policy.metadata;
  const selector = policy.spec?.podSelector ?? {};
  const pods = workloads(c).filter(w => w.namespace === namespace && selects(selector, w.labels));
  const names = [...new Set(pods.map(w => w.name))];
  const own: Side = { namespace, pods, selector, peer: nsPeer(namespace, selector), name: !everything(selector) && names.length === 1 ? names[0] : everything(selector) ? 'all' : policy.metadata.name };
  const ports = portsIn(policy, d, index);
  let changes: Change[] = [];
  for (const app of otherSide(c, policy, d, rule)?.apps ?? []) {
    const now = after(c, changes);
    const other = sideOf(now, { zone: 'namespace', namespace: app.namespace, app: app.name });
    changes = merge([...changes, ...(d === 'Ingress' ? open(now, other, own, ports) : open(now, own, other, ports))]);
  }
  return changes;
}

/** An end of an existing rule in the form's words. */
function pickOf(c: Cluster, peer: any, of: string): Pick {
  const asIs: Pick = { zone: 'as-is', end: peerEnd(c, peer, of) };
  if (peer.ipBlock) {
    if (peer.ipBlock.cidr === EVERYWHERE && peer.ipBlock.except?.length) return { zone: 'internet' };
    return !peer.ipBlock.except?.length && isRange(peer.ipBlock.cidr) ? { zone: 'range', cidr: peer.ipBlock.cidr } : asIs;
  }
  if (peer.namespaceSelector && everything(peer.namespaceSelector)) return everything(peer.podSelector) ? { zone: 'any' } : asIs;
  const name = peer.namespaceSelector ? peer.namespaceSelector.matchLabels?.[NS_NAME] : of;
  if (!name || (peer.namespaceSelector && selectorText(peer.namespaceSelector) !== `${NS_NAME}=${name}`)) return asIs;
  if (everything(peer.podSelector)) return { zone: 'namespace', namespace: name, app: '' };
  const apps = [...new Set(workloads(c).filter(w => w.namespace === name && selects(peer.podSelector, w.labels)).map(w => w.name))];
  return apps.length === 1 ? { zone: 'namespace', namespace: name, app: apps[0] } : asIs;
}

/** The other ends of a rule for the form, each with what the policy has: that is kept until another one is chosen. */
export interface Peer {
  pick: Pick;
  raw?: any;
}
export const peersIn = (c: Cluster, policy: any, d: Direction, index: number): Peer[] => peersOf(rulesOf(policy, d)[index], d).map(raw => ({ raw, pick: pickOf(c, raw, policy.metadata.namespace) }));
export const portsIn = (policy: any, d: Direction, index: number): Port[] =>
  ((rulesOf(policy, d)[index].ports ?? []) as any[]).map(p => ({ protocol: p.protocol ?? 'TCP', port: p.port ?? '', ...(p.endPort ? { endPort: p.endPort } : {}) }));

/** The same rule with other ends or ports. No peer means anything, and no port every port. */
export function planEdit(c: Cluster, policy: any, d: Direction, index: number, peers: Peer[], ports: Port[]): Change[] {
  const [key, side] = KEYS[d];
  const had = rulesOf(policy, d);
  const list = peers.map(p => p.raw ?? sideOf(c, p.pick).peer);
  // In the order it has now, so that the preview shows only what changes.
  const rule: any = { ...had[index], [side]: list, ...portsOf(ports) };
  if (!list.length) delete rule[side];
  if (!ports.length) delete rule.ports;
  const was = { ...(had[index][side]?.length ? { [side]: had[index][side] } : {}), ...(had[index].ports?.length ? { ports: had[index].ports } : {}) };
  if (toYaml(rule).join('\n') === toYaml(was).join('\n')) return [];
  return [
    {
      kind: 'change',
      before: policy,
      after: { ...policy, spec: { ...policy.spec, [key]: had.map((x, i) => (i === index ? rule : x)) } },
      patch: [{ op: 'replace', path: `/spec/${key}/${index}`, value: rule }],
      why: '',
    },
  ];
}

/** The cluster as it would be. */
export function after(c: Cluster, changes: Change[]): Cluster {
  let netpols = c.netpols;
  let cilium = c.cilium;
  for (const x of changes) {
    const { namespace, name } = nameOfPolicy(x);
    const { kind } = x.after ?? x.before;
    const swap = (l: any[]) => [...l.filter(p => p.metadata.namespace !== namespace || p.metadata.name !== name), ...(x.after ? [x.after] : [])];
    if (kind === 'CiliumNetworkPolicy') cilium = swap(cilium);
    else netpols = swap(netpols);
  }
  return { ...c, netpols, cilium };
}

const same = (a: Path, b: Path) => a.hostname === b.hostname && a.service === b.service && a.from.namespace === b.from.namespace && a.from.name === b.from.name;
/** The paths that changes would close, or open. */
export function effect(c: Cluster, changes: Change[], paths: Path[]): { closed: Path[]; opened: Path[] } {
  const next = after(c, changes);
  const then = paths.map(p => pathOf(next, p.hostname, p.service, p.from));
  const was = (p: Path) => isBlocked(paths.find(x => same(x, p))!);
  return { closed: then.filter(p => isBlocked(p) && !was(p)), opened: then.filter(p => !isBlocked(p) && was(p)) };
}

const isOurs = (p: any) => p?.metadata?.labels?.[MANAGED_BY] === PLUGIN;
export const isBlock = (p: any) => isOurs(p) && BLOCK_POLICIES.includes(p.metadata.name);
const blockOf = (c: Cluster, namespace: string) => c.netpols.filter(p => p.metadata.namespace === namespace && isBlock(p));

/** Only pods of the namespace itself can connect to it, besides what other policies let in. `keep`: paths to leave open. */
export function planBlock(c: Cluster, namespace: string, keep: Path[]): Change[] {
  if (NO_BLOCK.includes(namespace)) throw new Error(`${namespace} cannot be blocked here`);
  const block: Change = { kind: 'create', before: null, after: newPolicy(namespace, BLOCK_POLICY, {}, 'Ingress', [{ from: [{ podSelector: {} }] }]), why: '' };
  // The ways in come first, so that nothing that stays open is closed in between.
  let changes: Change[] = [];
  for (const k of keep) {
    const now = after(c, [...changes, block]);
    const path = pathOf(now, k.hostname, k.service, k.from);
    if (isBlocked(path)) changes = merge([...changes, ...planAllow(now, path)]);
  }
  return [...changes, block];
}

/** Two hostnames of one app make one policy. */
function merge(changes: Change[]): Change[] {
  const out: Change[] = [];
  for (const x of changes) {
    const i = out.findIndex(y => nameOfPolicy(y).name === nameOfPolicy(x).name && nameOfPolicy(y).namespace === nameOfPolicy(x).namespace);
    if (i < 0) out.push(x);
    else if (x.kind === 'delete') out[i] = { ...x, before: out[i].before };
    else out[i] = { ...out[i], after: x.after, ...(out[i].patch ? { patch: [...out[i].patch!, ...x.patch!] } : {}) };
  }
  return out;
}

/** Ways in or out that were made here and are the last policy on their pods: left alone, they would block everything else. */
function leftovers(c: Cluster, namespace: string, d: Direction): Change[] {
  const made = (p: any) => isMade(p) && p.metadata.namespace === namespace && types(p).includes(d);
  return c.netpols
    .filter(made)
    .filter(p => workloads(c).every(w => w.namespace !== namespace || !selects(p.spec.podSelector, w.labels) || limiting(c, d, w).every(made)))
    .map(p => withoutDirection(p, d, 'Left alone, it would block everything else.'));
}

/** Undo planBlock, with the ways in that were made here if nothing else blocks those pods. */
export function planUnblock(c: Cluster, namespace: string, d: Direction = 'Ingress'): Change[] {
  const changes: Change[] = d === 'Ingress' ? blockOf(c, namespace).map(p => ({ kind: 'delete', before: p, after: null, why: '' })) : [];
  return [...changes, ...leftovers(after(c, changes), namespace, d)];
}

// --- what our installer and earlier versions of this page left -----------------------------------

const PARTS: Record<string, string[]> = {
  [NAMESPACE]: ['cloudflared-egress', 'cloudflare-tunnel-manager-egress', 'cloudflare-tunnel-manager-to-apiserver', 'cloudflare-tunnel-manager-from-apiserver'],
  headlamp: ['ingress-from-cloudflared', 'headlamp-to-apiserver'],
  keel: ['keel-egress', 'ingress-from-cloudflared', 'keel-to-apiserver'],
};
const isInstallers = (p: any) => (PARTS[p.metadata.namespace] ?? []).includes(p.metadata.name) || (isOurs(p) && p.metadata.name.startsWith('rtg-'));

/** In an order in which nothing is cut off: a policy that is left blocks what it does not name. */
export function planClean(c: Cluster, namespace: string): Change[] {
  const here = [...c.netpols.map(p => ({ ...p, kind: 'NetworkPolicy' })), ...c.cilium.map(p => ({ ...p, kind: 'CiliumNetworkPolicy' }))].filter(p => p.metadata.namespace === namespace);
  const found = here.filter(isInstallers);
  if (!found.length) return [];
  // The generic names alone could be somebody else's.
  const generic = found.every(isOurs) ? [] : ['default-deny', 'allow-dns'].flatMap(n => here.filter(p => p.metadata.name === n && p.kind === 'NetworkPolicy'));
  const gone = (p: any): Change => ({ kind: 'delete', before: p, after: null, why: '' });
  let now = after(c, [...generic, ...found].map(gone));
  let ours: Change[] = [];
  for (const d of ['Ingress', 'Egress'] as const) {
    const more = leftovers(now, namespace, d);
    now = after(now, more);
    ours = merge([...ours, ...more]);
  }
  return [...generic.map(gone), ...ours, ...found.map(gone)];
}

/** Send the changes. One that was planned from an older version of its policy is refused. */
export async function apply(r: Request, changes: Change[]): Promise<void> {
  for (const x of changes) {
    const { namespace, name, resourceVersion } = (x.before ?? x.after).metadata;
    const collection = collectionOf((x.before ?? x.after).kind ?? 'NetworkPolicy', namespace);
    const what = `${namespace}/${name}`;
    if (x.kind === 'create') await r(collection, json('POST', x.after));
    else if (x.kind === 'delete') {
      await r(`${collection}/${name}`, { method: 'DELETE' }).catch(e => {
        if ((e as { status?: number })?.status !== 404) throw e;
      });
    } else {
      const patch = [{ op: 'test', path: '/metadata/resourceVersion', value: resourceVersion }, ...x.patch!];
      await r(`${collection}/${name}`, json('PATCH', patch, 'application/json-patch+json')).catch(e => {
        throw (e as { status?: number })?.status === 422 ? new Error(`${what} could not be changed. If somebody else just changed it, close this and try again. (${(e as Error).message})`) : e;
      });
    }
  }
}

// --- the YAML of a change -------------------------------------------------------------------------

const scalar = (v: unknown) => (typeof v === 'string' && (!/^([A-Za-z/][\w./-]*|\d+(\.\d+){3}(\/\d+)?)$/.test(v) || /^(true|false|null|yes|no|on|off|y|n)$/i.test(v)) ? JSON.stringify(v) : String(v));
export function toYaml(v: any, pad = ''): string[] {
  const empty = (x: any) => x === null || typeof x !== 'object' || !Object.keys(x).length;
  const flat = (x: any) => (x && typeof x === 'object' ? (Array.isArray(x) ? '[]' : '{}') : scalar(x));
  if (empty(v)) return [pad + flat(v)];
  if (Array.isArray(v)) return v.flatMap(x => toYaml(x, `${pad}  `).map((l, i) => (i ? l : `${pad}- ${l.slice(pad.length + 2)}`)));
  return Object.entries(v)
    .filter(([, x]) => x !== undefined)
    .flatMap(([k, x]) => (empty(x) ? [`${pad}${scalar(k)}: ${flat(x)}`] : [`${pad}${scalar(k)}:`, ...toYaml(x, Array.isArray(x) ? pad : `${pad}  `)]));
}

/** The lines of a change: ' ' stays, '+' is new, '-' goes. */
export function diffOf(x: Change): { sign: ' ' | '+' | '-'; text: string }[] {
  const lines = (p: any) => (p ? toYaml(x.kind === 'change' ? { spec: p.spec } : { apiVersion: p.apiVersion, kind: p.kind, metadata: { name: p.metadata.name, namespace: p.metadata.namespace, labels: p.metadata.labels }, spec: p.spec }) : []);
  const a = lines(x.before);
  const b = lines(x.after);
  // Longest common lines; a policy has a few dozen.
  const common = Array.from({ length: a.length + 1 }, () => Array.from({ length: b.length + 1 }, () => 0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) common[i][j] = a[i] === b[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
  const out: ReturnType<typeof diffOf> = [];
  for (let i = 0, j = 0; i < a.length || j < b.length; ) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push({ sign: ' ', text: a[i++] });
      j++;
    } else if (i < a.length && (j === b.length || common[i + 1][j] >= common[i][j + 1])) out.push({ sign: '-', text: a[i++] });
    else out.push({ sign: '+', text: b[j++] });
  }
  return out;
}
