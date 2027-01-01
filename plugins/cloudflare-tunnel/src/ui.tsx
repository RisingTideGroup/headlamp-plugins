// What both tabs of the page use.
import { ApiProxy } from '@kinvolk/headlamp-plugin/lib';
import { StatusLabel } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import Alert from '@mui/material/Alert';
import { useState } from 'react';
import { Connector, ManagerStatus, Request, TunnelResult, TunnelRoute } from './api';
import type { Cluster } from './network';

export const request: Request = (path, init) => ApiProxy.request(path, init ?? {});
export const REFRESH_MS = 5000;
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const at = (c: { namespace: string; name: string }) => `${c.namespace}/${c.name}`;
export const cap = (x: string) => x[0].toUpperCase() + x.slice(1);

/** Everything the page shows, read together every few seconds. */
export interface Data {
  status: ManagerStatus;
  /** What the manager said about each tunnel; the first is the default. */
  tunnels: TunnelResult[];
  routes: TunnelRoute[];
  /** null: they could not be listed. */
  connectors: Connector[] | null;
  cluster: Cluster | null;
  refresh: () => Promise<void>;
  /** Read the Services, pods and policies again now, not only every half a minute. */
  refreshCluster: () => Promise<void>;
}
/** The id of the tunnel a route goes through. */
export const tunnelOf = (d: Data, r: { tunnel: string }) => r.tunnel || d.tunnels[0]?.id || '';
export const nameOf = (d: Data, id: string) => d.tunnels.find(t => t.id === id)?.name || id || 'no tunnel';

/** Runs what a button does: one at a time, with its question before and its error after. */
export function useAction(refresh: () => Promise<void>) {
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

export function stateLabel(state: string, title?: string) {
  const status =
    ['Ready', 'Running', 'Connected', 'Gets through', 'Allow'].includes(state)
      ? 'success'
      : ['Pending', 'Waiting', 'Starting', 'Degraded', 'Likely blocked', 'Half open', 'Unknown'].includes(state) || / Cloudflare$| elsewhere$/.test(state)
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

/** The namespace that short Service names belong to, if there is only one answer. */
export const shortNamesIn = (connectors: Connector[], tunnelId: string): string => {
  const all = [...new Set(connectors.filter(c => c.tunnelId === tunnelId && !c.ours).map(c => c.namespace))];
  return all.length === 1 ? all[0] : '';
};
