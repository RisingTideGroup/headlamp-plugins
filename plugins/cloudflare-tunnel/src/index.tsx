// Cloudflare Tunnel page for Headlamp: every published hostname with its tunnel, the tunnels
// themselves and who serves them, and what Cloudflare has that the cluster does not.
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
import Link from '@mui/material/Link';
import ListSubheader from '@mui/material/ListSubheader';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import { ReactNode, useCallback, useEffect, useState } from 'react';
import {
  blockedFrom,
  CfTunnel,
  checkRule,
  Cluster,
  Connector,
  connectorState,
  createRule,
  DEFAULT_REPLICAS,
  deleteRule,
  Difference,
  fix,
  forgetTunnel,
  getStatus,
  getTunnelRoutes,
  hostnameOf,
  importRule,
  importTunnel,
  IngressRule,
  Isolation,
  keyOf,
  listAccounts,
  listConnectors,
  listIsolation,
  listRoutes,
  listServices,
  listTunnels,
  listZones,
  ManagerStatus,
  moveHostname,
  Named,
  NAMESPACE,
  NamespaceIsolation,
  networkNote,
  OLD_MANAGER,
  parseServiceUrl,
  readCluster,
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
  startHere,
  throughTunnel,
  toRule,
  tunnelNamespaces,
  TunnelResult,
  TunnelRoute,
  TunnelRoutes,
  updateRule,
} from './api';

const request: Request = (path, init) => ApiProxy.request(path, init ?? {});
const REFRESH_MS = 5000;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const at = (c: { namespace: string; name: string }) => `${c.namespace}/${c.name}`;
const cap = (x: string) => x[0].toUpperCase() + x.slice(1);

/** Everything the page shows, read together every few seconds. */
interface Data {
  status: ManagerStatus;
  /** What the manager said about each tunnel; the first is the default. */
  tunnels: TunnelResult[];
  routes: TunnelRoute[];
  /** null: they could not be listed. */
  connectors: Connector[] | null;
  cluster: Cluster | null;
  refresh: () => Promise<void>;
}
/** The id of the tunnel a route goes through. */
const tunnelOf = (d: Data, r: { tunnel: string }) => r.tunnel || d.tunnels[0]?.id || '';
const nameOf = (d: Data, id: string) => d.tunnels.find(t => t.id === id)?.name || id || 'no tunnel';

/** Runs what a button does: one at a time, with its question before and its error after. */
function useAction(refresh: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function act(what: () => Promise<unknown>, question?: string): Promise<boolean> {
    if (question && !window.confirm(question)) return false;
    setBusy(true);
    setError(null);
    const failed = await what().then(
      () => null,
      e => message(e)
    );
    setError(failed);
    await refresh();
    setBusy(false);
    return !failed;
  }
  const alert = error && (
    <Alert severity="error" onClose={() => setError(null)}>
      {error}
    </Alert>
  );
  return { busy, act, alert };
}

function stateLabel(state: string, title?: string) {
  const status =
    ['Ready', 'Running', 'Isolated', 'Connected'].includes(state)
      ? 'success'
      : ['Pending', 'Waiting', 'Starting', 'Degraded', 'Partly open', 'Likely blocked', 'Unknown'].includes(state) || / Cloudflare$| elsewhere$/.test(state)
      ? 'warning'
      : ['Stopped', 'Already here'].includes(state)
      ? ''
      : 'error';
  return (
    <StatusLabel status={status} title={title}>
      {state}
    </StatusLabel>
  );
}

// --- the tunnels, and who serves them -----------------------------------------------------------

function TunnelsCard({ d, onCompare }: { d: Data; onCompare: (tunnelId: string) => void }) {
  const { busy, act, alert } = useAction(d.refresh);
  const [creating, setCreating] = useState(false);
  const connectors = d.connectors ?? [];
  const unmanaged = connectors.filter(c => !d.tunnels.some(t => t.id === c.tunnelId) && !(c.ours && !c.replicas));

  /** Hostnames that stop loading when this cloudflared stops. */
  function onlyHere(c: Connector, t: TunnelResult): string[] {
    const others = connectors.some(o => o !== c && o.tunnelId === t.id && o.ready > 0);
    return others ? [] : [...new Set(d.routes.filter(r => tunnelOf(d, r) === t.id).map(r => r.hostname))];
  }
  const startStop = (c: Connector, t?: TunnelResult) => {
    const lost = t ? onlyHere(c, t) : [];
    const warning = !t
      ? `Hostnames that only it serves go offline, and which those are is not known here.`
      : lost.length
      ? `Nothing else in this cluster serves ${t.name}. These go offline: ${lost.join(', ')}.`
      : `${t.name} is still served by another cloudflared.`;
    return (
      <Button
        size="small"
        color={c.replicas ? 'error' : 'primary'}
        disabled={busy}
        onClick={() => void act(() => scaleConnector(request, c, c.replicas ? 0 : c.ours ? DEFAULT_REPLICAS : 1), c.replicas ? `Stop ${at(c)}? ${warning}` : undefined)}
      >
        {c.replicas ? 'Stop' : 'Start'}
      </Button>
    );
  };
  const connectorRow = (c: Connector, t?: TunnelResult, extra?: ReactNode) => (
    <Stack key={at(c)} direction="row" spacing={1} alignItems="center" sx={{ pl: 2 }}>
      {stateLabel(connectorState(c))}
      <Typography variant="body2" sx={{ flexGrow: 1 }}>
        {at(c)} ({c.ready}/{c.replicas} pods){c.ours ? '' : ', your own'}
        {extra}
      </Typography>
      {startStop(c, t)}
    </Stack>
  );

  function tunnelRow(t: TunnelResult) {
    const serving = connectors.filter(c => c.tunnelId === t.id);
    const hostnames = new Set(d.routes.filter(r => tunnelOf(d, r) === t.id).map(r => r.hostname));
    const running = serving.some(c => c.replicas > 0);
    return (
      <Stack key={t.id || t.name} spacing={0.5} sx={{ pb: 1 }} data-tunnel={t.name}>
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
          {stateLabel(t.error ? 'Error' : t.connectors === null ? 'Unknown' : t.connectors ? 'Connected' : 'Not connected')}
          <Typography sx={{ flexGrow: 1 }}>
            <strong>{t.name || t.id}</strong>{' '}
            <Typography component="span" variant="body2" color="text.secondary">
              {hostnames.size} hostname{hostnames.size === 1 ? '' : 's'} here · {t.id}
            </Typography>
          </Typography>
          {!t.error && !serving.some(c => c.ours) && (
            <Tooltip title={running ? 'Adds a cloudflared of this stack next to the one that serves it now.' : 'Starts a cloudflared for it in this cluster.'}>
              <span>
                <Button size="small" disabled={busy || d.connectors === null} onClick={() => void act(() => startHere(request, { id: t.id }))}>
                  {running ? 'Add another cloudflared' : 'Run it here'}
                </Button>
              </span>
            </Tooltip>
          )}
          <Button size="small" disabled={!t.id} onClick={() => onCompare(t.id)}>
            Compare
          </Button>
          <Tooltip title={hostnames.size ? 'Move or remove its hostnames first.' : 'It stays in Cloudflare as it is.'}>
            <span>
              <Button
                size="small"
                disabled={busy || hostnames.size > 0 || !t.id || serving.some(c => c.ours && c.replicas > 0)}
                onClick={() => void act(() => forgetTunnel(request, t.id, connectors), `Stop managing ${t.name || t.id} from here? It stays in Cloudflare with its routes, and whoever serves it goes on.`)}
              >
                Stop managing
              </Button>
            </span>
          </Tooltip>
        </Stack>
        {t.error && <Alert severity="error">{t.error}</Alert>}
        {serving.map(c => connectorRow(c, t))}
        {!running && !t.error && (
          <Typography variant="body2" color="text.secondary" sx={{ pl: 2 }}>
            {t.connectors
              ? 'Served by a cloudflared outside this cluster, or by one here whose tunnel could not be read from its log.'
              : 'No cloudflared is connected to it, so its hostnames do not load.'}
          </Typography>
        )}
      </Stack>
    );
  }

  const configured = d.status.tokenSet && !!d.status.settings.accountId;
  return (
    <SectionBox title="Tunnels">
      <Stack spacing={1}>
        {d.tunnels.map(tunnelRow)}
        {d.tunnels.length === 0 && (
          <Typography color="text.secondary">
            {!configured
              ? 'Save the API token and the account below first.'
              : d.status.settings.tunnels?.length
              ? 'The manager has not read the tunnels yet.'
              : 'None yet. Compare a tunnel you have and bring its routes in, or create a new one.'}
          </Typography>
        )}
        {unmanaged.length > 0 && <Typography variant="subtitle2">Other cloudflared in this cluster</Typography>}
        {unmanaged.map(c =>
          connectorRow(
            c,
            undefined,
            c.tunnelId ? (
              <>
                , runs tunnel {c.tunnelId}{' '}
                <Button size="small" disabled={!configured} onClick={() => onCompare(c.tunnelId!)}>
                  Compare
                </Button>
              </>
            ) : c.replicas ? (
              '; its tunnel could not be read from its log'
            ) : (
              '; which tunnel it runs shows once it is started'
            )
          )
        )}
        {d.connectors === null && (
          <Alert severity="info">The cloudflared Deployments of this cluster could not be listed, so who serves each tunnel is not shown.</Alert>
        )}
        {alert}
        <Stack direction="row" spacing={1}>
          <Button variant="contained" disabled={!configured} onClick={() => onCompare('')}>
            Compare and import
          </Button>
          <Button variant="outlined" disabled={!configured} onClick={() => setCreating(true)}>
            New tunnel
          </Button>
        </Stack>
      </Stack>
      {creating && <NewTunnelDialog d={d} onClose={() => setCreating(false)} />}
    </SectionBox>
  );
}

function NewTunnelDialog({ d, onClose }: { d: Data; onClose: () => void }) {
  const [name, setName] = useState('');
  const { busy, act, alert } = useAction(d.refresh);
  const ok = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(name.trim());
  async function create() {
    const made = await act(async () => {
      const taken = (await listTunnels(request, d.status.settings.accountId)).some(t => t.name === name.trim());
      if (taken) throw new Error(`The account has a tunnel called ${name.trim()} already. Use Compare to bring it in.`);
      await startHere(request, { name: name.trim() });
    });
    if (made) onClose();
  }
  return (
    <Dialog open onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>New tunnel</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          <TextField label="Name" size="small" value={name} error={!!name && !ok} helperText="Unique in the account, e.g. prod-nyc1" onChange={e => setName(e.target.value)} />
          <Typography variant="body2">It is created in Cloudflare, and a cloudflared for it starts in this cluster.</Typography>
          {alert}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" color="success" disabled={!ok || busy} onClick={() => void create()}>
          {busy ? 'Creating…' : 'Create'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

// --- Config: token → account ----------------------------------------------------------------------

function ConfigCard(props: { status: ManagerStatus; onSaved: () => void }) {
  const saved = props.status.settings;
  const [token, setToken] = useState('');
  const [accounts, setAccounts] = useState<Named[] | null>(null);
  const [accountId, setAccountId] = useState(saved.accountId);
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

  const tunnels = saved.tunnels ?? [];
  const changed = accountId !== saved.accountId;
  const canSave = tokenSet && /^[0-9a-f]{32}$/.test(accountId) && changed && !busy;

  async function save() {
    if (tunnels.length && !window.confirm('The tunnels on this page belong to the account saved now. In another account they are not found, and nothing about them is updated. Change it?')) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await saveSettings(request, accountId, tunnels);
      await reconcileNow(request);
      setNotice('Saved.');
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
            onChange={e => setAccountId(e.target.value)}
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
            {busy ? 'Saving…' : 'Save account'}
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
  d: Data;
  onClose: (changed: boolean) => void;
}) {
  const { editing, zones, services, d } = props;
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
      tunnel: editing ? tunnelOf(d, editing) : d.tunnels.find(t => t.connectors)?.id ?? d.tunnels[0]?.id ?? '',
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
  // All rules of a hostname go through one tunnel.
  const same = d.routes.find(r => r.hostname === rule?.hostname);
  const tunnel = same ? tunnelOf(d, same) : form.tunnel;
  const problem = rule ? checkRule(rule, zones) : null;
  const note = rule ? networkNote(rule.service, tunnel, d.connectors ?? [], d.cluster) : '';

  async function submit() {
    if (!rule) return;
    setBusy(true);
    setError(null);
    try {
      if (editing) await updateRule(request, editing.name, rule, zones);
      else await createRule(request, { ...rule, tunnel }, zones, d.routes.map(r => r.name));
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
      <DialogTitle>{editing ? `Edit ${editing.hostname}` : 'Add hostname'}</DialogTitle>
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
          {!editing && (
            <TextField
              select
              label="Tunnel"
              size="small"
              value={d.tunnels.some(t => t.id === tunnel) ? tunnel : ''}
              disabled={!!same}
              helperText={same ? `${same.hostname} goes through this one already.` : ''}
              onChange={e => setForm({ ...form, tunnel: e.target.value })}
            >
              {d.tunnels.filter(t => t.id).map(t => (
                <MenuItem key={t.id} value={t.id}>
                  {t.name}
                  {t.connectors === 0 ? ' (not connected)' : ''}
                </MenuItem>
              ))}
            </TextField>
          )}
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
          {note && <Alert severity="warning">{note}</Alert>}
          {(error || problem) && <Alert severity="error">{error || problem}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={() => props.onClose(false)}>Cancel</Button>
        <Button variant="contained" color="success" disabled={!rule || !!problem || !tunnel || busy} onClick={submit}>
          {editing ? 'Save' : 'Create'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function MoveDialog({ d, hostname, onClose }: { d: Data; hostname: string; onClose: () => void }) {
  const rules = d.routes.filter(r => r.hostname === hostname);
  const from = tunnelOf(d, rules[0] ?? { tunnel: '' });
  const choices = d.tunnels.filter(t => t.id && t.id !== from);
  const [to, setTo] = useState(choices.length === 1 ? choices[0].id : '');
  const { busy, act, alert } = useAction(d.refresh);
  const target = choices.find(t => t.id === to);
  const note = rules.map(r => networkNote(r.service, to, d.connectors ?? [], d.cluster)).find(Boolean);
  return (
    <Dialog open onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Move {hostname}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          <Typography variant="body2">
            It goes through <strong>{nameOf(d, from)}</strong> now.
          </Typography>
          <TextField select label="Move to" size="small" value={to} onChange={e => setTo(e.target.value)}>
            {choices.map(t => (
              <MenuItem key={t.id} value={t.id}>
                {t.name}
                {t.connectors === 0 ? ' (not connected)' : ''}
              </MenuItem>
            ))}
          </TextField>
          {target && target.connectors !== 0 && (
            <Typography variant="body2" color="text.secondary">
              It keeps loading meanwhile: {target.name} gets its rule first, then its DNS record moves, and {nameOf(d, from)} drops the
              rule about a minute later.
            </Typography>
          )}
          {target?.connectors === 0 && (
            <Alert severity="warning">
              No cloudflared is connected to {target.name}. {hostname} stays on {nameOf(d, from)} until one is.
            </Alert>
          )}
          {note && <Alert severity="warning">{note}</Alert>}
          {alert}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" color="success" disabled={!target || busy} onClick={() => void act(() => moveHostname(request, hostname, to)).then(ok => ok && onClose())}>
          {busy ? 'Moving…' : 'Move'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function HostnamesCard({ d }: { d: Data }) {
  const [dialog, setDialog] = useState<{ editing: TunnelRoute | null } | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  const [services, setServices] = useState<ServiceRef[] | null>(null);
  const [unlisted, setUnlisted] = useState<string | null>(null);
  const { busy, act, alert } = useAction(d.refresh);
  const zones = d.status.lastPass?.zones ?? [];

  function open(editing: TunnelRoute | null) {
    setDialog({ editing });
    if (!services) listServices(request).then(setServices, e => setUnlisted(`Services could not be listed: ${message(e)}`));
  }
  const remove = (r: TunnelRoute) =>
    act(async () => {
      await deleteRule(request, r.name);
      await reconcileNow(request).catch(() => undefined);
    }, `Remove ${r.hostname}${r.path ? ` ${r.path}` : ''}? Its DNS record is deleted if the manager created it.`);

  return (
    <SectionBox title="Hostnames">
      <Stack spacing={1}>
        <Table size="small">
          <TableHead>
            <TableRow>
              {['Hostname', 'Goes to', 'Tunnel', 'State', ''].map(h => (
                <TableCell key={h}>{h}</TableCell>
              ))}
            </TableRow>
          </TableHead>
          <TableBody>
            {d.routes.map(r => {
              const svc = parseServiceUrl(r.service);
              const tunnel = d.tunnels.find(t => t.id === tunnelOf(d, r));
              const note = networkNote(r.service, tunnelOf(d, r), d.connectors ?? [], d.cluster);
              const why = tunnel?.error || (r.state === 'Ready' ? note : r.message);
              return (
                <TableRow key={r.name} data-hostname={r.hostname}>
                  <TableCell>
                    {r.hostname.startsWith('*.') ? (
                      r.hostname
                    ) : (
                      <Link href={`https://${r.hostname}`} target="_blank" rel="noopener noreferrer">
                        {r.hostname}
                      </Link>
                    )}
                    {r.path ? ` ${r.path}` : ''}
                    {why && (
                      <Typography variant="body2" color="text.secondary">
                        {cap(why)}
                      </Typography>
                    )}
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    {svc ? `${svc.namespace}/${svc.name}:${svc.port}` : r.service}
                    {r.originRequest && (
                      <Tooltip title={JSON.stringify(r.originRequest)}>
                        <Typography component="span" variant="body2" color="text.secondary">
                          {' '}
                          + settings
                        </Typography>
                      </Tooltip>
                    )}
                  </TableCell>
                  <TableCell>{nameOf(d, tunnelOf(d, r))}</TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>{stateLabel(tunnel?.error ? 'Unknown' : r.state === 'Ready' && note ? 'Likely blocked' : r.state, r.message)}</TableCell>
                  <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                    <Tooltip title={d.tunnels.length < 2 ? 'There is no other tunnel on this page to move it to.' : ''}>
                      <span>
                        <Button size="small" disabled={busy || d.tunnels.length < 2} onClick={() => setMoving(r.hostname)}>
                          Move
                        </Button>
                      </span>
                    </Tooltip>
                    {/* The form knows http and https only, and would turn any other rule into one. */}
                    <Button size="small" onClick={() => open(r)} disabled={busy || !r.service.startsWith('http')}>
                      Edit
                    </Button>
                    <Button size="small" color="error" disabled={busy} onClick={() => void remove(r)}>
                      Remove
                    </Button>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
        {d.routes.length === 0 && <Typography color="text.secondary">None yet.</Typography>}
        {unlisted && <Alert severity="error">{unlisted}</Alert>}
        {alert}
        <Box>
          <Button variant="outlined" onClick={() => open(null)} disabled={!zones.length || !d.tunnels.some(t => t.id)}>
            Add hostname
          </Button>
        </Box>
      </Stack>
      {dialog && (
        <RuleDialog
          open
          editing={dialog.editing}
          zones={zones}
          services={services}
          d={d}
          onClose={changed => {
            setDialog(null);
            if (changed) void d.refresh();
          }}
        />
      )}
      {moving && <MoveDialog d={d} hostname={moving} onClose={() => setMoving(null)} />}
    </SectionBox>
  );
}

// --- Cloudflare compared with this cluster ------------------------------------------------------

const ruleText = (r: IngressRule) =>
  `${r.hostname ?? 'Everything else'}${r.path ? ` ${r.path}` : ''} → ${r.service}${r.originRequest && Object.keys(r.originRequest).length ? ` (${Object.keys(r.originRequest).join(', ')})` : ''}`;

/** The namespace that short Service names belong to, if there is only one answer. */
const shortNamesIn = (connectors: Connector[], tunnelId: string): string => {
  const all = [...new Set(connectors.filter(c => c.tunnelId === tunnelId && !c.ours).map(c => c.namespace))];
  return all.length === 1 ? all[0] : '';
};

function DifferencesCard({ d }: { d: Data }) {
  const { busy, act, alert } = useAction(d.refresh);
  const some = d.tunnels.filter(t => t.differences.length || t.elsewhere.length);
  if (!some.length) return null;
  const zones = d.status.lastPass?.zones ?? [];
  const button = (label: string, what: () => Promise<unknown>, question?: string) => (
    <Button key={label} size="small" disabled={busy} onClick={() => void act(what, question)}>
      {label}
    </Button>
  );

  function row(t: TunnelResult, x: Difference) {
    const name = x.cloudflare?.hostname ?? x.cluster?.hostname ?? 'everything else';
    const other = d.routes.find(r => r.hostname === name && tunnelOf(d, r) !== t.id);
    const as = x.cloudflare && d.cluster && !other ? toRule(x.cloudflare, d.cluster, shortNamesIn(d.connectors ?? [], t.id), zones) : null;
    const useCluster = () => fix(request, { tunnel: t.id, useCluster: x.key });
    const buttons =
      x.kind === 'missing'
        ? [
            button('Put it back', useCluster),
            button(
              'Delete it here too',
              async () => {
                await deleteRule(request, x.route!);
                await reconcileNow(request);
              },
              `Delete the rule for ${name} here too? Its DNS record is deleted if the manager created it.`
            ),
          ]
        : [
            as?.rule &&
              button(x.kind === 'unknown' ? 'Add it here' : "Use Cloudflare's", async () => {
                await importRule(request, { ...as.rule!, tunnel: t.id }, zones, d.routes.map(r => r.name), x.route);
                await reconcileNow(request);
              }),
            x.kind === 'unknown'
              ? button('Remove from Cloudflare', useCluster, other ? undefined : `Remove ${name} from ${t.name}? It stops working.`)
              : button("Use this cluster's", useCluster, `Overwrite Cloudflare's rule for ${name} with ${x.cluster!.service}?`),
          ];
    return (
      <Stack key={x.key} direction="row" spacing={1} alignItems="center">
        {stateLabel({ unknown: 'Only in Cloudflare', changed: 'Changed in Cloudflare', missing: 'Removed in Cloudflare' }[x.kind])}
        <Box sx={{ flexGrow: 1 }}>
          <Typography variant="body2">{ruleText(x.cloudflare ?? x.cluster!)}</Typography>
          {(x.kind === 'changed' || other || (as?.problem && x.cloudflare?.hostname)) && (
            <Typography variant="body2" color="text.secondary">
              {x.kind === 'changed'
                ? `Here: ${ruleText(x.cluster!)}`
                : other
                ? `Left over: this hostname goes through ${nameOf(d, tunnelOf(d, other))} here.`
                : `Cannot be added here: ${as!.problem}`}
            </Typography>
          )}
        </Box>
        {buttons}
      </Stack>
    );
  }

  return (
    <SectionBox title="Differences from Cloudflare">
      <Stack spacing={1}>
        <Typography variant="body2" color="text.secondary">
          Left as they are until you choose.
        </Typography>
        {some.map(t => (
          <Stack key={t.id} spacing={1}>
            <Typography variant="subtitle2">{t.name}</Typography>
            {t.differences.map(x => row(t, x))}
            {t.elsewhere.map(x => (
              <Stack key={x.hostname} direction="row" spacing={1} alignItems="center">
                {stateLabel('DNS elsewhere')}
                <Typography variant="body2" sx={{ flexGrow: 1 }}>
                  {x.hostname} points at {d.tunnels.find(o => `${o.id}.cfargotunnel.com` === x.content)?.name ?? x.content}
                </Typography>
                {button(`Point it at ${t.name}`, () => fix(request, { pointHere: x.hostname }), `Point ${x.hostname} at ${t.name}? It stops going to ${x.content}.`)}
              </Stack>
            ))}
          </Stack>
        ))}
        {alert}
      </Stack>
    </SectionBox>
  );
}

/** Pick a tunnel, see its routes in Cloudflare next to what is here, and create the missing ones here. */
function CompareDialog({ d, first, onClose }: { d: Data; first: string; onClose: () => void }) {
  const accountId = d.status.settings.accountId;
  const connectors = d.connectors ?? [];
  const [list, setList] = useState<CfTunnel[] | null>(null);
  const [tunnelId, setTunnelId] = useState(first);
  const [tunnel, setTunnel] = useState<TunnelRoutes | null>(null);
  const [cluster, setCluster] = useState<Cluster | null>(null);
  const [zones, setZones] = useState<string[]>([]);
  const [namespace, setNamespace] = useState('');
  const [skipped, setSkipped] = useState<string[]>([]);
  const [step, setStep] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([listTunnels(request, accountId), readCluster(request), listZones(request, accountId)]).then(
      ([t, c, z]) => {
        setList(t);
        setCluster(c);
        setZones(z.map(x => x.name));
      },
      e => setError(message(e))
    );
  }, [accountId]);
  useEffect(() => {
    setTunnel(null);
    setDone(false);
    setSkipped([]);
    setNamespace('');
    if (!tunnelId) return;
    let live = true;
    getTunnelRoutes(request, accountId, tunnelId).then(
      t => live && (setTunnel(t), setError(null)),
      e => live && setError(message(e))
    );
    return () => {
      live = false;
    };
  }, [accountId, tunnelId]);

  const runs = (id: string) => connectors.filter(c => c.tunnelId === id && c.replicas > 0);
  const local = (list ?? []).filter(t => runs(t.id).length);
  const rest = (list ?? []).filter(t => !runs(t.id).length);
  const shortIn = namespace || shortNamesIn(connectors, tunnelId);
  const from = [...new Set(runs(tunnelId).map(c => c.namespace))];
  const rows = (tunnel?.rules ?? [])
    .filter(r => r.hostname || r.path || r.service !== 'http_status:404')
    .map(rule => {
      const key = keyOf(rule);
      const here = d.routes.find(r => keyOf(r) === key) ?? d.routes.find(r => r.hostname === rule.hostname?.toLowerCase() && tunnelOf(d, r) !== tunnelId);
      const as = cluster && !here ? toRule(rule, cluster, shortIn, zones) : null;
      const blocked = as?.rule && cluster ? blockedFrom(as.rule.service, from, cluster) : [];
      return { rule, key, here, as: as?.rule, problem: as?.problem, blocked };
    });
  const chosen = rows.filter(r => r.as && !skipped.includes(r.key));
  const managed = d.tunnels.some(t => t.id === tunnelId);
  const asksNamespace = !shortNamesIn(connectors, tunnelId) && rows.some(r => /^[a-z]+:\/\/[a-z0-9-]+(:|\/|$)/i.test(r.rule.service) && !r.here);

  async function go() {
    setError(null);
    try {
      await importTunnel(request, accountId, tunnel!, chosen.map(r => r.as!), zones, setStep);
      setDone(true);
    } catch (e) {
      setError(message(e));
    }
    await d.refresh();
    setStep(null);
  }

  const option = (t: CfTunnel) => (
    <MenuItem key={t.id} value={t.id}>
      {t.name} · {runs(t.id).length ? `runs as ${runs(t.id).map(at).join(', ')}` : t.status || 'never connected'} · {t.hostnames.length} hostname
      {t.hostnames.length === 1 ? '' : 's'}
    </MenuItem>
  );
  return (
    <Dialog open onClose={() => !step && onClose()} maxWidth="lg" fullWidth>
      <DialogTitle>Compare a tunnel with this cluster</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          {!list && !error && <Loader title="Reading your tunnels" />}
          {list && (
            <TextField select size="small" label="Tunnel" value={list.some(t => t.id === tunnelId) ? tunnelId : ''} disabled={!!step} onChange={e => setTunnelId(e.target.value)}>
              {local.length > 0 && <ListSubheader>Running in this cluster</ListSubheader>}
              {local.map(option)}
              {rest.length > 0 && <ListSubheader>{local.length ? 'Others in the account' : 'In the account (none was seen running in this cluster)'}</ListSubheader>}
              {rest.map(option)}
            </TextField>
          )}
          {tunnelId && !tunnel && !error && <Loader title="Reading its routes" />}
          {tunnel?.local && (
            <Alert severity="warning">
              This tunnel keeps its routes in a file beside its own cloudflared, not in Cloudflare, so there is nothing to read here.
              Migrate it to the Cloudflare dashboard first; its routes then show up here.
            </Alert>
          )}
          {tunnel && !tunnel.local && !done && (
            <>
              <Typography variant="body2">
                Ticked routes are created as TunnelRoutes here. The tunnel, its cloudflared and its DNS records stay as they are, so
                nothing it serves is interrupted.
              </Typography>
              {asksNamespace && (
                <TextField select size="small" label="Namespace of short Service names" value={namespace} helperText="A Service without a namespace belongs to the namespace that the tunnel's cloudflared runs in." onChange={e => setNamespace(e.target.value)}>
                  {Object.keys(cluster?.namespaces ?? {}).sort().map(n => (
                    <MenuItem key={n} value={n}>
                      {n}
                    </MenuItem>
                  ))}
                </TextField>
              )}
              {rows.map(r => (
                <Stack key={r.key} direction="row" spacing={1} alignItems="center">
                  <Checkbox
                    checked={!!r.as && !skipped.includes(r.key)}
                    disabled={!r.as || !!step}
                    inputProps={{ 'aria-label': r.rule.hostname ?? 'Everything else' }}
                    onChange={e => setSkipped(e.target.checked ? skipped.filter(k => k !== r.key) : [...skipped, r.key])}
                  />
                  <Box sx={{ flexGrow: 1 }}>
                    <Typography variant="body2">{ruleText(r.rule)}</Typography>
                    <Typography variant="body2" color="text.secondary">
                      {r.here
                        ? `Already here, through ${nameOf(d, tunnelOf(d, r.here))}`
                        : r.problem
                        ? `Stays in Cloudflare only: ${r.problem}`
                        : `Becomes ${r.as?.service}`}
                    </Typography>
                    {r.blocked.length > 0 && (
                      <Typography variant="body2" color="warning.main">
                        A network policy seems to block the cloudflared in {r.blocked.map(b => b.from).join(' and ')}, which serves this tunnel. It can be imported all the same.
                      </Typography>
                    )}
                  </Box>
                  {r.here ? stateLabel('Already here') : r.problem && stateLabel('Only in Cloudflare')}
                </Stack>
              ))}
              {rows.length === 0 && <Typography color="text.secondary">It has no routes.</Typography>}
            </>
          )}
          {step && <Alert severity="info">{step}…</Alert>}
          {done && <Alert severity="success">Done. {tunnel?.name} and its hostnames are on this page now.</Alert>}
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={!!step}>
          {done ? 'Close' : 'Cancel'}
        </Button>
        {!done && (
          <Button variant="contained" color="success" disabled={!tunnel || tunnel.local || !cluster || !!step || (managed && !chosen.length)} onClick={() => void go()}>
            {chosen.length ? `Create ${chosen.length} route${chosen.length === 1 ? '' : 's'} here` : managed ? 'Nothing to create' : 'Add the tunnel to this page'}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}

// --- Network isolation -------------------------------------------------------------------------

function IsolationCard({ d }: { d: Data }) {
  const [shown, setShown] = useState(false);
  const from = tunnelNamespaces(d.connectors ?? []).join(',');
  // Not knowing where a cloudflared runs, a policy written now could shut it out.
  const blind = d.connectors === null;
  const [state, setState] = useState<Isolation | null>(null);
  const [denied, setDenied] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const viaTunnel = throughTunnel(window.location.hostname, d.routes);

  const load = useCallback(
    () =>
      listIsolation(request, from.split(',')).then(
        s => (setState(s), setDenied(null)),
        e => setDenied(`Namespaces and their network policies could not be listed (${message(e)}). This needs cluster-admin.`)
      ),
    [from]
  );
  useEffect(() => void load(), [load]);
  const places = from.split(',').join(' and ');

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

  const open = shown || !!state?.stack.some(s => s.old.length || s.missing.length) || !!state?.apps.some(n => n.missing.length);
  /** A cloudflared started in another namespace after this was switched on. */
  const letIn = (name: string, missing: string[], update: () => Promise<void>) =>
    missing.length > 0 && (
      <>
        {stateLabel('Blocks a tunnel')}
        <Button size="small" disabled={busy || blind} onClick={() => void run(name, `Let the tunnels in ${missing.join(' and ')} connect to ${name} too?`, update)}>
          Let {missing.join(' and ')} in
        </Button>
      </>
    );

  function toggleStack(s: StackIsolation, on: boolean) {
    const names = s.old.map(o => o.name).join(', ');
    const question = !on
      ? `Turn isolation off for ${s.title}? Any pod in the cluster can connect to it.${names ? ` This deletes the network policies the installer put in ${s.namespace}: ${names}.` : ''}`
      : `Turn isolation on for ${s.title}? ${s.allows}${names ? ` This replaces the older policies in ${s.namespace}: ${names}.` : ''}`;
    void run(s.title, question, () => setStackIsolation(request, s, on, from.split(',')));
  }

  function toggleApp(n: NamespaceIsolation) {
    const question = n.isolated
      ? `Turn isolation off for ${n.name}? Pods in every other namespace can connect to it again, unless another policy there blocks them.`
      : `Turn isolation on for ${n.name}? Only its own pods and the tunnels (namespace ${places}) can connect to it. Everything else is ` +
        `blocked: other namespaces, load balancers and ingress controllers.` +
        (viaTunnel ? '' : ` You did not open this page through a tunnel: if ${n.name} carries your connection, you lose access.`);
    void run(n.name, question, () => setIsolation(request, n.name, !n.isolated, from.split(',')));
  }

  return (
    <SectionBox title="Network isolation (optional)">
      <Stack spacing={1}>
        <Typography variant="body2">
          Nothing else on this page needs it: adding, importing and moving hostnames works the same with it on or off. Normally any
          pod in the cluster can connect to any other. Turn it on for a namespace, and only its own pods and the tunnels can connect
          to it.
        </Typography>
        {!open && (
          <Box>
            <Button size="small" onClick={() => setShown(true)}>
              Show namespaces
            </Button>
          </Box>
        )}
        {open && blind && (
          <Alert severity="warning">
            Which namespaces run a cloudflared could not be read. Isolation can only be turned off until it can: turned on now, it could block a tunnel.
          </Alert>
        )}
        {open && denied && <Alert severity="info">{denied}</Alert>}
        {open && !state && !denied && <Loader title="Loading namespaces" />}
        {open && state && (
          <>
            <Typography variant="subtitle2">App namespaces</Typography>
            <Typography variant="body2" color="text.secondary">
              The tunnels are let in from {places}. What a namespace connects to is not limited. Leave it off for namespaces
              that serve the whole cluster (ingress controllers, cert-manager, monitoring).
            </Typography>
            {state.apps.map(n => (
              <Stack key={n.name} direction="row" spacing={1} alignItems="center">
                <Switch
                  checked={n.isolated}
                  disabled={busy || (blind && !n.isolated)}
                  onChange={() => toggleApp(n)}
                  inputProps={{ 'aria-label': `Isolate ${n.name}` }}
                />
                <Typography sx={{ minWidth: 220 }}>{n.name}</Typography>
                {n.isolated && stateLabel(n.openedBy.length ? 'Partly open' : 'Isolated')}
                {n.isolated && n.openedBy.length > 0 && (
                  <Typography variant="body2" color="text.secondary">
                    others get in through its own network policy: {n.openedBy.join(', ')}
                  </Typography>
                )}
                {letIn(n.name, n.missing, () => setIsolation(request, n.name, true, from.split(',')))}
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
                    disabled={busy || risky || (!s.on && (blind || !state.cilium))}
                    onChange={() => toggleStack(s, !s.on)}
                    inputProps={{ 'aria-label': `Isolate ${s.title}` }}
                  />
                  <Typography sx={{ minWidth: 220 }}>{s.title}</Typography>
                  {s.on && stateLabel('Isolated')}
                  {letIn(s.title, s.missing, () => setStackIsolation(request, s, true, from.split(',')))}
                  <Typography variant="body2" color="text.secondary">
                    {risky
                      ? 'Open Headlamp through a hostname on this page first; otherwise this would cut you off.'
                      : s.old.length > 0
                      ? s.id === 'tunnel'
                        ? 'Set by an older install: it blocks hostnames of most app namespaces.'
                        : 'Set by an older install.'
                      : s.on
                      ? s.allows
                      : `When on: ${s.allows}`}
                  </Typography>
                  {s.old.length > 0 && (
                    <Button size="small" disabled={busy || blind || !state.cilium} onClick={() => toggleStack(s, true)}>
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
  const [data, setData] = useState<Omit<Data, 'cluster' | 'refresh'> | null>(null);
  const [cluster, setCluster] = useState<Cluster | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  /** The tunnel to compare first; '' to choose one. */
  const [comparing, setComparing] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const status = await getStatus(request);
      const tunnels = status.lastPass?.tunnels ?? [];
      const [routes, connectors] = await Promise.all([listRoutes(request), listConnectors(request, tunnels).catch(() => null)]);
      setData({ status, tunnels, routes, connectors });
      setProblem(null);
    } catch (e) {
      setProblem(
        `The manager did not answer (${message(e)}). Is cloudflare-tunnel-manager running in ${NAMESPACE} (deploy/install.yaml), and may your account use services/proxy there?`
      );
    }
  }, []);
  const refreshCluster = useCallback(() => readCluster(request).then(setCluster, () => setCluster(null)), []);

  useEffect(() => {
    void refresh();
    void refreshCluster();
    const t = setInterval(() => void refresh(), REFRESH_MS);
    const c = setInterval(() => void refreshCluster(), 6 * REFRESH_MS);
    return () => {
      clearInterval(t);
      clearInterval(c);
    };
  }, [refresh, refreshCluster]);

  if (!data && !problem) return <Loader title="Loading the Cloudflare Tunnel" />;
  const d: Data | null = data && { ...data, cluster, refresh };
  const pass = d?.status.lastPass;
  return (
    <>
      {problem && (
        <SectionBox>
          <Alert severity="error">{problem}</Alert>
        </SectionBox>
      )}
      {d && !d.status.settings.tunnels ? (
        <SectionBox title="Cloudflare Tunnel">
          <Alert severity="warning">{OLD_MANAGER}</Alert>
        </SectionBox>
      ) : (
        d && (
          <>
            {d.status.configured && pass && !pass.ok && !d.tunnels.some(t => t.error === pass.error) && (
              <SectionBox>
                <Alert severity="error">{pass.error}</Alert>
              </SectionBox>
            )}
            <HostnamesCard d={d} />
            <TunnelsCard d={d} onCompare={setComparing} />
            <DifferencesCard d={d} />
            <ConfigCard key={d.status.settings.accountId} status={d.status} onSaved={() => void refresh()} />
            <IsolationCard d={d} />
            {comparing !== null && <CompareDialog d={d} first={comparing} onClose={() => setComparing(null)} />}
          </>
        )
      )}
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
