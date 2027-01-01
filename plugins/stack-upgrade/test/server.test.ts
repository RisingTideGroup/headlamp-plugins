// Whole upgrades on a real kube-apiserver: KUBEBUILDER_ASSETS=<folder with etcd, kube-apiserver and
// kubectl> npm test. Skipped without it. Older bundles come from this repository's history. There are
// no controllers, so the test says itself that pods run.
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasWork, makePlan, parseBundle, Plan, Request, upgrade } from '../src/api';

const assets = process.env.KUBEBUILDER_ASSETS;
const repo = new URL('../../../', import.meta.url).pathname;
const latest = readFileSync(`${repo}deploy/install.yaml`, 'utf8');
const old = (commit: string) =>
  execFileSync('git', ['show', `${commit}:deploy/install.yaml`], { cwd: repo, encoding: 'utf8' })
    .split(/^---\n/m)
    .filter(d => !d.includes('kind: CiliumNetworkPolicy'))
    .join('---\n');
const release = { run: 99, sha: 'f'.repeat(40), title: '', at: '2027-01-01T05:58:30Z' };
const NSS = ['headlamp', 'cloudflare-tunnel', 'keel'];
const WORKLOADS = ['headlamp/headlamp', 'cloudflare-tunnel/cloudflare-tunnel-manager', 'cloudflare-tunnel/cloudflared', 'keel/keel'];

describe.skipIf(!assets)('on a real API server', () => {
  const dir = mkdtempSync(`${tmpdir()}/stack-upgrade-`);
  const procs: ChildProcess[] = [];
  const url = 'http://127.0.0.1:18001';

  const kubectl = (args: string[], input?: string) =>
    execFileSync(`${assets}/kubectl`, ['--kubeconfig', `${dir}/kubeconfig`, ...args], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  const request: Request = async (path, init) => {
    const res = await fetch(url + path, init);
    const body: any = await res.json();
    if (!res.ok) throw Object.assign(new Error(body.message), { status: res.status });
    return body;
  };
  const object = (kind: string, id: string) => {
    const [ns, name] = id.split('/');
    return JSON.parse(kubectl(['get', kind, name, '-n', ns, '-o', 'json']));
  };

  /** Stands in for the controllers: every Deployment is rolled out, by one pod started at `at`. */
  async function roll(at: string) {
    for (const d of (await request('/apis/apps/v1/deployments')).items) {
      const n = d.spec.replicas;
      const status = { observedGeneration: d.metadata.generation, replicas: n, updatedReplicas: n, availableReplicas: n, readyReplicas: n };
      kubectl(['patch', 'deployment', d.metadata.name, '-n', d.metadata.namespace, '--subresource=status', '--type=merge', '-p', JSON.stringify({ status })]);
      const pod = `${d.metadata.name}-pod`;
      kubectl(['delete', 'pod', pod, '-n', d.metadata.namespace, '--ignore-not-found', '--now']);
      if (!n) continue;
      const containers = d.spec.template.spec.containers.map((c: any) => ({ name: c.name, image: c.image }));
      kubectl(
        ['create', '--validate=false', '-f', '-'],
        JSON.stringify({ apiVersion: 'v1', kind: 'Pod', metadata: { name: pod, namespace: d.metadata.namespace, labels: d.spec.template.metadata.labels }, spec: { ...d.spec.template.spec, serviceAccountName: undefined, serviceAccount: undefined } })
      );
      const containerStatuses = containers.map((c: any) => ({ ...c, imageID: '', ready: true, restartCount: 0, state: { running: { startedAt: at } } }));
      kubectl(['patch', 'pod', pod, '-n', d.metadata.namespace, '--subresource=status', '--type=merge', '-p', JSON.stringify({ status: { phase: 'Running', containerStatuses } })]);
    }
  }

  async function run(plan: Plan): Promise<string[]> {
    const steps: string[] = [];
    let busy = true;
    const rolling = (async () => {
      while (busy) {
        await roll('2027-01-01T12:00:00Z').catch(() => {});
        await new Promise(r => setTimeout(r, 200));
      }
    })();
    try {
      await upgrade(request, plan, id => steps.push(id), { pause: 100, seconds: 60 });
    } finally {
      busy = false;
      await rolling;
    }
    return steps;
  }

  const wipe = () => {
    for (const ns of NSS) for (const k of ['deployments', 'pods', 'services', 'secrets', 'configmaps', 'networkpolicies', 'roles', 'rolebindings', 'serviceaccounts', 'tunnelroutes'])
      try { kubectl(['delete', k, '--all', '-n', ns, '--now']); } catch { /* not there */ }
    kubectl(['delete', 'crd,clusterroles,clusterrolebindings', '-l', 'nothing=here']);
  };

  beforeAll(async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    writeFileSync(`${dir}/sa.key`, privateKey.export({ type: 'pkcs1', format: 'pem' }));
    writeFileSync(`${dir}/sa.pub`, publicKey.export({ type: 'spki', format: 'pem' }));
    writeFileSync(`${dir}/tokens.csv`, 'test-token,admin,1,"system:masters"\n');
    procs.push(spawn(`${assets}/etcd`, ['--data-dir', `${dir}/etcd`, '--listen-client-urls', 'http://127.0.0.1:18379', '--advertise-client-urls', 'http://127.0.0.1:18379', '--listen-peer-urls', 'http://127.0.0.1:18380'], { stdio: 'ignore' }));
    procs.push(
      spawn(`${assets}/kube-apiserver`, ['--etcd-servers=http://127.0.0.1:18379', '--secure-port=18443', '--bind-address=127.0.0.1', `--cert-dir=${dir}/certs`, `--token-auth-file=${dir}/tokens.csv`,
        '--authorization-mode=RBAC', '--service-cluster-ip-range=10.0.0.0/24', '--service-account-issuer=https://test', `--service-account-key-file=${dir}/sa.pub`, `--service-account-signing-key-file=${dir}/sa.key`, '--disable-admission-plugins=ServiceAccount'], { stdio: 'ignore' })
    );
    writeFileSync(`${dir}/kubeconfig`, JSON.stringify({ apiVersion: 'v1', kind: 'Config', 'current-context': 't', clusters: [{ name: 't', cluster: { server: 'https://127.0.0.1:18443', 'insecure-skip-tls-verify': true } }], users: [{ name: 't', user: { token: 'test-token' } }], contexts: [{ name: 't', context: { cluster: 't', user: 't' } }] }));
    for (let n = 0; ; n++) {
      try { kubectl(['get', '--raw', '/readyz']); break; } catch (e) { if (n > 60) throw e; await new Promise(r => setTimeout(r, 500)); }
    }
    procs.push(spawn(`${assets}/kubectl`, ['--kubeconfig', `${dir}/kubeconfig`, 'proxy', '--port=18001'], { stdio: 'ignore' }));
    await new Promise(r => setTimeout(r, 1000));
  }, 60_000);

  afterAll(() => {
    for (const p of procs.reverse()) p.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });

  // 1e62bf4: 2026-12-17, no Keel, network policies. 5506ea2: 2026-12-31, the first installer.
  // e603b93: the first bundle without restrictions.
  it.each([['1e62bf4', false], ['5506ea2', true], ['e603b93', true]])('from %s', async (commit, hasKeel) => {
    wipe();
    kubectl(['apply', '-f', '-'], old(commit as string));
    kubectl(['wait', '--for=condition=Established', 'crd/tunnelroutes.tunnel.risingtidegroup.github.io']);
    kubectl(['patch', 'secret', 'cloudflare-api', '-n', 'cloudflare-tunnel', '-p', '{"stringData":{"CLOUDFLARE_API_TOKEN":"saved"}}']);
    kubectl(['patch', 'configmap', 'cloudflare-tunnel-settings', '-n', 'cloudflare-tunnel', '-p', '{"data":{"TUNNEL_NAME":"mine"}}']);
    if (hasKeel) kubectl(['patch', 'secret', 'keel-auth', '-n', 'keel', '-p', '{"stringData":{"BASIC_AUTH_PASSWORD":"saved"}}']);
    kubectl(['apply', '-f', '-'], 'apiVersion: tunnel.risingtidegroup.github.io/v1alpha1\nkind: TunnelRoute\nmetadata: { name: portal, namespace: cloudflare-tunnel }\nspec: { hostname: portal.example.com, service: "http://portal.apps.svc.cluster.local:3000" }\n');
    kubectl(['scale', 'deployment/cloudflared', '-n', 'cloudflare-tunnel', '--replicas=0']);
    kubectl(['annotate', 'deployment/headlamp', '-n', 'headlamp', 'keel.sh/policy=force']);
    // A container variable that only kubectl set and no bundle has: a field that a newer bundle dropped.
    const manager = object('deployment', WORKLOADS[1]);
    const applied = JSON.parse(manager.metadata.annotations['kubectl.kubernetes.io/last-applied-configuration']);
    applied.spec.template.spec.containers[0].env.push({ name: 'GONE', value: '1' });
    kubectl(['apply', '-f', '-'], JSON.stringify(applied));
    await roll('2026-12-31T20:00:00Z');

    const plan = await makePlan(request, parseBundle(latest), release);
    expect(plan.items.filter(i => i.error)).toEqual([]);
    expect(plan.left).toEqual(hasKeel ? [] : ['keel/keel']);
    const managerItem = plan.items.find(i => i.id.includes('Deployment cloudflare-tunnel/cloudflare-tunnel-manager'))!;
    expect(managerItem.changes.map(c => c.path)).toContain('spec.template.spec.containers[cloudflare-tunnel-manager].env[GONE]');
    expect(managerItem.restart).toBe(true);
    // Looking changes nothing.
    expect(object('deployment', WORKLOADS[1]).metadata.resourceVersion).toBe(managerItem.live.metadata.resourceVersion);

    const steps = await run(plan);
    expect(steps.at(-1)).toBe('Deployment headlamp/headlamp');

    const data = (kind: string, id: string) => object(kind, id).data;
    expect(Buffer.from(data('secret', 'cloudflare-tunnel/cloudflare-api').CLOUDFLARE_API_TOKEN, 'base64').toString()).toBe('saved');
    expect(data('configmap', 'cloudflare-tunnel/cloudflare-tunnel-settings')).toEqual({ TUNNEL_NAME: 'mine' });
    if (hasKeel) expect(data('secret', 'keel/keel-auth').BASIC_AUTH_PASSWORD).toBeTruthy();
    expect(object('tunnelroutes', 'cloudflare-tunnel/portal').spec.hostname).toBe('portal.example.com');
    expect(object('deployment', WORKLOADS[2]).spec.replicas).toBe(0);
    expect(object('deployment', WORKLOADS[1]).spec.replicas).toBe(1);
    expect(JSON.stringify(object('deployment', WORKLOADS[1]).spec)).not.toContain('GONE');
    expect(object('deployment', WORKLOADS[0]).metadata.annotations['keel.sh/policy']).toBe('force');
    const crd = object('crd', 'default/tunnelroutes.tunnel.risingtidegroup.github.io').spec.versions[0].schema.openAPIV3Schema.properties;
    expect(crd.spec.properties.tunnel).toBeTruthy();
    expect(crd.status.properties.state.enum).toContain('Waiting');

    // Every Deployment is now what kubectl would have made of the new bundle, and nothing is left to do.
    const bundle = parseBundle(latest);
    for (const id of WORKLOADS.slice(0, hasKeel ? 4 : 3)) {
      const want = bundle.find(o => o.kind === 'Deployment' && `${o.metadata.namespace}/${o.metadata.name}` === id);
      const c = object('deployment', id).spec.template.spec.containers[0];
      expect(c).toMatchObject({ image: want.spec.template.spec.containers[0].image });
      expect(c.env ?? []).toEqual((want.spec.template.spec.containers[0].env ?? []).map((e: any) => expect.objectContaining({ name: e.name })));
    }
    const again = await makePlan(request, parseBundle(latest), release);
    expect(again.items.filter(i => hasWork(i) || i.error)).toEqual([]);

    // The script still works on top, and keeps what was saved.
    const without = latest.split(/^---\n/m).filter(d => !/^kind: Namespace$/m.test(d) && (hasKeel || !/keel/.test(d))).join('---\n');
    expect(kubectl(['diff', '-f', '-'], without.replace('replicas: 2', 'replicas: 0'))).toBe('');
    kubectl(['apply', '-f', '-'], without);
    expect(data('secret', 'cloudflare-tunnel/cloudflare-api').CLOUDFLARE_API_TOKEN).toBeTruthy();
  }, 120_000);

  it('keeps the names the installer gave where the usual ones were taken', async () => {
    wipe();
    const renamed = parseBundle(latest).map(o => {
      const s = JSON.stringify(o);
      if (o.metadata.namespace === 'cloudflare-tunnel') o = JSON.parse(s.replaceAll('"cloudflared-token"', '"headlamp-cloudflared-token"').replaceAll('"resourceNames":["cloudflared"]', '"resourceNames":["headlamp-cloudflared"]'));
      if (o.metadata.namespace === 'headlamp') o = JSON.parse(s.replace('"name":"headlamp","namespace"', '"name":"rtg-headlamp","namespace"').replace('"serviceAccountName":"headlamp"', '"serviceAccountName":"rtg-headlamp"'));
      if (o.metadata.namespace === 'headlamp') o.metadata.name = 'rtg-headlamp';
      if (o.kind === 'Deployment' && o.metadata.namespace === 'headlamp') o.spec.selector.matchLabels['app.kubernetes.io/part-of'] = 'headlamp-plugins';
      return o;
    }).filter(o => !(o.kind === 'Deployment' && o.metadata.name === 'cloudflared'));
    const theirs = ['headlamp/headlamp', 'cloudflare-tunnel/cloudflared'].map(id => ({
      apiVersion: 'apps/v1', kind: 'Deployment', metadata: { namespace: id.split('/')[0], name: id.split('/')[1] },
      spec: { selector: { matchLabels: { app: 'theirs' } }, template: { metadata: { labels: { app: 'theirs' } }, spec: { containers: [{ name: 'x', image: 'theirs:1' }] } } },
    }));
    kubectl(['apply', '-f', '-'], JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [...renamed, ...theirs] }));
    await roll('2026-12-31T20:00:00Z');
    const plan = await makePlan(request, parseBundle(latest), release);
    expect(plan.left).toEqual(['cloudflare-tunnel/cloudflared']);
    expect(plan.items.filter(i => i.error || i.isNew || i.changes.length)).toEqual([]);
    expect(plan.items.filter(hasWork).map(i => i.id)).toEqual(['Deployment cloudflare-tunnel/cloudflare-tunnel-manager', 'Deployment headlamp/rtg-headlamp']);
    await run(plan);
    for (const id of ['headlamp/headlamp', 'cloudflare-tunnel/cloudflared']) expect(object('deployment', id).spec.template.spec.containers[0].image).toBe('theirs:1');
  }, 120_000);

  it('does not start the upgrade if any part would be refused', async () => {
    const plan = await makePlan(request, parseBundle(latest), release);
    plan.items[0].error = 'refused';
    await expect(upgrade(request, plan, () => {})).rejects.toThrow(/refused/);
  }, 60_000);
});
