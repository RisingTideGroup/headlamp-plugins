# cloudflare-tunnel (Headlamp plugin)

A Headlamp page for [cloudflare-tunnel-manager](../../backends/cloudflare-tunnel-manager), which
keeps a cluster's ONE Cloudflare Tunnel in step with its `TunnelRoute` objects. Install both,
with `cloudflared`, from [`deploy/`](../../deploy) in one apply; the page needs the manager.

**Where:** sidebar → **Cloudflare Tunnel** (`/c/<cluster>/cloudflare-tunnel`). Refreshes every 5 seconds.

Laid out like EasyPanel's Cloudflare Tunnel screen. Every action is an ordinary Kubernetes API
call with the signed-in person's own credentials (bind `cloudflare-tunnel-operator`, or be
`cluster-admin`). The browser never holds a saved Cloudflare token: it is written, never read.

| Section | What it does | Kubernetes API equivalent |
|---|---|---|
| **Cloudflare Tunnel** | State (Running / Starting / Degraded / Stopped), the tunnel's name and id, the manager's last error. **Start Tunnel** / **Stop Tunnel** scales `cloudflared` to 2 / 0 (Stop asks first). | `PATCH …/deployments/cloudflared/scale` |
| **Config → API Token** | **Connect** / **Replace token** writes the token. | `PATCH` (`POST` only if the bundle's empty one is missing) Secret `cloudflare-api`, `stringData.CLOUDFLARE_API_TOKEN` |
| **Config → Accounts / Account ID** | The accounts the token can act in (or type the id). | manager `GET /api/accounts` via `…/services/http:cloudflare-tunnel-manager:http/proxy` |
| **Config → Tunnels / Tunnel ID** | The account's tunnels, marked *this cluster* or *N routes elsewhere*, or **+ Create a new tunnel**. A tunnel with someone else's routes cannot just be saved; **Compare** opens the takeover below. | manager `GET /api/tunnels?account=` |
| **Compare → Take it over** | Every route of that tunnel, with what it becomes here; per route *Add it here*, *Leave it as it is* or *Remove it*. Then our `cloudflared` joins the tunnel next to the old one, and our own hostnames move over once it is connected. Refuses a tunnel whose routes are in a file beside its `cloudflared`, and waits for Headlamp's isolation to be off. | manager `GET /api/routes`; `POST …/tunnelroutes`; `PATCH …/deployments/<name>` (restart) |
| **Another tunnel in this cluster** | Every other `cloudflared` Deployment, found by its image: **Stop it** / **Start it** (0 / 1). | `PATCH …/deployments/<name>/scale` |
| **Differences from Cloudflare** | What was added, changed or removed in Cloudflare since the manager last wrote it, and hostnames whose DNS points elsewhere. Nothing changes until a fix is picked. | manager `POST /api/fix`; `…/tunnelroutes` |
| **Config → Save** | Saves the settings and runs a pass at once. | `PATCH` (`POST` only if missing) ConfigMap `cloudflare-tunnel-settings`; manager `POST /api/reconcile` |
| **Cloudflare Tunnel Rules** | Each rule: `https://host` (open, copy) → `namespace/service:port`, its state (hover for the manager's message), **Edit**, **Remove** (asks first). | `GET/PATCH/DELETE …/tunnelroutes` |
| **Add Tunnel Rule** | Subdomain (empty = the domain itself, `*` = wildcard), Domain (the allowed zones), Service and Internal Port (picked from the cluster's Services), optional path, HTTPS to the Service. Refuses what the manager would mark Invalid. | `POST …/tunnelroutes` |
| **Network Isolation → App namespaces** | A switch per namespace, off until used. On: only its own pods and the `cloudflare-tunnel` namespace reach it. Names any other NetworkPolicy there that still lets traffic in (Cilium's own kinds are not checked). Needs cluster-admin. | `POST/DELETE …/networkpolicies/isolate-namespace` |
| **Network Isolation → This stack** | The same for the tunnel, Headlamp and Keel, and limits what they can reach (`STACK` in `src/api.ts`). Selects only our own pods. Policies an older `install.yaml` applied show as on; **Update** replaces them. Headlamp's cannot be switched on unless the page was opened through this tunnel. Needs Cilium. | `POST/DELETE …/networkpolicies/rtg-*`, `…/ciliumnetworkpolicies/rtg-*` |

If `cloudflare-tunnel/cloudflared` is somebody's own (no `part-of: headlamp-plugins` label), the page shows, starts and
stops that one, and never changes its token: pick the tunnel it runs.

## Files

- `src/api.ts` — every API call (Kubernetes and the manager's), over an injected request
  function (tested in `api.test.ts`).
  Route validation is imported from the manager's `src/rules.ts`, so the form and the manager
  can never disagree.
- `src/index.tsx` — the page, sidebar entry and route.
- `src/headlamp-plugin.d.ts` — the parts of Headlamp's plugin API used here.
- `build.mjs` / `pluginlib-globals.mjs` — esbuild build mapping React, MUI and the plugin API to
  Headlamp's runtime `pluginLib` global (same toolchain as `do-firewall`: 78 packages, no
  `@kinvolk/headlamp-plugin` CLI).

```bash
npm ci && npm run tsc && npm run lint && npm test && npm run build   # dist/main.js + dist/package.json
```
