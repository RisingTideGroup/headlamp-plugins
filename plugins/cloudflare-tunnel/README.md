# cloudflare-tunnel (Headlamp plugin)

A Headlamp page for [cloudflare-tunnel-manager](../../backends/cloudflare-tunnel-manager), which
keeps a cluster's Cloudflare Tunnels in step with its `TunnelRoute` objects. Install both,
with `cloudflared`, from [`deploy/`](../../deploy) in one apply; the page needs the manager.

**Where:** sidebar → **Cloudflare Tunnel** (`/c/<cluster>/cloudflare-tunnel`). Refreshes every 5 seconds.

Every action is an ordinary Kubernetes API call with the signed-in person's own credentials (bind
`cloudflare-tunnel-operator`, or be `cluster-admin`). The browser never holds a saved Cloudflare or
tunnel token.

| Section | What it does | Kubernetes API equivalent |
|---|---|---|
| **Hostnames** | Every `TunnelRoute`: hostname, Service, tunnel, state and what is wrong with it. **Edit**, **Remove** (asks first). Says when a network policy blocks the tunnel's `cloudflared` from the app. | `GET/PATCH/DELETE …/tunnelroutes` |
| **Hostnames → Move** | Sends a hostname through another tunnel, without taking it offline: see the [manager](../../backends/cloudflare-tunnel-manager). | `PATCH …/tunnelroutes/<name>`, `spec.tunnel` |
| **Hostnames → Add hostname** | Subdomain (empty = the domain itself, `*` = wildcard), Domain, Tunnel, Service and Internal Port (picked from the cluster's Services), optional path, HTTPS to the Service. Refuses what the manager would mark Invalid. | `POST …/tunnelroutes` |
| **Tunnels** | Each managed tunnel and the `cloudflared` Deployments that serve it, in any namespace: **Start** / **Stop** (names the hostnames that go offline). **Run it here** / **Add another cloudflared** starts the bundle's `cloudflared` if it reads that tunnel's token, else creates `cloudflared-<id>`. **Stop managing** leaves the tunnel in Cloudflare as it is. | `GET /apis/apps/v1/deployments`, `GET …/pods/<name>/log`, `PATCH …/scale`, `POST …/deployments` |
| **Tunnels → Compare** | Pick a tunnel, those running in this cluster first. Its routes in Cloudflare next to what is here; the ticked ones are created as `TunnelRoute`s and the tunnel is managed from then on. It keeps its `cloudflared`, its other routes and its DNS records. Network policies and isolation never stop an import. | manager `GET /api/tunnels`, `/api/routes`; `POST …/tunnelroutes` |
| **Tunnels → New tunnel** | Creates one in Cloudflare and starts a `cloudflared` for it. | ConfigMap `cloudflare-tunnel-settings`, `TUNNELS` |
| **Differences from Cloudflare** | Per tunnel, what was added, changed or removed in Cloudflare since the manager last wrote it, and hostnames whose DNS points elsewhere. Nothing changes until a fix is picked. | manager `POST /api/fix`; `…/tunnelroutes` |
| **Config** | The API token (written, never read) and the account. | `PATCH` Secret `cloudflare-api`; ConfigMap `cloudflare-tunnel-settings` |
| **Network isolation (optional)** | A switch per app namespace, and for the tunnel, Headlamp and Keel; off until used, and nothing else on the page needs it. On: only its own pods and the namespaces that run a `cloudflared` can connect to it. If a `cloudflared` starts in another namespace later, **Let … in** adds it. Names any other NetworkPolicy there that still lets traffic in (Cilium's own kinds are not checked). Headlamp's cannot be switched on unless the page was opened through a tunnel. The stack's switches need Cilium; all need cluster-admin. | `POST/PATCH/DELETE …/networkpolicies`, `…/ciliumnetworkpolicies` |

Which tunnel somebody's own `cloudflared` runs comes from its pod's log, where it says so when it
starts. If the log no longer has that line, the page says so, and the tunnel can still be picked in
**Compare**.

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
