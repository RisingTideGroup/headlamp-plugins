import { describe, expect, it } from 'vitest';
import {
  checkAccess,
  checkLogin,
  checkSettings,
  generatePassword,
  getKeel,
  listHistory,
  parseChangeCause,
  parseImage,
  policyText,
  problemOf,
  problemsIn,
  readLogin,
  Request,
  restartKeel,
  roleRules,
  setPaused,
  settingsPatch,
  shortImage,
  shortVersion,
  toApp,
  turnOff,
  turnOn,
  warnings,
  whyNotRunning,
  writeLogin,
} from './api';

const deployment = (over: { labels?: object; annotations?: object; containers?: object[]; secrets?: string[]; name?: string } = {}) => ({
  metadata: { namespace: 'apps', name: over.name ?? 'portal', labels: over.labels, annotations: over.annotations },
  spec: {
    template: {
      spec: {
        containers: over.containers ?? [{ name: 'web', image: 'ghcr.io/acme/portal:main', imagePullPolicy: 'Always' }],
        imagePullSecrets: (over.secrets ?? ['ghcr']).map(name => ({ name })),
      },
    },
  },
});
const ON = { 'keel.sh/policy': 'force', 'keel.sh/matchTag': 'true', 'keel.sh/trigger': 'poll', 'keel.sh/pollSchedule': '@every 5m' };
const settings = { schedule: '@every 5m', containers: ['web'], alwaysPull: true };
const status = (code: number) => Object.assign(new Error(String(code)), { status: code });

const ROLES = '/apis/rbac.authorization.k8s.io/v1/namespaces/apps/roles';
const BINDINGS = '/apis/rbac.authorization.k8s.io/v1/namespaces/apps/rolebindings';
const DEPLOYMENTS = '/apis/apps/v1/namespaces/apps/deployments';

/** GET answers from `objects` (404 when absent); writes are recorded and succeed unless listed in `fail`. */
function fake(objects: Record<string, any> = {}, fail: Record<string, number> = {}) {
  const calls: { method: string; path: string; type?: string; body?: any }[] = [];
  const request: Request = async (path, init) => {
    const method = init?.method ?? 'GET';
    if (method !== 'GET')
      calls.push({ method, path, type: (init?.headers as any)?.['Content-Type'], body: init?.body && JSON.parse(String(init.body)) });
    const code = fail[`${method} ${path}`];
    if (code) throw status(code);
    if (method === 'GET' && !(path in objects)) throw status(404);
    return objects[path] ?? {};
  };
  return { request, calls };
}
const role = (names: string[], managed = true) => ({
  metadata: { resourceVersion: '7', labels: managed ? { 'app.kubernetes.io/managed-by': 'headlamp-keel' } : {} },
  rules: roleRules(names.map(name => ({ name, pullSecrets: [] }))),
});

describe('reading an app the way Keel does', () => {
  it('parses image references', () => {
    expect(parseImage('ghcr.io/a/b:main')).toEqual({ name: 'ghcr.io/a/b', tag: 'main', digest: '' });
    expect(parseImage('localhost:5000/b')).toEqual({ name: 'localhost:5000/b', tag: 'latest', digest: '' });
    expect(parseImage('a/b:1@sha256:ff')).toEqual({ name: 'a/b', tag: '1', digest: 'sha256:ff' });
  });

  it('is off without a policy, with never, and with a policy Keel does not know', () => {
    expect(toApp(deployment()).on).toBe(false);
    expect(toApp(deployment({ annotations: { 'keel.sh/policy': 'never' } })).on).toBe(false);
    expect(toApp(deployment({ annotations: { 'keel.sh/policy': 'sometimes' } })).on).toBe(false);
  });

  it('reads labels, and lets an annotated policy win over a labelled one', () => {
    const app = toApp(deployment({ labels: ON }));
    expect([app.on, app.matchTag, app.polls]).toEqual([true, true, true]);
    // the schedule is read from annotations only
    expect(app.schedule).toBe('@every 1m');
    expect(toApp(deployment({ labels: ON, annotations: { 'keel.sh/policy': 'never' } })).on).toBe(false);
  });

  it('applies monitorContainers and collects the pull secrets', () => {
    const app = toApp(
      deployment({
        annotations: { ...ON, 'keel.sh/monitorContainers': '^web$', 'keel.sh/imagePullSecret': 'extra' },
        containers: [
          { name: 'web', image: 'a/b:main', imagePullPolicy: 'Always' },
          { name: 'proxy', image: 'c/d:1' },
        ],
      })
    );
    expect(app.watched).toEqual(['web']);
    expect(app.pullSecrets).toEqual(['extra', 'ghcr']);
    expect(warnings(app)).toEqual([]);
  });

  it('warns about a cached image, a digest pin and approvals', () => {
    const w = (containers: object[], annotations = {}) => warnings(toApp(deployment({ annotations: { ...ON, ...annotations }, containers })));
    expect(w([{ name: 'web', image: 'a/b:main', imagePullPolicy: 'IfNotPresent' }])[0]).toMatch(/not Always/);
    expect(w([{ name: 'web', image: 'a/b@sha256:ff', imagePullPolicy: 'Always' }])[0]).toMatch(/pinned/);
    expect(w([{ name: 'web', image: 'a/b:main', imagePullPolicy: 'Always' }], { 'keel.sh/approvals': '1' })[0]).toMatch(/approval/);
  });

  it('names the policy', () => {
    expect(policyText(toApp(deployment({ annotations: ON })))).toBe('same tag');
    expect(policyText(toApp(deployment({ annotations: { 'keel.sh/policy': 'minor' } })))).toBe('new minor versions');
  });
});

describe('turning auto-update on', () => {
  it('grants access by name, then annotates', async () => {
    const { request, calls } = fake();
    await turnOn(request, toApp(deployment()), settings);
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual([`POST ${ROLES}`, `POST ${BINDINGS}`, `PATCH ${DEPLOYMENTS}/portal`]);
    expect(calls[0].body.rules).toEqual([
      { apiGroups: ['apps'], resources: ['deployments'], resourceNames: ['portal'], verbs: ['update'] },
      { apiGroups: [''], resources: ['secrets'], resourceNames: ['ghcr'], verbs: ['get'] },
    ]);
    expect(calls[1].body.subjects).toEqual([{ kind: 'ServiceAccount', name: 'keel', namespace: 'keel' }]);
    expect(calls[2].body).toEqual({ metadata: { annotations: { ...ON, 'keel.sh/monitorContainers': null } } });
  });

  it('keeps the other apps in the Role, drops deleted ones, and sends the version it read', async () => {
    const { request, calls } = fake({
      [`${ROLES}/keel-auto-update`]: role(['api', 'gone']),
      [DEPLOYMENTS]: { items: [deployment({ name: 'api', secrets: ['other'] }), deployment({ name: 'unrelated' })] },
    });
    await turnOn(request, toApp(deployment()), settings);
    expect(calls[0].method).toBe('PUT');
    expect(calls[0].body.metadata.resourceVersion).toBe('7');
    expect(calls[0].body.rules.map((x: any) => x.resourceNames)).toEqual([['api', 'portal'], ['ghcr', 'other']]);
  });

  it('leaves a Role it did not make alone, and does not annotate without access', async () => {
    const foreign = fake({ [`${ROLES}/keel-auto-update`]: role(['api'], false) });
    await expect(turnOn(foreign.request, toApp(deployment()), settings)).rejects.toThrow(/left alone/);
    expect(foreign.calls).toEqual([]);
    const denied = fake({}, { [`POST ${ROLES}`]: 403 });
    await expect(turnOn(denied.request, toApp(deployment()), settings)).rejects.toThrow('403');
    expect(denied.calls).toHaveLength(1);
  });

  it('accepts a RoleBinding that is there already', async () => {
    const { request, calls } = fake({}, { [`POST ${BINDINGS}`]: 409 });
    await turnOn(request, toApp(deployment()), settings);
    expect(calls[calls.length - 1].method).toBe('PATCH');
  });

  it('sets the pull policy and a container filter only where needed', () => {
    const app = toApp(
      deployment({
        containers: [
          { name: 'web.1', image: 'a/b:main', imagePullPolicy: 'IfNotPresent' },
          { name: 'proxy', image: 'c/d:1', imagePullPolicy: 'IfNotPresent' },
        ],
      })
    );
    const patch = settingsPatch(app, { ...settings, containers: ['web.1'] }) as any;
    expect(patch.metadata.annotations['keel.sh/monitorContainers']).toBe('^(web\\.1)$');
    expect(patch.spec.template.spec.containers).toEqual([{ name: 'web.1', imagePullPolicy: 'Always' }]);
    expect(settingsPatch(app, { ...settings, containers: ['web.1'], alwaysPull: false })).not.toHaveProperty('spec');
  });

  it('keeps a version policy that is already there', () => {
    const app = toApp(deployment({ labels: { 'keel.sh/policy': 'minor', 'keel.sh/matchPreRelease': 'false' } }));
    expect((settingsPatch(app, settings) as any).metadata.annotations).toMatchObject({
      'keel.sh/policy': 'minor',
      'keel.sh/matchTag': 'false',
      'keel.sh/matchPreRelease': 'false',
    });
  });

  it('checks the interval, the containers and digest pins', () => {
    const app = toApp(deployment({ annotations: { ...ON, 'keel.sh/pollSchedule': '0 0 * * * *' } }));
    const check = (schedule: string, containers = ['web']) => checkSettings(app, { schedule, containers, alwaysPull: true });
    for (const ok of ['@every 1m', '@every 1h30m', '@every 168h', '0 0 * * * *']) expect(check(ok)).toBeNull();
    for (const bad of ['@every ', '@every 0m', '@every 30s', '@every 169h', '5m', '@every 5']) expect(check(bad)).toMatch(/how often/);
    expect(check('@every 5m', [])).toMatch(/at least one/);
    const pinned = toApp(deployment({ containers: [{ name: 'web', image: 'a/b:1@sha256:ff' }] }));
    expect(checkSettings(pinned, settings)).toMatch(/pinned/);
  });
});

describe('turning auto-update off', () => {
  it('removes the grant with the last app, never leaving an unnamed rule', async () => {
    for (const names of [['portal'], ['portal', 'gone']]) {
      const { request, calls } = fake({ [`${ROLES}/keel-auto-update`]: role(names), [DEPLOYMENTS]: { items: [deployment()] } });
      await turnOff(request, toApp(deployment({ annotations: ON })));
      expect(calls[0].body).toEqual({ metadata: { annotations: { 'keel.sh/policy': 'never' } } });
      expect(calls.slice(1).map(c => `${c.method} ${c.path}`)).toEqual([
        `DELETE ${BINDINGS}/keel-auto-update`,
        `DELETE ${ROLES}/keel-auto-update`,
      ]);
    }
  });

  it('keeps the other apps, and needs no Role to exist', async () => {
    const shared = fake({
      [`${ROLES}/keel-auto-update`]: role(['api', 'portal']),
      [DEPLOYMENTS]: { items: [deployment(), deployment({ name: 'api', secrets: [] })] },
    });
    await turnOff(shared.request, toApp(deployment({ annotations: ON })));
    expect(shared.calls[1].method).toBe('PUT');
    expect(shared.calls[1].body.rules).toEqual([
      { apiGroups: ['apps'], resources: ['deployments'], resourceNames: ['api'], verbs: ['update'] },
    ]);
    const none = fake();
    await turnOff(none.request, toApp(deployment({ annotations: ON })));
    expect(none.calls).toHaveLength(1);
  });
});

describe('access, history and problems', () => {
  it('lists what Keel may not do, and says unknown when it may not ask', async () => {
    const request: Request = async (_path, init) => {
      const a = JSON.parse(String(init!.body)).spec.resourceAttributes;
      return { status: { allowed: a.resource === 'deployments' } };
    };
    expect(await checkAccess(request, toApp(deployment()))).toEqual({ allowed: false, missing: ['read pull secret ghcr'] });
    const denied: Request = async () => {
      throw status(403);
    };
    expect(await checkAccess(denied, toApp(deployment()))).toEqual({ allowed: null, missing: [] });
  });

  it("reads Keel's change cause and shortens digests", () => {
    const cause = 'keel automated update, version main (sha256:0123456789abcdef) -> main (sha256:fedcba9876543210) [2026-12-31T10:00:00Z]';
    const change = parseChangeCause(cause)!;
    expect(change.at).toBe('2026-12-31T10:00:00Z');
    expect(shortVersion(change.to)).toBe('main (fedcba987654)');
    expect(parseChangeCause('kubectl set image …')).toBeNull();
  });

  it('lists history from this Deployment only, once each, newest first', async () => {
    const rs = (name: string, cause: string) => ({
      metadata: { ownerReferences: [{ kind: 'Deployment', name }], annotations: { 'kubernetes.io/change-cause': cause } },
    });
    const cause = (at: string) => `keel automated update, version a -> b [${at}]`;
    const { request } = fake({
      '/apis/apps/v1/namespaces/apps/replicasets': {
        items: [
          rs('portal', cause('2026-12-30T10:00:00Z')),
          rs('portal', cause('2026-12-31T10:00:00Z')),
          rs('portal', cause('2026-12-31T10:00:00Z')),
          rs('api', cause('2026-12-29T10:00:00Z')),
        ],
      },
    });
    expect((await listHistory(request, toApp(deployment()))).map(c => c.at)).toEqual(['2026-12-31T10:00:00Z', '2026-12-30T10:00:00Z']);
  });

  it('names an image the same way however Keel logs it', () => {
    for (const i of ['acme/web:main', 'ghcr.io/acme/web:main', 'namespace:apps,image:ghcr.io/acme/web:main,provider:kubernetes'])
      expect(shortImage(i)).toBe('acme/web:main');
    expect(shortImage('127.0.0.1:5000/web')).toBe('web:latest');
    expect(shortImage('index.docker.io/library/redis:7')).toBe('redis:7');
  });

  // Lines from our Keel build, for a registry that refused the pull secret.
  const failure = (at: string) =>
    [
      `time="${at}" level=error msg="trigger.poll.RepositoryWatcher.addJob: failed to get image digest" error="Head \\"http://r:5000/v2\\": status=401" image="acme/portal:main" password="***" username=u`,
      `time="${at}" level=error msg="trigger.poll.RepositoryWatcher.Watch: failed to add image watch job" error="Head \\"http://r:5000/v2\\": status=401" image="namespace:apps,image:ghcr.io/acme/portal:main,provider:kubernetes"`,
      `time="${at}" level=error msg="trigger.poll.manager: got error(-s) while watching images" error="encountered errors while adding images: Head"`,
      `time="${at}" level=info msg="provider.kubernetes: resource updated" name=web`,
    ].join('\n');

  it('reports one failure once, however often Keel logs it', () => {
    const problems = problemsIn(`${failure('2026-12-31T10:00:00Z')}\n${failure('2026-12-31T10:01:00Z')}\n`);
    expect(problems).toEqual([
      {
        at: '2026-12-31T10:01:00Z',
        count: 2,
        image: 'acme/portal:main',
        message: 'acme/portal:main: failed to get image digest: Head "http://r:5000/v2": status=401',
      },
    ]);
  });

  it('ties a recent failure to the app, and lets an old one go', () => {
    const problems = problemsIn(failure('2026-12-31T10:00:00Z'));
    const app = toApp(deployment({ annotations: ON }));
    expect(problemOf(app, problems, Date.parse('2026-12-31T10:09:00Z'))).not.toBeNull();
    expect(problemOf(app, problems, Date.parse('2026-12-31T10:11:00Z'))).toBeNull();
    const other = toApp(deployment({ annotations: ON, containers: [{ name: 'web', image: 'ghcr.io/acme/other:main' }] }));
    expect(problemOf(other, problems, Date.parse('2026-12-31T10:01:00Z'))).toBeNull();
  });
});

describe('Keel itself', () => {
  const PATH = '/apis/apps/v1/namespaces/keel/deployments/keel';
  it('tells paused, starting, running and missing apart, and does not hide other failures', async () => {
    const state = async (replicas: number, readyReplicas?: number) =>
      (await getKeel(fake({ [PATH]: { spec: { replicas }, status: { readyReplicas } } }).request)).state;
    expect([await state(0), await state(1), await state(1, 1)]).toEqual(['Paused', 'Starting', 'Running']);
    expect((await getKeel(fake().request)).state).toBe('Not installed');
    await expect(getKeel(fake({}, { [`GET ${PATH}`]: 403 }).request)).rejects.toThrow('403');
  });

  it('pauses and resumes with at most one replica', async () => {
    const { request, calls } = fake();
    await setPaused(request, true);
    await setPaused(request, false);
    expect(calls.map(c => c.body.spec.replicas)).toEqual([0, 1]);
    expect(calls[0].path).toBe(`${PATH}/scale`);
  });

  it('explains a missing webhook password', async () => {
    const { request } = fake({
      [PATH]: { spec: { selector: { matchLabels: { app: 'keel' } } } },
      '/api/v1/namespaces/keel/pods?labelSelector=app%3Dkeel': {
        items: [
          {
            status: {
              containerStatuses: [
                { name: 'keel', state: { waiting: { reason: 'CreateContainerConfigError', message: "couldn't find key X in Secret keel/keel-auth" } } },
              ],
            },
          },
        ],
      },
    });
    expect(await whyNotRunning(request)).toMatch(/waits for its webhook login/);
  });
});

describe('the webhook login', () => {
  const KEEL = '/apis/apps/v1/namespaces/keel/deployments/keel';
  const SECRETS = '/api/v1/namespaces/keel/secrets';
  const SECRET = `${SECRETS}/keel-auth`;
  const ref = (name: string, secret = 'keel-auth') => ({ name, valueFrom: { secretKeyRef: { name: secret, key: name } } });
  const keel = (env: object[]) => ({ spec: { template: { spec: { containers: [{ name: 'keel', env }] } } } });
  const ours = keel([{ name: 'AUTHENTICATED_WEBHOOKS', value: 'true' }, ref('BASIC_AUTH_USER'), ref('BASIC_AUTH_PASSWORD')]);
  const secret = { metadata: { resourceVersion: '7' }, data: { BASIC_AUTH_USER: 'a2VlbA==', BASIC_AUTH_PASSWORD: 'csOpxZM=' } };

  it('reads the saved login, UTF-8 included', async () => {
    const { request } = fake({ [KEEL]: ours, [SECRET]: secret });
    expect(await readLogin(request)).toEqual({ saved: { user: 'keel', password: 'r\u00e9\u0153', resourceVersion: '7' }, required: true });
  });

  it('reads an empty Secret and a missing one as not set', async () => {
    const empty = await readLogin(fake({ [KEEL]: ours, [SECRET]: { metadata: { resourceVersion: '7' } } }).request);
    expect(empty.saved).toEqual({ user: '', password: '', resourceVersion: '7' });
    const missing = await readLogin(fake({ [KEEL]: ours }).request);
    expect(missing.saved).toEqual({ user: '', password: '', resourceVersion: '' });
  });

  it('says so when Keel does not ask for the login', async () => {
    const env = [ref('BASIC_AUTH_USER'), ref('BASIC_AUTH_PASSWORD')];
    expect((await readLogin(fake({ [KEEL]: keel(env) }).request)).required).toBe(false);
  });

  it('refuses a Keel whose login comes from elsewhere, and passes on a denied read', async () => {
    for (const env of [[], [ref('BASIC_AUTH_USER'), ref('BASIC_AUTH_PASSWORD', 'other')], [ref('BASIC_AUTH_USER'), { name: 'BASIC_AUTH_PASSWORD', value: 'x' }]])
      await expect(readLogin(fake({ [KEEL]: keel(env), [SECRET]: secret }).request)).rejects.toThrow(/cannot be changed here/);
    await expect(readLogin(fake({ [KEEL]: ours }, { [`GET ${SECRET}`]: 403 }).request)).rejects.toThrow('403');
  });

  it('patches only the two keys of the version it read, or creates the Secret', async () => {
    const { request, calls } = fake();
    await writeLogin(request, { user: 'hook', password: 'p' }, '7');
    await writeLogin(request, { user: 'hook', password: 'p' }, '');
    const stringData = { BASIC_AUTH_USER: 'hook', BASIC_AUTH_PASSWORD: 'p' };
    expect(calls[0]).toEqual({
      method: 'PATCH',
      path: SECRET,
      type: 'application/merge-patch+json',
      body: { metadata: { resourceVersion: '7' }, stringData },
    });
    expect(calls[1]).toMatchObject({ method: 'POST', path: SECRETS, body: { kind: 'Secret', metadata: { name: 'keel-auth' }, stringData } });
  });

  it('restarts Keel itself', async () => {
    const { request, calls } = fake();
    await restartKeel(request);
    expect(calls.map(c => [c.method, c.path])).toEqual([['PATCH', KEEL]]);
  });

  it('checks what was typed, and generates a password that passes', () => {
    expect(checkLogin({ user: 'keel', password: '' })).toMatch(/Enter/);
    expect(checkLogin({ user: 'a:b', password: 'p' })).toMatch(/colon/);
    expect(checkLogin({ user: 'keel', password: 'p ' })).toMatch(/spaces/);
    const password = generatePassword();
    expect(password).toMatch(/^[0-9a-f]{48}$/);
    expect(generatePassword()).not.toBe(password);
    expect(checkLogin({ user: 'keel', password })).toBeNull();
  });
});
