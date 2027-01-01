// Everything the page asks, as plain functions over an injected `request` (Headlamp's
// ApiProxy.request in the plugin, a fake or a real API server in tests). Every cluster call is made
// with the signed-in person's own token and RBAC.
//
// An upgrade applies deploy/install.yaml of the latest published build with server-side apply, which
// merges: what the bundle does not set stays. (Headlamp's own Create / Apply replaces whole objects.)
// On top of that:
//   - Secrets and ConfigMaps the bundle ships empty are only created, never touched: they hold what
//     people saved.
//   - Each Deployment keeps its scale, so a stopped tunnel stays stopped.
//   - Only parts that run here are upgraded. headlamp-install.ps1 leaves our cloudflared out, or gives
//     it or Headlamp another name, where the usual one is taken; the same names are used here.
//   - Our images have moving tags, so a pod older than the build is restarted to pull it.

import { parseAllDocuments } from 'yaml';

export const REPO = 'RisingTideGroup/headlamp-plugins';
export const MANAGER = 'headlamp-stack-upgrade';
const OURS = 'headlamp-plugins';
const PART_OF = 'app.kubernetes.io/part-of';
const TUNNEL_NS = 'cloudflare-tunnel';
const TUNNEL_MANAGER = 'cloudflare-tunnel-manager';
const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';
const RESTARTED = 'kubectl.kubernetes.io/restartedAt';

export type Request = (path: string, init?: RequestInit) => Promise<any>;
type Obj = any;

// --- the latest build ---------------------------------------------------------------------------

export interface Release {
  run: number;
  sha: string;
  title: string;
  /** When its images were published. */
  at: string;
}

async function get(fetcher: typeof fetch, url: string): Promise<Response> {
  const res = await fetcher(url);
  if (res.status === 403 || res.status === 429) throw new Error('GitHub allows 60 lookups an hour from one address, and they are used up. Try again later.');
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${url}`);
  return res;
}

/** The last Build run on main that passed: all its images are published. */
export async function latestRelease(fetcher: typeof fetch): Promise<Release> {
  const url = `https://api.github.com/repos/${REPO}/actions/workflows/build.yml/runs?branch=main&status=success&per_page=1`;
  const run = (await (await get(fetcher, url)).json())?.workflow_runs?.[0];
  if (!/^[0-9a-f]{40}$/.test(run?.head_sha ?? '') || Number.isNaN(Date.parse(run?.updated_at))) throw new Error('GitHub lists no finished build.');
  return { run: run.run_number, sha: run.head_sha, title: String(run.display_title ?? ''), at: run.updated_at };
}

export async function fetchBundle(fetcher: typeof fetch, release: Release): Promise<Obj[]> {
  return parseBundle(await (await get(fetcher, `https://raw.githubusercontent.com/${REPO}/${release.sha}/deploy/install.yaml`)).text());
}

export function parseBundle(yaml: string): Obj[] {
  return parseAllDocuments(yaml).flatMap(d => {
    if (d.errors.length) throw d.errors[0];
    const o = d.toJS() as Obj;
    return o ? [o] : [];
  });
}

// --- which parts run here -------------------------------------------------------------------------

const isOurs = (d: Obj) => d?.metadata?.labels?.[PART_OF] === OURS;

/** The Deployment of the bundle that an object is there for; null for one that always goes in. */
function partOf(o: Obj, deployments: Obj[]): Obj | null {
  if (o.kind === 'Deployment') return o;
  const manager = deployments.find(d => d.metadata.name === TUNNEL_MANAGER) ?? null;
  const ns = o.kind === 'Namespace' ? o.metadata.name : o.metadata.namespace;
  if (ns) return ns === TUNNEL_NS ? manager : (deployments.find(d => d.metadata.namespace === ns) ?? null);
  const name: string = o.metadata.name;
  if (o.kind === 'CustomResourceDefinition' || name.startsWith(TUNNEL_NS)) return manager;
  return deployments.find(d => name.startsWith(d.metadata.name)) ?? null;
}

/** Our Deployment in the cluster for one of the bundle, also under the other name the installer gives it. */
function findLive(d: Obj, live: Obj[]): Obj | undefined {
  const other: Record<string, string> = { headlamp: 'rtg-headlamp', cloudflared: 'headlamp-cloudflared' };
  const names = [d.metadata.name, other[d.metadata.name]];
  return live.find(l => l.metadata.namespace === d.metadata.namespace && names.includes(l.metadata.name) && isOurs(l));
}

const envOf = (d: Obj | undefined, name: string): string | undefined =>
  (d?.spec?.template?.spec?.containers ?? []).flatMap((c: Obj) => c.env ?? []).find((e: Obj) => e.name === name)?.value;

/** The bundle as it is installed here: only the parts that run, under the names they have. */
export function fitBundle(bundle: Obj[], live: Obj[]): { objects: Obj[]; left: string[] } {
  const deployments = bundle.filter(o => o.kind === 'Deployment');
  const here = new Map(deployments.map(d => [d, findLive(d, live)] as const));
  const nameOf = (bundled: string) => {
    const d = deployments.find(x => x.metadata.name === bundled);
    return (d && here.get(d)?.metadata.name) as string | undefined;
  };
  const manager = deployments.find(d => d.metadata.name === TUNNEL_MANAGER);
  const token = envOf(manager && here.get(manager), 'TOKEN_SECRET_NAME') ?? 'cloudflared-token';
  const connector = nameOf('cloudflared') ?? (token === 'cloudflared-token' ? 'cloudflared' : 'headlamp-cloudflared');
  const headlamp = nameOf('headlamp') ?? 'headlamp';

  const objects = bundle
    .filter(o => {
      const part = partOf(o, deployments);
      return !part || here.get(part);
    })
    .map(source => {
      const o: Obj = structuredClone(source);
      if (o.metadata.namespace === TUNNEL_NS) {
        swapStrings(o, 'cloudflared-token', token);
        for (const rule of o.rules ?? []) if (rule.resourceNames) swapStrings(rule.resourceNames, 'cloudflared', connector);
        if (o.metadata.name === 'cloudflared') o.metadata.name = connector;
      }
      if (o.metadata.namespace === 'headlamp' && o.metadata.name === 'headlamp') {
        o.metadata.name = headlamp;
        if (o.kind === 'Deployment') o.spec.template.spec.serviceAccountName = headlamp;
      }
      const there = here.get(source);
      if (there) {
        // The selector cannot change, and what spreads the pods goes by the same labels.
        o.spec.selector = structuredClone(there.spec.selector);
        for (const s of o.spec.template.spec.topologySpreadConstraints ?? []) s.labelSelector = structuredClone(there.spec.selector);
        o.spec.replicas = there.spec.replicas ?? 1;
      }
      return o;
    });
  return { objects, left: deployments.filter(d => !here.get(d)).map(d => `${d.metadata.namespace}/${d.metadata.name}`) };
}

function swapStrings(o: Obj, from: string, to: string) {
  for (const k of Object.keys(o)) {
    if (o[k] === from) o[k] = to;
    else if (o[k] && typeof o[k] === 'object') swapStrings(o[k], from, to);
  }
}

// --- what would change ------------------------------------------------------------------------------

export interface Change {
  path: string;
  from: string;
  to: string;
  /** Somebody changed this here since it was installed; the upgrade puts the bundle's value back. */
  byHand: boolean;
}

export interface Item {
  id: string;
  path: string;
  desired: Obj;
  live: Obj | null;
  isNew: boolean;
  changes: Change[];
  /** Its pods run an image from before this build. */
  restart: boolean;
  error: string | null;
}

export interface Plan {
  items: Item[];
  /** Deployments of the bundle that do not run here, so they are left out. */
  left: string[];
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keyed = (v: unknown): v is Obj[] => Array.isArray(v) && v.length > 0 && v.every(x => isObject(x) && typeof x.name === 'string');
/** Lists whose items have names are compared by name. */
const fields = (v: unknown): Record<string, unknown> | null =>
  keyed(v) ? Object.fromEntries(v.map(x => [`[${x.name}]`, x])) : isObject(v) ? v : null;
/** JSON with sorted keys, so that the order of fields is no difference. */
const same = (v: unknown) => JSON.stringify(v, (_, x) => (isObject(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
const show = (v: unknown) => (v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v));
const join = (path: string, key: string) => (key.startsWith('[') || !path ? path + key : `${path}.${key}`);
const IGNORED = new Set([
  'status',
  ...['managedFields', 'resourceVersion', 'generation', 'uid', 'creationTimestamp', 'selfLink'].map(k => `metadata.${k}`),
  `metadata.annotations.${LAST_APPLIED}`,
  `spec.template.metadata.annotations.${RESTARTED}`,
]);

export function diff(live: unknown, next: unknown, installed: unknown, path = ''): Change[] {
  if (IGNORED.has(path) || same(live) === same(next)) return [];
  const [a, b, c] = [fields(live), fields(next), fields(installed)];
  if (a && b) return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(k => diff(a[k], b[k], c?.[k], join(path, k)));
  // An annotations map that only gains ignored ones is no change.
  if ((live === undefined && b) || (next === undefined && a)) {
    const m = (b ?? a) as Record<string, unknown>;
    if (Object.keys(m).every(k => IGNORED.has(join(path, k)))) return [];
  }
  return [{ path, from: show(live), to: show(next), byHand: installed !== undefined && same(installed) !== same(live) }];
}

/** What kubectl set and the new bundle no longer has: server-side apply takes it out (see `adopt`). */
export function dropped(installed: unknown, next: unknown, live: unknown, path = ''): Change[] {
  if (IGNORED.has(path) || live === undefined || installed === undefined) return [];
  if (next === undefined) return [{ path, from: show(live), to: '', byHand: false }];
  const [a, b, c] = [fields(installed), fields(next), fields(live)];
  return a && b && c ? Object.keys(a).flatMap(k => dropped(a[k], b[k], c[k], join(path, k))) : [];
}

const isNotFound = (e: unknown) => (e as { status?: number })?.status === 404;
const text = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Where the API server keeps each kind, asked once per group. */
function paths(r: Request) {
  const groups = new Map<string, Promise<Obj>>();
  return async (o: Obj): Promise<string> => {
    const base = o.apiVersion.includes('/') ? `/apis/${o.apiVersion}` : `/api/${o.apiVersion}`;
    if (!groups.has(base)) groups.set(base, r(base));
    const found = ((await groups.get(base))?.resources ?? []).find((x: Obj) => x.kind === o.kind && !x.name.includes('/'));
    if (!found) throw new Error(`This cluster does not know ${o.kind} (${o.apiVersion})`);
    return `${base}${found.namespaced ? `/namespaces/${o.metadata.namespace}` : ''}/${found.name}/${o.metadata.name}`;
  };
}

async function read(r: Request, path: string): Promise<Obj | null> {
  try {
    return await r(path);
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

const apply = (r: Request, path: string, o: Obj, dryRun: boolean) =>
  r(`${path}?fieldManager=${MANAGER}&force=true${dryRun ? '&dryRun=All' : ''}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/apply-patch+yaml' },
    body: JSON.stringify(o),
  });

/** Shipped empty, to be filled in by people. */
const isSaved = (o: Obj) => (o.kind === 'Secret' || o.kind === 'ConfigMap') && !o.data && !o.stringData;
const installedOf = (live: Obj) => {
  try {
    return JSON.parse(live.metadata.annotations[LAST_APPLIED]);
  } catch {
    return undefined;
  }
};

/** Ours, by a tag that moves, and pulled at every start. */
const movingImages = (d: Obj) =>
  (d.spec.template.spec.containers as Obj[]).filter(
    c => c.image.startsWith('ghcr.io/risingtidegroup/') && !c.image.includes('@') && c.imagePullPolicy === 'Always'
  );

const selectorOf = (d: Obj) =>
  encodeURIComponent(
    Object.entries(d.spec.selector.matchLabels)
      .map(([k, v]) => `${k}=${v}`)
      .join(',')
  );
const podsOf = async (r: Request, d: Obj): Promise<Obj[]> =>
  (((await r(`/api/v1/namespaces/${d.metadata.namespace}/pods?labelSelector=${selectorOf(d)}`))?.items ?? []) as Obj[]).filter(
    p => !p.metadata.deletionTimestamp
  );

/** True if a running container of ours started before the build was published. */
function isOld(pods: Obj[], images: Obj[], release: Release): boolean {
  return pods.some(p =>
    ((p.status?.containerStatuses ?? []) as Obj[]).some(
      s => images.some(c => c.name === s.name) && s.state?.running?.startedAt && Date.parse(s.state.running.startedAt) < Date.parse(release.at)
    )
  );
}

export async function makePlan(r: Request, bundle: Obj[], release: Release, now = new Date()): Promise<Plan> {
  const live = ((await r('/apis/apps/v1/deployments'))?.items ?? []) as Obj[];
  const { objects, left } = fitBundle(bundle, live);
  const pathOf = paths(r);
  const items = await Promise.all(objects.map(o => planOne(r, pathOf, o, release, now)));
  return { items: items.sort((a, b) => rank(a.desired) - rank(b.desired)), left };
}

/** Definitions and rights first; Headlamp last, because its restart interrupts this page. */
function rank(o: Obj): number {
  if (o.kind === 'Namespace' || o.kind === 'CustomResourceDefinition') return 0;
  if (o.kind !== 'Deployment') return 1;
  return o.metadata.name === TUNNEL_MANAGER ? 2 : o.metadata.namespace === 'headlamp' ? 4 : 3;
}

async function planOne(r: Request, pathOf: (o: Obj) => Promise<string>, desired: Obj, release: Release, now: Date): Promise<Item> {
  const ns = desired.metadata.namespace;
  const item: Item = {
    id: `${desired.kind} ${ns ? `${ns}/` : ''}${desired.metadata.name}`,
    path: '',
    desired,
    live: null,
    isNew: false,
    changes: [],
    restart: false,
    error: null,
  };
  try {
    item.path = await pathOf(desired);
    item.live = await read(r, item.path);
    item.isNew = !item.live;
    if (item.live && isSaved(desired)) return item;
    // What kubectl would write, so that applying a later bundle with kubectl still works.
    if (isAdopted(desired)) desired.metadata.annotations = { ...desired.metadata.annotations, [LAST_APPLIED]: JSON.stringify(desired) };
    if (desired.kind === 'Deployment' && item.live) {
      const images = movingImages(desired);
      item.restart = images.length > 0 && isOld(await podsOf(r, item.live), images, release);
      const at = item.restart ? now.toISOString() : item.live.spec.template.metadata?.annotations?.[RESTARTED];
      const meta = desired.spec.template.metadata;
      if (at) meta.annotations = { ...meta.annotations, [RESTARTED]: at };
    }
    const next = await apply(r, item.path, desired, true);
    if (item.live) {
      const installed = installedOf(item.live);
      item.changes = diff(item.live, next, installed);
      if (isAdopted(desired)) {
        const seen = new Set(item.changes.map(c => c.path));
        item.changes.push(...dropped(installed, desired, item.live).filter(c => !seen.has(c.path)));
      }
    }
  } catch (e) {
    item.error = text(e);
  }
  return item;
}

export const hasWork = (i: Item) => i.isNew || i.restart || i.changes.length > 0;

// --- the upgrade ------------------------------------------------------------------------------------

/** A Namespace can hold other people's labels, so nothing is taken out of it. */
const isAdopted = (o: Obj) => o.kind !== 'Namespace' && !isSaved(o);

/**
 * Hands over to us the fields that kubectl set, as `kubectl apply --server-side` does. Without it,
 * server-side apply would leave behind what a newer bundle no longer has. Null if there are none.
 */
export function adopt(managed: Obj[] | undefined): Obj[] | null {
  const isKubectl = (m: Obj) => m.manager === 'kubectl-client-side-apply' && m.operation === 'Update' && !m.subresource;
  const isMine = (m: Obj) => m.manager === MANAGER && m.operation === 'Apply' && !m.subresource;
  const theirs = managed?.find(isKubectl);
  if (!managed || !theirs) return null;
  const mine = managed.find(isMine);
  const mix = (a: Obj, b: Obj): Obj => {
    const out = { ...a };
    for (const k of Object.keys(b)) out[k] = k in a ? mix(a[k], b[k]) : b[k];
    return out;
  };
  return [
    ...managed.filter(m => m !== theirs && m !== mine),
    { ...theirs, manager: MANAGER, operation: 'Apply', fieldsV1: mine ? mix(theirs.fieldsV1, mine.fieldsV1) : theirs.fieldsV1 },
  ];
}

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
/** No answer, or one from something in between: the tunnel, or a Headlamp that is being replaced. */
const isPassing = (e: unknown) => [undefined, 408, 409, 429, 500, 502, 503, 504].includes((e as { status?: number })?.status);

async function retry<T>(work: () => Promise<T>, pause: number): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await work();
    } catch (e) {
      if (n === 10 || !isPassing(e)) throw e;
      await sleep(pause);
    }
  }
}

/** Why a Deployment does not run its current version yet, or null if it does. */
export async function rolloutProblem(r: Request, path: string): Promise<string | null> {
  const d = await r(path);
  const s = d.status ?? {};
  const want = d.spec.replicas ?? 1;
  if (
    (s.observedGeneration ?? 0) >= d.metadata.generation &&
    (s.updatedReplicas ?? 0) >= want &&
    (s.availableReplicas ?? 0) >= want &&
    (s.replicas ?? 0) === (s.updatedReplicas ?? 0)
  )
    return null;
  for (const p of await podsOf(r, d)) {
    for (const c of p.status?.containerStatuses ?? []) {
      const w = c.state?.waiting;
      if (w?.reason && w.reason !== 'ContainerCreating' && w.reason !== 'PodInitializing') return `${w.reason} ${w.message ?? ''}`.trim();
    }
    const scheduled = ((p.status?.conditions ?? []) as Obj[]).find(c => c.type === 'PodScheduled');
    if (scheduled?.status === 'False') return `a pod cannot be scheduled: ${scheduled.message ?? ''}`;
  }
  return 'still starting';
}

/**
 * Applies the plan in order, waiting for each Deployment to run before the next. Stops at the first
 * failure, so Headlamp, which comes last, keeps running. Safe to run again.
 */
export async function upgrade(r: Request, plan: Plan, onStep: (id: string) => void, wait = { pause: 3000, seconds: 300 }): Promise<void> {
  const failed = plan.items.find(i => i.error);
  if (failed) throw new Error(`${failed.id}: ${failed.error}`);
  for (const item of plan.items.filter(hasWork)) {
    onStep(item.id);
    try {
      if (item.live && isAdopted(item.desired)) await retry(() => handOver(r, item.path), wait.pause);
      await retry(() => apply(r, item.path, item.desired, false), wait.pause);
      if (item.desired.kind === 'Deployment') await waitFor(r, item.path, wait);
    } catch (e) {
      throw new Error(`${item.id}: ${text(e)}`);
    }
  }
}

async function handOver(r: Request, path: string): Promise<void> {
  const live = await r(path);
  const managed = adopt(live.metadata.managedFields);
  if (!managed) return;
  await r(path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json-patch+json' },
    body: JSON.stringify([
      { op: 'replace', path: '/metadata/managedFields', value: managed },
      { op: 'replace', path: '/metadata/resourceVersion', value: live.metadata.resourceVersion },
    ]),
  });
}

async function waitFor(r: Request, path: string, wait: { pause: number; seconds: number }): Promise<void> {
  const end = Date.now() + wait.seconds * 1000;
  let problem: string | null = 'still starting';
  do {
    await sleep(wait.pause);
    try {
      problem = await rolloutProblem(r, path);
    } catch (e) {
      if (!isPassing(e)) throw e;
      problem = text(e);
    }
    if (!problem) return;
  } while (Date.now() < end);
  throw new Error(`not running after ${wait.seconds / 60} minutes (${problem})`);
}
