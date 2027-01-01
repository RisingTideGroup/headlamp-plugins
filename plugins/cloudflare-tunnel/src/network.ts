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
  ports: Record<string, number>;
  ips: string[];
  /** On the node's own network, where network policies do not apply. */
  host: boolean;
}

const known = new WeakMap<Cluster, Workload[]>();
export function workloads(c: Cluster): Workload[] {
  const had = known.get(c);
  if (had) return had;
  const all = new Map<string, Workload>();
  const add = (namespace: string, name: string, labels: Record<string, string>, spec: any, ip?: string) => {
    const key = JSON.stringify([namespace, name, Object.entries(labels).sort()]);
    const ports = ((spec?.containers ?? []) as any[]).flatMap(x => x.ports ?? []).filter(p => p.name);
    const w: Workload = all.get(key) ?? { namespace, name, labels, ports: Object.fromEntries(ports.map(p => [p.name, p.containerPort])), ips: [], host: !!spec?.hostNetwork };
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

/** The policies that limit this direction for these pods. None: nothing is limited. */
const limiting = (c: Cluster, d: Direction, w: Workload) =>
  w.host
    ? []
    : c.netpols.filter(
        p =>
          p.metadata.namespace === w.namespace &&
          (p.spec?.policyTypes ?? ['Ingress', ...(p.spec?.egress ? ['Egress'] : [])]).includes(d) &&
          selects(p.spec?.podSelector, w.labels)
      );

const ipv4 = (ip: string) => ip.split('.').reduce((n, x) => n * 256 + Number(x), 0);
function inRange(ip: string, cidr: string): boolean {
  const [base, bits] = cidr.split('/');
  if (!/^[\d.]+$/.test(ip) || !/^[\d.]+$/.test(base)) return false;
  const size = 2 ** (32 - Number(bits));
  return Math.floor(ipv4(ip) / size) === Math.floor(ipv4(base) / size);
}

function peerIs(c: Cluster, peer: any, of: string, w: Workload): boolean {
  if (peer.ipBlock) {
    // Cilium never matches a pod by address; others do.
    const { cidr, except = [] } = peer.ipBlock;
    return !c.cilium.length && w.ips.length > 0 && w.ips.every(ip => inRange(ip, cidr) && !(except as string[]).some(x => inRange(ip, x)));
  }
  const inNamespace = peer.namespaceSelector ? selects(peer.namespaceSelector, { [NS_NAME]: w.namespace, ...c.namespaces[w.namespace] }) : w.namespace === of;
  return inNamespace && selects(peer.podSelector, w.labels);
}

/** `port` is the pod's, not the Service's; undefined (not known) counts as allowed. */
function portIs(rule: any, to: Workload, port: number | undefined, protocol: string): boolean {
  const ports = (rule.ports ?? []) as any[];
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
function stoppedBy(c: Cluster, from: Workload, to: Workload, port: number | undefined, protocol = 'TCP'): { egress: any[]; ingress: any[] } {
  const side = (d: Direction, own: Workload, other: Workload) => {
    const here = limiting(c, d, own);
    const open = here.some(p => rulesOf(p, d).some(rule => portIs(rule, to, port, protocol) && (!peersOf(rule, d).length || peersOf(rule, d).some(x => peerIs(c, x, own.namespace, other)))));
    return open ? [] : here;
  };
  return { egress: side('Egress', from, to), ingress: from.host ? [] : side('Ingress', to, from) };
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
  const apps = pods.length ? pods : [{ namespace: m[2], name: m[1], labels: selector.matchLabels, ports: {}, ips: [], host: false }];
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
    unsure: to ? c.cilium.filter(p => !isInstallers(p) && [from.namespace, to.namespace, undefined].includes(p.metadata.namespace)).map(p => p.metadata.name) : [],
  };
}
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

// --- a namespace in words ------------------------------------------------------------------------

function selectorText(s: any): string {
  return [
    ...Object.entries(s?.matchLabels ?? {}).map(([k, v]) => `${k}=${v}`),
    ...((s?.matchExpressions ?? []) as any[]).map(e => (e.values?.length ? `${e.key} ${e.operator === 'NotIn' ? 'not in' : 'in'} (${e.values.join(', ')})` : `${e.operator === 'Exists' ? 'with' : 'without'} ${e.key}`)),
  ].join(', ');
}
function peerText(peer: any): string {
  if (peer.ipBlock) {
    const all = ['0.0.0.0/0', '::/0'].includes(peer.ipBlock.cidr);
    return all ? (peer.ipBlock.except?.length ? 'the internet' : 'any address') : peer.ipBlock.cidr;
  }
  const s = peer.namespaceSelector;
  const names: string[] | null = !s
    ? null
    : s.matchLabels?.[NS_NAME] && selectorText(s) === `${NS_NAME}=${s.matchLabels[NS_NAME]}`
    ? [s.matchLabels[NS_NAME]]
    : !Object.keys(s.matchLabels ?? {}).length && s.matchExpressions?.length === 1 && s.matchExpressions[0].key === NS_NAME && s.matchExpressions[0].operator === 'In'
    ? s.matchExpressions[0].values
    : null;
  const where = !s ? 'this namespace' : names ? names.join(', ') : everything(s) ? 'every namespace' : `namespaces with ${selectorText(s)}`;
  return everything(peer.podSelector) ? where : `${where} (pods ${selectorText(peer.podSelector)})`;
}
const portsText = (rule: any) =>
  ((rule.ports ?? []) as any[]).map(p => `${(p.protocol ?? 'TCP') === 'TCP' ? '' : `${p.protocol} `}${p.port ?? 'any port'}${p.endPort ? `–${p.endPort}` : ''}`).join(', ');

export interface RuleText {
  policy: any;
  /** Its place in the policy; null: the policy has no rule, so it lets nothing through. */
  index: number | null;
  pods: string;
  peers: string;
  ports: string;
}
export interface Access {
  /** Workloads that no policy limits. */
  open: string[];
  limited: string[];
  /** Is there a pod, or could one come, that nothing limits? */
  anything: boolean;
  rules: RuleText[];
}
export function accessOf(c: Cluster, namespace: string, d: Direction): Access {
  const here = workloads(c).filter(w => w.namespace === namespace);
  const names = (l: Workload[]) => [...new Set(l.map(w => w.name))];
  const policies = c.netpols.filter(p => p.metadata.namespace === namespace && (p.spec?.policyTypes ?? ['Ingress', ...(p.spec?.egress ? ['Egress'] : [])]).includes(d));
  const open = names(here.filter(w => !limiting(c, d, w).length));
  return {
    open,
    anything: open.length > 0 || (!here.length && !policies.some(p => everything(p.spec?.podSelector))),
    limited: names(here.filter(w => limiting(c, d, w).length)),
    // What lets something through first, then what only closes.
    rules: [...policies].sort((a, b) => Number(!rulesOf(a, d).length) - Number(!rulesOf(b, d).length)).flatMap((policy): RuleText[] => {
      const pods = everything(policy.spec?.podSelector) ? 'all pods' : selectorText(policy.spec.podSelector);
      const rules = rulesOf(policy, d);
      return rules.length
        ? rules.map((rule, index) => ({ policy, index, pods, peers: peersOf(rule, d).map(peerText).join('; ') || 'anything', ports: portsText(rule) }))
        : [{ policy, index: null, pods, peers: 'nothing', ports: '' }];
    }),
  };
}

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

function newPolicy(namespace: string, name: string, podSelector: unknown, d: Direction, rules: unknown[]) {
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: name.slice(0, 200).replace(/[^a-z0-9]+$/, ''), namespace, labels: { [MANAGED_BY]: PLUGIN } },
    spec: { podSelector, policyTypes: [d], [KEYS[d][0]]: rules },
  };
}

function withRules(policy: any, d: Direction, add: any[]): Change {
  const key = KEYS[d][0];
  const had = rulesOf(policy, d);
  return {
    kind: 'change',
    before: policy,
    after: { ...policy, spec: { ...policy.spec, [key]: [...had, ...add] } },
    patch: had.length ? add.map(value => ({ op: 'add', path: `/spec/${key}/-`, value })) : [{ op: 'add', path: `/spec/${key}`, value: add }],
    why: 'It is the policy that blocks this, and it covers only these pods.',
  };
}

export function withoutRule(policy: any, d: Direction, index: number): Change {
  const key = KEYS[d][0];
  return {
    kind: 'change',
    before: policy,
    after: { ...policy, spec: { ...policy.spec, [key]: rulesOf(policy, d).filter((_, i) => i !== index) } },
    patch: [{ op: 'remove', path: `/spec/${key}/${index}` }],
    why: '',
  };
}

/**
 * Let one cloudflared reach one app. The rule goes into the policy that blocks it, if that policy is
 * about those pods alone. In a wider one it would open the same way for other pods, so then it is a
 * policy of its own: policies add up, so that one cannot undo what another allows.
 */
export function planAllow(c: Cluster, p: Path): Change[] {
  const e = ends(c, p.service, p.from);
  if (!e || !p.to) return [];
  const ports = [...new Set(e.apps.map(e.portOf))].filter(x => x !== undefined).map(port => ({ protocol: 'TCP', port }));
  const place = (d: Direction, blocking: any[], pods: Workload[], podSelector: unknown, name: string, rules: any[]): Change => {
    const about = blocking
      .filter(x => !everything(x.spec?.podSelector))
      .filter(x => workloads(c).every(w => w.namespace !== x.metadata.namespace || !selects(x.spec.podSelector, w.labels) || pods.includes(w)))
      .sort((a, b) => rulesOf(b, d).length - rulesOf(a, d).length)[0];
    if (about) return withRules(about, d, rules);
    const namespace = pods[0].namespace;
    const existing = c.netpols.find(x => x.metadata.namespace === namespace && x.metadata.name === name);
    if (existing) return { ...withRules(existing, d, rules), why: 'It was made here for this app.' };
    return {
      kind: 'create',
      before: null,
      after: newPolicy(namespace, name, podSelector, d, rules),
      why: `${blocking.map(x => x.metadata.name).join(', ')} covers other pods too: a rule there would open this for them as well.`,
    };
  };
  const changes: Change[] = [];
  const peer = (namespace: string, podSelector: unknown) => [{ namespaceSelector: { matchLabels: { [NS_NAME]: namespace } }, podSelector }];
  if (p.egress.length) {
    const rules: any[] = [{ to: peer(p.to.namespace, e.selector), ...(ports.length ? { ports } : {}) }];
    // Without DNS it could not find the app either.
    const dns = workloads(c).filter(w => w.namespace === 'kube-system' && w.labels['k8s-app'] === 'kube-dns');
    if (dns.length && e.tunnel.some(t => dns.every(w => stoppedBy(c, t, w, 53, 'UDP').egress.length))) {
      rules.push({ to: peer('kube-system', { matchLabels: { 'k8s-app': 'kube-dns' } }), ports: ['UDP', 'TCP'].map(protocol => ({ protocol, port: 53 })) });
    }
    changes.push(place('Egress', p.egress, e.tunnel, e.dep.spec.selector, `allow-${p.from.name}-to-${p.to.namespace}-${p.to.name}`, rules));
  }
  if (p.ingress.length) {
    const rules = [{ from: peer(p.from.namespace, e.dep.spec.selector), ...(ports.length ? { ports } : {}) }];
    changes.push(place('Ingress', p.ingress, e.apps, e.selector, `allow-${p.from.namespace}-${p.from.name}-to-${p.to.name}`, rules));
  }
  return changes;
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
const isBlock = (p: any) => isOurs(p) && BLOCK_POLICIES.includes(p.metadata.name);
export const blockOf = (c: Cluster, namespace: string) => c.netpols.filter(p => p.metadata.namespace === namespace && isBlock(p));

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
    else out[i] = { ...out[i], after: x.after, ...(out[i].patch ? { patch: [...out[i].patch!, ...x.patch!] } : {}) };
  }
  return out;
}

/** Undo planBlock. A way in that it made goes too if it is the last policy on its pods: alone it would block everything else. */
export function planUnblock(c: Cluster, namespace: string): Change[] {
  const gone = (p: any): Change => ({ kind: 'delete', before: p, after: null, why: '' });
  const changes = blockOf(c, namespace).map(gone);
  const made = (p: any) => isOurs(p) && p.metadata.namespace === namespace && p.metadata.name.startsWith('allow-') && p.spec.policyTypes.includes('Ingress');
  const next = after(c, changes);
  for (const p of next.netpols.filter(made)) {
    const pods = workloads(c).filter(w => w.namespace === namespace && selects(p.spec.podSelector, w.labels));
    if (pods.every(w => limiting(next, 'Ingress', w).every(made))) changes.push({ ...gone(p), why: 'Left alone, it would block everything else.' });
  }
  return changes;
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
  return [...generic, ...found].map(p => ({ kind: 'delete', before: p, after: null, why: '' }));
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
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const as = (sign: ' ' | '+' | '-') => (text: string) => ({ sign, text });
  return [...a.slice(0, start).map(as(' ')), ...a.slice(start, a.length - end).map(as('-')), ...b.slice(start, b.length - end).map(as('+')), ...a.slice(a.length - end).map(as(' '))];
}
