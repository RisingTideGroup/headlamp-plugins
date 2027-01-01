// Auto-updates page for Headlamp: Keel itself (running, paused, recent problems) and which apps
// it keeps up to date. All calls go through Headlamp's API proxy with the signed-in person's
// own token; see api.ts.

import { ApiProxy, registerRoute, registerSidebarEntry } from '@kinvolk/headlamp-plugin/lib';
import { Loader, SectionBox, SimpleTable, StatusLabel } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { useCallback, useEffect, useState } from 'react';
import {
  Access,
  App,
  Change,
  checkAccess,
  checkLogin,
  checkSettings,
  DEFAULT_SCHEDULE,
  generatePassword,
  getKeel,
  grantAccess,
  isSystem,
  Keel,
  listApps,
  listHistory,
  listProblems,
  LoginState,
  parseImage,
  policyText,
  Problem,
  problemOf,
  readLogin,
  Request,
  restart,
  restartKeel,
  scheduleText,
  setPaused,
  shortVersion,
  turnOff,
  turnOn,
  warnings,
  whyNotRunning,
  writeLogin,
} from './api';

const request: Request = (path, init) => ApiProxy.request(path, init ?? {});
const REFRESH_MS = 10_000;
const PROBLEMS_MS = 30_000;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const when = (iso: string) => (Number.isNaN(Date.parse(iso)) ? iso : new Date(iso).toLocaleString());
const id = (a: App) => `${a.namespace}/${a.name}`;

// --- the webhook login -------------------------------------------------------------------------

function LoginDialog(props: { paused: boolean; onClose: () => void; onSaved: () => void }) {
  const [state, setState] = useState<LoginState | null>(null);
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    let live = true;
    readLogin(request).then(
      s => {
        if (!live) return;
        setState(s);
        setUser(s.saved.user || 'keel');
        setPassword(s.saved.password);
      },
      e => live && setError(message(e))
    );
    return () => {
      live = false;
    };
  }, []);

  const saved = state?.saved;
  const isSet = !!saved?.user && !!saved.password;
  const changed = !!saved && (user !== saved.user || password !== saved.password);
  const problem = checkLogin({ user, password });

  function edit(set: (v: string) => void, value: string) {
    set(value);
    setDone(false);
  }

  async function save() {
    if (!state) return;
    setBusy(true);
    setError(null);
    setDone(false);
    let written = false;
    try {
      if (changed) setState({ ...state, saved: await writeLogin(request, { user, password }, state.saved.resourceVersion) });
      written = true;
      if (!props.paused) await restartKeel(request);
      setDone(true);
      props.onSaved();
    } catch (e) {
      setError(written ? `The login is saved, but Keel was not restarted and may still use the old one: ${message(e)}` : message(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onClose={busy ? undefined : props.onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Webhook login</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          <Typography variant="body2">
            GitHub, or anything else that calls Keel's webhooks, signs in with this user and password. Apps that Keel checks on a schedule
            do not need it.
          </Typography>
          {!state && !error && <Loader title="Loading the webhook login" />}
          {state && (
            <>
              {!isSet && <Alert severity="info">No login is set yet. Keel does not start without one.</Alert>}
              {!state.required && (
                <Alert severity="warning">
                  Keel does not ask for this login: AUTHENTICATED_WEBHOOKS is not true on Deployment keel/keel, so anyone who can reach its
                  webhooks can call them.
                </Alert>
              )}
              <TextField
                label="User"
                size="small"
                value={user}
                disabled={busy}
                autoComplete="off"
                onChange={e => edit(setUser, e.target.value)}
              />
              <Stack direction="row" spacing={1} alignItems="center">
                <TextField
                  label="Password"
                  size="small"
                  fullWidth
                  type={visible ? 'text' : 'password'}
                  value={password}
                  disabled={busy}
                  autoComplete="new-password"
                  onChange={e => edit(setPassword, e.target.value)}
                />
                <Button size="small" onClick={() => setVisible(!visible)}>
                  {visible ? 'Hide' : 'Show'}
                </Button>
                <Button
                  size="small"
                  disabled={busy}
                  onClick={() => {
                    edit(setPassword, generatePassword());
                    setVisible(true);
                  }}
                >
                  Generate
                </Button>
              </Stack>
              {problem && (isSet || password) && <Alert severity="info">{problem}</Alert>}
              {isSet && changed && !problem && (
                <Alert severity="warning">Calls that use the old login fail after this. Put the new one in GitHub and any other caller.</Alert>
              )}
            </>
          )}
          {done && (
            <Alert severity="success">
              {props.paused ? 'Saved. Keel uses this login when you resume it.' : 'Saved. Keel is restarting with this login.'}
            </Alert>
          )}
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={props.onClose} disabled={busy}>
          Close
        </Button>
        <Button variant="contained" onClick={save} disabled={busy || !state || !!problem}>
          {props.paused ? 'Save' : 'Save and restart Keel'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

// --- Keel -----------------------------------------------------------------------------------

function KeelCard(props: { keel: Keel; problems: Problem[] | null; onChanged: () => void }) {
  const { keel, problems } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [login, setLogin] = useState(false);
  const running = keel.state === 'Running';
  const starting = keel.state === 'Starting';

  // `keel` is a new object on every refresh, so this is asked again until it runs.
  useEffect(() => {
    if (!starting) {
      setBlocked(null);
      return;
    }
    let live = true;
    whyNotRunning(request).then(
      b => live && setBlocked(b),
      () => live && setBlocked(null)
    );
    return () => {
      live = false;
    };
  }, [starting, keel]);

  if (keel.state === 'Not installed') {
    return (
      <SectionBox title="Keel">
        <Alert severity="info">Keel is not installed in this cluster (no Deployment keel in namespace keel).</Alert>
      </SectionBox>
    );
  }

  async function toggle() {
    const pause = keel.state !== 'Paused';
    if (pause && !window.confirm('Pause Keel? No app is updated automatically until you resume it.')) return;
    setBusy(true);
    setError(null);
    try {
      await setPaused(request, pause);
      props.onChanged();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  const shown = showAll ? problems : problems?.slice(0, 3);
  return (
    <SectionBox title="Keel">
      <Stack spacing={1.5}>
        <Stack direction="row" spacing={2} alignItems="center" flexWrap="wrap" useFlexGap>
          <StatusLabel status={running ? 'success' : starting ? 'warning' : ''}>{keel.state}</StatusLabel>
          <Typography variant="body2">Version {parseImage(keel.image).tag || 'unknown'}</Typography>
          <Button variant="outlined" size="small" onClick={toggle} disabled={busy}>
            {keel.state === 'Paused' ? 'Resume' : 'Pause'}
          </Button>
          <Button variant="outlined" size="small" onClick={() => setLogin(true)}>
            Webhook login
          </Button>
        </Stack>
        {error && <Alert severity="error">{error}</Alert>}
        {blocked && <Alert severity="error">{blocked}</Alert>}
        {running && problems?.length === 0 && (
          <Typography variant="body2" color="text.secondary">
            No errors in Keel's log in the last hour.
          </Typography>
        )}
        {shown?.map(p => (
          <Alert key={p.message} severity="warning">
            {p.message}
            <Typography variant="caption" component="div">
              {p.count > 1 ? `${p.count} times in the last hour, last ` : ''}
              {when(p.at)}
            </Typography>
          </Alert>
        ))}
        {problems && problems.length > 3 && (
          <Button size="small" onClick={() => setShowAll(!showAll)}>
            {showAll ? 'Show fewer' : `Show all ${problems.length}`}
          </Button>
        )}
      </Stack>
      {login && <LoginDialog paused={keel.state === 'Paused'} onClose={() => setLogin(false)} onSaved={props.onChanged} />}
    </SectionBox>
  );
}

// --- one app's settings ----------------------------------------------------------------------

function SettingsDialog(props: { app: App; onClose: () => void; onSaved: () => void }) {
  const { app } = props;
  const [every, setEvery] = useState(scheduleText(app.on && app.polls ? app.schedule : DEFAULT_SCHEDULE).replace(/^every /, ''));
  const [containers, setContainers] = useState(
    (app.on ? app.watched : app.containers.map(c => c.name)).filter(n => !app.containers.find(c => c.name === n)?.pinned)
  );
  const [alwaysPull, setAlwaysPull] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const typed = every.trim();
  const schedule = app.schedule === typed ? typed : `@every ${typed}`;
  const settings = { schedule, containers, alwaysPull };
  const problem = checkSettings(app, settings);
  const cached = app.containers.filter(c => containers.includes(c.name) && !c.alwaysPulls);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await turnOn(request, app, settings);
      props.onSaved();
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }

  return (
    <Dialog open onClose={busy ? undefined : props.onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{app.on ? 'Auto-update settings' : 'Turn on auto-update'}: {id(app)}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          <Typography variant="body2">
            {app.on && !(app.policy === 'force' && app.matchTag)
              ? `Keel updates this app to ${policyText(app)}. That rule is kept.`
              : 'When a new image is pushed to the tag this app uses, Keel restarts the app with it.'}
          </Typography>
          <TextField
            label="Check every"
            size="small"
            value={every}
            onChange={e => setEvery(e.target.value)}
            helperText="Such as 5m or 1h"
          />
          {app.containers.length > 1 && (
            <Stack>
              <Typography variant="body2">Containers to update</Typography>
              {app.containers.map(c => (
                <FormControlLabel
                  key={c.name}
                  disabled={c.pinned}
                  control={
                    <Checkbox
                      size="small"
                      checked={containers.includes(c.name)}
                      onChange={e => setContainers(e.target.checked ? [...containers, c.name] : containers.filter(n => n !== c.name))}
                    />
                  }
                  label={`${c.name} (${c.image})${c.pinned ? ', pinned to a digest' : ''}`}
                />
              ))}
            </Stack>
          )}
          {cached.length > 0 && (
            <FormControlLabel
              control={<Checkbox size="small" checked={alwaysPull} onChange={e => setAlwaysPull(e.target.checked)} />}
              label="Always pull the image. Without this, a restart can reuse the old image. Saving restarts the app once."
            />
          )}
          <Typography variant="body2" color="text.secondary">
            Saving lets Keel update this Deployment
            {app.pullSecrets.length > 0 && ` and read its pull secret (${app.pullSecrets.join(', ')})`}. If the app is deployed from a file
            that sets keel.sh annotations, change them there too, or the next deploy puts the old ones back.
          </Typography>
          {problem && <Alert severity="info">{problem}</Alert>}
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={props.onClose} disabled={busy}>
          Cancel
        </Button>
        <Button variant="contained" onClick={save} disabled={busy || !!problem}>
          {app.on ? 'Save' : 'Turn on'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function HistoryDialog(props: { app: App; onClose: () => void }) {
  const { app } = props;
  const [history, setHistory] = useState<Change[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    listHistory(request, app).then(
      h => live && setHistory(h),
      e => live && (setHistory([]), setError(message(e)))
    );
    return () => {
      live = false;
    };
    // oxlint-disable-next-line react/exhaustive-deps -- once per opening, not per refresh of the list
  }, [app.namespace, app.name]);
  return (
    <Dialog open onClose={props.onClose} maxWidth="md" fullWidth>
      <DialogTitle>Keel updates: {id(app)}</DialogTitle>
      <DialogContent>
        {error ? (
          <Alert severity="error">{error}</Alert>
        ) : (
          <SimpleTable
            columns={[
              { label: 'When', getter: (c: Change) => when(c.at) },
              { label: 'From', getter: (c: Change) => shortVersion(c.from) },
              { label: 'To', getter: (c: Change) => shortVersion(c.to) },
            ]}
            data={history}
            emptyMessage="No Keel update is recorded for this app."
          />
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={props.onClose}>Close</Button>
      </DialogActions>
    </Dialog>
  );
}

// --- apps --------------------------------------------------------------------------------------

function AppState(props: { app: App; access: Access | undefined; problem: Problem | null; running: boolean }) {
  const { app, access, problem } = props;
  const notes = warnings(app);
  if (access?.allowed === false) {
    return (
      <StatusLabel status="error" title={`Keel may not ${access.missing.join(' or ')}.`}>
        No access
      </StatusLabel>
    );
  }
  if (problem) {
    return (
      <StatusLabel status="error" title={problem.message}>
        Failing
      </StatusLabel>
    );
  }
  if (notes.length) {
    return (
      <StatusLabel status="warning" title={notes.join(' ')}>
        Check settings
      </StatusLabel>
    );
  }
  if (!props.running) {
    return (
      <StatusLabel status="" title="Keel is not running, so nothing is updated.">
        Waiting for Keel
      </StatusLabel>
    );
  }
  return (
    <StatusLabel status="success" title={access?.allowed === null ? "Your account may not check Keel's access." : undefined}>
      On
    </StatusLabel>
  );
}

function AppsCard(props: { apps: App[]; problems: Problem[]; running: boolean; onChanged: () => void }) {
  const { apps } = props;
  const [access, setAccess] = useState<Record<string, Access>>({});
  const [checks, setChecks] = useState(0);
  const [filter, setFilter] = useState('');
  const [editing, setEditing] = useState<App | null>(null);
  const [history, setHistory] = useState<App | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState<string | null>(null);

  const managed = apps.filter(a => a.on);
  const others = apps.filter(a => !a.on && !isSystem(a) && id(a).includes(filter.trim().toLowerCase()));
  // Ask about access when the set of apps or their secrets changes, not on every refresh.
  const key = JSON.stringify(managed.map(a => [a.namespace, a.name, a.pullSecrets]));

  useEffect(() => {
    let live = true;
    void Promise.all(managed.map(async a => [id(a), await checkAccess(request, a)] as const)).then(
      all => live && setAccess(Object.fromEntries(all))
    );
    return () => {
      live = false;
    };
    // oxlint-disable-next-line react/exhaustive-deps -- `key` is `managed`, compared by content
  }, [key, checks]);

  function changed() {
    setChecks(n => n + 1);
    props.onChanged();
  }

  async function act(app: App, question: string | null, action: () => Promise<void>) {
    if (question && !window.confirm(question)) return;
    setBusy(id(app));
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(`${id(app)}: ${message(e)}`);
    } finally {
      setBusy('');
      changed();
    }
  }

  const images = (a: App) => (
    <>
      {a.containers
        .filter(c => !a.on || a.watched.includes(c.name))
        .map(c => (
          <div key={c.name} style={{ overflowWrap: 'anywhere' }}>
            {c.image.replace(/@sha256:.*/, ' (pinned)')}
          </div>
        ))}
    </>
  );

  return (
    <>
      <SectionBox title="Updated automatically">
        {error && (
          <Alert severity="error" sx={{ mb: 1 }}>
            {error}
          </Alert>
        )}
        <SimpleTable
          data={managed}
          emptyMessage="No app is updated automatically yet. Turn it on for one below."
          columns={[
            { label: 'App', getter: id, gridTemplate: 1.2 },
            { label: 'Image', getter: images, gridTemplate: 1.6 },
            { label: 'Updates to', getter: policyText },
            { label: 'Checks', getter: (a: App) => (a.polls ? scheduleText(a.schedule) : 'on webhook only') },
            { label: 'State', getter: (a: App) => <AppState app={a} access={access[id(a)]} problem={problemOf(a, props.problems)} running={props.running} /> },
            {
              label: 'Last Keel update',
              gridTemplate: 1.3,
              getter: (a: App) =>
                a.lastUpdate ? (
                  <Tooltip title={`${shortVersion(a.lastUpdate.from)} to ${shortVersion(a.lastUpdate.to)}`}>
                    <Button size="small" onClick={() => setHistory(a)}>
                      {when(a.lastUpdate.at)}
                    </Button>
                  </Tooltip>
                ) : (
                  'None yet'
                ),
            },
            {
              label: 'Actions',
              gridTemplate: 1.8,
              getter: (a: App) => (
                <Stack direction="row" flexWrap="wrap">
                  {access[id(a)]?.allowed === false && (
                    <Button size="small" disabled={!!busy} onClick={() => act(a, null, () => grantAccess(request, a))}>
                      Give access
                    </Button>
                  )}
                  <Button size="small" disabled={!!busy} onClick={() => setEditing(a)}>
                    Edit
                  </Button>
                  <Button
                    size="small"
                    disabled={!!busy}
                    onClick={() => act(a, `Restart ${id(a)} now? ${
                          a.containers.every(c => c.alwaysPulls)
                            ? 'It pulls its current tag again.'
                            : 'Containers whose pull policy is not Always can reuse the old image.'
                        }`, () => restart(request, a))}
                  >
                    Restart
                  </Button>
                  <Button
                    size="small"
                    color="error"
                    disabled={!!busy}
                    onClick={() => act(a, `Turn off auto-update for ${id(a)}? The app keeps running as it is.`, () => turnOff(request, a))}
                  >
                    Turn off
                  </Button>
                </Stack>
              ),
            },
          ]}
        />
      </SectionBox>
      <SectionBox title="Other apps">
        <TextField label="Filter" size="small" value={filter} onChange={e => setFilter(e.target.value)} sx={{ mb: 1 }} />
        <SimpleTable
          data={others}
          emptyMessage="No other apps."
          columns={[
            { label: 'App', getter: id },
            { label: 'Image', getter: images },
            {
              label: 'Actions',
              getter: (a: App) =>
                a.containers.every(c => c.pinned) ? (
                  'Pinned to a digest'
                ) : (
                  <Button size="small" disabled={!!busy} onClick={() => setEditing(a)}>
                    Turn on
                  </Button>
                ),
            },
          ]}
        />
      </SectionBox>
      {editing && (
        <SettingsDialog
          app={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            changed();
          }}
        />
      )}
      {history && <HistoryDialog app={history} onClose={() => setHistory(null)} />}
    </>
  );
}

// --- the page -----------------------------------------------------------------------------------

function KeelPage() {
  const [keel, setKeel] = useState<Keel | null>(null);
  const [apps, setApps] = useState<App[] | null>(null);
  const [keelError, setKeelError] = useState<string | null>(null);
  const [appsError, setAppsError] = useState<string | null>(null);
  const [problems, setProblems] = useState<Problem[] | null>(null);
  const running = keel?.state === 'Running';

  const refresh = useCallback(() => {
    getKeel(request).then(
      k => (setKeel(k), setKeelError(null)),
      e => setKeelError(`Keel could not be read: ${message(e)}`)
    );
    listApps(request).then(
      a => (setApps(a), setAppsError(null)),
      e => setAppsError(`Apps could not be listed: ${message(e)}`)
    );
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(t);
  }, [refresh]);

  useEffect(() => {
    if (!running) {
      setProblems(null);
      return;
    }
    let live = true;
    const load = () =>
      void listProblems(request).then(
        p => live && setProblems(p),
        () => live && setProblems(null)
      );
    load();
    const t = setInterval(load, PROBLEMS_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [running]);

  if (!keel && !apps && !keelError && !appsError) return <Loader title="Loading Keel" />;
  return (
    <>
      {[keelError, appsError].filter(Boolean).map(e => (
        <SectionBox key={e}>
          <Alert severity="error">{e}</Alert>
        </SectionBox>
      ))}
      {keel && <KeelCard keel={keel} problems={problems} onChanged={refresh} />}
      {apps && <AppsCard apps={apps} problems={problems ?? []} running={running} onChanged={refresh} />}
    </>
  );
}

registerSidebarEntry({
  parent: null,
  name: 'keel',
  label: 'Auto-updates (Keel)',
  url: '/keel',
  icon: 'mdi:refresh',
});

registerRoute({
  path: '/keel',
  sidebar: 'keel',
  name: 'keel',
  exact: true,
  component: () => <KeelPage />,
});
