import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { adopt, diff, dropped, fitBundle, latestRelease, makePlan, MANAGER, parseBundle, Plan, Request, upgrade } from '../src/api';

const bundle = () => parseBundle(readFileSync(new URL('../../../deploy/install.yaml', import.meta.url), 'utf8'));
const deployments = () => bundle().filter(o => o.kind === 'Deployment');
const release = { run: 9, sha: 'a'.repeat(40), title: '', at: '2027-01-01T06:00:00Z' };
const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
const status = (code: number) => Object.assign(new Error(String(code)), { status: code });

describe('latest build', () => {
  it('takes the commit of the last finished run, and nothing that is not one', async () => {
    const run = { run_number: 9, head_sha: release.sha, display_title: 'x', updated_at: release.at };
    expect(await latestRelease(answer(200, { workflow_runs: [run] }))).toEqual({ ...release, title: 'x' });
    await expect(latestRelease(answer(200, { workflow_runs: [] }))).rejects.toThrow('no finished build');
    await expect(latestRelease(answer(200, { workflow_runs: [{ ...run, head_sha: '../evil' }] }))).rejects.toThrow('no finished build');
    await expect(latestRelease(answer(403, {}))).rejects.toThrow('60 lookups');
  });
});

describe('fitting the bundle to a cluster', () => {
  it('upgrades only what runs here and is ours', () => {
    expect(fitBundle(bundle(), []).objects).toEqual([]);
    const theirs = deployments().map(d => ({ ...d, metadata: { ...d.metadata, labels: {} } }));
    expect(fitBundle(bundle(), theirs).objects).toEqual([]);
    const noKeel = fitBundle(bundle(), deployments().filter(d => d.metadata.name !== 'keel'));
    expect(noKeel.left).toEqual(['keel/keel']);
    expect(noKeel.objects.filter(o => JSON.stringify(o.metadata).includes('keel'))).toEqual([]);
    expect(fitBundle(bundle(), deployments())).toEqual({ objects: bundle(), left: [] });
  });

  it('keeps the scale', () => {
    const live = deployments();
    for (const d of live) d.spec.replicas = 0;
    expect(fitBundle(bundle(), live).objects.filter(o => o.kind === 'Deployment').map(o => o.spec.replicas)).toEqual([0, 0, 0, 0]);
  });
});

describe('differences', () => {
  it('names list items, ignores what the server keeps, and marks what was changed by hand', () => {
    const at = (image: string, cpu: string) => ({ metadata: { generation: cpu.length, uid: cpu }, spec: { containers: [{ name: 'web', image, cpu }] } });
    expect(diff(at('a:1', '100m'), at('a:2', '50m'), at('a:1', '50m'))).toEqual([
      { path: 'spec.containers[web].image', from: 'a:1', to: 'a:2', byHand: false },
      { path: 'spec.containers[web].cpu', from: '100m', to: '50m', byHand: true },
    ]);
  });

  it('finds what a newer bundle no longer has', () => {
    const env = (...names: string[]) => ({ env: names.map(name => ({ name, value: '1' })) });
    expect(dropped(env('A', 'B'), env('A'), env('A', 'B', 'C')).map(c => c.path)).toEqual(['env[B]']);
  });

  it("takes over kubectl's fields and no one else's", () => {
    const kubectl = { manager: 'kubectl-client-side-apply', operation: 'Update', fieldsV1: { a: { x: {} } } };
    const keel = { manager: 'keel', operation: 'Update', fieldsV1: { k: {} } };
    const mine = { manager: MANAGER, operation: 'Apply', fieldsV1: { a: { y: {} } } };
    expect(adopt([keel, mine])).toBeNull();
    expect(adopt([kubectl, keel, mine])).toEqual([keel, { ...mine, fieldsV1: { a: { x: {}, y: {} } } }]);
  });
});

describe('upgrade', () => {
  const item = (name: string) => ({ id: name, path: `/${name}`, desired: { kind: 'Service', metadata: { name } }, live: null, isNew: true, changes: [], restart: false, error: null });
  const plan: Plan = { items: [item('a'), item('b')], left: [] };
  const wait = { pause: 0, seconds: 0 };

  it('tries again when Headlamp or the tunnel drops out, and stops at a refusal', async () => {
    let n = 0;
    const calls: string[] = [];
    const flaky: Request = async path => {
      calls.push(path.split('?')[0]);
      if (n++ === 0) throw status(502);
    };
    await upgrade(flaky, plan, () => {}, wait);
    expect(calls).toEqual(['/a', '/a', '/b']);
    calls.length = 0;
    const refused: Request = async path => {
      calls.push(path.split('?')[0]);
      throw status(403);
    };
    await expect(upgrade(refused, plan, () => {}, wait)).rejects.toThrow('a: 403');
    expect(calls).toEqual(['/a']);
  });

  it('never sends a saved Secret or ConfigMap that exists', async () => {
    const live = deployments();
    const kinds: Record<string, string[]> = {
      '/api/v1': ['Namespace', 'ServiceAccount', 'Secret', 'ConfigMap', 'Service'],
      '/apis/apps/v1': ['Deployment'],
      '/apis/rbac.authorization.k8s.io/v1': ['Role', 'RoleBinding', 'ClusterRole', 'ClusterRoleBinding'],
      '/apis/apiextensions.k8s.io/v1': ['CustomResourceDefinition'],
    };
    const written: string[] = [];
    const r: Request = async (path, init) => {
      if (path === '/apis/apps/v1/deployments') return { items: live };
      if (kinds[path]) return { resources: kinds[path].map(kind => ({ kind, name: `${kind.toLowerCase()}s`, namespaced: true })) };
      if (path.includes('/pods?')) return { items: [] };
      if (init?.method) {
        written.push(path);
        return JSON.parse(String(init.body));
      }
      return live.find(d => path.endsWith(`/deployments/${d.metadata.name}`)) ?? { metadata: {} };
    };
    const { items } = await makePlan(r, bundle(), release);
    expect(items.filter(i => i.error)).toEqual([]);
    expect(written.length).toBeGreaterThan(10);
    expect(written.filter(p => !p.includes('dryRun=All') || /secrets|configmaps/.test(p))).toEqual([]);
  });
});
