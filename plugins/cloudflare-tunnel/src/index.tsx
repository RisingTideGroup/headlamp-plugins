// Cloudflare Tunnel page for Headlamp, laid out like EasyPanel's: the tunnel (start / stop),
// its Config (API token → account → tunnel), and its rules (hostname → cluster Service:port).
// All calls go through Headlamp's API proxy with the signed-in person's own token; see api.ts.

import { ApiProxy, registerRoute, registerSidebarEntry } from '@kinvolk/headlamp-plugin/lib';
import { Loader, SectionBox, StatusLabel } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import IconButton from '@mui/material/IconButton';
import Link from '@mui/material/Link';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { useCallback, useEffect, useState } from 'react';
import {
  CfTunnel,
  Choice,
  Cluster,
  Difference,
  fix,
  getTunnelRoutes,
  importRule,
  limitsEgress,
  IngressRule,
  listOtherTunnels,
  OtherTunnel,
  readCluster,
  restartConnector,
  scaleOtherTunnel,
  takeOver,
  toRule,
  TunnelRoutes,
  checkRule,
  createRule,
  DEFAULT_REPLICAS,
  deleteRule,
  DeploymentState,
  getConnector,
  getStatus,
  hostnameOf,
  Isolation,
  listAccounts,
  listIsolation,
  listRoutes,
  listServices,
  listTunnels,
  listZones,
  ManagerStatus,
  Named,
  NAMESPACE,
  NamespaceIsolation,
  parseServiceUrl,
  reconcileNow,
  Request,
  RuleInput,
  saveSettings,
  saveToken,
  scaleConnector,
  ServiceRef,
  serviceUrl,
  setIsolation,
  setStackIsolation,
  splitHostname,
  StackIsolation,
  throughTunnel,
  TunnelRoute,
  tunnelState,
  updateRule,
} from './api';

const request: Request = (path, init) => ApiProxy.request(path, init ?? {});
const REFRESH_MS = 5000;
const NEW_TUNNEL = '__new__';
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function stateLabel(state: string, title?: string) {
  const status =
    state === 'Ready' || state === 'Running' || state === 'Isolated'
      ? 'success'
      : state === 'Pending' || state === 'Starting' || state === 'Degraded' || state === 'Partly open' || / Cloudflare$| elsewhere$/.test(state)
      ? 'warning'
      : state === 'Stopped'
      ? ''
      : 'error';
  return (
    <StatusLabel status={status} title={title}>
      {state}
    </StatusLabel>
  );
}

// --- Tunnel: start / stop -------------------------------------------------------------------

function TunnelCard(props: {
  status: ManagerStatus | null;
  connector: DeploymentState | null;
  others: OtherTunnel[];
  onChanged: () => void;
}) {
  const { status, connector } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = !!connector && connector.replicas > 0;

  async function toggle() {
    if (!connector) return;
    if (running && !window.confirm('Stop the tunnel? Every hostname on it goes offline until it is started again.')) return;
    setBusy(true);
    setError(null);
    try {
      await scaleConnector(request, connector.name, running ? 0 : DEFAULT_REPLICAS);
      props.onChanged();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  async function act(question: string, what: () => Promise<void>) {
    if (question && !window.confirm(question)) return;
    setBusy(true);
    setError(null);
    try {
      await what();
      props.onChanged();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  const pass = status?.lastPass;
  const waiting = pass?.waiting ?? [];
  // Cloudflare sees a cloudflared on this tunnel, and ours is at 0: somebody else's serves it.
  const elseServes = connector?.replicas === 0 && ['healthy', 'degraded'].includes(pass?.tunnel?.status ?? '');
  return (
    <SectionBox title="Cloudflare Tunnel">
      <Stack spacing={1.5}>
        <Stack direction="row" spacing={2} alignItems="center" flexWrap="wrap" useFlexGap>
          {elseServes ? stateLabel('Running') : connector ? stateLabel(tunnelState(connector)) : stateLabel('Unknown')}
          <Typography variant="body2">
            {pass?.tunnel ? (
              <>
                Tunnel <strong>{pass.tunnel.name}</strong> <code>{pass.tunnel.id}</code>
              </>
            ) : (
              'No tunnel yet: complete the Config below.'
            )}
          </Typography>
          {connector && (
            <Typography variant="body2" color="text.secondary">
              {elseServes ? 'served by another cloudflared; ours is stopped' : `connectors ${connector.ready}/${connector.replicas} ready`}
            </Typography>
          )}
        </Stack>
        {status && !status.configured && (
          <Alert severity="info">Not configured yet: {status.missing.join(', ')}.</Alert>
        )}
        {status?.configured && pass && !pass.ok && <Alert severity="error">{pass.error}</Alert>}
        <Button variant="outlined" fullWidth onClick={toggle} disabled={busy || !connector}>
          {running ? 'Stop Tunnel' : 'Start Tunnel'}
        </Button>
        {waiting.length > 0 && connector && (
          <Alert
            severity="warning"
            action={
              <Button size="small" disabled={busy} onClick={() => act('', () => restartConnector(request, connector.name))}>
                Restart tunnel
              </Button>
            }
          >
            {waiting.join(', ')} moves to this tunnel once our cloudflared has restarted on it.
          </Alert>
        )}
        {props.others.map(o => (
          <Stack key={`${o.namespace}/${o.name}`} direction="row" spacing={1} alignItems="center">
            <Typography variant="body2" sx={{ flexGrow: 1 }}>
              Another tunnel in this cluster: <strong>{o.namespace}/{o.name}</strong> ({o.replicas ? 'running' : 'stopped'})
              {o.replicas > 0 && !connector?.ready && '. It cannot be stopped while ours is not connected: it may be serving this tunnel.'}
            </Typography>
            <Button
              size="small"
              // Which tunnel it runs cannot be seen from here; it may be the only one that serves this one.
              disabled={busy || (o.replicas > 0 && !connector?.ready)}
              onClick={() =>
                act(
                  o.replicas
                    ? `Stop ${o.namespace}/${o.name}? Hostnames that only it serves go offline. If you took its tunnel over, ours serves them now.`
                    : `Start ${o.namespace}/${o.name} again?`,
                  () => scaleOtherTunnel(request, o, o.replicas ? 0 : 1)
                )
              }
            >
              {o.replicas ? 'Stop it' : 'Start it'}
            </Button>
          </Stack>
        ))}
        {error && <Alert severity="error">{error}</Alert>}
      </Stack>
    </SectionBox>
  );
}

// --- Config: token → account → tunnel ---------------------------------------------------------

function ConfigCard(props: { status: ManagerStatus; connector: DeploymentState | null; onSaved: () => void; onTakeOver: (accountId: string, tunnelId: string) => void }) {
  const saved = props.status.settings;
  const [token, setToken] = useState('');
  const [accounts, setAccounts] = useState<Named[] | null>(null);
  const [accountId, setAccountId] = useState(saved.accountId);
  const [tunnels, setTunnels] = useState<CfTunnel[] | null>(null);
  const [tunnelChoice, setTunnelChoice] = useState(saved.tunnelId || (saved.tunnelName ? NEW_TUNNEL : ''));
  const [newName, setNewName] = useState(saved.tunnelName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const tokenSet = props.status.tokenSet;

  const loadAccounts = useCallback(async () => {
    setError(null);
    try {
      const list = await listAccounts(request);
      setAccounts(list);
      setAccountId(current => current || (list.length === 1 ? list[0].id : ''));
    } catch (e) {
      setAccounts([]);
      setError(`Accounts could not be listed (${message(e)}). You can still type the Account ID.`);
    }
  }, []);

  useEffect(() => {
    if (tokenSet) void loadAccounts();
  }, [tokenSet, loadAccounts]);

  useEffect(() => {
    if (!tokenSet || !/^[0-9a-f]{32}$/.test(accountId)) {
      setTunnels(null);
      return;
    }
    let live = true;
    listTunnels(request, accountId)
      .then(list => live && setTunnels(list))
      .catch(e => live && (setTunnels([]), setError(`Tunnels could not be listed: ${message(e)}`)));
    return () => {
      live = false;
    };
  }, [tokenSet, accountId]);

  async function connectToken() {
    setBusy(true);
    setError(null);
    try {
      await saveToken(request, token);
      setToken('');
      setNotice('Token saved.');
      props.onSaved();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  const picked = tunnels?.find(t => t.id === tunnelChoice) ?? null;
  const foreign = picked && !picked.owned && picked.hostnames.length > 0 ? picked : null;
  const nameOk = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(newName.trim());
  const canSave =
    tokenSet &&
    /^[0-9a-f]{32}$/.test(accountId) &&
    (tunnelChoice === NEW_TUNNEL ? nameOk : !!picked) &&
    !foreign &&
    !busy;

  async function save() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (token.trim()) await saveToken(request, token);
      await saveSettings(request, {
        accountId,
        tunnelId: tunnelChoice === NEW_TUNNEL ? '' : tunnelChoice,
        tunnelName: tunnelChoice === NEW_TUNNEL ? newName : '',
        adopt: false,
      });
      setToken('');
      const before = props.status.lastPass?.tunnel?.id;
      const s = await reconcileNow(request);
      // cloudflared reads its token only when it starts.
      const moved = s.lastPass?.ok && before && s.lastPass.tunnel?.id !== before;
      if (moved && props.connector?.ours && props.connector.replicas > 0) await restartConnector(request, props.connector.name);
      setNotice(
        s.lastPass?.ok ? `Saved. Tunnel ${s.lastPass.tunnel?.name ?? ''} is in step.` : `Saved. The manager reports: ${s.lastPass?.error ?? 'pending'}`
      );
      props.onSaved();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SectionBox title="Config">
      <Stack spacing={2}>
        <Stack direction="row" spacing={2} justifyContent="flex-end">
          <Link href="https://developers.cloudflare.com/fundamentals/api/get-started/create-token/" target="_blank" rel="noopener noreferrer">
            How to get an API token?
          </Link>
          <Link href="https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/" target="_blank" rel="noopener noreferrer">
            What is a tunnel?
          </Link>
        </Stack>
        <Stack direction="row" spacing={1} alignItems="flex-start">
          <TextField
            label="API Token"
            type="password"
            autoComplete="off"
            fullWidth
            size="small"
            value={token}
            onChange={e => setToken(e.target.value)}
            placeholder={tokenSet ? 'Saved (hidden). Enter a new token to replace it.' : ''}
            helperText="Permissions: Account → Cloudflare Tunnel: Edit; Zone → Zone: Read, DNS: Edit. Stored in Secret cloudflare-api; never shown again."
          />
          <Button variant="outlined" onClick={connectToken} disabled={busy || !token.trim()} sx={{ whiteSpace: 'nowrap', mt: 0.5 }}>
            {tokenSet ? 'Replace token' : 'Connect'}
          </Button>
        </Stack>

        <Stack direction={{ xs: 'column', md: 'row' }} spacing={2}>
          <TextField
            select
            label="Accounts"
            size="small"
            fullWidth
            disabled={!tokenSet || !accounts?.length}
            value={accounts?.some(a => a.id === accountId) ? accountId : ''}
            onChange={e => {
              setAccountId(e.target.value);
              setTunnelChoice('');
            }}
          >
            {(accounts ?? []).map(a => (
              <MenuItem key={a.id} value={a.id}>
                {a.name}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            label="Account ID"
            size="small"
            fullWidth
            disabled={!tokenSet}
            value={accountId}
            onChange={e => setAccountId(e.target.value.trim().toLowerCase())}
          />
        </Stack>

        <Stack direction={{ xs: 'column', md: 'row' }} spacing={2}>
          <TextField
            select
            label="Tunnels"
            size="small"
            fullWidth
            disabled={!tunnels}
            value={tunnelChoice === NEW_TUNNEL || tunnels?.some(t => t.id === tunnelChoice) ? tunnelChoice : ''}
            onChange={e => {
              setTunnelChoice(e.target.value);
            }}
          >
            <MenuItem value={NEW_TUNNEL}>+ Create a new tunnel</MenuItem>
            {(tunnels ?? []).map(t => (
              <MenuItem key={t.id} value={t.id}>
                {t.name}
                {t.owned ? ' (this cluster)' : t.hostnames.length ? ` (${t.hostnames.length} routes elsewhere)` : ''}
                {t.status ? ` · ${t.status}` : ''}
              </MenuItem>
            ))}
          </TextField>
          {tunnelChoice === NEW_TUNNEL ? (
            <TextField
              label="New tunnel name"
              size="small"
              fullWidth
              value={newName}
              error={!!newName && !nameOk}
              helperText="Unique in the account, e.g. prod-nyc1"
              onChange={e => setNewName(e.target.value)}
            />
          ) : (
            <TextField label="Tunnel ID" size="small" fullWidth disabled value={picked?.id ?? ''} />
          )}
        </Stack>

        {props.connector && !props.connector.ours && (
          <Typography variant="body2" color="text.secondary">
            {NAMESPACE}/{props.connector.name} is your own cloudflared and keeps its own token, so it runs the same tunnel
            whatever is picked here. Pick the tunnel it runs.
          </Typography>
        )}
        {foreign && (
          <Alert
            severity="info"
            action={
              <Button size="small" onClick={() => props.onTakeOver(accountId, foreign.id)}>
                Compare
              </Button>
            }
          >
            <strong>{foreign.name}</strong> already routes {foreign.hostnames.length} hostname(s). You can take it over with
            its routes: compare it with this cluster first. Nothing changes until you confirm.
          </Alert>
        )}

        {error && (
          <Alert severity="error" onClose={() => setError(null)}>
            {error}
          </Alert>
        )}
        {notice && (
          <Alert severity="success" onClose={() => setNotice(null)}>
            {notice}
          </Alert>
        )}
        <Box>
          <Button variant="contained" color="success" onClick={save} disabled={!canSave}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
        </Box>
      </Stack>
    </SectionBox>
  );
}

// --- Rules -----------------------------------------------------------------------------------

function RuleDialog(props: {
  open: boolean;
  editing: TunnelRoute | null;
  zones: string[];
  services: ServiceRef[] | null;
  taken: string[];
  onClose: (changed: boolean) => void;
}) {
  const { editing, zones, services } = props;
  // Filled once, when the dialog opens (it is mounted only while open). The page refreshes its
  // data every few seconds; that must never touch what is being typed here.
  const [form, setForm] = useState(() => {
    const split = editing ? splitHostname(editing.hostname, zones) : { subdomain: '', zone: zones[0] ?? '' };
    const svc = editing ? parseServiceUrl(editing.service) : null;
    return {
      subdomain: split.subdomain,
      zone: split.zone,
      service: svc ? `${svc.namespace}/${svc.name}` : '',
      port: svc ? String(svc.port) : '',
      https: svc?.https ?? false,
      path: editing?.path ?? '',
    };
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const svc = services?.find(s => `${s.namespace}/${s.name}` === form.service) ?? null;
  const rule: RuleInput | null =
    form.zone && svc && form.port
      ? {
          hostname: hostnameOf(form.subdomain, form.zone),
          service: serviceUrl(svc.namespace, svc.name, Number(form.port), form.https),
          path: form.path,
        }
      : null;
  const problem = rule ? checkRule(rule, zones) : null;

  async function submit() {
    if (!rule) return;
    setBusy(true);
    setError(null);
    try {
      if (editing) await updateRule(request, editing.name, rule, zones);
      else await createRule(request, rule, zones, props.taken);
      await reconcileNow(request).catch(() => undefined);
      props.onClose(true);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={props.open} onClose={() => props.onClose(false)} maxWidth="sm" fullWidth>
      <DialogTitle>{editing ? 'Edit Tunnel Rule' : 'Create Tunnel Rule'}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          <TextField
            label="Subdomain"
            size="small"
            value={form.subdomain}
            helperText="Empty for the domain itself; * for every subdomain."
            onChange={e => setForm({ ...form, subdomain: e.target.value })}
          />
          <TextField select label="Domain" size="small" value={form.zone} onChange={e => setForm({ ...form, zone: e.target.value })}>
            {zones.map(z => (
              <MenuItem key={z} value={z}>
                {z}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            select
            label="Service"
            size="small"
            value={svc ? form.service : ''}
            disabled={!services}
            helperText={services ? 'The cluster Service traffic goes to, in any namespace.' : 'Loading Services…'}
            onChange={e => {
              const next = services?.find(s => `${s.namespace}/${s.name}` === e.target.value);
              setForm({ ...form, service: e.target.value, port: next?.ports.length === 1 ? String(next.ports[0].port) : '' });
            }}
          >
            {(services ?? []).map(s => (
              <MenuItem key={`${s.namespace}/${s.name}`} value={`${s.namespace}/${s.name}`}>
                {s.namespace} / {s.name}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            select
            label="Internal Port"
            size="small"
            value={svc?.ports.some(p => String(p.port) === form.port) ? form.port : ''}
            disabled={!svc}
            onChange={e => setForm({ ...form, port: e.target.value })}
          >
            {(svc?.ports ?? []).map(p => (
              <MenuItem key={p.port} value={String(p.port)}>
                {p.port}
                {p.name ? ` (${p.name})` : ''}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            label="Path (optional)"
            size="small"
            value={form.path}
            helperText="A regular expression, e.g. ^/api"
            onChange={e => setForm({ ...form, path: e.target.value })}
          />
          <FormControlLabel
            control={<Checkbox checked={form.https} onChange={e => setForm({ ...form, https: e.target.checked })} />}
            label="The Service speaks HTTPS"
          />
          {rule && (
            <Typography variant="body2" color="text.secondary">
              https://{rule.hostname}
              {form.path ? ` (${form.path})` : ''} → {rule.service}
            </Typography>
          )}
          {(error || problem) && <Alert severity="error">{error || problem}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={() => props.onClose(false)}>Cancel</Button>
        <Button variant="contained" color="success" disabled={!rule || !!problem || busy} onClick={submit}>
          {editing ? 'Save' : 'Create'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function RulesCard(props: { routes: TunnelRoute[] | null; status: ManagerStatus; onChanged: () => void }) {
  const [dialog, setDialog] = useState<{ open: boolean; editing: TunnelRoute | null }>({ open: false, editing: null });
  const [services, setServices] = useState<ServiceRef[] | null>(null);
  const [zones, setZones] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  // Compare by value: every refresh brings a new array with the same zones.
  const passZones = (props.status.lastPass?.zones ?? []).join(',');
  const accountId = props.status.settings.accountId;
  const setZonesIfChanged = useCallback((next: string[]) => {
    setZones(prev => (prev.join(',') === next.join(',') ? prev : next));
  }, []);

  useEffect(() => {
    if (passZones) {
      setZonesIfChanged(passZones.split(','));
      return;
    }
    if (!props.status.tokenSet || !/^[0-9a-f]{32}$/.test(accountId)) return;
    let live = true;
    listZones(request, accountId)
      .then(z => live && setZonesIfChanged(z.map(x => x.name)))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [passZones, props.status.tokenSet, accountId, setZonesIfChanged]);

  function open(editing: TunnelRoute | null) {
    setDialog({ open: true, editing });
    if (!services) listServices(request).then(setServices, e => setError(`Services could not be listed: ${message(e)}`));
  }

  async function remove(r: TunnelRoute) {
    if (!window.confirm(`Remove https://${r.hostname}? Its DNS record is deleted if the manager created it.`)) return;
    setError(null);
    try {
      await deleteRule(request, r.name);
      await reconcileNow(request).catch(() => undefined);
      props.onChanged();
    } catch (e) {
      setError(message(e));
    }
  }

  const routes = props.routes ?? [];
  return (
    <SectionBox title="Cloudflare Tunnel Rules">
      <Stack spacing={1}>
        {props.routes === null && <Loader title="Loading rules" />}
        {routes.map(r => {
          const url = `https://${r.hostname.replace(/^\*\./, 'x.')}`;
          const svc = parseServiceUrl(r.service);
          return (
            <Stack key={r.name} direction={{ xs: 'column', md: 'row' }} spacing={1} alignItems={{ md: 'center' }}>
              <Tooltip title="Open">
                <span>
                  <IconButton
                    size="small"
                    aria-label={`Open ${r.hostname}`}
                    disabled={r.hostname.startsWith('*.')}
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    ↗
                  </IconButton>
                </span>
              </Tooltip>
              <TextField
                size="small"
                fullWidth
                value={`https://${r.hostname}${r.path ? ` ${r.path}` : ''}`}
                InputProps={{
                  readOnly: true,
                  endAdornment: (
                    <Tooltip title="Copy">
                      <IconButton
                        size="small"
                        aria-label={`Copy ${r.hostname}`}
                        onClick={() => void navigator.clipboard?.writeText(`https://${r.hostname}`)}
                      >
                        ⧉
                      </IconButton>
                    </Tooltip>
                  ),
                }}
              />
              <Typography sx={{ px: 1 }}>→</Typography>
              <TextField
                size="small"
                sx={{ minWidth: 260 }}
                value={svc ? `${svc.namespace}/${svc.name}:${svc.port}` : r.service}
                InputProps={{ readOnly: true }}
              />
              {stateLabel(r.state, r.message)}
              {r.originRequest && (
                <Tooltip title={JSON.stringify(r.originRequest)}>
                  <Typography variant="body2" color="text.secondary">
                    + settings
                  </Typography>
                </Tooltip>
              )}
              {/* The form knows http and https only, and would turn any other rule into one. */}
              <Button onClick={() => open(r)} disabled={!r.service.startsWith('http')}>
                Edit
              </Button>
              <Button color="error" onClick={() => remove(r)}>
                Remove
              </Button>
            </Stack>
          );
        })}
        {props.routes !== null && routes.length === 0 && (
          <Typography color="text.secondary">No rules yet.</Typography>
        )}
        {error && (
          <Alert severity="error" onClose={() => setError(null)}>
            {error}
          </Alert>
        )}
        <Button variant="outlined" fullWidth onClick={() => open(null)} disabled={zones.length === 0}>
          Add Tunnel Rule
        </Button>
        {zones.length === 0 && (
          <Typography variant="body2" color="text.secondary">
            Domains appear once the API token and account are saved.
          </Typography>
        )}
      </Stack>
      {dialog.open && (
      <RuleDialog
        open={dialog.open}
        editing={dialog.editing}
        zones={zones}
        services={services}
        taken={routes.map(r => r.name)}
        onClose={changed => {
          setDialog({ open: false, editing: null });
          if (changed) props.onChanged();
        }}
      />
      )}
    </SectionBox>
  );
}

// --- Cloudflare compared with this cluster ------------------------------------------------------

const ruleText = (r: IngressRule) =>
  `${r.hostname ?? 'Everything else'}${r.path ? ` ${r.path}` : ''} → ${r.service}${r.originRequest && Object.keys(r.originRequest).length ? ` (${Object.keys(r.originRequest).join(', ')})` : ''}`;

function DifferencesCard(props: { status: ManagerStatus; routes: TunnelRoute[] | null; connector: DeploymentState | null; others: OtherTunnel[]; onChanged: () => void }) {
  const pass = props.status.lastPass;
  const differences = pass?.differences ?? [];
  const elsewhere = pass?.elsewhere ?? [];
  const some = differences.length > 0;
  const [cluster, setCluster] = useState<Cluster | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (some) readCluster(request).then(setCluster, e => setError(`Services could not be listed: ${message(e)}`));
  }, [some]);
  if (!some && elsewhere.length === 0) return null;

  // A short Service name is relative to the cloudflared that used it.
  const oldNamespace = props.connector && !props.connector.ours ? NAMESPACE : props.others.length === 1 ? props.others[0].namespace : '';
  const zones = pass?.zones ?? [];
  const taken = (props.routes ?? []).map(r => r.name);

  async function act(question: string, what: () => Promise<unknown>) {
    if (question && !window.confirm(question)) return;
    setBusy(true);
    setError(null);
    try {
      await what();
    } catch (e) {
      setError(message(e));
    }
    props.onChanged();
    setBusy(false);
  }
  const button = (label: string, question: string, what: () => Promise<unknown>) => (
    <Button key={label} size="small" disabled={busy} onClick={() => void act(question, what)}>
      {label}
    </Button>
  );

  function fixes(d: Difference) {
    const name = d.cloudflare?.hostname ?? d.cluster?.hostname ?? 'everything else';
    const as = d.cloudflare && cluster ? toRule(d.cloudflare, cluster, oldNamespace, zones) : null;
    const importing = (existing: string | null) => async () => {
      await importRule(request, as!.rule!, zones, taken, existing);
      await reconcileNow(request);
    };
    const useCluster = () => fix(request, { useCluster: d.key });
    return {
      problem: as?.problem,
      buttons:
        d.kind === 'missing'
          ? [
              button('Put it back', '', useCluster),
              button('Delete the rule', `Delete the rule for ${name} here too? Its DNS record is deleted if the manager created it.`, async () => {
                await deleteRule(request, d.route!);
                await reconcileNow(request);
              }),
            ]
          : [
              as?.rule && button(d.kind === 'unknown' ? 'Add it here' : "Use Cloudflare's", '', importing(d.route)),
              d.kind === 'unknown'
                ? button('Remove from Cloudflare', `Remove ${name} from the tunnel? It stops working.`, useCluster)
                : button("Use this cluster's", `Overwrite Cloudflare's rule for ${name} with ${d.cluster!.service}?`, useCluster),
            ],
    };
  }

  return (
    <SectionBox title="Differences from Cloudflare">
      <Stack spacing={1}>
        <Typography variant="body2" color="text.secondary">
          Left as they are until you choose.
        </Typography>
        {differences.map(d => {
          const f = fixes(d);
          return (
            <Stack key={d.key} direction="row" spacing={1} alignItems="center">
              {stateLabel({ unknown: 'Only in Cloudflare', changed: 'Changed in Cloudflare', missing: 'Removed in Cloudflare' }[d.kind])}
              <Box sx={{ flexGrow: 1 }}>
                <Typography variant="body2">{ruleText(d.cloudflare ?? d.cluster!)}</Typography>
                {d.kind === 'changed' && (
                  <Typography variant="body2" color="text.secondary">
                    Here: {ruleText(d.cluster!)}
                  </Typography>
                )}
                {f.problem && d.cloudflare?.hostname && (
                  <Typography variant="body2" color="text.secondary">
                    Cannot be added here: {f.problem}
                  </Typography>
                )}
              </Box>
              {f.buttons}
            </Stack>
          );
        })}
        {elsewhere.map(x => (
          <Stack key={x.hostname} direction="row" spacing={1} alignItems="center">
            {stateLabel('DNS elsewhere')}
            <Typography variant="body2" sx={{ flexGrow: 1 }}>
              {x.hostname} points at {x.content}
            </Typography>
            {button('Point it here', `Point ${x.hostname} at this tunnel? It stops going to ${x.content}.`, () => fix(request, { pointHere: x.hostname }))}
          </Stack>
        ))}
        {error && (
          <Alert severity="error" onClose={() => setError(null)}>
            {error}
          </Alert>
        )}
      </Stack>
    </SectionBox>
  );
}

/** An existing tunnel, rule by rule, before this cluster joins it. */
function TakeOverDialog(props: {
  accountId: string;
  tunnelId: string;
  connector: DeploymentState | null;
  routes: TunnelRoute[];
  others: OtherTunnel[];
  onClose: () => void;
}) {
  const { accountId, tunnelId, others } = props;
  const [tunnel, setTunnel] = useState<TunnelRoutes | null>(null);
  const [cluster, setCluster] = useState<Cluster | null>(null);
  const [zones, setZones] = useState<string[]>([]);
  const [blocked, setBlocked] = useState<string | null>(null);
  // Somebody's own cloudflared in our namespace serves this tunnel already: nothing joins, nothing to stop.
  const own = props.connector && !props.connector.ours ? { namespace: NAMESPACE, name: props.connector.name } : null;
  const candidates = own ? [own] : others;
  const [old, setOld] = useState(candidates.length === 1 ? `${candidates[0].namespace}/${candidates[0].name}` : '');
  const [choices, setChoices] = useState<Record<number, Choice>>({});
  const [step, setStep] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    Promise.all([getTunnelRoutes(request, accountId, tunnelId), readCluster(request), listZones(request, accountId), listIsolation(request)]).then(
      ([t, c, z, iso]) => {
        setTunnel(t);
        setCluster(c);
        setZones(z.map(x => x.name));
        // Both tunnels serve it side by side for a while, so the old one has to reach Headlamp too.
        setBlocked(
          iso.stack.find(s => s.id === 'headlamp')?.on
            ? 'Headlamp is isolated, so the old tunnel cannot reach it while both run. Switch its isolation off first, and on again when the old tunnel is stopped.'
            : iso.stack.find(s => s.id === 'tunnel')?.old.length
            ? "Our tunnel still has an older install's network policies, which keep it from most apps. Update them under Network Isolation first."
            : null
        );
      },
      e => setError(message(e))
    );
  }, [accountId, tunnelId]);
  useEffect(load, [load]);

  const oldNamespace = old.split('/')[0];
  const rows = (tunnel?.rules ?? [])
    .map((rule, i) => ({ rule, i }))
    .filter(({ rule }) => rule.hostname || rule.path || rule.service !== 'http_status:404')
    .map(({ rule, i }) => {
      const as = cluster ? toRule(rule, cluster, oldNamespace, zones) : null;
      const here = props.routes.find(r => r.hostname === rule.hostname?.toLowerCase() && (r.path ?? '') === (rule.path ?? ''));
      return { rule, i, here, as: as?.rule, problem: as?.problem, choice: choices[i] ?? (as?.rule ? ('import' as Choice) : undefined) };
    });
  const undecided = rows.filter(r => !r.choice && !r.here).length;
  const ready = !!tunnel && !tunnel.local && !!cluster && !!props.connector && props.connector.replicas > 0 && !blocked && undecided === 0;

  async function go() {
    setError(null);
    try {
      await takeOver(
        request,
        { accountId, tunnel: tunnel!, zones, rows: rows.map(r => ({ rule: r.rule, as: r.as, choice: r.here ? 'leave' : r.choice! })) },
        own ? null : props.connector!.name,
        setStep
      );
      setDone(true);
    } catch (e) {
      setError(message(e));
    }
    setStep(null);
  }

  return (
    <Dialog open onClose={() => !step && props.onClose()} maxWidth="lg" fullWidth>
      <DialogTitle>Take over {tunnel?.name ?? 'a tunnel'} with its routes</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          {!tunnel && !error && <Loader title="Reading the tunnel" />}
          {tunnel?.local && (
            <Alert severity="warning">
              This tunnel keeps its routes in a file beside its own cloudflared, so they cannot be read from Cloudflare. Nothing
              was changed.
            </Alert>
          )}
          {blocked && <Alert severity="warning">{blocked}</Alert>}
          {props.connector?.replicas === 0 && <Alert severity="warning">Start our tunnel first.</Alert>}
          {tunnel && !tunnel.local && !done && (
            <>
              <Typography variant="body2">
                {own
                  ? `${NAMESPACE}/${own.name} goes on serving this tunnel, and its DNS records stay as they are. Only take over the tunnel it runs: it cannot be moved to another.`
                  : 'Our cloudflared joins this tunnel next to the old one, and its DNS records stay as they are. Hostnames already on our tunnel move over with it; they can be unreachable for about a minute, Headlamp included.'}
              </Typography>
              <TextField
                select
                size="small"
                label="The old tunnel runs as"
                value={old}
                helperText="Short Service names belong to its namespace."
                onChange={e => setOld(e.target.value)}
              >
                <MenuItem value="">Not in this cluster, or not sure</MenuItem>
                {candidates.map(o => (
                  <MenuItem key={`${o.namespace}/${o.name}`} value={`${o.namespace}/${o.name}`}>
                    {o.namespace}/{o.name}
                  </MenuItem>
                ))}
              </TextField>
              {cluster && !own && oldNamespace && props.routes.length > 0 && limitsEgress(oldNamespace, cluster.netpols) && (
                <Alert severity="warning">
                  A network policy in {oldNamespace} limits what the old cloudflared can reach. Once both serve this tunnel, it
                  also gets requests for {props.routes.map(r => r.hostname).join(', ')}. If it cannot reach those apps, they fail
                  for some visitors until it is stopped or the policy lets it through.
                </Alert>
              )}
              {rows.map(r => (
                <Stack key={r.i} direction="row" spacing={2} alignItems="center">
                  <Box sx={{ flexGrow: 1 }}>
                    <Typography variant="body2">{ruleText(r.rule)}</Typography>
                    <Typography variant="body2" color={r.problem && !r.here ? 'error' : 'text.secondary'}>
                      {r.here ? `This cluster's own rule is used instead: ${r.here.service}` : r.problem ?? `becomes ${r.as?.service}`}
                    </Typography>
                  </Box>
                  {!r.here && (
                    <TextField
                      select
                      size="small"
                      sx={{ minWidth: 210 }}
                      label={r.rule.hostname ?? 'Everything else'}
                      value={r.choice ?? ''}
                      disabled={!!step}
                      onChange={e => setChoices({ ...choices, [r.i]: e.target.value as Choice })}
                    >
                      {r.as && <MenuItem value="import">Add it here</MenuItem>}
                      <MenuItem value="leave">Leave it as it is</MenuItem>
                      <MenuItem value="remove">Remove it</MenuItem>
                    </TextField>
                  )}
                </Stack>
              ))}
              {rows.some(r => !r.as && !r.here) && (
                <Typography variant="body2" color="text.secondary">
                  A rule in red may stop working for some visitors as soon as our tunnel joins, and for all of them when the old
                  one is stopped.
                </Typography>
              )}
            </>
          )}
          {step && <Alert severity="info">{step}…</Alert>}
          {done && (
            <Alert severity="success">
              {own
                ? `${tunnel?.name} is managed here now, with its routes.`
                : `Our tunnel is connected to ${tunnel?.name} with its routes. Check your hostnames, then stop the old tunnel at the top of this page.`}
            </Alert>
          )}
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={props.onClose} disabled={!!step}>
          {done ? 'Close' : 'Cancel'}
        </Button>
        {!done && (
          <Button variant="contained" color="success" disabled={!ready || !!step} onClick={go}>
            {undecided ? `Choose for ${undecided} more` : 'Take it over'}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}

// --- Network isolation -------------------------------------------------------------------------

function IsolationCard(props: { routes: TunnelRoute[] | null; connector: DeploymentState | null }) {
  const [state, setState] = useState<Isolation | null>(null);
  const [denied, setDenied] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const viaTunnel = throughTunnel(window.location.hostname, props.routes ?? [], props.connector);

  const load = useCallback(
    () =>
      listIsolation(request).then(
        s => (setState(s), setDenied(null)),
        e => setDenied(`Namespaces and their network policies could not be listed (${message(e)}). This needs cluster-admin.`)
      ),
    []
  );
  useEffect(() => void load(), [load]);

  async function run(name: string, question: string, change: () => Promise<void>) {
    if (!window.confirm(question)) return;
    setBusy(true);
    setError(null);
    try {
      await change();
    } catch (e) {
      setError(`${name}: ${message(e)}`);
    }
    await load();
    setBusy(false);
  }

  function toggleStack(s: StackIsolation, on: boolean) {
    const names = s.old.map(o => o.name).join(', ');
    const question = !on
      ? `Stop isolating ${s.title}? Any pod in the cluster can connect to it.${names ? ` This deletes the network policies the installer put in ${s.namespace}: ${names}.` : ''}`
      : `Isolate ${s.title}? ${s.allows}${names ? ` This replaces the older policies in ${s.namespace}: ${names}.` : ''}`;
    void run(s.title, question, () => setStackIsolation(request, s, on));
  }

  function toggleApp(n: NamespaceIsolation) {
    const question = n.isolated
      ? `Stop isolating ${n.name}? Pods in every other namespace can reach it again, unless another policy there blocks them.`
      : `Isolate ${n.name}? Only its own pods and this tunnel will reach it. Everything else is blocked: other namespaces, ` +
        `load balancers, ingress controllers, and any other tunnel. Move hostnames that use those to this tunnel first.` +
        (viaTunnel ? '' : ` You did not open this page through this tunnel: if ${n.name} carries your connection, you lose access.`);
    void run(n.name, question, () => setIsolation(request, n.name, !n.isolated));
  }

  return (
    <SectionBox title="Network Isolation">
      <Stack spacing={1}>
        {denied && <Alert severity="info">{denied}</Alert>}
        {!state && !denied && <Loader title="Loading namespaces" />}
        {state && (
          <>
            <Typography variant="subtitle2">App namespaces</Typography>
            <Typography variant="body2" color="text.secondary">
              An isolated namespace takes traffic only from its own pods and from this tunnel. Its outgoing traffic is not
              limited. Leave it off for namespaces that serve the whole cluster (ingress controllers, cert-manager,
              monitoring).
            </Typography>
            {state.apps.map(n => (
              <Stack key={n.name} direction="row" spacing={1} alignItems="center">
                <Switch
                  checked={n.isolated}
                  disabled={busy}
                  onChange={() => toggleApp(n)}
                  inputProps={{ 'aria-label': `Isolate ${n.name}` }}
                />
                <Typography sx={{ minWidth: 220 }}>{n.name}</Typography>
                {n.isolated && stateLabel(n.openedBy.length ? 'Partly open' : 'Isolated')}
                {n.isolated && n.openedBy.length > 0 && (
                  <Typography variant="body2" color="text.secondary">
                    also let in by its own network policy: {n.openedBy.join(', ')}
                  </Typography>
                )}
              </Stack>
            ))}
            {state.apps.length === 0 && <Typography color="text.secondary">No app namespaces yet.</Typography>}

            <Typography variant="subtitle2" sx={{ pt: 2 }}>
              This stack
            </Typography>
            {!state.cilium && (
              <Alert severity="info">These need a cluster that runs Cilium, as DigitalOcean&apos;s do.</Alert>
            )}
            {state.stack.map(s => {
              const risky = s.id === 'headlamp' && !s.on && !viaTunnel;
              return (
                <Stack key={s.id} direction="row" spacing={1} alignItems="center">
                  <Switch
                    checked={s.on}
                    disabled={busy || risky || (!s.on && !state.cilium)}
                    onChange={() => toggleStack(s, !s.on)}
                    inputProps={{ 'aria-label': `Isolate ${s.title}` }}
                  />
                  <Typography sx={{ minWidth: 220 }}>{s.title}</Typography>
                  {s.on && stateLabel('Isolated')}
                  <Typography variant="body2" color="text.secondary">
                    {risky
                      ? 'Open Headlamp through a hostname on this tunnel first; otherwise this would cut you off.'
                      : s.old.length > 0
                      ? s.id === 'tunnel'
                        ? 'Set by an older install: it blocks hostnames of most app namespaces.'
                        : 'Set by an older install.'
                      : s.id === 'tunnel' && props.connector && !props.connector.ours
                      ? 'Covers only the manager: the cloudflared here is your own.'
                      : s.on
                      ? s.allows
                      : `When on: ${s.allows}`}
                  </Typography>
                  {s.old.length > 0 && (
                    <Button size="small" disabled={busy || !state.cilium} onClick={() => toggleStack(s, true)}>
                      Update
                    </Button>
                  )}
                </Stack>
              );
            })}
          </>
        )}
        {error && (
          <Alert severity="error" onClose={() => setError(null)}>
            {error}
          </Alert>
        )}
      </Stack>
    </SectionBox>
  );
}

// --- the page --------------------------------------------------------------------------------

function TunnelPage() {
  const [status, setStatus] = useState<ManagerStatus | null>(null);
  const [connector, setConnector] = useState<DeploymentState | null>(null);
  const [routes, setRoutes] = useState<TunnelRoute[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [others, setOthers] = useState<OtherTunnel[]>([]);
  const [taking, setTaking] = useState<{ accountId: string; tunnelId: string } | null>(null);

  const refresh = useCallback(() => {
    getStatus(request).then(
      s => (setStatus(s), setProblem(null)),
      e =>
        setProblem(
          `The manager did not answer (${message(e)}). Is cloudflare-tunnel-manager running in ${NAMESPACE} (deploy/install.yaml), and may your account use services/proxy there?`
        )
    );
    getConnector(request).then(setConnector, () => setConnector(null));
    listRoutes(request).then(setRoutes, () => setRoutes([]));
    listOtherTunnels(request).then(setOthers, () => setOthers([]));
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(t);
  }, [refresh]);

  if (!status && !problem) return <Loader title="Loading the Cloudflare Tunnel" />;
  return (
    <>
      {problem && (
        <SectionBox>
          <Alert severity="error">{problem}</Alert>
        </SectionBox>
      )}
      <TunnelCard status={status} connector={connector} others={others} onChanged={refresh} />
      {status && <ConfigCard key={`${status.settings.accountId}/${status.settings.tunnelId}/${status.settings.tunnelName}`} status={status} connector={connector} onSaved={refresh} onTakeOver={(accountId, tunnelId) => setTaking({ accountId, tunnelId })} />}
      {status && <RulesCard routes={routes} status={status} onChanged={refresh} />}
      {status && <DifferencesCard status={status} routes={routes} connector={connector} others={others} onChanged={refresh} />}
      {taking && (
        <TakeOverDialog
          {...taking}
          connector={connector}
          routes={routes ?? []}
          others={others}
          onClose={() => {
            setTaking(null);
            refresh();
          }}
        />
      )}
      <IsolationCard routes={routes} connector={connector} />
    </>
  );
}

registerSidebarEntry({
  parent: null,
  name: 'cloudflare-tunnel',
  label: 'Cloudflare Tunnel',
  url: '/cloudflare-tunnel',
  icon: 'mdi:cloud-lock-outline',
});

registerRoute({
  path: '/cloudflare-tunnel',
  sidebar: 'cloudflare-tunnel',
  name: 'cloudflare-tunnel',
  exact: true,
  component: () => <TunnelPage />,
});
