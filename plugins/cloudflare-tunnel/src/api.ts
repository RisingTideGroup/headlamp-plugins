// Everything the plugin asks the cluster, as plain functions over an injected `request`
// (Headlamp's ApiProxy.request in the plugin, a fake in tests). Every call runs with the
// signed-in person's own token and RBAC.
//
//   - Kubernetes objects: TunnelRoutes, the settings ConfigMap, the API-token Secret (written,
//     never read: the browser never holds a saved token), every cloudflared in the cluster (its
//     scale, and its log, which names its tunnel), Services, and NetworkPolicies.
//   - The manager's API (accounts, tunnels, zones, status), through the API server's service
//     proxy, because api.cloudflare.com does not answer browsers; the manager calls it with the
//     saved token.
//
// Route validation is the manager's own (backends/cloudflare-tunnel-manager/src/rules.ts,
// imported, not copied), so the form refuses exactly what the manager would mark Invalid.

import type { Difference, IngressRule, RouteState, TunnelResult } from '../../../backends/cloudflare-tunnel-manager/src/plan.ts';
import { validateRoute } from '../../../backends/cloudflare-tunnel-manager/src/rules.ts';

export type { Difference, IngressRule, TunnelResult };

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
/** The bundle's cloudflared, and the name the installer gives it where that one is taken. */
const CONNECTORS = ['headlamp-cloudflared', 'cloudflared'];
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
  /** tunnels: missing from a manager that is older than this page. The first is the default. */
  settings: { accountId: string; zones: string[]; tunnels?: TunnelRef[] };
  /** The Secret that holds the tunnels' tokens. */
  tokenSecret?: string;
  lastPass: {
    at: string;
    ok: boolean;
    error: string;
    zones: string[];
    tunnels?: TunnelResult[];
  } | null;
}
export interface TunnelRef {
  id: string;
  name: string;
  /** A cloudflared of ours may serve it: the manager keeps its token in the cluster. */
  run: boolean;
}
export interface Named {
  id: string;
  name: string;
}
export interface CfTunnel extends Named {
  status: string;
  /** Its routes are in a file beside its cloudflared, not in Cloudflare. */
  local?: boolean;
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
/** Make Cloudflare match the cluster for one difference, or point one hostname's CNAME at its route's tunnel. */
export const fix = (r: Request, what: { tunnel: string; useCluster: string } | { pointHere: string }): Promise<ManagerStatus> =>
  r(`${managerPath}/api/fix?${new URLSearchParams(what as Record<string, string>)}`, { method: 'POST' });

// --- settings and token -----------------------------------------------------------------

/** Merge-patch an object; create it if it does not exist. */
async function upsert(r: Request, collection: string, name: string, object: Record<string, unknown>, patch: unknown) {
  try {
    await r(`${collection}/${name}`, json('PATCH', patch, 'application/merge-patch+json'));
  } catch (e) {
    if (!isNotFound(e)) throw e;
    await r(collection, json('POST', object));
  }
}

/**
 * The settings for these tunnels. TUNNEL_ID, TUNNEL_NAME and TUNNEL_ADOPT say the same about the
 * first one to a manager that is older than TUNNELS, should somebody go back to it.
 */
export function settingsData(accountId: string, tunnels: TunnelRef[]): Record<string, string> {
  const first = tunnels[0];
  return {
    CLOUDFLARE_ACCOUNT_ID: accountId.trim().toLowerCase(),
    TUNNELS: JSON.stringify(tunnels.map(t => ({ ...(t.id ? { id: t.id } : { name: t.name }), ...(t.run ? { run: true } : {}) }))),
    TUNNEL_ID: first?.id ?? '',
    TUNNEL_NAME: first?.id ? '' : first?.name ?? '',
    TUNNEL_ADOPT: 'keep',
  };
}

export async function saveSettings(r: Request, accountId: string, tunnels: TunnelRef[]): Promise<void> {
  const data = settingsData(accountId, tunnels);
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

/**
 * Change the list of managed tunnels, as it is now, and run a pass. A tunnel the manager found by
 * name is listed by its id from then on: renaming it in Cloudflare must not make a second one.
 */
export async function changeTunnels(r: Request, change: (tunnels: TunnelRef[]) => TunnelRef[]): Promise<ManagerStatus> {
  const s = await getStatus(r);
  if (!s.settings.tunnels) throw new Error(OLD_MANAGER);
  const known = s.settings.tunnels.map((t, i) => {
    const found = s.lastPass?.tunnels?.[i];
    return !t.id && found?.id && found.name === t.name ? { ...t, id: found.id } : t;
  });
  await saveSettings(r, s.settings.accountId, change(known));
  return reconcileNow(r);
}
export const OLD_MANAGER = `${MANAGER} is older than this page. Restart its Deployment in ${NAMESPACE}, so that it runs the current image.`;

/** Manage one more tunnel, or change whether ours may serve it. Throws if the manager cannot use it. */
export async function manageTunnel(r: Request, ref: { id: string } | { name: string }, run?: boolean): Promise<TunnelResult & { tokenSecret: string }> {
  const same = (t: TunnelRef) => ('id' in ref ? t.id === ref.id : t.name === ref.name);
  const s = await changeTunnels(r, list =>
    list.some(same)
      ? list.map(t => (same(t) ? { ...t, run: run ?? t.run } : t))
      : [...list, { id: 'id' in ref ? ref.id : '', name: 'name' in ref ? ref.name : '', run: !!run }]
  );
  const t = s.lastPass?.tunnels?.find(x => ('id' in ref ? x.id === ref.id : x.name === ref.name));
  if (!t || t.error) throw new Error(t?.error || s.lastPass?.error || 'The manager did not answer for this tunnel.');
  return { ...t, tokenSecret: s.tokenSecret ?? 'cloudflared-token' };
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

// --- every cloudflared in the cluster ---------------------------------------------------------

export interface Connector {
  namespace: string;
  name: string;
  /** false: somebody's own, which runs with its own token. */
  ours: boolean;
  replicas: number;
  ready: number;
  /** The token it reads, if it is ours: a key of the token Secret. */
  tokenKey: string | null;
  /** The tunnel it runs; null if that is not known. */
  tunnelId: string | null;
}

const LABELS = { 'app.kubernetes.io/name': 'cloudflared', 'app.kubernetes.io/part-of': 'headlamp-plugins' };
const isCloudflared = (d: any) =>
  ((d.spec?.template?.spec?.containers ?? []) as any[]).some(c => /(^|\/)cloudflared([:@]|$)/.test(c.image ?? ''));
const tokenKeyOf = (d: any): string | null =>
  ((d.spec?.template?.spec?.containers ?? []) as any[]).flatMap(c => c.env ?? []).find(e => e.name === 'TUNNEL_TOKEN')?.valueFrom?.secretKeyRef?.key ?? null;

/** What a pod's log said about its tunnel. That cannot change while its container runs. */
const seen = new Map<string, string>();
export const tunnelInLog = (log: string): string | null => /tunnelID"?[=:]\s*"?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/.exec(log)?.[1] ?? null;

/** The tunnel a Deployment's pods run: cloudflared says so in its log when it starts. */
async function runningTunnel(r: Request, d: any): Promise<string | null> {
  const { namespace } = d.metadata;
  const labels = Object.entries(d.spec?.selector?.matchLabels ?? {}).map(([k, v]) => `${k}=${v}`);
  if (!labels.length) return null;
  const pods = await r(`/api/v1/namespaces/${namespace}/pods?labelSelector=${encodeURIComponent(labels.join(','))}`);
  for (const p of (pods?.items ?? []) as any[]) {
    const owner = (p.metadata.ownerReferences ?? [])[0]?.name ?? '';
    if (p.status?.phase !== 'Running' || owner.replace(/-[^-]+$/, '') !== d.metadata.name) continue;
    const containers = ((p.spec?.containers ?? []) as any[]).filter(c => /(^|\/)cloudflared([:@]|$)/.test(c.image ?? ''));
    const key = `${p.metadata.uid}/${p.status.containerStatuses?.map((c: any) => c.restartCount).join()}`;
    if (!seen.has(key) && containers.length) {
      // The first lines only. The answer is text, which Headlamp hands over as a Response.
      const res = await r(`/api/v1/namespaces/${namespace}/pods/${p.metadata.name}/log?container=${containers[0].name}&limitBytes=65536`, { isJSON: false } as RequestInit);
      const id = tunnelInLog(typeof res === 'string' ? res : await res.text());
      if (id) seen.set(key, id);
    }
    if (seen.has(key)) return seen.get(key)!;
  }
  return null;
}

export async function listConnectors(r: Request, tunnels: TunnelResult[]): Promise<Connector[]> {
  const list = await r('/apis/apps/v1/deployments').catch(async e => {
    // An operator may read only the bundle's own.
    if ((e as { status?: number })?.status !== 403) throw e;
    const one = (name: string) => r(`/apis/apps/v1/namespaces/${NAMESPACE}/deployments/${name}`).catch(() => null);
    return { items: (await Promise.all(CONNECTORS.map(one))).filter(d => d?.metadata) };
  });
  const found = ((list?.items ?? []) as any[]).filter(isCloudflared).map(async (d): Promise<Connector> => {
    const ours = d.metadata.namespace === NAMESPACE && d.metadata.labels?.['app.kubernetes.io/part-of'] === LABELS['app.kubernetes.io/part-of'];
    const tokenKey = ours ? tokenKeyOf(d) : null;
    const replicas = d.spec?.replicas ?? 1;
    const ready = d.status?.readyReplicas ?? 0;
    const running = replicas > 0 ? await runningTunnel(r, d).catch(() => null) : null;
    const byKey = tokenKey ? tunnels.find(t => t.tokenKey === tokenKey)?.id : null;
    return { namespace: d.metadata.namespace, name: d.metadata.name, ours, replicas, ready, tokenKey, tunnelId: running ?? byKey ?? null };
  });
  return (await Promise.all(found)).sort((a, b) => `${a.namespace}/${a.name}`.localeCompare(`${b.namespace}/${b.name}`));
}

export async function scaleConnector(r: Request, c: { namespace: string; name: string }, replicas: number): Promise<void> {
  if (!Number.isInteger(replicas) || replicas < 0 || replicas > 10) throw new Error('replicas must be 0–10');
  await r(
    `/apis/apps/v1/namespaces/${c.namespace}/deployments/${c.name}/scale`,
    json('PATCH', { spec: { replicas } }, 'application/merge-patch+json')
  );
}

/** One more cloudflared, like the bundle's (deploy/cloudflared.yaml), for one tunnel. */
export function connectorManifest(tunnelId: string, secret: string, tokenKey: string) {
  const name = `cloudflared-${tunnelId.slice(0, 8)}`;
  const labels = { ...LABELS, 'app.kubernetes.io/instance': name };
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name, namespace: NAMESPACE, labels: { ...labels, [MANAGED_BY]: PLUGIN } },
    spec: {
      replicas: DEFAULT_REPLICAS,
      selector: { matchLabels: { 'app.kubernetes.io/instance': name } },
      template: {
        metadata: { labels },
        spec: {
          automountServiceAccountToken: false,
          securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: 'RuntimeDefault' } },
          topologySpreadConstraints: [
            { maxSkew: 1, topologyKey: 'kubernetes.io/hostname', whenUnsatisfiable: 'ScheduleAnyway', labelSelector: { matchLabels: { 'app.kubernetes.io/instance': name } } },
          ],
          containers: [
            {
              name: 'cloudflared',
              image: 'cloudflare/cloudflared:latest',
              imagePullPolicy: 'Always',
              args: ['tunnel', '--no-autoupdate', '--metrics', '0.0.0.0:2000', 'run'],
              env: [{ name: 'TUNNEL_TOKEN', valueFrom: { secretKeyRef: { name: secret, key: tokenKey } } }],
              ports: [{ name: 'metrics', containerPort: 2000 }],
              readinessProbe: { httpGet: { path: '/ready', port: 2000 }, periodSeconds: 5 },
              livenessProbe: { httpGet: { path: '/ready', port: 2000 }, initialDelaySeconds: 10, periodSeconds: 10 },
              resources: { requests: { cpu: '50m', memory: '64Mi' }, limits: { cpu: '500m', memory: '256Mi' } },
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
            },
          ],
        },
      },
    },
  };
}

/** Serve a tunnel from a cloudflared of ours: the one that reads its token, or a new one. */
export async function startHere(r: Request, ref: { id: string } | { name: string }): Promise<void> {
  const t = await manageTunnel(r, ref, true);
  const mine = (await listConnectors(r, [t])).find(c => c.ours && c.tokenKey === t.tokenKey);
  if (mine) await scaleConnector(r, mine, DEFAULT_REPLICAS);
  else await r(`/apis/apps/v1/namespaces/${NAMESPACE}/deployments`, json('POST', connectorManifest(t.id, t.tokenSecret, t.tokenKey!)));
}

/** Stop managing a tunnel. It, its routes in Cloudflare and its DNS records stay; a cloudflared made here for it goes. */
export async function forgetTunnel(r: Request, id: string, connectors: Connector[]): Promise<void> {
  const own = connectors.find(c => c.ours && c.name === connectorManifest(id, '', '').metadata.name);
  await changeTunnels(r, list => list.filter(t => t.id !== id));
  if (own) await r(`/apis/apps/v1/namespaces/${NAMESPACE}/deployments/${own.name}`, { method: 'DELETE' });
}

export type ConnectorState = 'Running' | 'Starting' | 'Stopped' | 'Degraded';
export function connectorState(c: { replicas: number; ready: number }): ConnectorState {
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
/** Any scheme a rule can have. */
const parseService = (url: string) => {
  const m = /^[a-z]+:\/\/([a-z0-9-]+)\.([a-z0-9-]+)\.svc\.cluster\.local:\d+$/.exec(url);
  return m ? { name: m[1], namespace: m[2] } : null;
};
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
  /** The tunnel's id; empty for the default one. */
  tunnel: string;
  originRequest?: Record<string, unknown>;
  state: RouteState | 'Pending';
  message: string;
}

export function toRoute(obj: any): TunnelRoute {
  const st = obj?.status ?? {};
  return {
    name: obj?.metadata?.name ?? '',
    hostname: obj?.spec?.hostname ?? '',
    service: obj?.spec?.service ?? '',
    ...(obj?.spec?.path ? { path: obj.spec.path } : {}),
    tunnel: obj?.spec?.tunnel ?? '',
    ...(obj?.spec?.originRequest ? { originRequest: obj.spec.originRequest } : {}),
    state: ['Ready', 'Invalid', 'Conflict', 'Waiting'].includes(st.state) ? st.state : 'Pending',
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
  tunnel?: string;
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
    ...(rule.tunnel ? { tunnel: rule.tunnel } : {}),
    ...(rule.originRequest ? { originRequest: rule.originRequest } : {}),
  };
}

const OLD_DEFINITION = 'The installed TunnelRoute definition is older than this page. Apply the current install.yaml first.';

/** Send a write, after a dry run: an older TunnelRoute definition drops what it does not know without saying so. */
async function writeRoute(r: Request, path: string, init: RequestInit, want: { tunnel?: string; originRequest?: unknown }): Promise<void> {
  const tried = await r(`${path}?dryRun=All`, init);
  if ((want.tunnel && tried?.spec?.tunnel !== want.tunnel) || (want.originRequest && !tried?.spec?.originRequest)) throw new Error(OLD_DEFINITION);
  await r(path, init);
}

export async function createRule(r: Request, rule: RuleInput, zones: string[], taken: string[]): Promise<string> {
  const problem = checkRule(rule, zones);
  if (problem) throw new Error(problem);
  const name = routeName(rule.hostname, taken);
  const body = { apiVersion: `${GROUP}/${VERSION}`, kind: 'TunnelRoute', metadata: { name, namespace: NAMESPACE }, spec: spec(rule) };
  await writeRoute(r, routesPath, json('POST', body), rule);
  return name;
}

/** Send a hostname through another tunnel: all its rules. The manager moves its DNS record when that tunnel can answer. */
export async function moveHostname(r: Request, hostname: string, tunnel: string): Promise<ManagerStatus> {
  for (const x of (await listRoutes(r)).filter(y => y.hostname === hostname)) {
    await writeRoute(r, `${routesPath}/${x.name}`, json('PATCH', { spec: { tunnel } }, 'application/merge-patch+json'), { tunnel });
  }
  return reconcileNow(r);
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
/** Whole namespaces: the cloudflared in one can be somebody's own, with labels of its own. */
const fromTunnels = (namespaces: string[]) => namespaces.map(n => ({ namespaceSelector: { matchLabels: { [NS_NAME]: n } } }));
/** Every namespace that runs a cloudflared, whoever's: closing a namespace to one of them takes hostnames offline. */
export const tunnelNamespaces = (connectors: Connector[]): string[] =>
  [...new Set([NAMESPACE, ...connectors.filter(c => c.replicas > 0).map(c => c.namespace)])].sort();

/** Not app namespaces: the cluster's own, and the stack's, which have their own switches (STACK). */
const NOT_OFFERED = ['kube-system', 'kube-public', 'kube-node-lease', NAMESPACE, 'headlamp', 'keel'];

export interface NamespaceIsolation {
  name: string;
  /** Our policy is there. */
  isolated: boolean;
  /** Policies that let in traffic from outside the namespace anyway (policies only ever add). */
  openedBy: string[];
  /** Namespaces with a cloudflared that ours does not let in: one that came after it was switched on. */
  missing: string[];
}

/** Ingress only: from the namespace itself and from the tunnels. Outgoing traffic is not limited. */
export function isolationPolicy(namespace: string, tunnels: string[] = [NAMESPACE]) {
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
            ...fromTunnels(tunnels),
          ],
        },
      ],
    },
  };
}

const isOurs = (p: any, name: string) => p?.metadata?.name === name && p?.metadata?.labels?.[MANAGED_BY] === PLUGIN;

/** Does this policy let in anything besides the namespace's own pods and the tunnels? */
function admitsOthers(p: any, tunnels: string[]): boolean {
  const own = p.metadata.namespace;
  return ((p?.spec?.ingress ?? []) as any[]).some(rule => {
    const from = (rule?.from ?? []) as any[];
    if (from.length === 0) return true; // no "from" = everyone
    return from.some(peer => {
      if (peer.ipBlock) return true;
      if (!peer.namespaceSelector) return false; // pods of the same namespace
      const { matchLabels = {}, matchExpressions = [] } = peer.namespaceSelector;
      const only = matchLabels[NS_NAME];
      return !(matchExpressions.length === 0 && (only === own || tunnels.includes(only)));
    });
  });
}

export interface Isolation {
  stack: StackIsolation[];
  apps: NamespaceIsolation[];
  /** The stack's switches need Cilium's policies: a plain NetworkPolicy cannot name the API server. */
  cilium: boolean;
}

export async function listIsolation(r: Request, tunnels: string[] = [NAMESPACE]): Promise<Isolation> {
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
    stack: stackFor(tunnels)
      .filter(s => names.includes(s.namespace))
      .map(s => stackState(s, all, (cilium?.items ?? []) as any[])),
    apps: appStates(names, all, tunnels),
    cilium: cilium !== null,
  };
}

/** The tunnels' namespaces that a policy of ours was written without. */
const missingFrom = (current: any, wanted: any): string[] => {
  const named = (p: any) => ((p?.spec?.ingress ?? []) as any[]).flatMap(i => i.from ?? []).map(f => f.namespaceSelector?.matchLabels?.[NS_NAME]).filter(Boolean) as string[];
  return current ? named(wanted).filter(n => !named(current).includes(n)) : [];
};

function appStates(names: string[], all: any[], tunnels: string[]): NamespaceIsolation[] {
  return names
    .filter(name => !NOT_OFFERED.includes(name))
    .sort((a, b) => a.localeCompare(b))
    .map(name => {
      const here = all.filter(p => p.metadata.namespace === name);
      const mine = here.find(p => isOurs(p, ISOLATION_POLICY));
      return {
        name,
        isolated: !!mine,
        openedBy: here.filter(p => admitsOthers(p, tunnels)).map(p => p.metadata.name as string),
        missing: missingFrom(mine, isolationPolicy(name, tunnels)),
      };
    });
}

/** Create a policy, or bring ours up to date if it is there already. */
async function putPolicy(r: Request, collection: string, policy: any) {
  await r(collection, json('POST', policy)).catch(e => {
    if ((e as { status?: number })?.status !== 409) throw e;
    return r(`${collection}/${policy.metadata.name}`, json('PATCH', { spec: policy.spec }, 'application/merge-patch+json'));
  });
}

export async function setIsolation(r: Request, namespace: string, on: boolean, tunnels: string[] = [NAMESPACE]): Promise<void> {
  if (!NAME_RE.test(namespace) || NOT_OFFERED.includes(namespace)) throw new Error(`${namespace} cannot be changed here`);
  const collection = `/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies`;
  if (on) await putPolicy(r, collection, isolationPolicy(namespace, tunnels));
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

export const stackFor = (tunnels: string[] = [NAMESPACE]): Stack[] => [
  {
    id: 'tunnel',
    title: 'Cloudflare Tunnel',
    namespace: NAMESPACE,
    allows: 'Our cloudflared reaches Cloudflare and any app; nothing else in the cluster can connect to it or to its manager.',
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
    allows: 'Headlamp is reached only through the tunnels, and reaches only the Kubernetes API.',
    policies: [toApiServer('headlamp', 'headlamp'), netpol('headlamp', 'headlamp', [{ from: fromTunnels(tunnels), ports: [{ protocol: 'TCP', port: 4466 }] }], [DNS])],
    old: oldNames(['ingress-from-cloudflared'], ['headlamp-to-apiserver']),
  },
  {
    id: 'keel',
    title: 'Keel',
    namespace: 'keel',
    allows: 'Keel is reached only through the tunnels (webhooks), and reaches only registries and the Kubernetes API.',
    policies: [
      toApiServer('keel', 'keel'),
      netpol('keel', 'keel', [{ from: fromTunnels(tunnels), ports: [{ protocol: 'TCP', port: 9300 }] }], [{ to: [INTERNET], ports: HTTPS }, DNS]),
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
  /** As in NamespaceIsolation. */
  missing: string[];
}

function stackState(s: Stack, netpols: any[], cilium: any[]): StackIsolation {
  const there = (kind: string, test: (p: any) => boolean) =>
    (kind === 'CiliumNetworkPolicy' ? cilium : netpols).some(p => p.metadata.namespace === s.namespace && test(p));
  const old = s.old.filter(o => there(o.kind, p => p.metadata.name === o.name));
  // The generic names alone could be somebody else's.
  const oursToo = old.some(o => o.name !== 'default-deny' && o.name !== 'allow-dns');
  const current = s.policies.some(w => there(w.kind, p => isOurs(p, w.metadata.name)));
  const { id, title, namespace, allows } = s;
  const missing = s.policies.flatMap(w => missingFrom(netpols.find(p => p.metadata.namespace === s.namespace && isOurs(p, w.metadata.name)), w));
  return { id, title, namespace, allows, on: current || oursToo, old: oursToo ? old : [], missing };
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
export async function setStackIsolation(r: Request, state: StackIsolation, on: boolean, tunnels: string[] = [NAMESPACE]): Promise<void> {
  const s = stackFor(tunnels).find(x => x.id === state.id)!;
  if (on) {
    for (const p of s.policies) await putPolicy(r, collectionOf(p.kind, s.namespace), p);
  } else {
    // The reverse order: a pod keeps its way to the API server until nothing blocks it.
    for (const p of [...s.policies].reverse()) await remove(r, p.kind, s.namespace, p.metadata.name);
  }
  for (const o of state.old) await remove(r, o.kind, s.namespace, o.name);
}

/**
 * Is this page open through a tunnel (or a port-forward, which no policy blocks)? If not,
 * closing Headlamp to everything but the tunnels would cut off the person doing it.
 */
export function throughTunnel(host: string, routes: TunnelRoute[]): boolean {
  if (host === 'localhost' || host === '127.0.0.1') return true;
  return routes.some(
    x =>
      x.state === 'Ready' &&
      parseServiceUrl(x.service)?.namespace === 'headlamp' &&
      (x.hostname === host || (x.hostname.startsWith('*.') && host.endsWith(x.hostname.slice(1))))
  );
}

// --- what Cloudflare has and the cluster does not -----------------------------------------------

/** What is needed to turn a Cloudflare rule into a TunnelRoute. */
export interface Cluster {
  services: any[];
  netpols: any[];
  /** For the labels of the pods that a policy chooses. */
  deployments: any[];
  /** Their labels, by name: a policy can choose namespaces by any of them. */
  namespaces: Record<string, Record<string, string>>;
}
export async function readCluster(r: Request): Promise<Cluster> {
  // Policies only add a warning, so not being allowed to read them stops nothing.
  const optional = (path: string) => r(path).catch(() => null);
  const [services, netpols, namespaces, deployments] = await Promise.all([r('/api/v1/services'), optional(NETPOLS), optional('/api/v1/namespaces'), optional('/apis/apps/v1/deployments')]);
  return {
    services: services?.items ?? [],
    netpols: netpols?.items ?? [],
    deployments: deployments?.items ?? [],
    namespaces: Object.fromEntries(((namespaces?.items ?? []) as any[]).map(n => [n.metadata.name, n.metadata.labels ?? {}])),
  };
}

const DEFAULT_PORT: Record<string, number> = { http: 80, https: 443, ssh: 22, rdp: 3389, smb: 445 };

/**
 * A Cloudflare rule as a TunnelRoute, or why it cannot be one. A short Service name means one in the
 * namespace its cloudflared runs in; another cloudflared may serve it later, so the full address is
 * written out. Nothing about the network stops an import: see blockedFrom for what to say about it.
 */
export function toRule(
  rule: IngressRule,
  cluster: Cluster,
  namespaceOfTunnel: string,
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
  const m = /^(https?|tcp|ssh|rdp|smb):\/\/([^/:]+)(?::(\d+))?\/?$/.exec(rule.service);
  if (!m) return { problem: `${rule.service} is not a Service in this cluster.` };
  const [, scheme, host, portText] = m;
  const port = Number(portText ?? DEFAULT_PORT[scheme]);
  if (!port) return { problem: `${rule.service} has no port.` };
  const parts = host.toLowerCase().replace(/\.$/, '').split('.');
  const inCluster = parts.length <= 2 || (parts[2] === 'svc' && ['', 'cluster.local'].includes(parts.slice(3).join('.')));
  if (parts.length === 1 && parts[0] !== 'localhost' && !namespaceOfTunnel) {
    return { problem: `Choose which namespace "${host}" is in.` };
  }
  const svc =
    cluster.services.find(s => s.spec?.clusterIP === host) ??
    (inCluster ? cluster.services.find(s => s.metadata.name === parts[0] && s.metadata.namespace === (parts[1] ?? namespaceOfTunnel)) : undefined);
  if (!svc) return { problem: `${rule.service} is not a Service in this cluster.` };
  const { namespace, name } = svc.metadata;
  const headless = svc.spec?.clusterIP === 'None';
  if (!headless && svc.spec?.type !== 'ExternalName' && !((svc.spec?.ports ?? []) as any[]).some(p => p.port === port)) {
    return { problem: `Service ${namespace}/${name} has no port ${port}.` };
  }
  const full = `${name}.${namespace}.svc.cluster.local`;
  // cloudflared checks the certificate against the address; a longer address must not change the name it expects.
  const checksName = scheme === 'https' && !origin.noTLSVerify && !origin.originServerName && !origin.matchSNItoHost && host !== full;
  return done(`${scheme}://${full}:${port}`, checksName ? { originServerName: host } : {});
}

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

/** The labels of the pods behind a Service, from its Deployments; the Service's own selector if it has none. */
function podLabels(c: Cluster, namespace: string, selector: Record<string, string>): Record<string, string>[] {
  const found = c.deployments
    .filter(d => d.metadata.namespace === namespace)
    .map(d => (d.spec?.template?.metadata?.labels ?? {}) as Record<string, string>)
    .filter(l => selects({ matchLabels: selector }, l));
  return found.length ? found : [selector];
}

/** Do the policies in `of` that cover these pods stop traffic with pods in `other`? */
function stops(c: Cluster, direction: 'Ingress' | 'Egress', of: string, pods: Record<string, string>[], other: string): boolean {
  const [rules, peers] = direction === 'Ingress' ? ['ingress', 'from'] : ['egress', 'to'];
  const labels = { [NS_NAME]: other, ...c.namespaces[other] };
  return pods.some(pod => {
    const here = c.netpols.filter(
      p =>
        p.metadata.namespace === of &&
        (p.spec?.policyTypes ?? ['Ingress', ...(p.spec?.egress ? ['Egress'] : [])]).includes(direction) &&
        selects(p.spec?.podSelector, pod)
    );
    const admits = here.some(p =>
      ((p.spec?.[rules] ?? []) as any[]).some(
        rule =>
          !(rule?.[peers] ?? []).length ||
          (rule[peers] as any[]).some(peer =>
            // An address range with exceptions is "the internet, but not the cluster".
            peer.ipBlock ? !peer.ipBlock.except?.length : peer.namespaceSelector ? selects(peer.namespaceSelector, labels) : other === of
          )
      )
    );
    return here.length > 0 && !admits;
  });
}

/**
 * Of the namespaces that run a tunnel's cloudflared, those that network policies keep from an app:
 * the app's own, or those of the cloudflared. Ports and pod selectors of a peer are given the
 * benefit of the doubt, and Cilium's own policies are not read.
 */
export function blockedFrom(service: string, tunnels: string[], c: Cluster): { from: string; by: string }[] {
  const to = parseService(service);
  if (!to) return [];
  const svc = c.services.find(s => s.metadata.namespace === to.namespace && s.metadata.name === to.name);
  const app = podLabels(c, to.namespace, svc?.spec?.selector ?? {});
  return tunnels.flatMap(from => {
    const own = c.deployments.filter(d => d.metadata.namespace === from && isCloudflared(d)).map(d => d.spec?.template?.metadata?.labels ?? {});
    if (from !== to.namespace && stops(c, 'Egress', from, own, to.namespace)) return [{ from, by: from }];
    return stops(c, 'Ingress', to.namespace, app, from) ? [{ from, by: to.namespace }] : [];
  });
}

/** One sentence about it, or nothing. */
export function networkNote(service: string, tunnel: string, connectors: Connector[], c: Cluster | null): string {
  const serving = [...new Set(connectors.filter(x => x.tunnelId === tunnel && x.replicas > 0).map(x => x.namespace))];
  const blocked = c ? blockedFrom(service, serving, c) : [];
  if (!blocked.length) return '';
  const where = blocked.map(b => `${b.from} (policy in ${b.by})`).join(' and ');
  return `A network policy blocks the cloudflared in ${where}, which serves this tunnel. Requests it gets probably hang until the policy lets it through.`;
}

/** Create a TunnelRoute from Cloudflare's rule, or give an existing one Cloudflare's values. */
export async function importRule(r: Request, rule: RuleInput, zones: string[], taken: string[], existing?: string | null): Promise<string> {
  if (!existing) return createRule(r, rule, zones, taken);
  const problem = checkRule(rule, zones);
  if (problem) throw new Error(problem);
  await writeRoute(r, `${routesPath}/${existing}`, json('PATCH', [{ op: 'replace', path: '/spec', value: spec(rule) }], 'application/json-patch+json'), rule);
  return existing;
}

/** What Cloudflare matches on. */
export const keyOf = (x: { hostname?: string; path?: string }) => `${(x.hostname ?? '').toLowerCase()} ${x.path ?? ''}`;

/**
 * Bring a tunnel's routes into the cluster. It keeps its cloudflared and its DNS records, so nothing
 * it serves is interrupted, and it can be repeated after a failure: what is here already is skipped.
 */
export async function importTunnel(r: Request, accountId: string, tunnel: TunnelRoutes, rules: RuleInput[], zones: string[], step: (s: string) => void): Promise<void> {
  step('Reading the tunnel again');
  const now = await getTunnelRoutes(r, accountId, tunnel.id);
  if (JSON.stringify(now.rules) !== JSON.stringify(tunnel.rules)) throw new Error('Its routes changed since you opened this. Close it and compare again.');
  await manageTunnel(r, { id: tunnel.id });
  const here = await listRoutes(r);
  const taken = here.map(x => x.name);
  const have = new Set(here.map(keyOf));
  for (const rule of rules.filter(x => !have.has(keyOf(x)))) {
    step(`Creating ${rule.hostname}`);
    taken.push(await createRule(r, { ...rule, tunnel: tunnel.id }, zones, taken));
  }
  step('Checking');
  await reconcileNow(r);
}
