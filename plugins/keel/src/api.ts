// Everything the plugin asks the cluster, as plain functions over an injected `request`
// (Headlamp's ApiProxy.request in the plugin, a fake in tests). Every call is a Kubernetes API
// call with the signed-in person's own token and RBAC.
//
// Keel's own HTTP API is not used: it wants its password in the Authorization header, which the
// Kubernetes API server removes before proxying to a Service. Nothing is lost by that except
// Keel's approvals: Keel reads its settings from annotations on each workload, and records
// every update it makes in the workload's kubernetes.io/change-cause annotation.
//
// Keel may update only the Deployments it is given by name. Turning auto-update on therefore
// also adds the Deployment and its pull secrets to Role `keel-auto-update` in its namespace.
//
// The one Secret this page reads or writes is keel/keel-auth, the login Keel's webhooks ask for,
// and only while its dialog is open.

export const NAMESPACE = 'keel';
export const DEPLOYMENT = 'keel';
export const CONTAINER = 'keel';
export const SERVICE_ACCOUNT = 'keel';
export const ROLE = 'keel-auto-update';
export const MANAGED_BY = 'headlamp-keel';
export const DEFAULT_SCHEDULE = '@every 5m';
/** Keel's own default when a workload names no schedule (types.KeelPollDefaultSchedule). */
export const KEEL_DEFAULT_SCHEDULE = '@every 1m';

const POLICY = 'keel.sh/policy';
const LEGACY_POLICY = 'keel.observer/policy';
const MATCH_TAG = 'keel.sh/matchTag';
const LEGACY_MATCH_TAG = 'keel.sh/match-tag';
const PRE_RELEASE = 'keel.sh/matchPreRelease';
const TRIGGER = 'keel.sh/trigger';
const SCHEDULE = 'keel.sh/pollSchedule';
const MONITOR = 'keel.sh/monitorContainers';
const PULL_SECRET = 'keel.sh/imagePullSecret';
const APPROVALS = 'keel.sh/approvals';
const CHANGE_CAUSE = 'kubernetes.io/change-cause';

export type Request = (path: string, init?: RequestInit & { isJSON?: boolean }) => Promise<any>;
type Meta = Record<string, string>;

const json = (method: string, body: unknown, type = 'application/json'): RequestInit => ({
  method,
  headers: { 'Content-Type': type },
  body: JSON.stringify(body),
});
const merge = (body: unknown) => json('PATCH', body, 'application/merge-patch+json');
const strategic = (body: unknown) => json('PATCH', body, 'application/strategic-merge-patch+json');
const isNotFound = (e: unknown) => (e as { status?: number })?.status === 404;
const deploymentPath = (namespace: string, name: string) => `/apis/apps/v1/namespaces/${namespace}/deployments/${name}`;
const rbac = (namespace: string, kind: 'roles' | 'rolebindings') =>
  `/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/${kind}`;

// --- Keel itself --------------------------------------------------------------------------

export type KeelState = 'Running' | 'Starting' | 'Paused' | 'Not installed';
export interface Keel {
  state: KeelState;
  image: string;
}

/** Any failure but "not found" (no permission, say) is thrown, never reported as not installed. */
export async function getKeel(r: Request): Promise<Keel> {
  try {
    const d = await r(deploymentPath(NAMESPACE, DEPLOYMENT));
    const containers = (d?.spec?.template?.spec?.containers ?? []) as any[];
    const replicas = d?.spec?.replicas ?? 1;
    return {
      state: replicas === 0 ? 'Paused' : (d?.status?.readyReplicas ?? 0) > 0 ? 'Running' : 'Starting',
      image: (containers.find(c => c.name === CONTAINER) ?? containers[0])?.image ?? '',
    };
  } catch (e) {
    if (isNotFound(e)) return { state: 'Not installed', image: '' };
    throw e;
  }
}

/** One replica at most: two Keels would both act on the same update. */
export async function setPaused(r: Request, paused: boolean): Promise<void> {
  await r(`${deploymentPath(NAMESPACE, DEPLOYMENT)}/scale`, merge({ spec: { replicas: paused ? 0 : 1 } }));
}

// --- the webhook login ----------------------------------------------------------------------

export const LOGIN_SECRET = 'keel-auth';
const USER_KEY = 'BASIC_AUTH_USER';
const PASSWORD_KEY = 'BASIC_AUTH_PASSWORD';
const secretsPath = `/api/v1/namespaces/${NAMESPACE}/secrets`;

export interface Login {
  user: string;
  password: string;
}

export interface SavedLogin extends Login {
  /** Of the Secret; '' when there is none yet. */
  resourceVersion: string;
}

export interface LoginState {
  saved: SavedLogin;
  /** false: Keel answers webhooks without asking for the login. */
  required: boolean;
}

function decode(base64: string | undefined): string {
  return new TextDecoder().decode(Uint8Array.from(atob(base64 ?? ''), c => c.charCodeAt(0)));
}

const toLogin = (secret: any): SavedLogin => ({
  user: decode(secret?.data?.[USER_KEY]),
  password: decode(secret?.data?.[PASSWORD_KEY]),
  resourceVersion: secret?.metadata?.resourceVersion ?? '',
});

/** Throws when Keel's Deployment takes its login from anywhere else: saving here would change nothing. */
export async function readLogin(r: Request): Promise<LoginState> {
  const d = await r(deploymentPath(NAMESPACE, DEPLOYMENT));
  const containers = (d?.spec?.template?.spec?.containers ?? []) as any[];
  const env = (containers.find(c => c.name === CONTAINER)?.env ?? []) as any[];
  const entry = (name: string) => env.find(e => e.name === name);
  for (const key of [USER_KEY, PASSWORD_KEY]) {
    const ref = entry(key)?.valueFrom?.secretKeyRef;
    if (ref?.name !== LOGIN_SECRET || ref?.key !== key)
      throw new Error(`Deployment keel/keel does not take ${key} from Secret ${LOGIN_SECRET}, so its login cannot be changed here.`);
  }
  let secret: any = null;
  try {
    secret = await r(`${secretsPath}/${LOGIN_SECRET}`);
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }
  return { saved: toLogin(secret), required: /^(1|t|true)$/i.test(entry('AUTHENTICATED_WEBHOOKS')?.value ?? '') };
}

/** Why a caller could not sign in with this (HTTP Basic: no colon in the user), or null. */
export function checkLogin({ user, password }: Login): string | null {
  if (!user || !password) return 'Enter a user and a password.';
  if (user.includes(':')) return 'The user cannot contain a colon.';
  if ([user, password].some(v => v !== v.trim())) return 'Remove the spaces at the start or end.';
  return null;
}

/** 48 hex characters, safe in a URL and in any webhook form. */
export function generatePassword(): string {
  return [...crypto.getRandomValues(new Uint8Array(24))].map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Keel uses it from its next start. Carries the resourceVersion that was read, so a login changed
 * by someone else meanwhile is not overwritten.
 */
export async function writeLogin(r: Request, { user, password }: Login, resourceVersion: string): Promise<SavedLogin> {
  const stringData = { [USER_KEY]: user, [PASSWORD_KEY]: password };
  return toLogin(
    resourceVersion
      ? await r(`${secretsPath}/${LOGIN_SECRET}`, merge({ metadata: { resourceVersion }, stringData }))
      : await r(
          secretsPath,
          json('POST', { apiVersion: 'v1', kind: 'Secret', type: 'Opaque', metadata: { name: LOGIN_SECRET, namespace: NAMESPACE }, stringData })
        )
  );
}

export const restartKeel = (r: Request) => restart(r, { namespace: NAMESPACE, name: DEPLOYMENT });

// --- apps ---------------------------------------------------------------------------------

export interface ImageRef {
  /** Without the registry's sha256 digest. */
  name: string;
  tag: string;
  digest: string;
}

export function parseImage(image: string): ImageRef {
  const [rest, digest = ''] = image.split('@');
  const colon = rest.lastIndexOf(':');
  const hasTag = colon > rest.lastIndexOf('/');
  return {
    name: hasTag ? rest.slice(0, colon) : rest,
    tag: hasTag ? rest.slice(colon + 1) : digest ? '' : 'latest',
    digest,
  };
}

export interface AppContainer {
  name: string;
  image: string;
  /** Kubernetes pulls the tag again on every pod start. Without it a node may reuse the old image. */
  alwaysPulls: boolean;
  /** Pinned to a digest: there is no tag to follow. */
  pinned: boolean;
}

export interface Change {
  from: string;
  to: string;
  at: string;
}

export interface App {
  namespace: string;
  name: string;
  containers: AppContainer[];
  /** Pull secrets Keel will read for this app. */
  pullSecrets: string[];
  on: boolean;
  policy: string;
  matchTag: boolean;
  preRelease: string | null;
  /** Keel checks the registry on a schedule; otherwise only a webhook call triggers an update. */
  polls: boolean;
  schedule: string;
  /** Containers Keel follows. */
  watched: string[];
  /** Votes Keel waits for before an update; this page cannot cast them. */
  approvals: number;
  lastUpdate: Change | null;
}

/** Keel's own policy names (internal/policy/policy.go); anything else it treats as off. */
function policyIsOn(policy: string): boolean {
  return ['force', 'all', 'major', 'minor', 'patch'].includes(policy) || /^(glob|regexp):./.test(policy);
}

/** keel.sh/monitorContainers, as Keel matches it: a regular expression, any case of the key. */
function monitorPattern(labels: Meta, annotations: Meta): RegExp | null {
  for (const meta of [labels, annotations]) {
    const key = Object.keys(meta).find(k => k.toLowerCase() === MONITOR.toLowerCase());
    if (!key) continue;
    try {
      return new RegExp(meta[key]);
    } catch {
      // Keel skips an expression it cannot parse.
    }
  }
  return null;
}

/** "keel automated update, version latest (sha256:a…) -> latest (sha256:b…) [2026-12-31T10:00:00Z]" */
export function parseChangeCause(cause: string | undefined): Change | null {
  const m = /^keel automated update, version (.*) -> (.*) \[([^\]]+)\]$/.exec(cause ?? '');
  return m ? { from: m[1], to: m[2], at: m[3] } : null;
}

export function toApp(d: any): App {
  const labels: Meta = d?.metadata?.labels ?? {};
  const annotations: Meta = d?.metadata?.annotations ?? {};
  const spec = d?.spec?.template?.spec ?? {};
  // Keel takes the policy and its options from the annotations if a policy is there, else from the labels.
  const source = annotations[POLICY] !== undefined || annotations[LEGACY_POLICY] !== undefined ? annotations : labels;
  const policy = source[POLICY] ?? source[LEGACY_POLICY] ?? '';
  const pattern = monitorPattern(labels, annotations);
  const containers: AppContainer[] = ((spec.containers ?? []) as any[]).map(c => ({
    name: c.name,
    image: c.image ?? '',
    alwaysPulls: c.imagePullPolicy === 'Always',
    pinned: parseImage(c.image ?? '').digest !== '',
  }));
  const extraSecret = [labels, annotations]
    .flatMap(m => Object.entries(m))
    .find(([k]) => k.toLowerCase() === PULL_SECRET.toLowerCase())?.[1];
  const secrets = [extraSecret, ...((spec.imagePullSecrets ?? []) as any[]).map(s => s?.name)].filter(Boolean) as string[];
  return {
    namespace: d?.metadata?.namespace ?? '',
    name: d?.metadata?.name ?? '',
    containers,
    pullSecrets: [...new Set(secrets)],
    on: policyIsOn(policy),
    policy,
    matchTag: (source[MATCH_TAG] ?? source[LEGACY_MATCH_TAG]) === 'true',
    preRelease: source[PRE_RELEASE] ?? null,
    polls: (annotations[TRIGGER] ?? labels[TRIGGER]) === 'poll',
    schedule: annotations[SCHEDULE] ?? KEEL_DEFAULT_SCHEDULE,
    watched: containers.filter(c => !pattern || pattern.test(c.name)).map(c => c.name),
    approvals: Number.parseInt(labels[APPROVALS] ?? annotations[APPROVALS] ?? '0', 10) || 0,
    lastUpdate: parseChangeCause(annotations[CHANGE_CAUSE]),
  };
}

export async function listApps(r: Request): Promise<App[]> {
  const list = await r('/apis/apps/v1/deployments');
  return ((list?.items ?? []) as any[])
    .map(toApp)
    .sort((a, b) => `${a.namespace}/${a.name}`.localeCompare(`${b.namespace}/${b.name}`));
}

/** Kubernetes' and DigitalOcean's own workloads, and Keel: not offered for auto-update. */
export const isSystem = (a: App) => a.namespace.startsWith('kube-') || (a.namespace === NAMESPACE && a.name === DEPLOYMENT);

/** "@every 5m" -> "every 5m"; any other cron expression as it is. */
export const scheduleText = (s: string) => s.replace(/^@every /, 'every ');

export function policyText(a: App): string {
  if (a.policy === 'force') return a.matchTag ? 'same tag' : 'any newer tag';
  if (a.policy === 'all' || a.policy === 'major') return 'any newer version';
  if (a.policy === 'minor' || a.policy === 'patch') return `new ${a.policy} versions`;
  return a.policy;
}

/** Why auto-update may not do what it says, or null. */
export function warnings(a: App): string[] {
  const out: string[] = [];
  const watched = a.containers.filter(c => a.watched.includes(c.name));
  if (watched.length === 0) out.push('Keel follows none of its containers.');
  const pinned = watched.filter(c => c.pinned);
  if (pinned.length) out.push(`${pinned.map(c => c.name).join(', ')}: pinned to a digest, so there is no tag to follow.`);
  if (a.policy === 'force' && a.matchTag) {
    const cached = watched.filter(c => !c.pinned && !c.alwaysPulls);
    if (cached.length)
      out.push(`${cached.map(c => c.name).join(', ')}: image pull policy is not Always, so a restart can reuse the old image.`);
  }
  if (a.approvals > 0) out.push(`Updates wait for ${a.approvals} approval(s) in Keel, which this page cannot give.`);
  return out;
}

// --- access ---------------------------------------------------------------------------------

export interface Access {
  /** true / false, or null when this account may not ask. */
  allowed: boolean | null;
  missing: string[];
}

async function keelMay(r: Request, attributes: Record<string, string>): Promise<boolean> {
  const review = await r(
    '/apis/authorization.k8s.io/v1/subjectaccessreviews',
    json('POST', {
      apiVersion: 'authorization.k8s.io/v1',
      kind: 'SubjectAccessReview',
      spec: {
        user: `system:serviceaccount:${NAMESPACE}:${SERVICE_ACCOUNT}`,
        groups: ['system:serviceaccounts', `system:serviceaccounts:${NAMESPACE}`, 'system:authenticated'],
        resourceAttributes: attributes,
      },
    })
  );
  return review?.status?.allowed === true;
}

/** Asks the API server what Keel's ServiceAccount may do, without reading any pull secret. */
export async function checkAccess(r: Request, a: App): Promise<Access> {
  try {
    const checks = [
      keelMay(r, { namespace: a.namespace, verb: 'update', group: 'apps', resource: 'deployments', name: a.name }).then(ok =>
        ok ? '' : 'update this Deployment'
      ),
      ...a.pullSecrets.map(name =>
        keelMay(r, { namespace: a.namespace, verb: 'get', group: '', resource: 'secrets', name }).then(ok =>
          ok ? '' : `read pull secret ${name}`
        )
      ),
    ];
    const missing = (await Promise.all(checks)).filter(Boolean);
    return { allowed: missing.length === 0, missing };
  } catch {
    return { allowed: null, missing: [] };
  }
}

const unique = (names: string[]) => [...new Set(names)].sort();

export function roleRules(apps: Pick<App, 'name' | 'pullSecrets'>[]) {
  const secrets = unique(apps.flatMap(a => a.pullSecrets));
  return [
    { apiGroups: ['apps'], resources: ['deployments'], resourceNames: unique(apps.map(a => a.name)), verbs: ['update'] },
    ...(secrets.length ? [{ apiGroups: [''], resources: ['secrets'], resourceNames: secrets, verbs: ['get'] }] : []),
  ];
}

const roleNames = (role: any): string[] =>
  ((role?.rules ?? []) as any[]).filter(x => x.resources?.includes('deployments')).flatMap(x => x.resourceNames ?? []);

/**
 * Make Role keel-auto-update hold exactly: the Deployments already in it, plus or minus this
 * one, and the pull secrets those Deployments name now. The write carries the resourceVersion
 * that was read, so a concurrent change fails instead of being overwritten.
 */
async function writeAccess(r: Request, app: App, grant: boolean): Promise<void> {
  const { namespace } = app;
  const metadata = { name: ROLE, namespace, labels: { 'app.kubernetes.io/managed-by': MANAGED_BY } };
  let role: any = null;
  try {
    role = await r(`${rbac(namespace, 'roles')}/${ROLE}`);
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }
  if (role && role.metadata?.labels?.['app.kubernetes.io/managed-by'] !== MANAGED_BY)
    throw new Error(`Role ${namespace}/${ROLE} exists but was not made by this page; it was left alone.`);
  if (!role && !grant) return;

  const names = roleNames(role).filter(n => n !== app.name);
  const list = names.length ? await r(`/apis/apps/v1/namespaces/${namespace}/deployments`) : null;
  // Names whose Deployment is gone are dropped too.
  const others = ((list?.items ?? []) as any[]).map(toApp).filter(a => names.includes(a.name));
  const apps = grant ? [...others, app] : others;
  if (apps.length === 0) {
    // An empty resourceNames would mean EVERY Deployment, so remove the grant instead.
    for (const kind of ['rolebindings', 'roles'] as const) {
      await r(`${rbac(namespace, kind)}/${ROLE}`, { method: 'DELETE' }).catch(e => {
        if (!isNotFound(e)) throw e;
      });
    }
    return;
  }
  const body = {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'Role',
    metadata: role ? { ...metadata, resourceVersion: role.metadata.resourceVersion } : metadata,
    rules: roleRules(apps),
  };
  await r(role ? `${rbac(namespace, 'roles')}/${ROLE}` : rbac(namespace, 'roles'), json(role ? 'PUT' : 'POST', body));
  if (!grant) return;
  try {
    await r(
      rbac(namespace, 'rolebindings'),
      json('POST', {
        apiVersion: 'rbac.authorization.k8s.io/v1',
        kind: 'RoleBinding',
        metadata,
        roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: ROLE },
        subjects: [{ kind: 'ServiceAccount', name: SERVICE_ACCOUNT, namespace: NAMESPACE }],
      })
    );
  } catch (e) {
    if ((e as { status?: number })?.status !== 409) throw e; // it is there already
  }
}

export const grantAccess = (r: Request, app: App) => writeAccess(r, app, true);

// --- auto-update on / off ---------------------------------------------------------------------

export interface Settings {
  schedule: string;
  /** Containers to follow; all of them clears the filter. */
  containers: string[];
  /** Set those containers' image pull policy to Always (restarts the app once if it was not). */
  alwaysPull: boolean;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Go durations of at least a minute, as "@every <duration>". */
export function checkSettings(app: App, s: Settings): string | null {
  const m = /^@every (?:(\d+)h)?(?:(\d+)m)?$/.exec(s.schedule);
  const minutes = m ? Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0) : 0;
  if (s.schedule !== app.schedule && (minutes < 1 || minutes > 7 * 24 * 60))
    return 'Enter how often to check, from 1m to 168h, such as 5m or 1h30m.';
  if (s.containers.length === 0) return 'Pick at least one container.';
  const pinned = app.containers.filter(c => c.pinned && s.containers.includes(c.name));
  if (pinned.length) return `${pinned.map(c => c.name).join(', ')} is pinned to a digest. Give it a tag first.`;
  return null;
}

export function settingsPatch(app: App, s: Settings) {
  const all = app.containers.every(c => s.containers.includes(c.name));
  const pull = s.alwaysPull
    ? app.containers.filter(c => s.containers.includes(c.name) && !c.alwaysPulls).map(c => ({ name: c.name, imagePullPolicy: 'Always' }))
    : [];
  return {
    metadata: {
      annotations: {
        // An app already following versions (minor, glob:…) keeps its policy; a new one follows its tag.
        [POLICY]: app.on ? app.policy : 'force',
        [MATCH_TAG]: String(app.on ? app.matchTag : true),
        ...(app.on && app.preRelease !== null ? { [PRE_RELEASE]: app.preRelease } : {}),
        [TRIGGER]: 'poll',
        [SCHEDULE]: s.schedule,
        [MONITOR]: all ? null : `^(${s.containers.map(escapeRe).join('|')})$`,
      },
    },
    // Strategic merge: containers are matched by name, nothing else in them changes.
    ...(pull.length ? { spec: { template: { spec: { containers: pull } } } } : {}),
  };
}

/** Access first, so Keel never tries an update it may not make. */
export async function turnOn(r: Request, app: App, s: Settings): Promise<void> {
  const problem = checkSettings(app, s);
  if (problem) throw new Error(problem);
  await grantAccess(r, app);
  await r(deploymentPath(app.namespace, app.name), strategic(settingsPatch(app, s)));
}

/** `never` rather than no annotation: it also overrides a policy set as a label. */
export async function turnOff(r: Request, app: App): Promise<void> {
  await r(deploymentPath(app.namespace, app.name), merge({ metadata: { annotations: { [POLICY]: 'never' } } }));
  await writeAccess(r, app, false);
}

/** What `kubectl rollout restart` does. */
export async function restart(r: Request, app: Pick<App, 'namespace' | 'name'>, now = new Date()): Promise<void> {
  await r(
    deploymentPath(app.namespace, app.name),
    strategic({ spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': now.toISOString() } } } } })
  );
}

// --- history and problems -----------------------------------------------------------------------

/** Keel's updates still recorded on the app's ReplicaSets (Kubernetes keeps 10 by default), newest first. */
export async function listHistory(r: Request, app: App): Promise<Change[]> {
  const list = await r(`/apis/apps/v1/namespaces/${app.namespace}/replicasets`);
  const seen = new Map<string, Change>();
  for (const rs of (list?.items ?? []) as any[]) {
    if (!(rs.metadata?.ownerReferences ?? []).some((o: any) => o.kind === 'Deployment' && o.name === app.name)) continue;
    // A later manual rollout copies the annotation along, so the same cause can appear twice.
    const change = parseChangeCause(rs.metadata?.annotations?.[CHANGE_CAUSE]);
    if (change) seen.set(change.at, change);
  }
  return [...seen.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/** "latest (sha256:0123456789abcdef…)" -> "latest (0123456789ab)" */
export const shortVersion = (v: string) => v.replace(/sha256:([0-9a-f]{12})[0-9a-f]*/g, '$1');

export interface Problem {
  at: string;
  message: string;
  count: number;
  /** repository:tag without its registry, or '' when the line names no image. */
  image: string;
}

/**
 * Keel logs an image as "acme/web:main", "ghcr.io/acme/web:main" or
 * "namespace:apps,image:ghcr.io/acme/web:main,provider:…"; all become "acme/web:main".
 */
export function shortImage(image: string): string {
  const { name, tag } = parseImage(/(?:^|,)image:([^,]+)/.exec(image)?.[1] ?? image);
  const [host, ...path] = name.split('/');
  const repository = path.length && (/[.:]/.test(host) || host === 'localhost') ? path.join('/') : name;
  return `${repository.replace(/^library\//, '')}:${tag}`;
}

/** key=value pairs of one logrus text line; values are bare or Go-quoted. */
export function parseLogLine(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of line.matchAll(/([\w.]+)=("(?:[^"\\]|\\.)*"|\S*)/g)) {
    let value = m[2];
    if (value.startsWith('"')) {
      try {
        value = JSON.parse(value);
      } catch {
        value = value.slice(1, -1);
      }
    }
    out[m[1]] = value;
  }
  return out;
}

/** Warnings and errors, the same one grouped, newest first. */
export function problemsIn(log: string): Problem[] {
  const found = new Map<string, Problem>();
  for (const line of log.split('\n')) {
    const f = parseLogLine(line);
    if (!['warning', 'error', 'fatal', 'panic'].includes(f.level)) continue;
    // Keel's summary of errors it has just logged one by one.
    if (f.error?.startsWith('encountered errors while adding images')) continue;
    const image = f.image ? shortImage(f.image) : '';
    const subject = image || [f.namespace, f.deployment ?? f.name].filter(Boolean).join('/');
    const text = (f.msg ?? '').replace(/^[\w.]+: /, '');
    // One failure is logged at several levels of Keel: same subject and error, other text.
    const key = `${subject}\n${f.error ?? text}\n${f.time ?? ''}`;
    if (found.has(key)) continue;
    found.set(key, { at: f.time ?? '', image, count: 1, message: [subject, text, f.error].filter(Boolean).join(': ') });
  }
  const grouped = new Map<string, Problem>();
  for (const p of found.values()) grouped.set(p.message, { ...p, count: (grouped.get(p.message)?.count ?? 0) + 1 });
  return [...grouped.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/** The newest problem with one of this app's images, unless it has had time to be checked again since. */
export function problemOf(a: App, problems: Problem[], now = Date.now()): Problem | null {
  const images = a.containers.filter(c => a.watched.includes(c.name)).map(c => shortImage(c.image));
  const m = /^@every (?:(\d+)h)?(?:(\d+)m)?/.exec(a.schedule);
  const minutes = Math.max(10, 2 * (Number(m?.[1] ?? 0) * 60 + Number(m?.[2] ?? 0)));
  return problems.find(p => p.image && images.includes(p.image) && now - Date.parse(p.at) < minutes * 60_000) ?? null;
}

async function keelPods(r: Request): Promise<any[]> {
  const d = await r(deploymentPath(NAMESPACE, DEPLOYMENT));
  const query = Object.entries((d?.spec?.selector?.matchLabels ?? {}) as Meta)
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
  if (!query) return [];
  return (await r(`/api/v1/namespaces/${NAMESPACE}/pods?labelSelector=${encodeURIComponent(query)}`))?.items ?? [];
}

/** Why Keel's container is not running (its image, the webhook password's Secret, a crash), or null. */
export async function whyNotRunning(r: Request): Promise<string | null> {
  for (const pod of await keelPods(r)) {
    const waiting = ((pod.status?.containerStatuses ?? []) as any[]).find(c => c.name === CONTAINER)?.state?.waiting;
    if (!waiting?.reason || waiting.reason === 'ContainerCreating') continue;
    const detail = [waiting.reason, waiting.message].filter(Boolean).join(': ');
    return /keel-auth/.test(waiting.message ?? '') ? `Keel waits for its webhook login. Set it with the Webhook login button. ${detail}` : detail;
  }
  return null;
}

export async function listProblems(r: Request): Promise<Problem[]> {
  const logs = await Promise.all(
    (await keelPods(r))
      .filter(p => p.status?.phase === 'Running')
      .map(p =>
        r(`/api/v1/namespaces/${NAMESPACE}/pods/${p.metadata.name}/log?container=${CONTAINER}&sinceSeconds=3600&tailLines=1000`, {
          isJSON: false,
        }).then((res: Response) => res.text())
      )
  );
  return problemsIn(logs.join('\n'));
}
