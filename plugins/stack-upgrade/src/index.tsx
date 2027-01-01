// Stack upgrade page for Headlamp: compares what our installer put on this cluster with the latest
// build, and upgrades it. All cluster calls go through Headlamp's API proxy with the signed-in
// person's own token; see api.ts.

import { ApiProxy, registerRoute, registerSidebarEntry } from '@kinvolk/headlamp-plugin/lib';
import { Loader, SectionBox, SimpleTable, StatusLabel } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Link from '@mui/material/Link';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { useCallback, useEffect, useState } from 'react';
import { Change, fetchBundle, hasWork, Item, latestRelease, makePlan, Plan, Release, REPO, Request, upgrade } from './api';

/** The Build run that made this page; 0 if built by hand (build.mjs). */
declare const __BUILD_RUN__: number;

const request: Request = (path, init) => ApiProxy.request(path, init ?? {});
const browserFetch: typeof fetch = (...a) => fetch(...a);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function ChangeLine({ change: c }: { change: Change }) {
  const short = (s: string) => (s.length > 90 ? `${s.slice(0, 90)}…` : s);
  return (
    <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
      {c.path}: {c.from ? short(c.from) : 'not set'} → {c.to ? short(c.to) : 'removed'}
      {c.byHand && (
        <Typography component="span" variant="body2" color="warning.main">
          {' '}
          (changed on this cluster; goes back to ours)
        </Typography>
      )}
    </Typography>
  );
}

function Changes({ item }: { item: Item }) {
  const [all, setAll] = useState(false);
  if (item.error) return <Alert severity="error">{item.error}</Alert>;
  const image = item.changes.some(c => c.path.endsWith('.image'));
  const settings = item.changes.length > 0 && !item.changes.every(c => c.path.endsWith('.image'));
  const summary = [
    item.isNew && 'Added',
    image ? 'New version' : item.restart && 'Restarts with the new image',
    settings && 'Updated settings',
  ].filter(Boolean);
  // What somebody changed here is lost, so it always shows.
  const shown = all ? item.changes : item.changes.filter(c => c.byHand);
  return (
    <Stack>
      <Typography variant="body2">{summary.join(', ')}</Typography>
      {shown.map(c => (
        <ChangeLine key={c.path} change={c} />
      ))}
      {item.changes.some(c => !c.byHand) && (
        <Button size="small" sx={{ alignSelf: 'flex-start' }} onClick={() => setAll(!all)}>
          {all ? 'Hide details' : 'Details'}
        </Button>
      )}
    </Stack>
  );
}

function UpgradePage() {
  const [release, setRelease] = useState<Release | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(true);
  const [step, setStep] = useState<string | null>(null);
  const [done, setDone] = useState<string[]>([]);
  const [finished, setFinished] = useState(false);

  const check = useCallback(async () => {
    setChecking(true);
    setError(null);
    setFinished(false);
    setDone([]);
    try {
      const latest = await latestRelease(browserFetch);
      const next = await makePlan(request, await fetchBundle(browserFetch, latest), latest);
      setRelease(latest);
      setPlan(next);
    } catch (e) {
      setPlan(null);
      setError(message(e));
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void check();
  }, [check]);

  const running = step !== null;
  useEffect(() => {
    if (!running) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [running]);

  async function start(p: Plan) {
    setError(null);
    setDone([]);
    let current: string | null = null;
    setStep('');
    try {
      await upgrade(request, p, id => {
        const before = current;
        if (before) setDone(d => [...d, before]);
        current = id;
        setStep(id);
      });
      if (current) setDone(d => [...d, current as string]);
      setFinished(true);
    } catch (e) {
      setError(`The upgrade stopped at ${message(e)}. What was done before stays. Check again, then press Upgrade to continue.`);
    } finally {
      setStep(null);
    }
  }

  if (checking && !plan) return <Loader title="Comparing this cluster with the latest build" />;

  const work = plan?.items.filter(i => hasWork(i) || i.error) ?? [];
  const installed = plan?.items.some(i => i.desired.kind === 'Deployment') ?? false;
  const blocked = work.some(i => i.error);
  const stale = release && __BUILD_RUN__ > 0 && __BUILD_RUN__ < release.run;
  const state = (i: Item) =>
    done.includes(i.id) ? (
      <StatusLabel status="success">Done</StatusLabel>
    ) : step === i.id ? (
      <StatusLabel status="warning">Upgrading</StatusLabel>
    ) : i.error ? (
      <StatusLabel status="error">Refused</StatusLabel>
    ) : (
      <StatusLabel status="">To do</StatusLabel>
    );

  return (
    <>
      <SectionBox title="Stack upgrade">
        <Stack spacing={1.5} alignItems="flex-start">
          {error && <Alert severity="error">{error}</Alert>}
          {release && (
            <Typography variant="body2">
              Latest build: {release.run}, published {new Date(release.at).toLocaleString()} (
              <Link href={`https://github.com/${REPO}/commits/${release.sha}`} target="_blank" rel="noopener noreferrer">
                what is in it
              </Link>
              )
            </Typography>
          )}
          {finished ? (
            <Alert
              severity="success"
              action={
                <Button color="inherit" size="small" onClick={() => window.location.reload()}>
                  Reload page
                </Button>
              }
            >
              Upgraded. Reload to use the new Headlamp.
            </Alert>
          ) : (
            plan &&
            !running &&
            (!installed ? (
              <Alert severity="info">Nothing here was set up by our installer, so there is nothing to upgrade.</Alert>
            ) : work.length === 0 ? (
              <StatusLabel status="success">Up to date</StatusLabel>
            ) : (
              <StatusLabel status="warning">Upgrade available</StatusLabel>
            ))
          )}
          {stale && work.length === 0 && !finished && (
            <Alert severity="info">
              The Headlamp you are looking at is build {__BUILD_RUN__}. If you opened it from this cluster, reload the page. If it runs
              somewhere else, such as EasyPanel, redeploy it there.
            </Alert>
          )}
          {running && (
            <Typography variant="body2">
              Keep this page open. Headlamp restarts last, and the page can stop answering for a few seconds.
            </Typography>
          )}
          <Stack direction="row" spacing={1}>
            {plan && work.length > 0 && !finished && (
              <Button variant="contained" disabled={running || checking || blocked} onClick={() => start(plan)}>
                {running ? 'Upgrading' : 'Upgrade'}
              </Button>
            )}
            <Button variant="outlined" disabled={running || checking} onClick={check}>
              Check again
            </Button>
          </Stack>
          {plan && installed && plan.left.length > 0 && (
            <Typography variant="body2" color="text.secondary">
              Not installed by us here, so left alone: {plan.left.join(', ')}
            </Typography>
          )}
        </Stack>
      </SectionBox>
      {installed && work.length > 0 && (
        <SectionBox title="Changes">
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            Saved tokens, tunnel settings, hostnames and the number of copies running stay as they are.
          </Typography>
          <SimpleTable
            data={work}
            columns={[
              { label: 'Part', getter: (i: Item) => <span style={{ overflowWrap: 'anywhere' }}>{i.id}</span>, gridTemplate: 1 },
              { label: 'Change', getter: (i: Item) => <Changes item={i} />, gridTemplate: 2 },
              { label: 'State', getter: state, gridTemplate: 'min-content' },
            ]}
          />
        </SectionBox>
      )}
    </>
  );
}

registerSidebarEntry({
  parent: null,
  name: 'stack-upgrade',
  label: 'Stack upgrade',
  url: '/stack-upgrade',
  icon: 'mdi:arrow-up-circle-outline',
});

registerRoute({
  path: '/stack-upgrade',
  sidebar: 'stack-upgrade',
  name: 'stack-upgrade',
  exact: true,
  component: () => <UpgradePage />,
});
