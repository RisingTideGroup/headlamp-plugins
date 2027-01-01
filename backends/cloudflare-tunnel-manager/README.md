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

Safety:
- **Services are cluster-internal only** (`http(s)`, `tcp`, `ssh`, `rdp` or `smb://<svc>.<ns>.svc.cluster.local:<port>` or
  `http_status:404`), checked by the CRD and again here.
- **DNS ownership:** records it creates carry `managed-by: cloudflare-tunnel-manager`; it deletes
  only records with that comment that point at one of its tunnels. A hand-built record is never
  modified or removed, unless somebody picks **Point it at …** or moves a hostname whose rule is managed here.
- **Credentials:** the Cloudflare API token lives in Secret `cloudflare-api` and is used only
  by this process; its RBAC is limited to reading routes, writing their status, and one Secret.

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
| Deployment env | `TOKEN_SECRET_NAME`, `RECONCILE_SECONDS`, `PORT` | Defaults `cloudflared-token`, `30`, `8080` |

- **Manifests:** [`deploy/cloudflare-tunnel-manager.yaml`](../../deploy/cloudflare-tunnel-manager.yaml),
  part of the one-apply bundle with `cloudflared` and Headlamp.
- **Image:** `ghcr.io/risingtidegroup/cloudflare-tunnel-manager`, built and published by this
  repo's workflow.
- **UI:** the Headlamp plugin [`plugins/cloudflare-tunnel`](../../plugins/cloudflare-tunnel)
  (hostnames, tunnels, compare and import). The plugin's form and this manager
  share [`src/rules.ts`](src/rules.ts).
