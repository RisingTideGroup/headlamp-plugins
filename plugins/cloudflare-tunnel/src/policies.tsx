// The Network policies tab, as a firewall shows it: the published hostnames and whether they get
// through, and one table of rules with filters and a form. Changes show their YAML before they are sent.
import { Loader, SectionBox } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Alert from '@mui/material/Alert';
import Autocomplete from '@mui/material/Autocomplete';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import Link from '@mui/material/Link';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { Fragment, ReactNode, useState } from 'react';
import { throughTunnel, toRule } from './api';
import {
  after,
  apply,
  Change,
  Cluster,
  deployedBy,
  diffOf,
  Direction,
  effect,
  End,
  INTERNET_ZONE,
  inShort,
  isBlock,
  isBlocked,
  isOpen,
  NO_BLOCK,
  parsePort,
  Path,
  pathsOf,
  Peer,
  peersIn,
  Pick,
  planAllow,
  planBlock,
  planClean,
  planEdit,
  planOtherSide,
  planRule,
  planUnblock,
  Port,
  portsIn,
  portText,
  Row,
  rowsOf,
  unchecked,
  withoutRule,
  workloads,
} from './network';
import { at, Data, message, request, shortNamesIn, stateLabel, tunnelOf } from './ui';

const idOf = (p: Path) => `${p.hostname} ${p.service} ${at(p.from)}`;
const unique = (l: string[]) => [...new Set(l)].join(', ');

/** Headlamp's own page of a policy, which has the YAML editor. */
function policyLink(p: any) {
  const cluster = /\/c\/([^/]+)/.exec(window.location.pathname)?.[1] ?? 'main';
  const base = (window as { headlampBaseUrl?: string }).headlampBaseUrl ?? '';
  return (
    <Link href={`${base}/c/${cluster}/networkpolicies/${p.metadata.namespace}/${p.metadata.name}`} target="_blank" rel="noopener noreferrer">
      {p.metadata.name}
    </Link>
  );
}

/** The changed lines with a few around them. */
function shorten(lines: ReturnType<typeof diffOf>): ReturnType<typeof diffOf> {
  const near = lines.map((_, i) => lines.slice(Math.max(0, i - 4), i + 5).some(l => l.sign !== ' '));
  return lines.flatMap((l, i) => (near[i] ? [l] : i === 0 || near[i - 1] ? [{ sign: ' ' as const, text: '…' }] : []));
}

interface Plan {
  title: string;
  button: string;
  danger?: boolean;
  /** Hostnames that can be kept reachable while this is done. */
  keep?: Path[];
  warnings?: string[];
  /** The form that the changes come from, if there is one. */
  form?: ReactNode;
  /** Shown while there is nothing to change. */
  nothing?: string;
  make: (c: Cluster, keep: Path[]) => Change[];
}

/** What would change, line by line, and what that does to the hostnames. Nothing is sent before the last button. */
function PlanDialog({ plan, c, paths, onClose }: { plan: Plan; c: Cluster; paths: Path[]; onClose: (done: boolean) => void }) {
  const [dropped, setDropped] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keep = plan.keep ?? [];
  let changes: Change[] = [];
  let problem = '';
  try {
    changes = plan.make(c, keep.filter(p => !dropped.includes(idOf(p))));
  } catch (e) {
    problem = message(e);
  }
  const { closed, opened } = effect(c, changes, paths);
  const owners = [...new Set(changes.filter(x => x.before).map(x => deployedBy(x.before)))].filter(Boolean);

  async function go() {
    setBusy(true);
    setError(null);
    try {
      await apply(request, changes);
      onClose(true);
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }
  return (
    <Dialog open onClose={() => !busy && onClose(!!error)} maxWidth="md" fullWidth>
      <DialogTitle>{plan.title}</DialogTitle>
      <DialogContent>
        <Stack spacing={1.5} sx={{ pt: 1 }}>
          {plan.form}
          {plan.warnings?.map(w => (
            <Alert key={w} severity="warning">
              {w}
            </Alert>
          ))}
          {keep.length > 0 && (
            <Box>
              <Typography variant="body2">This would cut off these hostnames. Ticked ones get a rule that keeps them open:</Typography>
              {keep.map(p => (
                <FormControlLabel
                  key={idOf(p)}
                  sx={{ display: 'flex' }}
                  label={
                    <Typography variant="body2">
                      {p.hostname} → {p.to && at(p.to)}, served by {at(p.from)}
                    </Typography>
                  }
                  control={
                    <Checkbox
                      size="small"
                      checked={!dropped.includes(idOf(p))}
                      disabled={busy}
                      onChange={e => setDropped(e.target.checked ? dropped.filter(x => x !== idOf(p)) : [...dropped, idOf(p)])}
                    />
                  }
                />
              ))}
            </Box>
          )}
          {closed.length > 0 && <Alert severity="error">Will stop loading: {unique(closed.map(p => p.hostname))}</Alert>}
          {opened.length > 0 && <Alert severity="success">Will get through: {unique(opened.map(p => p.hostname))}</Alert>}
          {owners.length > 0 && (
            <Alert severity="warning">
              Deployed with {owners.join(' and ')}. If that is done again from the same source, it can undo this change, so make the change there too.
            </Alert>
          )}
          {changes.map(x => {
            const p = x.after ?? x.before;
            return (
              <Box key={`${p.kind} ${at(p.metadata)}`}>
                <Typography variant="body2">
                  <b>
                    {{ create: 'New policy', change: 'Change policy', delete: 'Delete policy' }[x.kind]} {p.metadata.name}
                  </b>{' '}
                  in namespace {p.metadata.namespace}
                </Typography>
                {x.why && (
                  <Typography variant="body2" color="text.secondary">
                    {x.why}
                  </Typography>
                )}
                <Box component="pre" data-yaml={p.metadata.name} sx={{ m: 0, mt: 0.5, p: 1, fontSize: 12, overflowX: 'auto', border: 1, borderColor: 'divider', borderRadius: 1 }}>
                  {shorten(diffOf(x)).map((l, i) => (
                    <Box key={i} component="span" sx={{ display: 'block', color: { '+': 'success.main', '-': 'error.main', ' ': 'text.secondary' }[l.sign] }}>
                      {l.sign} {l.text}
                    </Box>
                  ))}
                </Box>
              </Box>
            );
          })}
          {problem && <Typography color="text.secondary">{problem}</Typography>}
          {!problem && !changes.length && plan.nothing && <Alert severity="info">{plan.nothing}</Alert>}
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={() => onClose(!!error)} disabled={busy}>
          Cancel
        </Button>
        <Button variant="contained" color={plan.danger ? 'error' : 'primary'} disabled={busy || !changes.length} onClick={() => void go()}>
          {plan.button}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

const PRIMARY = { fontWeight: 500 };

/** In words what a direction comes down to. */
function Summary({ label, rows }: { label: string; rows: Row[] }) {
  const { state, allows, half } = inShort(rows);
  const [text, color] = state === 'open' ? ['open', 'success.main'] : state === 'partly' ? ['blocked for some apps', 'warning.main'] : ['blocked', 'error.main'];
  return (
    <Typography component="span" variant="body2" color="text.secondary" sx={{ ml: 2 }}>
      {label}:{' '}
      <Typography component="span" variant="body2" color={color}>
        {text}
      </Typography>
      {state !== 'open' && allows > 0 && `, except ${allows} ${allows > 1 ? 'rules' : 'rule'}`}
      {half > 0 && `, ${half} half open`}
    </Typography>
  );
}

function EndCell({ ends }: { ends: End[] }) {
  return (
    <TableCell>
      {ends.map((e, i) => (
        <Typography key={i} variant="body2" component="div" title={e.selector || undefined}>
          <span style={PRIMARY}>{e.app}</span>
          {e.namespace && (
            <Typography component="span" variant="body2" color="text.secondary">
              {' '}
              in {e.namespace}
            </Typography>
          )}
        </Typography>
      ))}
    </TableCell>
  );
}

const ANY = '(any)';
const RANGE = '(range)';
const AS_IS = '(as it is)';
const zoneOf = (p: Pick) => (p.zone === 'namespace' ? p.namespace : p.zone === 'internet' ? INTERNET_ZONE : p.zone === 'any' ? ANY : p.zone === 'range' ? RANGE : AS_IS);
const appsIn = (c: Cluster, namespace: string) => [...new Set(workloads(c).filter(w => w.namespace === namespace).map(w => w.name))];

/** One end: where, then which app there. */
function EndPicker({ label, c, value, asIs, onChange }: { label: string; c: Cluster; value: Pick | null; asIs?: string; onChange: (p: Pick) => void }) {
  const zone = value ? zoneOf(value) : '';
  const pick = (z: string) =>
    onChange(z === INTERNET_ZONE ? { zone: 'internet' } : z === ANY ? { zone: 'any' } : z === RANGE ? { zone: 'range', cidr: '' } : { zone: 'namespace', namespace: z, app: '' });
  return (
    <Stack direction="row" spacing={1} sx={{ flexGrow: 1 }}>
      <TextField select size="small" label={label} value={zone} onChange={e => e.target.value !== AS_IS && pick(e.target.value)} sx={{ flex: 1, minWidth: 180 }} SelectProps={{ SelectDisplayProps: { 'aria-label': label } }}>
        {asIs && <MenuItem value={AS_IS}>{asIs}</MenuItem>}
        <MenuItem value={INTERNET_ZONE}>Internet</MenuItem>
        <MenuItem value={RANGE}>IP addresses…</MenuItem>
        <MenuItem value={ANY}>Any namespace</MenuItem>
        {Object.keys(c.namespaces)
          .sort((x, y) => x.localeCompare(y))
          .map(n => (
            <MenuItem key={n} value={n}>
              {n}
            </MenuItem>
          ))}
      </TextField>
      {value?.zone === 'namespace' && (
        <TextField
          select
          size="small"
          label="App"
          value={value.app}
          onChange={e => onChange({ ...value, app: e.target.value })}
          sx={{ flex: 1, minWidth: 160 }}
          InputLabelProps={{ shrink: true }}
          SelectProps={{ displayEmpty: true, SelectDisplayProps: { 'aria-label': `${label} app` } }}
        >
          <MenuItem value="">All apps</MenuItem>
          {appsIn(c, value.namespace).map(n => (
            <MenuItem key={n} value={n}>
              {n}
            </MenuItem>
          ))}
        </TextField>
      )}
      {value?.zone === 'range' && <TextField size="small" label="Addresses" placeholder="203.0.113.0/24" value={value.cidr} onChange={e => onChange({ zone: 'range', cidr: e.target.value.trim() })} sx={{ flex: 1 }} />}
    </Stack>
  );
}

/** The ports that the chosen app says it listens on, or any other typed in. */
function PortPicker({ c, to, ports, onChange }: { c: Cluster; to: { namespace: string; app: string } | null; ports: Port[]; onChange: (p: Port[]) => void }) {
  const [bad, setBad] = useState('');
  const listens = to ? workloads(c).filter(w => w.namespace === to.namespace && (!to.app || w.name === to.app)).flatMap(w => w.listens) : [];
  const names = new Map(listens.map(p => [portText(p), p.name ?? '']));
  return (
    <Autocomplete
      multiple
      freeSolo
      size="small"
      options={[...names.keys()]}
      value={ports.map(portText)}
      renderOption={(props, o) => (
        <li {...props} key={o}>
          {o}
          {names.get(o) && ` (${names.get(o)})`}
        </li>
      )}
      onChange={(_, list) => {
        const read = (list as string[]).map(x => [x, parsePort(x)] as const);
        setBad(read.filter(([, p]) => !p).map(([x]) => x).join(', '));
        onChange([...new Map(read.flatMap(([, p]) => (p ? [[portText(p), p] as const] : []))).values()]);
      }}
      renderInput={params => (
        <TextField
          {...params}
          label="Ports"
          placeholder={ports.length ? '' : 'Any port'}
          InputLabelProps={{ ...params.InputLabelProps, shrink: true }}
          error={!!bad}
          helperText={bad ? `${bad} is not a port. Write 8080, UDP 53 or 8000-8100.` : "The app's own port, which can differ from its Service's. Pick one, or type it and press Enter."}
        />
      )}
    />
  );
}

/** What the rule form opens with. */
interface Draft {
  action: 'Allow' | 'Block';
  from: Pick | null;
  to: Pick | null;
  /** A rule that exists: its own side belongs to the policy, and the other can have several ends. */
  edit?: { policy: any; direction: Direction; index: number; own: End };
}

function RuleDialog({ draft, c: now, paths, blockPlan, onClose }: { draft: Draft; c: Cluster; paths: Path[]; blockPlan: (c: Cluster, ns: string) => Plan; onClose: (done: boolean) => void }) {
  // As it was when this was opened: what is shown is what is sent.
  const [c] = useState(now);
  const { edit } = draft;
  const [action, setAction] = useState(draft.action);
  const [from, setFrom] = useState(draft.from);
  const [to, setTo] = useState(draft.to);
  const [peers, setPeers] = useState<Peer[]>(edit ? peersIn(c, edit.policy, edit.direction, edit.index) : []);
  const [ports, setPorts] = useState<Port[]>(edit ? portsIn(edit.policy, edit.direction, edit.index) : []);

  if (edit) {
    const into = edit.direction === 'Ingress';
    const own = (
      <TextField size="small" label={into ? 'To' : 'From'} value={`${edit.own.app} in ${edit.policy.metadata.namespace}`} disabled helperText={`Set by the policy ${edit.policy.metadata.name}. For another app, add a rule.`} />
    );
    const set = (i: number, p: Peer | null) => setPeers(peers.flatMap((x, j) => (i !== j ? [x] : p ? [p] : [])));
    const others = (
      <Stack spacing={1}>
        {!peers.length && <Typography variant="body2">{into ? 'From' : 'To'} anything</Typography>}
        {peers.map((p, i) => (
          <Stack key={i} direction="row" spacing={1} alignItems="center">
            <EndPicker
              label={into ? 'From' : 'To'}
              c={c}
              value={p.pick}
              asIs={p.pick.zone === 'as-is' ? `${p.pick.end.app}${p.pick.end.namespace ? ` in ${p.pick.end.namespace}` : ''}` : undefined}
              onChange={pick => set(i, { pick })}
            />
            {peers.length > 1 && (
              <Button size="small" onClick={() => set(i, null)}>
                Remove
              </Button>
            )}
          </Stack>
        ))}
        <Box>
          <Button size="small" onClick={() => setPeers([...peers, { pick: { zone: 'namespace', namespace: edit.policy.metadata.namespace, app: '' } }])}>
            {peers.length ? 'Add another' : 'Limit it'}
          </Button>
        </Box>
      </Stack>
    );
    const first = peers.length === 1 && peers[0].pick.zone === 'namespace' ? peers[0].pick : null;
    const apps = workloads(c).filter(w => w.namespace === edit.policy.metadata.namespace && edit.own.app.split(', ').includes(w.name));
    const target = into ? { namespace: edit.policy.metadata.namespace as string, app: apps.length === 1 ? apps[0].name : '' } : first;
    return (
      <PlanDialog
        c={c}
        paths={paths}
        onClose={onClose}
        plan={{
          title: `Edit a rule of ${edit.policy.metadata.name}`,
          button: 'Save',
          nothing: 'Nothing is changed yet.',
          form: (
            <>
              {into ? others : own}
              {into ? own : others}
              <PortPicker c={c} to={target} ports={ports} onChange={setPorts} />
            </>
          ),
          make: x => planEdit(x, edit.policy, edit.direction, edit.index, peers, ports),
        }}
      />
    );
  }

  const chooseAction = (
    <TextField select size="small" label="Action" value={action} onChange={e => setAction(e.target.value as Draft['action'])} SelectProps={{ SelectDisplayProps: { 'aria-label': 'Action' } }}>
      <MenuItem value="Allow">Allow</MenuItem>
      <MenuItem value="Block">Block other namespaces</MenuItem>
    </TextField>
  );
  if (action === 'Block') {
    const ns = to?.zone === 'namespace' ? to.namespace : '';
    const form = (
      <>
        {chooseAction}
        <TextField size="small" label="From" value="Anything outside the namespace that no rule allows" disabled />
        <TextField select size="small" label="To" value={ns} onChange={e => setTo({ zone: 'namespace', namespace: e.target.value, app: '' })} helperText="Kubernetes can't block one app or address by name. It can only block everything that no rule allows." SelectProps={{ SelectDisplayProps: { 'aria-label': 'To' } }}>
          {Object.keys(c.namespaces)
            .filter(n => !NO_BLOCK.includes(n))
            .sort((x, y) => x.localeCompare(y))
            .map(n => (
              <MenuItem key={n} value={n}>
                {n}
              </MenuItem>
            ))}
        </TextField>
      </>
    );
    const plan: Plan = !ns
      ? { title: 'Add a rule', button: 'Block', form, make: () => [] }
      : !isOpen(c, ns)
      ? { title: 'Add a rule', button: 'Block', form, make: () => [], nothing: `${ns} is blocked already: its policies cover all its apps.` }
      : { ...blockPlan(c, ns), title: 'Add a rule', form };
    return <PlanDialog key={ns} c={c} paths={paths} onClose={onClose} plan={plan} />;
  }
  return (
    <PlanDialog
      c={c}
      paths={paths}
      onClose={onClose}
      plan={{
        title: 'Add a rule',
        button: 'Allow',
        nothing: from && to ? 'Nothing blocks this now, so no rule is needed. To close a namespace to everything else, choose Block other namespaces.' : undefined,
        form: (
          <>
            {chooseAction}
            <EndPicker label="From" c={c} value={from} onChange={setFrom} />
            <EndPicker label="To" c={c} value={to} onChange={p => (setTo(p), setPorts([]))} />
            <PortPicker c={c} to={to?.zone === 'namespace' ? to : null} ports={ports} onChange={setPorts} />
          </>
        ),
        make: x => (from && to ? planRule(x, from, to, ports) : []),
      }}
    />
  );
}

const inZone = (zones: string[] | null, want: string) => !want || !zones || zones.includes(want);

export function PoliciesTab({ d }: { d: Data }) {
  const [plan, setPlan] = useState<{ plan: Plan; c: Cluster } | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [all, setAll] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [action, setAction] = useState('');
  const [closed, setClosed] = useState<string[]>([]);
  const c = d.cluster;
  if (!c) return <Loader title="Reading the network policies" />;
  if (c.unread.length) {
    return (
      <SectionBox title="Network policies">
        <Alert severity="info">Your account may not list {c.unread.join(', ')}, so this page can&apos;t tell who reaches what. It needs cluster-admin.</Alert>
      </SectionBox>
    );
  }
  const zones = d.status.lastPass?.zones ?? [];
  const connectors = d.connectors ?? [];
  // A hostname that is only in Cloudflare is served all the same, so a policy can cut it off too.
  const hosts = [
    ...d.routes.map(r => ({ hostname: r.hostname, service: r.service, tunnel: tunnelOf(d, r) })),
    ...d.tunnels.flatMap(t =>
      t.differences
        .filter(x => x.kind === 'unknown' && x.cloudflare)
        .map(x => toRule(x.cloudflare!, c, shortNamesIn(connectors, t.id), zones).rule)
        .flatMap(r => (r ? [{ hostname: r.hostname, service: r.service, tunnel: t.id }] : []))
    ),
  ];
  const paths = pathsOf(c, hosts, connectors).filter(p => p.to);
  const strangers = connectors.filter(x => x.replicas > 0 && !d.tunnels.some(t => t.id === x.tunnelId));
  const blind = d.connectors === null;

  /** What is shown stays what is sent, also if the page reads the cluster again meanwhile. */
  const show = (p: Plan) => setPlan({ plan: p, c });
  const allow = (p: Path) => show({ title: `Let the tunnel reach ${p.hostname}`, button: 'Allow', make: now => planAllow(now, p) });
  const blockPlan = (x: Cluster, ns: string): Plan => {
    const warnings = ['Load balancers, ingress controllers and monitoring in other namespaces are cut off from it as well, unless a rule allows them.'];
    if (strangers.length) warnings.push(`The cloudflared ${unique(strangers.map(at))} serves a tunnel that is not on this page. Its hostnames are not known here, so they are not checked.`);
    if (ns === 'headlamp' && !throughTunnel(window.location.hostname, d.routes)) warnings.push('You did not open this page through one of these hostnames. If this is the Headlamp in namespace headlamp, you may lose it.');
    return { title: '', button: 'Block', keep: effect(x, planBlock(x, ns, []), paths).closed, warnings, make: (now, keep) => planBlock(now, ns, keep) };
  };
  const close = (changed: boolean) => {
    setPlan(null);
    setDraft(null);
    if (changed) void d.refreshCluster();
  };

  const names = Object.keys(c.namespaces).sort((a, b) => a.localeCompare(b));
  const used = names.filter(n => n === from || n === to || c.netpols.some(p => p.metadata.namespace === n) || paths.some(p => p.to!.namespace === n || p.from.namespace === n));
  const filtered = !!(from || to || action);
  const groups = (all ? names : used)
    .map(ns => ({ ns, into: rowsOf(c, ns, 'Ingress'), out: rowsOf(c, ns, 'Egress') }))
    .map(g => ({
      ...g,
      rows: [...g.into, ...g.out].filter(r => inZone(r.zones.from, from) && inZone(r.zones.to, to) && (!action || (action === 'Half' ? !!r.otherSide : r.action === action))),
    }))
    .filter(g => g.rows.length);
  const foreign = unchecked(c);
  const filter = (label: string, value: string, set: (v: string) => void, options: [string, string][]) => (
    <TextField select size="small" label={label} value={value} onChange={e => set(e.target.value)} sx={{ minWidth: 170 }} InputLabelProps={{ shrink: true }} SelectProps={{ displayEmpty: true, SelectDisplayProps: { 'aria-label': `Show ${label}` } }}>
      {options.map(([v, text]) => (
        <MenuItem key={v} value={v}>
          {text}
        </MenuItem>
      ))}
    </TextField>
  );
  const zoneOptions: [string, string][] = [['', 'Anywhere'], [INTERNET_ZONE, 'Internet'], ...names.map((n): [string, string] => [n, n])];

  /** Would something of somebody else still block it? */
  const stillBlocked = (ns: string, d: Direction) => rowsOf(after(c!, planUnblock(c!, ns, d)), ns, d).some(x => x.action === 'Block');

  function ruleRow(ns: string, r: Row, all: Row[]) {
    const { allows } = inShort(all);
    const under = r.action === 'Block' && all.some(x => x.index !== null);
    const block = r.action === 'Block';
    const beaten = r.beatenBy?.metadata.name;
    const colour = beaten ? 'divider' : block ? 'error.main' : r.otherSide?.all ? 'warning.main' : 'success.main';
    const note = beaten
      ? block
        ? `No effect: ${beaten} allows everything`
        : `Changes nothing: ${beaten} already allows this`
      : block
      ? allows
        ? `The ${allows > 1 ? `${allows} Allow rules win` : 'Allow rule wins'} over this; the rest is blocked`
        : 'No rule gets past this'
      : '';
    const [policy] = r.policies;
    const into = r.direction === 'Ingress';
    const half = r.otherSide?.all;
    const waiting = r.otherSide?.apps.map(a => `${a.name} in ${a.namespace}`) ?? [];
    return (
      <TableRow key={`${r.direction} ${r.action} ${policy?.metadata.name ?? ''} ${r.index}`} data-rule={`${ns} ${r.direction} ${r.action} ${policy?.metadata.name ?? ''} ${r.index ?? ''}`.trim()} data-beaten={beaten} hover>
        <TableCell sx={{ whiteSpace: 'nowrap', borderLeft: 4, borderLeftColor: colour }}>
          <Box component="span" sx={{ pl: under ? 2 : 0, opacity: beaten ? 0.5 : 1 }}>
            {under && '↳ '}
            {stateLabel(half ? 'Half open' : r.action)}
          </Box>
        </TableCell>
        <TableCell>{into ? 'In' : 'Out'}</TableCell>
        <EndCell ends={r.from} />
        <EndCell ends={r.to} />
        <TableCell sx={{ whiteSpace: 'nowrap' }}>{r.ports === 'any' ? 'Any' : r.ports}</TableCell>
        <TableCell>
          {r.policies.length
            ? r.policies.map((p, i) => (
                <span key={p.metadata.name}>
                  {i > 0 && ', '}
                  {policyLink(p)}
                </span>
              ))
            : 'No policy'}
          {note && (
            <Typography variant="body2" color="text.secondary">
              {note}
            </Typography>
          )}
          {waiting.length > 0 && (
            <Typography variant="body2" color="text.secondary">
              Still blocked {into ? 'going out of' : 'coming into'} {waiting.length > 3 ? `${waiting.length} apps` : waiting.join(', ')}
            </Typography>
          )}
        </TableCell>
        <TableCell align="right" sx={{ whiteSpace: 'nowrap', py: 0.25 }}>
          {half && (
            <Button size="small" onClick={() => show({ title: 'Open the other side too', button: 'Allow', make: now => planOtherSide(now, policy, r.direction, r.index!) })}>
              Open fully
            </Button>
          )}
          {r.index !== null && (
            <>
              <Button size="small" onClick={() => setDraft({ action: 'Allow', from: null, to: null, edit: { policy, direction: r.direction, index: r.index!, own: (into ? r.to : r.from)[0] } })}>
                Edit
              </Button>
              <Button size="small" color="error" onClick={() => show({ title: `Remove this rule from ${policy.metadata.name}?`, button: 'Remove', danger: true, make: now => [withoutRule(now, policy, r.direction, r.index!)] })}>
                Remove
              </Button>
            </>
          )}
          {r.index === null && into && r.action === 'Allow' && !NO_BLOCK.includes(ns) && (
            <Button size="small" disabled={blind} onClick={() => setDraft({ action: 'Block', from: null, to: { zone: 'namespace', namespace: ns, app: '' } })}>
              Block
            </Button>
          )}
          {r.action === 'Block' && planUnblock(c!, ns, r.direction).length > 0 && (r.policies.some(isBlock) || !stillBlocked(ns, r.direction)) && (
            <Button size="small" onClick={() => show({ title: into ? `Stop blocking what comes into ${ns}?` : `Stop blocking what goes out of ${ns}?`, button: 'Stop blocking', make: now => planUnblock(now, ns, r.direction) })}>
              Stop blocking
            </Button>
          )}
        </TableCell>
      </TableRow>
    );
  }

  return (
    <>
      <SectionBox title="Published hostnames">
        <Stack spacing={1}>
          {blind && <Alert severity="warning">Which cloudflared runs where could not be read, so nothing can be said about the hostnames.</Alert>}
          <Table size="small" sx={{ '& td': { verticalAlign: 'top' } }}>
            <TableHead>
              <TableRow>
                {['Hostname', 'Comes in through', 'Goes to', 'Port', 'State', ''].map((h, i) => (
                  <TableCell key={i}>{h}</TableCell>
                ))}
              </TableRow>
            </TableHead>
            <TableBody>
              {paths.map(p => (
                <TableRow key={idOf(p)} data-path={`${p.hostname} ${at(p.from)}`} hover>
                  <TableCell>{p.hostname}</TableCell>
                  <EndCell ends={[{ app: p.from.name, namespace: p.from.namespace, selector: '' }]} />
                  <EndCell ends={[{ app: p.to!.name, namespace: p.to!.namespace, selector: '' }]} />
                  <TableCell>{/:(\d+)$/.exec(p.service)?.[1]}</TableCell>
                  <TableCell>
                    {stateLabel(isBlocked(p) ? 'Blocked' : 'Gets through')}
                    {(['egress', 'ingress'] as const).map(side =>
                      p[side].length ? (
                        <Typography key={side} variant="body2" color="text.secondary" component="div">
                          {side === 'egress' ? `Going out of ${p.from.namespace}` : `Coming into ${p.to!.namespace}`}, by{' '}
                          {p[side].map((x, i) => (
                            <span key={at(x.metadata)}>
                              {i > 0 && ', '}
                              {policyLink(x)}
                            </span>
                          ))}
                        </Typography>
                      ) : null
                    )}
                  </TableCell>
                  <TableCell align="right">
                    {isBlocked(p) && (
                      <Button size="small" variant="outlined" onClick={() => allow(p)}>
                        Allow
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {!paths.length && !blind && <Typography color="text.secondary">No hostname here is served by a cloudflared in this cluster.</Typography>}
        </Stack>
      </SectionBox>
      <SectionBox title="Rules">
        <Stack spacing={1.5}>
          <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
            {filter('From', from, setFrom, zoneOptions)}
            {filter('To', to, setTo, zoneOptions)}
            {filter('Action', action, setAction, [['', 'All'], ['Allow', 'Allow'], ['Block', 'Block'], ['Half', 'Not open on both sides']])}
            {filtered && (
              <Button size="small" onClick={() => (setFrom(''), setTo(''), setAction(''))}>
                Clear
              </Button>
            )}
            <Box sx={{ flexGrow: 1 }} />
            <Button size="small" disabled={!closed.length} onClick={() => setClosed([])}>
              Expand all
            </Button>
            <Button size="small" disabled={groups.every(g => closed.includes(g.ns))} onClick={() => setClosed(names)}>
              Collapse all
            </Button>
            <Button
              variant="contained"
              disabled={blind}
              onClick={() => {
                const start = (z: string): Pick | null => (z === INTERNET_ZONE ? { zone: 'internet' } : z ? { zone: 'namespace', namespace: z, app: '' } : null);
                setDraft({ action: 'Allow', from: start(from), to: start(to) });
              }}
            >
              Add rule
            </Button>
          </Stack>
          <Typography variant="body2" color="text.secondary">
            An Allow always wins over a Block, in any order: Block is what happens to the rest. Inside the cluster both ends have a say, so a connection needs an Allow going out and one coming in
            wherever that end has a Block.
          </Typography>
          <Table size="small" sx={{ '& td': { verticalAlign: 'top' } }}>
            <TableHead>
              <TableRow>
                {['Action', 'Direction', 'From', 'To', 'Port', 'Policy', ''].map((h, i) => (
                  <TableCell key={i}>{h}</TableCell>
                ))}
              </TableRow>
            </TableHead>
            <TableBody>
              {groups.map(({ ns, rows, into, out }) => (
                <Fragment key={ns}>
                  <TableRow data-namespace={ns} sx={{ bgcolor: 'action.hover' }}>
                    <TableCell colSpan={5} sx={{ py: 0 }}>
                      <Button
                        size="small"
                        color="inherit"
                        aria-expanded={!closed.includes(ns)}
                        sx={{ textTransform: 'none', fontWeight: 700, minWidth: 0 }}
                        onClick={() => setClosed(closed.includes(ns) ? closed.filter(n => n !== ns) : [...closed, ns])}
                      >
                        {closed.includes(ns) ? '▸' : '▾'}&nbsp; {ns}
                      </Button>
                      <Summary label="In" rows={into} />
                      <Summary label="Out" rows={out} />
                    </TableCell>
                    <TableCell colSpan={2} align="right" sx={{ py: 0 }}>
                      {planClean(c, ns).length > 0 && (
                        <Button
                          size="small"
                          onClick={() => show({ title: `Remove the policies that our installer or an earlier version of this page put in ${ns}?`, button: 'Remove', danger: true, make: now => planClean(now, ns) })}
                        >
                          Remove the installer&apos;s policies
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                  {!closed.includes(ns) && rows.map(r => ruleRow(ns, r, r.direction === 'Ingress' ? into : out))}
                </Fragment>
              ))}
            </TableBody>
          </Table>
          {!groups.length && <Typography color="text.secondary">No rule matches these filters.</Typography>}
          {foreign.length > 0 && (
            <Typography variant="body2" color="text.secondary">
              Not in this table: Cilium&apos;s own policies {unique(foreign.map(p => p.metadata.name))}. They can block or allow more than is shown here.
            </Typography>
          )}
          {used.length < names.length && (
            <Box>
              <Button size="small" onClick={() => setAll(!all)}>
                {all ? 'Show only namespaces with a policy or a hostname' : `Show all ${names.length} namespaces`}
              </Button>
            </Box>
          )}
        </Stack>
      </SectionBox>
      {plan && <PlanDialog plan={plan.plan} c={plan.c} paths={paths} onClose={close} />}
      {draft && <RuleDialog draft={draft} c={c} paths={paths} blockPlan={blockPlan} onClose={close} />}
    </>
  );
}
