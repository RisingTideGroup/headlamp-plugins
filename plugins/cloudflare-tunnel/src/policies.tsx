// The Network policies tab: whether each hostname's tunnel can reach its app, and for each namespace
// what can connect to it and what it can connect to, by which policy. Changes show their YAML first.
import { Loader, SectionBox } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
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
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import Typography from '@mui/material/Typography';
import { useState } from 'react';
import { throughTunnel, toRule } from './api';
import { accessOf, apply, blockOf, Change, Cluster, deployedBy, diffOf, Direction, effect, isBlocked, NO_BLOCK, Path, pathsOf, planAllow, planBlock, planClean, planUnblock, withoutRule } from './network';
import { at, cap, Data, message, request, shortNamesIn, stateLabel, tunnelOf } from './ui';

const idOf = (p: Path) => `${p.hostname} ${p.service} ${at(p.from)}`;
const LEFT = { display: 'block', textAlign: 'left', px: 0 };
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
  make: (c: Cluster, keep: Path[]) => Change[];
}

/** What would change, line by line, and what that does to the hostnames. Nothing is sent before the last button. */
function PlanDialog({ plan, c, paths, onClose }: { plan: Plan; c: Cluster; paths: Path[]; onClose: (done: boolean) => void }) {
  // As it was when this was opened: what is shown is what is sent.
  const [seen] = useState(c);
  const [dropped, setDropped] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keep = plan.keep ?? [];
  const changes = plan.make(seen, keep.filter(p => !dropped.includes(idOf(p))));
  const { closed, opened } = effect(seen, changes, paths);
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
        <Stack spacing={1.5}>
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

/** One direction of a namespace: a line per rule, and what no policy limits. */
function AccessCell({ c, namespace, direction, onRemove }: { c: Cluster; namespace: string; direction: Direction; onRemove: (policy: any, index: number) => void }) {
  const a = accessOf(c, namespace, direction);
  const into = direction === 'Ingress';
  const anything = into ? 'Anything in the cluster' : 'Anything';
  return (
    <TableCell sx={{ verticalAlign: 'top' }}>
      {a.anything && (
        <Typography variant="body2">
          {anything}
          {a.limited.length > 0 && ` ${into ? 'to' : 'from'} ${a.open.join(', ')}`}
        </Typography>
      )}
      {a.rules.map(r => (
        <Typography key={`${r.policy.metadata.name} ${r.index}`} variant="body2" component="div">
          {r.index === null ? (a.rules[0].index === null ? 'Nothing' : 'Nothing else') : /^(any|every|the|this|namespaces) ?/.test(r.peers) ? cap(r.peers) : r.peers}
          {r.ports && `, port ${r.ports}`}
          <Typography component="span" variant="body2" color="text.secondary">
            {' '}
            {into ? 'to' : 'from'} {r.pods}, by {policyLink(r.policy)}
          </Typography>
          {r.index !== null && (
            <Button size="small" sx={{ py: 0, minWidth: 0 }} aria-label={`Remove rule ${r.index + 1} of ${r.policy.metadata.name}`} onClick={() => onRemove(r.policy, r.index!)}>
              Remove
            </Button>
          )}
        </Typography>
      ))}
    </TableCell>
  );
}

export function PoliciesTab({ d }: { d: Data }) {
  const [plan, setPlan] = useState<Plan | null>(null);
  const [all, setAll] = useState(false);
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

  const allow = (p: Path) =>
    setPlan({ title: `Let the tunnel reach ${p.hostname}`, button: 'Allow', make: now => planAllow(now, p) });
  const block = (ns: string) => {
    const warnings = ['Load balancers, ingress controllers and monitoring in other namespaces are cut off from it as well, unless a policy lets them in.'];
    if (strangers.length) warnings.push(`The cloudflared ${unique(strangers.map(at))} serves a tunnel that is not on this page. Its hostnames are not known here, so they are not checked.`);
    if (ns === 'headlamp' && !throughTunnel(window.location.hostname, d.routes)) warnings.push('You did not open this page through one of these hostnames. If this is the Headlamp in namespace headlamp, you may lose it.');
    setPlan({
      title: `Block other namespaces from ${ns}?`,
      button: 'Block',
      keep: effect(c, planBlock(c, ns, []), paths).closed,
      warnings,
      make: (now, keep) => planBlock(now, ns, keep),
    });
  };
  const remove = (policy: any, direction: Direction, index: number) =>
    setPlan({ title: `Remove this rule from ${policy.metadata.name}?`, button: 'Remove', danger: true, make: () => [withoutRule(policy, direction, index)] });

  const names = Object.keys(c.namespaces).sort((a, b) => a.localeCompare(b));
  const busyOnes = names.filter(n => c.netpols.some(p => p.metadata.namespace === n) || paths.some(p => p.to!.namespace === n || p.from.namespace === n));
  const foreign = c.cilium.filter(p => paths.some(x => x.unsure.includes(p.metadata.name)) || !p.metadata.namespace);

  return (
    <>
      <SectionBox title="Can each tunnel reach its app?">
        <Stack spacing={1}>
          {foreign.length > 0 && (
            <Alert severity="warning">
              This cluster also has policies of Cilium&apos;s own kind, which this page does not check: {unique(foreign.map(p => p.metadata.name))}. They can block or allow more than is shown here.
            </Alert>
          )}
          {blind && <Alert severity="warning">Which cloudflared runs where could not be read, so nothing can be said about the hostnames.</Alert>}
          <Table size="small">
            <TableHead>
              <TableRow>
                {['Hostname', 'App', 'Served by', '', ''].map((h, i) => (
                  <TableCell key={i}>{h}</TableCell>
                ))}
              </TableRow>
            </TableHead>
            <TableBody>
              {paths.map(p => (
                <TableRow key={idOf(p)} data-path={`${p.hostname} ${at(p.from)}`}>
                  <TableCell>
                    {p.hostname}
                    {isBlocked(p) && (
                      <Typography variant="body2" color="text.secondary" component="div">
                        Blocked by{' '}
                        {[...p.egress, ...p.ingress].map((x, i) => (
                          <span key={at(x.metadata)}>
                            {i > 0 && ', '}
                            {policyLink(x)} in {x.metadata.namespace}
                          </span>
                        ))}
                      </Typography>
                    )}
                  </TableCell>
                  <TableCell>{at(p.to!)}</TableCell>
                  <TableCell>{at(p.from)}</TableCell>
                  <TableCell>{stateLabel(isBlocked(p) ? 'Blocked' : 'Gets through')}</TableCell>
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
      <SectionBox title="Namespaces">
        <Stack spacing={1}>
          <Typography variant="body2">
            Without a policy, every pod can connect to every other. <b>Block other namespaces</b> only closes: from then on a namespace takes connections from its own pods, and from what
            its policies below let in. To change more than one rule, open the policy by its name.
          </Typography>
          <Table size="small">
            <TableHead>
              <TableRow>
                {['Namespace', 'Can connect to it', 'It can connect to'].map(h => (
                  <TableCell key={h}>{h}</TableCell>
                ))}
              </TableRow>
            </TableHead>
            <TableBody>
              {(all ? names : busyOnes).map(ns => {
                const open = accessOf(c, ns, 'Ingress');
                const clean = planClean(c, ns);
                return (
                  <TableRow key={ns} data-namespace={ns}>
                    <TableCell sx={{ verticalAlign: 'top' }}>
                      <Typography variant="body2">
                        <b>{ns}</b>
                      </Typography>
                      {blockOf(c, ns).length > 0 ? (
                        <Button size="small" sx={LEFT} onClick={() => setPlan({ title: `Stop blocking other namespaces from ${ns}?`, button: 'Stop blocking', make: now => planUnblock(now, ns) })}>
                          Stop blocking
                        </Button>
                      ) : (
                        !NO_BLOCK.includes(ns) &&
                        open.anything && (
                          <Button size="small" sx={LEFT} disabled={blind} onClick={() => block(ns)}>
                            Block other namespaces
                          </Button>
                        )
                      )}
                      {clean.length > 0 && (
                        <Button
                          size="small"
                          sx={LEFT}
                          onClick={() =>
                            setPlan({ title: `Remove the policies that our installer or an earlier version of this page put in ${ns}?`, button: 'Remove', danger: true, make: now => planClean(now, ns) })
                          }
                        >
                          Remove the installer&apos;s policies
                        </Button>
                      )}
                    </TableCell>
                    <AccessCell c={c} namespace={ns} direction="Ingress" onRemove={(p, i) => remove(p, 'Ingress', i)} />
                    <AccessCell c={c} namespace={ns} direction="Egress" onRemove={(p, i) => remove(p, 'Egress', i)} />
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          {busyOnes.length < names.length && (
            <Box>
              <Button size="small" onClick={() => setAll(!all)}>
                {all ? 'Show only those with a policy or a hostname' : `Show all ${names.length} namespaces`}
              </Button>
            </Box>
          )}
        </Stack>
      </SectionBox>
      {plan && (
        <PlanDialog
          plan={plan}
          c={c}
          paths={paths}
          onClose={changed => {
            setPlan(null);
            if (changed) void d.refreshCluster();
          }}
        />
      )}
    </>
  );
}
