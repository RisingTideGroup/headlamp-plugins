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
| **Missing hostnames** | Shown when every `TunnelRoute` disappeared at once. They still work in Cloudflare. **Restore** creates the `TunnelRoute`s again as they were last written; **Remove from Cloudflare** lets them go. Nothing changes until one is picked. | `POST …/tunnelroutes`; manager `POST /api/fix` |
| **Hostnames → Move** | Sends a hostname through another tunnel, without taking it offline: see the [manager](../../backends/cloudflare-tunnel-manager). | `PATCH …/tunnelroutes/<name>`, `spec.tunnel` |
| **Hostnames → Add hostname** | Subdomain (empty = the domain itself, `*` = wildcard), Domain, Tunnel, Service and Internal Port (picked from the cluster's Services), optional path, HTTPS to the Service. Refuses what the manager would mark Invalid. | `POST …/tunnelroutes` |
| **Tunnels** | Each managed tunnel and the `cloudflared` Deployments that serve it, in any namespace: **Start** / **Stop** (names the hostnames that go offline). **Run it here** / **Add another cloudflared** starts the bundle's `cloudflared` if it reads that tunnel's token, else creates `cloudflared-<id>`. **Stop managing** leaves the tunnel in Cloudflare as it is. | `GET /apis/apps/v1/deployments`, `GET …/pods/<name>/log`, `PATCH …/scale`, `POST …/deployments` |
| **Tunnels → Compare** | Pick a tunnel, those running in this cluster first. Its routes in Cloudflare next to what is here; the ticked ones are created as `TunnelRoute`s and the tunnel is managed from then on. It keeps its `cloudflared`, its other routes and its DNS records. Network policies never stop an import. | manager `GET /api/tunnels`, `/api/routes`; `POST …/tunnelroutes` |
| **Tunnels → New tunnel** | Creates one in Cloudflare and starts a `cloudflared` for it. | ConfigMap `cloudflare-tunnel-settings`, `TUNNELS` |
| **Differences from Cloudflare** | Per tunnel, what was added, changed or removed in Cloudflare since the manager last wrote it, and hostnames whose DNS points elsewhere. Nothing changes until a fix is picked. | manager `POST /api/fix`; `…/tunnelroutes` |
| **Config** | The API token (written, never read) and the account. | `PATCH` Secret `cloudflare-api`; ConfigMap `cloudflare-tunnel-settings` |
| **Logs** | Sends what the manager does, and the logs of the `cloudflared` pods in its namespace, to a log collector: its address (in LogBook, the one on the source's page, a source with the channel *JSON over HTTPS*) and an API key (written, never read). **Save** sends a test event and shows the answer. A new address needs the key again. | `PATCH` Secret `cloudflare-api`; ConfigMap `cloudflare-tunnel-settings`; manager `POST /api/logs/test` |
| **Network policies** (tab) | For each hostname and each `cloudflared` that serves it: does it get through to the app, and which policy blocks it. **Allow** adds that one path. Below that, one table of rules like a firewall's: action, direction, from, to, port, policy, with filters. **Add rule** and **Edit** open a form that lists the cluster's namespaces, their apps and the ports these listen on. **Block other namespaces** closes a namespace to everything but its own pods and what its policies let in, and offers to keep the hostnames that this would cut off. | `GET` pods, Deployments, Services, namespaces; `GET/POST/PATCH/DELETE …/networkpolicies` |

Which tunnel somebody's own `cloudflared` runs comes from its pod's log, where it says so when it
starts. If the log no longer has that line, the page says so, and the tunnel can still be picked in
**Compare**.

## Network policies

The tab works on the policies the cluster has, whoever made them. Nothing is enforced until somebody
does it there, and nothing else on the page needs it. It needs `cluster-admin`.

- Every change shows its YAML lines, and which hostnames it opens or cuts off, before it is sent. A
  policy that somebody changed meanwhile is not touched.
- Kubernetes policies have no order and no deny rules, so each rule is an **Allow** row. **Block** is the
  indented row below them, for what no rule allows. A rule that changes nothing, because a wider one
  allows the same, and a **Block** that an allow-all undoes say so. A rule that the policies at its other end still stop reads **Half
  open**; **Open fully** adds the rule that is missing there.
- **Allow** and **Add rule** write to one policy per app that is made here, `rules-<app>`. Policies
  only add up, so it cannot conflict with others, and redeploying those does not remove a rule added
  here. **Edit** and **Remove** change the policy that the rule is in, whoever made it.
- A policy that came from Helm, Argo CD, Flux or `kubectl apply` can be put back as it was by the
  next deployment. The page says so where it can tell; make the change in the source too.
- Only Kubernetes `NetworkPolicy` is evaluated. Cilium's own kinds are named when they could change
  the answer. Services whose addresses are written by hand are left out.
- **Remove the installer's policies** shows where an older `install.yaml`, or the isolation switches
  this page had before, left some. Rules added here go with them where they would be the last policy
  on their pods, since they would then block everything else.

## Files

- `src/api.ts` — every API call (Kubernetes and the manager's), over an injected request
  function (tested in `api.test.ts`).
  Route validation is imported from the manager's `src/rules.ts`, so the form and the manager
  can never disagree.
- `src/network.ts` — what the cluster's network policies allow, and changes to them as plans
  (tested in `network.test.ts`).
- `src/index.tsx` — the page, sidebar entry and route; `src/policies.tsx` — its Network policies
  tab; `src/ui.tsx` — what both use.
- `src/headlamp-plugin.d.ts` — the parts of Headlamp's plugin API used here.
- `build.mjs` / `pluginlib-globals.mjs` — esbuild build mapping React, MUI and the plugin API to
  Headlamp's runtime `pluginLib` global (same toolchain as `do-firewall`: 78 packages, no
  `@kinvolk/headlamp-plugin` CLI).

```bash
npm ci && npm run tsc && npm run lint && npm test && npm run build   # dist/main.js + dist/package.json
```
