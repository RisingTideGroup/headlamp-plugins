# cloudflare-tunnel-manager

Keeps the cluster's Cloudflare Tunnels, one or several of one account, in step with its
`TunnelRoute` objects, so nobody needs the Cloudflare dashboard to expose a service.

Each pass (every 30 s, or right after a change in Headlamp):

1. read its settings (ConfigMap `cloudflare-tunnel-settings`) and the API token (Secret
   `cloudflare-api`) — live, so changes need no restart; until both exist it reports what is
   missing and waits;
2. use each tunnel in `TUNNELS`, creating one that is named and does not exist. Whoever's
   `cloudflared` serves it goes on doing so: nothing here starts or stops one. A tunnel whose
   routes are in a file beside its own `cloudflared` is left untouched. What fails for one tunnel
   does not stop the others;
3. for a tunnel with `"run": true`, keep its token in Secret `cloudflared-token`: key `token` for
   the first one, `token-<tunnel id>` for the others. A key never changes to another tunnel. A
   Secret of that name that something else made is never written; the pass stops and says so;
4. read every `TunnelRoute` and build each tunnel's routes from those that go through it
   (`spec.tunnel`, a tunnel id; without one, the first tunnel) — exact hostnames before wildcards,
   longer first, a path before the same host without one, a 404 catch-all last. Rules already in
   Cloudflare keep their place, and one that was added, changed or removed there since the last
   write is left alone and reported as a difference (`POST /api/fix` settles it);
5. make DNS match: create a proxied CNAME to the tunnel where none exists, delete its own
   records whose route is gone;
6. write each route's status: `Ready`, `Waiting` (its DNS has not moved yet, or no `cloudflared` is
   connected to its tunnel), `Invalid` (bad hostname, zone, service or tunnel) or `Conflict` (the
   hostname's DNS points at something that is not managed here).

**When every `TunnelRoute` is gone at once**, nothing is removed from Cloudflare. That happens when their
definition is deleted and installed again, which deletes every route with it. The rules stay, with
their DNS records, and are reported as missing, until each is restored (from what was last written,
kept on Secret `cloudflared-token`) or removed (`POST /api/fix?drop=<key>`). Other routes work as usual
meanwhile. If the routes cannot be read at all, the pass stops and changes nothing.

**Moving a hostname** is changing `spec.tunnel` on its routes. The new tunnel gets the rules first.
On a later pass, once a `cloudflared` is connected to it, the DNS record moves. The old tunnel keeps
the rules for another minute. If nothing serves the new tunnel, the hostname stays where it is.

It also serves a small API for the Headlamp plugin (status, and the accounts, tunnels and zones
the token can see, because api.cloudflare.com does not answer browsers); see `src/server.ts`.
The plugin reaches it only through the Kubernetes API server's service proxy.

**Logs to a collector** (off until set on the page; `src/logs.ts`): its own actions (`hostname.added`,
`hostname.removed`, `dns.created`, `tunnel.failed`, `hostnames.missing`, `pass.failed`, …) and the lines of
every `cloudflared` in its namespace, as JSON lists over HTTPS with an API key, in the fields that
[LogBook](https://github.com/RisingTideGroup/logbook) knows. A problem is sent when it starts, changes and ends
(`….resolved`), not on every pass. Each event has a stable id, so a repeat is recognised. While the collector
cannot be reached, the newest 5,000 events wait in memory. Never sent: `cloudflared`'s debug lines, which hold
request headers, and the query strings of addresses.

Safety:
- **Services are cluster-internal only** (`http(s)`, `tcp`, `ssh`, `rdp` or `smb://<svc>.<ns>.svc.cluster.local:<port>` or
  `http_status:404`), checked by the CRD and again here.
- **DNS ownership:** records it creates carry `managed-by: cloudflare-tunnel-manager`; it deletes
  only records with that comment that point at one of its tunnels. A hand-built record is never
  modified or removed, unless somebody picks **Point it at …** or moves a hostname whose rule is managed here.
- **Credentials:** the Cloudflare API token lives in Secret `cloudflare-api` and is used only
  by this process; its RBAC is limited to reading routes, writing their status, one Secret, and reading the logs of the pods in its namespace.

```bash
npm test        # planning, reconcile and client tests — no network
npm run typecheck
```

Settings (written by the Headlamp plugin, or by kubectl; `src/settings.ts`):

| Where | Key | Meaning |
|---|---|---|
| Secret `cloudflare-api` | `CLOUDFLARE_API_TOKEN` | Account → Cloudflare Tunnel: Edit; Zone → Zone: Read, DNS: Edit |
| ConfigMap `cloudflare-tunnel-settings` | `CLOUDFLARE_ACCOUNT_ID` | The account the tunnels live in |
| same | `TUNNELS` | JSON list: `{"id": "<tunnel id>"}` or `{"name": "<found or created>"}`, plus `"run": true` where a `cloudflared` of this stack may serve it. The first is the default |
| same | `TUNNEL_ID` or `TUNNEL_NAME` | Without `TUNNELS`: a list of one, with `"run": true` |
| same | `TUNNEL_ZONES` | Optional allowlist; empty = every zone the token can see |
| Secret `cloudflare-api` | `LOGS` | Optional log collector: `{"url": "https://…", "key": "<API key>"}` |
| ConfigMap `cloudflare-tunnel-settings` | `LOG_CLOUDFLARED` | `cloudflared`'s lines to send: `all` (default), `problems` or `off` |
| Deployment env | `TOKEN_SECRET_NAME`, `RECONCILE_SECONDS`, `PORT` | Defaults `cloudflared-token`, `30`, `8080` |

- **Manifests:** [`deploy/cloudflare-tunnel-manager.yaml`](../../deploy/cloudflare-tunnel-manager.yaml),
  part of the one-apply bundle with `cloudflared` and Headlamp.
- **Image:** `ghcr.io/risingtidegroup/cloudflare-tunnel-manager`, built and published by this
  repo's workflow.
- **UI:** the Headlamp plugin [`plugins/cloudflare-tunnel`](../../plugins/cloudflare-tunnel)
  (hostnames, tunnels, compare and import). The plugin's form and this manager
  share [`src/rules.ts`](src/rules.ts).
