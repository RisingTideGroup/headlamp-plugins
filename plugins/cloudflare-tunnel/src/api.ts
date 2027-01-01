// Everything the plugin asks the cluster, as plain functions over an injected `request`
// (Headlamp's ApiProxy.request in the plugin, a fake in tests). Every call runs with the
// signed-in person's own token and RBAC.
//
//   - Kubernetes objects: TunnelRoutes, the settings ConfigMap, the API-token Secret (written,
//     never read: the browser never holds a saved token), every cloudflared in the cluster (its
//     scale, and its log, which names its tunnel), and Services. Network policies: network.ts.
//   - The manager's API (accounts, tunnels, zones, status), through the API server's service
//     proxy, because api.cloudflare.com does not answer browsers; the manager calls it with the
//     saved token.
//
// Route validation is the manager's own (backends/cloudflare-tunnel-manager/src/rules.ts,
// imported, not copied), so the form refuses exactly what the manager would mark Invalid.

import type { Difference, IngressRule, RouteState, TunnelResult } from '../../../backends/cloudflare-tunnel-manager/src/plan.ts';
import { validateRoute } from '../../../backends/cloudflare-tunnel-manager/src/rules.ts';
import { badAddress, type CloudflaredLines, type LogState } from '../../../backends/cloudflare-tunnel-manager/src/settings.ts';
import type { Cluster } from './network';

export { badAddress };
export type { CloudflaredLines, Difference, IngressRule, LogState, TunnelResult };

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

export const json = (method: string, body: unknown, type = 'application/json'): RequestInit => ({
  method,
  headers: { 'Content-Type': type },
  body: JSON.stringify(body),
});
export const isNotFound = (e: unknown) => (e as { status?: number })?.status === 404;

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
  /** Missing from a manager that is older than this page. */
  logs?: LogState;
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

/** Rules of a tunnel that stay in Cloudflare although their TunnelRoutes vanished. */
export type Missing = TunnelResult['missing'][number];

/** Let go of rules whose TunnelRoute is gone. A hundred at a time: they are named in the address. */
export async function dropRules(r: Request, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 100) {
    await r(`${managerPath}/api/fix?${new URLSearchParams(keys.slice(i, i + 100).map(k => ['drop', k]))}`, { method: 'POST' });
  }
}

/** Create the TunnelRoutes of missing rules again. What is here already is skipped, so it can be repeated. */
export async function restoreRules(r: Request, tunnel: string, missing: Missing[], zones: string[]): Promise<void> {
  const here = await listRoutes(r);
  const taken = here.map(x => x.name);
  const have = new Set(here.map(keyOf));
  const failed: string[] = [];
  for (const { key, rule } of missing.filter(m => !have.has(m.key))) {
    try {
      taken.push(await createRule(r, { ...rule, hostname: rule.hostname!, tunnel }, zones, taken));
    } catch (e) {
      failed.push(`${key.trim()}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  await reconcileNow(r);
  if (failed.length) throw new Error(`Not restored: ${failed.join('; ')}`);
}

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

/** The log collector. Address and key are one value, written together: a saved key never goes to a new address. */
export async function saveLogTarget(r: Request, url: string, key: string): Promise<void> {
  if (!key.trim()) throw new Error('Enter the API key.');
  const bad = badAddress(url.trim());
  if (bad) throw new Error(`Not saved: ${bad}.`);
  await r(
    `/api/v1/namespaces/${NAMESPACE}/secrets/${API_SECRET}`,
    json('PATCH', { stringData: { LOGS: JSON.stringify({ url: url.trim(), key: key.trim() }) } }, 'application/merge-patch+json')
  );
}
export const saveLogLines = (r: Request, lines: CloudflaredLines): Promise<unknown> =>
  r(`/api/v1/namespaces/${NAMESPACE}/configmaps/${SETTINGS_CONFIGMAP}`, json('PATCH', { data: { LOG_CLOUDFLARED: lines } }, 'application/merge-patch+json'));
export const stopLogs = (r: Request): Promise<unknown> =>
  r(`/api/v1/namespaces/${NAMESPACE}/secrets/${API_SECRET}`, json('PATCH', { data: { LOGS: null } }, 'application/merge-patch+json'));

/** Have the manager send one event. Throws with the collector's answer if it did not take it. */
export async function testLogs(r: Request): Promise<{ dropped: string[] }> {
  const a = await r(`${managerPath}/api/logs/test`, { method: 'POST' });
  if (!a.ok) throw new Error(a.message);
  return { dropped: a.dropped };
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
    metadata: { name, namespace: NAMESPACE, labels: { ...labels, 'app.kubernetes.io/managed-by': 'headlamp-cloudflare-tunnel' } },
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

/**
 * Is this page open through a tunnel (or a port-forward, which no policy blocks)? If not,
 * blocking other namespaces from Headlamp may cut off the person doing it.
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

const DEFAULT_PORT: Record<string, number> = { http: 80, https: 443, ssh: 22, rdp: 3389, smb: 445 };

/**
 * A Cloudflare rule as a TunnelRoute, or why it cannot be one. A short Service name means one in the
 * namespace its cloudflared runs in; another cloudflared may serve it later, so the full address is
 * written out. Nothing about the network stops an import: see networkNote for what to say about it.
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
