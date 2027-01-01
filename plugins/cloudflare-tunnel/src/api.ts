// Everything the plugin asks the cluster, as plain functions over an injected `request`
// (Headlamp's ApiProxy.request in the plugin, a fake in tests). Every call runs with the
// signed-in person's own token and RBAC.
//
//   - Kubernetes objects: TunnelRoutes, the settings ConfigMap, the API-token Secret (written,
//     never read: the browser never holds a saved token), cloudflared's scale, Services, and
//     the NetworkPolicy that isolates a namespace.
//   - The manager's API (accounts, tunnels, zones, status), through the API server's service
//     proxy, because api.cloudflare.com does not answer browsers; the manager calls it with the
//     saved token.
//
// Route validation is the manager's own (backends/cloudflare-tunnel-manager/src/rules.ts,
// imported, not copied), so the form refuses exactly what the manager would mark Invalid.

import type { Difference, IngressRule } from '../../../backends/cloudflare-tunnel-manager/src/plan.ts';
import { validateRoute } from '../../../backends/cloudflare-tunnel-manager/src/rules.ts';

export type { Difference, IngressRule };

/** One tunnel as it is in Cloudflare. */
export interface TunnelRoutes {
  id: string;
  name: string;
  status: string;
  /** Its routes are in a file beside its cloudflared, not in Cloudflare. */
  local: boolean;
  rules: IngressRule[];
}

export const GROUP = 'tunnel.risingtidegroup.github.io';
export const VERSION = 'v1alpha1';
export const NAMESPACE = 'cloudflare-tunnel';
export const MANAGER = 'cloudflare-tunnel-manager';
/** cloudflared's Deployment. The installer uses the first name where somebody else's tunnel shares the
 *  namespace, so it is looked up first: the other one may be theirs. */
export const CONNECTORS = ['headlamp-cloudflared', 'cloudflared'] as const;
export const SETTINGS_CONFIGMAP = 'cloudflare-tunnel-settings';
export const API_SECRET = 'cloudflare-api';
export const DEFAULT_REPLICAS = 2;

export type Request = (path: string, init?: RequestInit) => Promise<any>;

const routesPath = `/apis/${GROUP}/${VERSION}/namespaces/${NAMESPACE}/tunnelroutes`;
const managerPath = `/api/v1/namespaces/${NAMESPACE}/services/http:${MANAGER}:http/proxy`;
const NAME_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

const json = (method: string, body: unknown, type = 'application/json'): RequestInit => ({
  method,
  headers: { 'Content-Type': type },
  body: JSON.stringify(body),
});
const isNotFound = (e: unknown) => (e as { status?: number })?.status === 404;

// --- the manager ------------------------------------------------------------------------

export interface ManagerStatus {
  configured: boolean;
  missing: string[];
  tokenSet: boolean;
  settings: { accountId: string; tunnelId: string; tunnelName: string; zones: string[]; adopt: string | boolean };
  lastPass: {
    at: string;
    ok: boolean;
    error: string;
    tunnel: { id: string; name: string; status?: string } | null;
    zones: string[];
    routes: number;
    // Missing from a manager that is older than this page:
    differences?: Difference[];
    /** Hostnames still on the last tunnel until our cloudflared joins this one. */
    waiting?: string[];
    /** Rules whose hostname is a CNAME to somewhere else. */
    elsewhere?: { route: string; hostname: string; content: string }[];
  } | null;
}
export interface Named {
  id: string;
  name: string;
}
export interface CfTunnel extends Named {
  status: string;
  /** Written by this cluster's manager already. */
  owned: boolean;
  /** Hostnames the tunnel routes today. */
  hostnames: string[];
}

export const getStatus = (r: Request): Promise<ManagerStatus> => r(`${managerPath}/api/status`);
export const listAccounts = (r: Request): Promise<Named[]> => r(`${managerPath}/api/accounts`);
export const listTunnels = (r: Request, account: string): Promise<CfTunnel[]> =>
  r(`${managerPath}/api/tunnels?account=${encodeURIComponent(account)}`);
export const listZones = (r: Request, account: string): Promise<Named[]> =>
  r(`${managerPath}/api/zones?account=${encodeURIComponent(account)}`);
export const reconcileNow = (r: Request): Promise<ManagerStatus> =>
  r(`${managerPath}/api/reconcile`, { method: 'POST' });

export const getTunnelRoutes = (r: Request, account: string, tunnel: string): Promise<TunnelRoutes> =>
  r(`${managerPath}/api/routes?account=${encodeURIComponent(account)}&tunnel=${encodeURIComponent(tunnel)}`);
/** Make Cloudflare match the cluster for one difference, or point one hostname's CNAME here. */
export const fix = (r: Request, what: { useCluster: string } | { pointHere: string }): Promise<ManagerStatus> =>
  r(`${managerPath}/api/fix?${new URLSearchParams(what as Record<string, string>)}`, { method: 'POST' });

// --- settings and token -----------------------------------------------------------------

export interface SettingsInput {
  accountId: string;
  /** An existing tunnel … */
  tunnelId: string;
  /** … or a new one to create with this name. */
  tunnelName: string;
  /** Take over a tunnel that already has routes; they stay as they are. */
  adopt: boolean;
}

/** Merge-patch an object; create it if it does not exist. */
async function upsert(r: Request, collection: string, name: string, object: Record<string, unknown>, patch: unknown) {
  try {
    await r(`${collection}/${name}`, json('PATCH', patch, 'application/merge-patch+json'));
  } catch (e) {
    if (!isNotFound(e)) throw e;
    await r(collection, json('POST', object));
  }
}

export function settingsData(s: SettingsInput): Record<string, string> {
  return {
    CLOUDFLARE_ACCOUNT_ID: s.accountId.trim().toLowerCase(),
    TUNNEL_ID: s.tunnelId.trim().toLowerCase(),
    TUNNEL_NAME: s.tunnelId ? '' : s.tunnelName.trim(),
    TUNNEL_ADOPT: s.adopt ? 'keep' : '',
  };
}

export async function saveSettings(r: Request, s: SettingsInput): Promise<void> {
  const data = settingsData(s);
  await upsert(
    r,
    `/api/v1/namespaces/${NAMESPACE}/configmaps`,
    SETTINGS_CONFIGMAP,
    {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: SETTINGS_CONFIGMAP, namespace: NAMESPACE, labels: { 'app.kubernetes.io/managed-by': 'headlamp-cloudflare-tunnel' } },
      data,
    },
    { data }
  );
}

/** Write-only: the token goes to the Secret and is never read back into the browser. */
export async function saveToken(r: Request, token: string): Promise<void> {
  const t = token.trim();
  if (!t) throw new Error('Enter the API token.');
  await upsert(
    r,
    `/api/v1/namespaces/${NAMESPACE}/secrets`,
    API_SECRET,
    {
      apiVersion: 'v1',
      kind: 'Secret',
      type: 'Opaque',
      metadata: { name: API_SECRET, namespace: NAMESPACE, labels: { 'app.kubernetes.io/managed-by': 'headlamp-cloudflare-tunnel' } },
      stringData: { CLOUDFLARE_API_TOKEN: t },
    },
    { stringData: { CLOUDFLARE_API_TOKEN: t } }
  );
}

// --- the connector (start / stop) -----------------------------------------------------------

export interface DeploymentState {
  name: string;
  /** false: somebody's own cloudflared, which runs with its own token. */
  ours: boolean;
  replicas: number;
  ready: number;
}

export async function getConnector(r: Request): Promise<DeploymentState> {
  const get = (name: string) => r(`/apis/apps/v1/namespaces/${NAMESPACE}/deployments/${name}`);
  let name: string = CONNECTORS[0];
  const d = await get(name).catch(e => {
    // Any other failure must not fall through to a Deployment that may not be ours. 403: an operator
    // whose Role names only the usual one, which the installer changes along with the name.
    const status = (e as { status?: number })?.status;
    if (status !== 404 && status !== 403) throw e;
    return get((name = CONNECTORS[1]));
  });
  const mine = d?.metadata?.labels?.['app.kubernetes.io/part-of'] === 'headlamp-plugins';
  return { name, ours: mine, replicas: d?.spec?.replicas ?? 0, ready: d?.status?.readyReplicas ?? 0 };
}

export async function scaleConnector(r: Request, name: string, replicas: number): Promise<void> {
  if (!Number.isInteger(replicas) || replicas < 0 || replicas > 10) throw new Error('replicas must be 0–10');
  await r(
    `/apis/apps/v1/namespaces/${NAMESPACE}/deployments/${name}/scale`,
    json('PATCH', { spec: { replicas } }, 'application/merge-patch+json')
  );
}

/** A rolling restart, so that the pods read the token of the tunnel in use. */
export async function restartConnector(r: Request, name: string): Promise<void> {
  const annotations = { 'kubectl.kubernetes.io/restartedAt': new Date().toISOString() };
  await r(
    `/apis/apps/v1/namespaces/${NAMESPACE}/deployments/${name}`,
    json('PATCH', { spec: { template: { metadata: { annotations } } } }, 'application/merge-patch+json')
  );
}

/** Somebody else's cloudflared in this cluster, besides the one that runs the tunnel in use. */
export interface OtherTunnel {
  namespace: string;
  name: string;
  replicas: number;
}
export async function listOtherTunnels(r: Request): Promise<OtherTunnel[]> {
  const list = await r('/apis/apps/v1/deployments');
  const items = (list?.items ?? []) as any[];
  const inUse = CONNECTORS.find(n => items.some(d => d.metadata.namespace === NAMESPACE && d.metadata.name === n));
  return items
    .filter(d => !(d.metadata.namespace === NAMESPACE && d.metadata.name === inUse))
    .filter(d => d.metadata.labels?.['app.kubernetes.io/part-of'] !== 'headlamp-plugins')
    .filter(d => ((d.spec?.template?.spec?.containers ?? []) as any[]).some(c => /(^|\/)cloudflared([:@]|$)/.test(c.image ?? '')))
    .map(d => ({ namespace: d.metadata.namespace, name: d.metadata.name, replicas: d.spec?.replicas ?? 1 }));
}
export async function scaleOtherTunnel(r: Request, t: OtherTunnel, replicas: number): Promise<void> {
  await r(
    `/apis/apps/v1/namespaces/${t.namespace}/deployments/${t.name}/scale`,
    json('PATCH', { spec: { replicas } }, 'application/merge-patch+json')
  );
}

export type TunnelState = 'Running' | 'Starting' | 'Stopped' | 'Degraded';
export function tunnelState(c: DeploymentState): TunnelState {
  if (c.replicas === 0) return 'Stopped';
  if (c.ready === 0) return 'Starting';
  if (c.ready < c.replicas) return 'Degraded';
  return 'Running';
}

// --- cluster Services (the rule's target) ------------------------------------------------

export interface ServiceRef {
  namespace: string;
  name: string;
  ports: { name: string; port: number }[];
}

/** Services a rule can target, in every namespace; not the API server's own (rules.ts refuses it). */
export async function listServices(r: Request): Promise<ServiceRef[]> {
  const list = await r('/api/v1/services');
  return ((list?.items ?? []) as any[])
    .filter(s => s?.spec?.type !== 'ExternalName' && (s?.spec?.ports ?? []).length > 0)
    .filter(s => !(s.metadata.namespace === 'default' && s.metadata.name === 'kubernetes'))
    .map(s => ({
      namespace: s.metadata.namespace,
      name: s.metadata.name,
      ports: (s.spec.ports as any[])
        .filter(p => (p.protocol ?? 'TCP') === 'TCP')
        .map(p => ({ name: p.name ?? '', port: p.port })),
    }))
    .filter(s => s.ports.length > 0)
    .sort((a, b) => `${a.namespace}/${a.name}`.localeCompare(`${b.namespace}/${b.name}`));
}

export function serviceUrl(namespace: string, name: string, port: number, https = false): string {
  return `${https ? 'https' : 'http'}://${name}.${namespace}.svc.cluster.local:${port}`;
}

const SVC_URL_RE = /^(https?):\/\/([a-z0-9-]+)\.([a-z0-9-]+)\.svc\.cluster\.local:(\d{1,5})$/;
export function parseServiceUrl(url: string): { https: boolean; name: string; namespace: string; port: number } | null {
  const m = SVC_URL_RE.exec(url);
  return m ? { https: m[1] === 'https', name: m[2], namespace: m[3], port: Number(m[4]) } : null;
}

// --- rules (TunnelRoutes) -------------------------------------------------------------------

export interface TunnelRoute {
  name: string;
  hostname: string;
  service: string;
  path?: string;
  originRequest?: Record<string, unknown>;
  state: 'Ready' | 'Invalid' | 'Conflict' | 'Pending';
  message: string;
}

export function toRoute(obj: any): TunnelRoute {
  const st = obj?.status ?? {};
  return {
    name: obj?.metadata?.name ?? '',
    hostname: obj?.spec?.hostname ?? '',
    service: obj?.spec?.service ?? '',
    ...(obj?.spec?.path ? { path: obj.spec.path } : {}),
    ...(obj?.spec?.originRequest ? { originRequest: obj.spec.originRequest } : {}),
    state: st.state === 'Ready' || st.state === 'Invalid' || st.state === 'Conflict' ? st.state : 'Pending',
    message: st.message ?? 'waiting for the manager',
  };
}

export async function listRoutes(r: Request): Promise<TunnelRoute[]> {
  const list = await r(routesPath);
  return ((list?.items ?? []) as any[]).map(toRoute).sort((a, b) => a.hostname.localeCompare(b.hostname));
}

/** subdomain + zone -> hostname ("" = the zone apex, "*" = wildcard). */
export function hostnameOf(subdomain: string, zone: string): string {
  const sub = subdomain.trim().toLowerCase().replace(/\.+$/, '');
  return sub ? `${sub}.${zone}` : zone;
}

/** Split a hostname into subdomain + the longest matching zone. */
export function splitHostname(hostname: string, zones: string[]): { subdomain: string; zone: string } {
  const zone = [...zones].sort((a, b) => b.length - a.length).find(z => hostname === z || hostname.endsWith(`.${z}`));
  if (!zone) return { subdomain: hostname, zone: '' };
  return { subdomain: hostname === zone ? '' : hostname.slice(0, -(zone.length + 1)), zone };
}

/** A TunnelRoute object name from a hostname: *.a.b -> wildcard-a-b. */
export function routeName(hostname: string, taken: string[] = []): string {
  const base =
    hostname
      .toLowerCase()
      .replace(/^\*\./, 'wildcard.')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 55) || 'route';
  let name = base;
  for (let i = 2; taken.includes(name); i++) name = `${base}-${i}`;
  return name;
}

export interface RuleInput {
  hostname: string;
  service: string;
  path?: string;
  originRequest?: Record<string, unknown>;
}

export function checkRule(rule: RuleInput, zones: string[]): string | null {
  const path = rule.path?.trim();
  return validateRoute(
    { name: 'x', hostname: rule.hostname.trim().toLowerCase(), service: rule.service.trim(), ...(path ? { path } : {}) },
    zones
  );
}

function spec(rule: RuleInput) {
  const path = rule.path?.trim();
  return {
    hostname: rule.hostname.trim().toLowerCase(),
    service: rule.service.trim(),
    ...(path ? { path } : {}),
    ...(rule.originRequest ? { originRequest: rule.originRequest } : {}),
  };
}

export async function createRule(r: Request, rule: RuleInput, zones: string[], taken: string[]): Promise<string> {
  const problem = checkRule(rule, zones);
  if (problem) throw new Error(problem);
  const name = routeName(rule.hostname, taken);
  await r(
    routesPath,
    json('POST', {
      apiVersion: `${GROUP}/${VERSION}`,
      kind: 'TunnelRoute',
      metadata: { name, namespace: NAMESPACE },
      spec: spec(rule),
    })
  );
  return name;
}

export async function updateRule(r: Request, name: string, rule: RuleInput, zones: string[]): Promise<void> {
  if (!NAME_RE.test(name)) throw new Error('bad rule name');
  const problem = checkRule(rule, zones);
  if (problem) throw new Error(problem);
  // path: null removes a path that was cleared.
  const s = spec(rule);
  await r(
    `${routesPath}/${name}`,
    json('PATCH', { spec: { ...s, path: s.path ?? null } }, 'application/merge-patch+json')
  );
}

export async function deleteRule(r: Request, name: string): Promise<void> {
  if (!NAME_RE.test(name)) throw new Error('bad rule name');
  await r(`${routesPath}/${name}`, { method: 'DELETE' });
}

// --- network isolation: nothing is enforced until somebody switches it on here -----------------
// One NetworkPolicy per app namespace, and one set per part of the stack (STACK below).

export const ISOLATION_POLICY = 'isolate-namespace';
const MANAGED_BY = 'app.kubernetes.io/managed-by';
const PLUGIN = 'headlamp-cloudflare-tunnel';
const NS_NAME = 'kubernetes.io/metadata.name';

/** Our pods carry both labels; another tunnel or Keel may carry the first one too. */
const ours = (name: string) => ({ 'app.kubernetes.io/name': name, 'app.kubernetes.io/part-of': 'headlamp-plugins' });
// The whole namespace: the cloudflared in it can be somebody's own, with labels of its own.
const fromTunnel = { namespaceSelector: { matchLabels: { [NS_NAME]: NAMESPACE } } };

/** Not app namespaces: the cluster's own, and the stack's, which have their own switches (STACK). */
const NOT_OFFERED = ['kube-system', 'kube-public', 'kube-node-lease', NAMESPACE, 'headlamp', 'keel'];

export interface NamespaceIsolation {
  name: string;
  /** Our policy is there. */
  isolated: boolean;
  /** Policies that let in traffic from outside the namespace anyway (policies only ever add). */
  openedBy: string[];
}

/** Ingress only: from the namespace itself and from our cloudflared. Outgoing traffic is not limited. */
export function isolationPolicy(namespace: string) {
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: ISOLATION_POLICY, namespace, labels: { [MANAGED_BY]: PLUGIN } },
    spec: {
      podSelector: {},
      policyTypes: ['Ingress'],
      ingress: [
        {
          from: [
            { podSelector: {} },
            fromTunnel,
          ],
        },
      ],
    },
  };
}

const isOurs = (p: any, name: string) => p?.metadata?.name === name && p?.metadata?.labels?.[MANAGED_BY] === PLUGIN;

/** Does this policy let in anything besides the namespace's own pods and the cloudflare-tunnel namespace? */
function admitsOthers(p: any): boolean {
  const own = p.metadata.namespace;
  return ((p?.spec?.ingress ?? []) as any[]).some(rule => {
    const from = (rule?.from ?? []) as any[];
    if (from.length === 0) return true; // no "from" = everyone
    return from.some(peer => {
      if (peer.ipBlock) return true;
      if (!peer.namespaceSelector) return false; // pods of the same namespace
      const { matchLabels = {}, matchExpressions = [] } = peer.namespaceSelector;
      const only = matchLabels[NS_NAME];
      return !(matchExpressions.length === 0 && (only === own || only === NAMESPACE));
    });
  });
}

export interface Isolation {
  stack: StackIsolation[];
  apps: NamespaceIsolation[];
  /** The stack's switches need Cilium's policies: a plain NetworkPolicy cannot name the API server. */
  cilium: boolean;
}

export async function listIsolation(r: Request): Promise<Isolation> {
  const [namespaces, policies, cilium] = await Promise.all([
    r('/api/v1/namespaces'),
    r(NETPOLS),
    r(CILIUM).catch(e => {
      if (isNotFound(e)) return null; // no such API: the cluster does not run Cilium
      throw e;
    }),
  ]);
  const all = (policies?.items ?? []) as any[];
  const names = ((namespaces?.items ?? []) as any[]).map(n => n.metadata.name as string);
  return {
    stack: STACK.filter(s => names.includes(s.namespace)).map(s => stackState(s, all, (cilium?.items ?? []) as any[])),
    apps: appStates(names, all),
    cilium: cilium !== null,
  };
}

function appStates(names: string[], all: any[]): NamespaceIsolation[] {
  return names
    .filter(name => !NOT_OFFERED.includes(name))
    .sort((a, b) => a.localeCompare(b))
    .map(name => {
      const here = all.filter(p => p.metadata.namespace === name);
      return {
        name,
        isolated: here.some(p => isOurs(p, ISOLATION_POLICY)),
        openedBy: here.filter(admitsOthers).map(p => p.metadata.name as string),
      };
    });
}

export async function setIsolation(r: Request, namespace: string, on: boolean): Promise<void> {
  if (!NAME_RE.test(namespace) || NOT_OFFERED.includes(namespace)) throw new Error(`${namespace} cannot be changed here`);
  const collection = `/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies`;
  if (on) await r(collection, json('POST', isolationPolicy(namespace)));
  else await r(`${collection}/${ISOLATION_POLICY}`, { method: 'DELETE' });
}

// --- the stack's own pods: the tunnel, Headlamp, Keel -------------------------------------------

const NETPOLS = '/apis/networking.k8s.io/v1/networkpolicies';
const CILIUM = '/apis/cilium.io/v2/ciliumnetworkpolicies';
const collectionOf = (kind: string, namespace: string) =>
  kind === 'CiliumNetworkPolicy'
    ? `/apis/cilium.io/v2/namespaces/${namespace}/ciliumnetworkpolicies`
    : `/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies`;

export type StackId = 'tunnel' | 'headlamp' | 'keel';
interface Stack {
  id: StackId;
  title: string;
  namespace: string;
  /** What is still allowed when it is on. */
  allows: string;
  /** In the order they are created: a Cilium policy that lets a pod reach the API server comes first. */
  policies: any[];
  /**
   * What install.yaml used to apply, in the order it is safe to delete. default-deny goes first and
   * allow-dns second, because a policy that is left alone also blocks what it does not name.
   */
  old: { kind: string; name: string }[];
}

// "The internet" is every address MINUS the private ranges: never another pod, a node or cloud metadata.
const INTERNET = {
  ipBlock: { cidr: '0.0.0.0/0', except: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '169.254.0.0/16'] },
};
const HTTPS = [{ protocol: 'TCP', port: 443 }];
const DNS = {
  to: [{ namespaceSelector: { matchLabels: { [NS_NAME]: 'kube-system' } }, podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } }],
  ports: [
    { protocol: 'UDP', port: 53 },
    { protocol: 'TCP', port: 53 },
  ],
};
const meta = (app: string, namespace: string) => ({ name: `rtg-${app}`, namespace, labels: { [MANAGED_BY]: PLUGIN } });
const netpol = (app: string, namespace: string, ingress: unknown[], egress: unknown[]) => ({
  apiVersion: 'networking.k8s.io/v1',
  kind: 'NetworkPolicy',
  metadata: meta(app, namespace),
  spec: { podSelector: { matchLabels: ours(app) }, policyTypes: ['Ingress', 'Egress'], ingress, egress },
});
const toApiServer = (app: string, namespace: string, ingress?: unknown[]) => ({
  apiVersion: 'cilium.io/v2',
  kind: 'CiliumNetworkPolicy',
  metadata: meta(app, namespace),
  spec: {
    endpointSelector: { matchLabels: ours(app) },
    ...(ingress ? { ingress } : {}),
    egress: [{ toEntities: ['kube-apiserver'], toPorts: [{ ports: ['443', '6443'].map(port => ({ port, protocol: 'TCP' })) }] }],
  },
});
// The manager is called through the API server's service proxy, which on DigitalOcean arrives from
// the control plane, the konnectivity agent or the node.
const MANAGER_PORT = [{ ports: [{ port: '8080', protocol: 'TCP' }] }];
const fromApiServer = [
  { fromEntities: ['kube-apiserver', 'host', 'remote-node'], toPorts: MANAGER_PORT },
  {
    fromEndpoints: [{ matchLabels: { 'k8s:io.kubernetes.pod.namespace': 'kube-system', 'k8s-app': 'konnectivity-agent' } }],
    toPorts: MANAGER_PORT,
  },
];
const oldNames = (names: string[], cilium: string[]) => [
  ...['default-deny', 'allow-dns'].map(name => ({ kind: 'NetworkPolicy', name })),
  ...names.map(name => ({ kind: 'NetworkPolicy', name })),
  ...cilium.map(name => ({ kind: 'CiliumNetworkPolicy', name })),
];

export const STACK: Stack[] = [
  {
    id: 'tunnel',
    title: 'Cloudflare Tunnel',
    namespace: NAMESPACE,
    allows: 'The tunnel reaches Cloudflare and any app; nothing else in the cluster can connect to it or to its manager.',
    policies: [
      netpol('cloudflared', NAMESPACE, [], [{ to: [INTERNET] }, { to: [{ namespaceSelector: {} }] }]),
      toApiServer(MANAGER, NAMESPACE, fromApiServer),
      netpol(MANAGER, NAMESPACE, [], [{ to: [INTERNET], ports: HTTPS }, DNS]),
    ],
    old: oldNames(
      ['cloudflared-egress', 'cloudflare-tunnel-manager-egress'],
      ['cloudflare-tunnel-manager-to-apiserver', 'cloudflare-tunnel-manager-from-apiserver']
    ),
  },
  {
    id: 'headlamp',
    title: 'Headlamp',
    namespace: 'headlamp',
    allows: 'Headlamp is reached only through this tunnel, and reaches only the Kubernetes API.',
    policies: [toApiServer('headlamp', 'headlamp'), netpol('headlamp', 'headlamp', [{ from: [fromTunnel], ports: [{ protocol: 'TCP', port: 4466 }] }], [DNS])],
    old: oldNames(['ingress-from-cloudflared'], ['headlamp-to-apiserver']),
  },
  {
    id: 'keel',
    title: 'Keel',
    namespace: 'keel',
    allows: 'Keel is reached only through this tunnel (webhooks), and reaches only registries and the Kubernetes API.',
    policies: [
      toApiServer('keel', 'keel'),
      netpol('keel', 'keel', [{ from: [fromTunnel], ports: [{ protocol: 'TCP', port: 9300 }] }], [{ to: [INTERNET], ports: HTTPS }, DNS]),
    ],
    old: oldNames(['keel-egress', 'ingress-from-cloudflared'], ['keel-to-apiserver']),
  },
];

export interface StackIsolation {
  id: StackId;
  title: string;
  namespace: string;
  allows: string;
  on: boolean;
  /** Policies an older install.yaml applied that are still there, in the order to delete them. */
  old: { kind: string; name: string }[];
}

function stackState(s: Stack, netpols: any[], cilium: any[]): StackIsolation {
  const there = (kind: string, test: (p: any) => boolean) =>
    (kind === 'CiliumNetworkPolicy' ? cilium : netpols).some(p => p.metadata.namespace === s.namespace && test(p));
  const old = s.old.filter(o => there(o.kind, p => p.metadata.name === o.name));
  // The generic names alone could be somebody else's.
  const oursToo = old.some(o => o.name !== 'default-deny' && o.name !== 'allow-dns');
  const current = s.policies.some(w => there(w.kind, p => isOurs(p, w.metadata.name)));
  const { id, title, namespace, allows } = s;
  return { id, title, namespace, allows, on: current || oursToo, old: oursToo ? old : [] };
}

async function remove(r: Request, kind: string, namespace: string, name: string) {
  await r(`${collectionOf(kind, namespace)}/${name}`, { method: 'DELETE' }).catch(e => {
    if (!isNotFound(e)) throw e;
  });
}

/**
 * On: creates ours, then removes the older install's, so nothing is cut off in between (policies
 * add up). Off: removes both. Either can be repeated after a failure.
 */
export async function setStackIsolation(r: Request, state: StackIsolation, on: boolean): Promise<void> {
  const s = STACK.find(x => x.id === state.id)!;
  if (on) {
    for (const p of s.policies) {
      await r(
        collectionOf(p.kind, s.namespace),
        json('POST', p)
      ).catch(e => {
        if ((e as { status?: number })?.status !== 409) throw e; // already there
      });
    }
  } else {
    // The reverse order: a pod keeps its way to the API server until nothing blocks it.
    for (const p of [...s.policies].reverse()) await remove(r, p.kind, s.namespace, p.metadata.name);
  }
  for (const o of state.old) await remove(r, o.kind, s.namespace, o.name);
}

/**
 * Is this page open through our tunnel (or a port-forward, which no policy blocks)? If not,
 * closing Headlamp to everything but the tunnel would cut off the person doing it.
 */
export function throughTunnel(host: string, routes: TunnelRoute[], connector: DeploymentState | null): boolean {
  if (host === 'localhost' || host === '127.0.0.1') return true;
  return (
    !!connector &&
    connector.ready > 0 &&
    routes.some(
      x =>
        x.state === 'Ready' &&
        parseServiceUrl(x.service)?.namespace === 'headlamp' &&
        (x.hostname === host || (x.hostname.startsWith('*.') && host.endsWith(x.hostname.slice(1))))
    )
  );
}

// --- what Cloudflare has and the cluster does not -----------------------------------------------

/** What is needed to turn a Cloudflare rule into a TunnelRoute. */
export interface Cluster {
  services: any[];
  netpols: any[];
}
export async function readCluster(r: Request): Promise<Cluster> {
  const [services, netpols] = await Promise.all([r('/api/v1/services'), r(NETPOLS)]);
  return { services: services?.items ?? [], netpols: netpols?.items ?? [] };
}

const DEFAULT_PORT: Record<string, number> = { http: 80, https: 443, ssh: 22, rdp: 3389, smb: 445 };

/**
 * A Cloudflare rule as a TunnelRoute, or why it cannot be one. A short Service name means one in the
 * namespace its old cloudflared runs in; ours runs elsewhere, so the full address is written out.
 */
export function toRule(
  rule: IngressRule,
  cluster: Cluster,
  oldNamespace: string,
  zones: string[]
): { rule: RuleInput; problem?: undefined } | { problem: string; rule?: undefined } {
  if (!rule.hostname) return { problem: 'It has no hostname.' };
  const base = { hostname: rule.hostname.toLowerCase(), ...(rule.path ? { path: rule.path } : {}) };
  const origin = rule.originRequest ?? {};
  const done = (service: string, extra: Record<string, unknown> = {}) => {
    const all = { ...origin, ...extra };
    const out: RuleInput = { ...base, service, ...(Object.keys(all).length ? { originRequest: all } : {}) };
    const problem = checkRule(out, zones);
    return problem ? { problem } : { rule: out };
  };
  if (rule.service === 'http_status:404') return done(rule.service);
  if (origin.caPool) return { problem: `It uses a certificate file (${origin.caPool}) inside the old tunnel's pod.` };
  const m = /^(https?|tcp|ssh|rdp|smb):\/\/([^/:]+)(?::(\d+))?\/?$/.exec(rule.service);
  if (!m) return { problem: `${rule.service} is not a Service in this cluster.` };
  const [, scheme, host, portText] = m;
  const port = Number(portText ?? DEFAULT_PORT[scheme]);
  if (!port) return { problem: `${rule.service} has no port.` };
  const parts = host.toLowerCase().replace(/\.$/, '').split('.');
  const inCluster = parts.length <= 2 || (parts[2] === 'svc' && ['', 'cluster.local'].includes(parts.slice(3).join('.')));
  if (parts.length === 1 && parts[0] !== 'localhost' && !oldNamespace) {
    return { problem: `Choose where the old tunnel runs, to tell which namespace "${host}" is in.` };
  }
  const svc =
    cluster.services.find(s => s.spec?.clusterIP === host) ??
    (inCluster ? cluster.services.find(s => s.metadata.name === parts[0] && s.metadata.namespace === (parts[1] ?? oldNamespace)) : undefined);
  if (!svc) return { problem: `${rule.service} is not a Service in this cluster.` };
  const { namespace, name } = svc.metadata;
  const headless = svc.spec?.clusterIP === 'None';
  if (!headless && svc.spec?.type !== 'ExternalName' && !((svc.spec?.ports ?? []) as any[]).some(p => p.port === port)) {
    return { problem: `Service ${namespace}/${name} has no port ${port}.` };
  }
  if (keepsTunnelOut(namespace, cluster.netpols)) {
    return { problem: `Network policies in ${namespace} keep our tunnel out. Isolate ${namespace} under Network Isolation first: that lets it in.` };
  }
  const full = `${name}.${namespace}.svc.cluster.local`;
  // cloudflared checks the certificate against the address; a longer address must not change the name it expects.
  const checksName = scheme === 'https' && !origin.noTLSVerify && !origin.originServerName && !origin.matchSNItoHost && host !== full;
  return done(`${scheme}://${full}:${port}`, checksName ? { originServerName: host } : {});
}

/** Everything in the namespace is closed, and no policy there lets our namespace in. */
function keepsTunnelOut(namespace: string, netpols: any[]): boolean {
  const here = netpols.filter(p => p.metadata.namespace === namespace && (p.spec?.policyTypes ?? ['Ingress']).includes('Ingress'));
  const closed = here.some(p => !Object.keys(p.spec?.podSelector?.matchLabels ?? {}).length && !(p.spec?.podSelector?.matchExpressions ?? []).length);
  const admits = here.some(p =>
    ((p.spec?.ingress ?? []) as any[]).some(
      rule =>
        !(rule?.from ?? []).length ||
        (rule.from as any[]).some(peer => {
          if (!peer.namespaceSelector) return false;
          const { matchLabels = {}, matchExpressions = [] } = peer.namespaceSelector;
          return matchExpressions.length === 0 && Object.entries(matchLabels).every(([k, v]) => k === NS_NAME && v === NAMESPACE);
        })
    )
  );
  return closed && !admits;
}

/** A policy limits what the namespace may connect to: its cloudflared may not reach every app. */
export const limitsEgress = (namespace: string, netpols: any[]): boolean =>
  netpols.some(p => p.metadata.namespace === namespace && (p.spec?.policyTypes ?? (p.spec?.egress ? ['Egress'] : [])).includes('Egress'));

/** Create a TunnelRoute from Cloudflare's rule, or give an existing one Cloudflare's values. */
export async function importRule(r: Request, rule: RuleInput, zones: string[], taken: string[], existing?: string | null): Promise<void> {
  const problem = checkRule(rule, zones);
  if (problem) throw new Error(problem);
  const name = existing ?? routeName(rule.hostname, taken);
  const send = (dryRun: boolean) =>
    existing
      ? r(`${routesPath}/${name}${dryRun ? '?dryRun=All' : ''}`, json('PATCH', [{ op: 'replace', path: '/spec', value: spec(rule) }], 'application/json-patch+json'))
      : r(
          `${routesPath}${dryRun ? '?dryRun=All' : ''}`,
          json('POST', { apiVersion: `${GROUP}/${VERSION}`, kind: 'TunnelRoute', metadata: { name, namespace: NAMESPACE }, spec: spec(rule) })
        );
  // An older TunnelRoute definition drops settings it does not know without saying so.
  const tried = await send(true);
  if (rule.originRequest && !tried?.spec?.originRequest) {
    throw new Error(`${rule.hostname} has settings (${Object.keys(rule.originRequest).join(', ')}) that the installed TunnelRoute definition cannot hold. Update the bundle first.`);
  }
  await send(false);
}

export type Choice = 'import' | 'leave' | 'remove';
export interface TakeoverPlan {
  accountId: string;
  tunnel: TunnelRoutes;
  rows: { rule: IngressRule; choice: Choice; as?: RuleInput }[];
  zones: string[];
}
const keyOf = (x: { hostname?: string; path?: string }) => `${(x.hostname ?? '').toLowerCase()} ${x.path ?? ''}`;
const pause = (ms: number) => new Promise(done => setTimeout(done, ms));

/**
 * Join an existing tunnel with its routes. Each step leaves everything reachable, so it can stop
 * anywhere: the old cloudflared serves the tunnel throughout, and ours stays on the last tunnel
 * until every address is written out in full. Hostnames of ours move last (the manager does that).
 */
export async function takeOver(r: Request, plan: TakeoverPlan, connector: string | null, step: (s: string) => void, wait = pause): Promise<void> {
  step('Reading the tunnel again');
  const now = await getTunnelRoutes(r, plan.accountId, plan.tunnel.id);
  if (JSON.stringify(now.rules) !== JSON.stringify(plan.tunnel.rules)) throw new Error('Its routes changed since you opened this. Close it and compare again.');
  const taken = (await listRoutes(r)).map(x => x.name);
  const mine = new Set((await listRoutes(r)).map(keyOf));
  const imports = plan.rows.filter(x => x.choice === 'import' && x.as && !mine.has(keyOf(x.as)));
  step('Connecting to the tunnel');
  await saveSettings(r, { accountId: plan.accountId, tunnelId: plan.tunnel.id, tunnelName: '', adopt: true });
  const s = await reconcileNow(r);
  if (!s.lastPass?.ok || s.lastPass.tunnel?.id !== plan.tunnel.id) throw new Error(s.lastPass?.error || 'The manager did not connect to it.');
  if (!s.lastPass.differences) throw new Error('The manager is older than this page; restart it first.');
  for (const x of imports) {
    step(`Importing ${x.as!.hostname}`);
    const name = routeName(x.as!.hostname, taken);
    await importRule(r, x.as!, plan.zones, taken);
    taken.push(name);
  }
  for (const x of plan.rows.filter(y => y.choice === 'remove')) {
    step(`Removing ${x.rule.hostname ?? 'the catch-all'}`);
    await fix(r, { useCluster: keyOf(x.rule) });
  }
  const t = await reconcileNow(r);
  if (!t.lastPass?.ok) throw new Error(t.lastPass?.error || 'The manager could not write the routes.');
  if (!connector) return; // somebody's own cloudflared serves it already
  step('Restarting our tunnel on it');
  await restartConnector(r, connector);
  step('Waiting for it to connect; this page can be unreachable for a minute');
  for (let i = 0; i < 60; i++) {
    await wait(3000);
    const st = await getStatus(r).catch(() => null); // this page's own hostname may be moving
    if (st?.lastPass?.ok && st.lastPass.tunnel?.id === plan.tunnel.id && !st.lastPass.waiting?.length) return;
  }
  throw new Error('Our tunnel has not connected after three minutes. Look at its pods in Headlamp; the old tunnel still serves its hostnames.');
}
