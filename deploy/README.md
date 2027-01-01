# deploy — Headlamp + Cloudflare Tunnel + Keel in one apply

One bundle, built only from public images:

| Workload | Namespace | Image |
|---|---|---|
| Headlamp, with every plugin in this repo (Cloudflare Tunnel, DigitalOcean, …) | `headlamp` | `ghcr.io/risingtidegroup/headlamp:rtg-main` (this repo) |
| `cloudflare-tunnel-manager`: finds or creates the cluster's tunnels, keeps their tokens, and keeps routes and DNS in step with `TunnelRoute` objects | `cloudflare-tunnel` | `ghcr.io/risingtidegroup/cloudflare-tunnel-manager:main` (this repo, `backends/`) |
| `cloudflared`: the tunnel connector; it carries the traffic | `cloudflare-tunnel` | `cloudflare/cloudflared:latest` (pulled on every pod start) |
| Keel: rolls a Deployment that opted in when its image tag is pushed again | `keel` | `ghcr.io/risingtidegroup/keel-image` by version ([its repo](https://github.com/RisingTideGroup/keel-image)) |

Plus the `TunnelRoute` CRD and the namespaces. Setup only installs: it adds no network policies, no Pod
Security level and needs no particular network plugin.

## Install

[`headlamp-install.ps1`](../installer) does all of this in one run. By hand:

1. Check that the cluster has no Headlamp, `cloudflared` or Keel in the namespaces above
   (`headlamp-install.ps1` handles those; a plain apply would collide with them).
2. Apply:
   ```bash
   kubectl apply -f https://raw.githubusercontent.com/RisingTideGroup/headlamp-plugins/main/deploy/install.yaml
   ```
   Or, to layer your own changes, use this directory as a kustomize base:
   `https://github.com/RisingTideGroup/headlamp-plugins//deploy?ref=main`.
3. Open Headlamp → **Cloudflare Tunnel** (sidebar), then in **Config**:
   1. paste a Cloudflare **API token** and press **Connect** (permissions: Account →
      Cloudflare Tunnel: Edit; Zone → Zone: Read, DNS: Edit). It is stored in Secret
      `cloudflare-api` and never shown again;
   2. pick the **account**;
   3. **Save account**, then **Compare and import** to manage a tunnel you have, or **New tunnel**
      with a name unique in the account.

   A tunnel you have keeps its `cloudflared`, its routes and its DNS records; the routes you tick are
   created here as `TunnelRoute`s. Hostnames can be moved between tunnels at any time.
4. **Add hostname**: subdomain, domain (the zones the token can see), tunnel, the cluster Service and
   its port. The manager writes the tunnel route and the DNS record, and each hostname shows its state:
   Ready, Waiting, Invalid, or Conflict (the hostname's DNS already points elsewhere; it is left alone).
   Route Headlamp itself first (`headlamp / headlamp`, port `4466`). To put a
   login in front of it, add a Cloudflare Access application for that hostname.
   A rule can publish a Service in any namespace (except the Kubernetes API server's), so give rule
   access only to people who may publish anything in the cluster. If a namespace has network policies
   of its own, they must let `cloudflared` in.
5. **Start** / **Stop** under **Tunnels** scales `cloudflared` (2 / 0).

Until the manager has written Secret `cloudflared-token`, the `cloudflared` pods wait in
`CreateContainerConfigError` and start by themselves once it exists.

Keel's pod waits the same way until its webhook login exists. Set it under **Auto-updates (Keel)** →
**Webhook login**, or by hand:

```bash
kubectl -n keel patch secret keel-auth \
  -p "{\"stringData\":{\"BASIC_AUTH_USER\":\"keel\",\"BASIC_AUTH_PASSWORD\":\"$(openssl rand -hex 24)\"}}"
```

Keel may update no Deployment until a Role in that app's namespace names it (see `keel.yaml`).

Without the UI, fill in the (empty) Secret and ConfigMap the bundle ships:

```bash
kubectl -n cloudflare-tunnel patch secret cloudflare-api -p '{"stringData":{"CLOUDFLARE_API_TOKEN":"<token>"}}'
kubectl -n cloudflare-tunnel patch configmap cloudflare-tunnel-settings \
  -p '{"data":{"CLOUDFLARE_ACCOUNT_ID":"<32-hex account id>","TUNNEL_NAME":"<unique name>"}}'
```

## Settings

All read live by the manager every pass (no restart). The bundle ships both objects empty (no
data field), so re-applying it never resets what was saved.

| Setting | Where | Default |
|---|---|---|
| API token (**required**) | Secret `cloudflare-api`, `CLOUDFLARE_API_TOKEN` | none |
| Account (**required**) | ConfigMap `cloudflare-tunnel-settings`, `CLOUDFLARE_ACCOUNT_ID` | none |
| Tunnels (**required**): existing ones by id, or names to find/create | same, `TUNNELS` ([format](../backends/cloudflare-tunnel-manager)), or `TUNNEL_ID` / `TUNNEL_NAME` for one | none |
| Zones a rule may use | same, `TUNNEL_ZONES` (comma-separated) | every zone the token can see |
| Log collector, such as LogBook | Secret `cloudflare-api`, `LOGS`: `{"url": "https://…", "key": "<API key>"}` | off |
| `cloudflared` lines to send there | ConfigMap `cloudflare-tunnel-settings`, `LOG_CLOUDFLARED`: `all`, `problems` or `off` | `all` |
| Reconcile interval | Deployment env `RECONCILE_SECONDS` | `30` |
| Connector replicas | Deployment `cloudflared`, or Start / Stop | `2` |

Applying the bundle by hand starts a stopped tunnel again: `kubectl apply` sets `replicas` back to
2. `headlamp-install.ps1` keeps the current scale.

## Who may use the page

Every action is a Kubernetes API call with the signed-in person's own credentials.
`cluster-admin` has all of it; for anyone else bind both `cloudflare-tunnel-operator` roles:
the Role in `cloudflare-tunnel` (TunnelRoutes; the manager's service proxy; the settings
ConfigMap and token Secret by name, patch only; `cloudflared`'s scale) and the ClusterRole
(listing Services, for the Service picker). Neither can create Secrets or
ConfigMaps anywhere. Starting a second `cloudflared`, seeing those in other namespaces, and network
policies need `cluster-admin`.

```bash
kubectl -n cloudflare-tunnel create rolebinding cloudflare-tunnel-operator-<who> --role cloudflare-tunnel-operator --user <who>
kubectl create clusterrolebinding cloudflare-tunnel-operator-<who> --clusterrole cloudflare-tunnel-operator --user <who>
```

Upgrading from a bundle where `cloudflare-tunnel-operator` was one ClusterRole: anyone bound to
it before needs the RoleBinding above as well (`kubectl get clusterrolebindings -o wide | grep
cloudflare-tunnel-operator` lists them).

## Upgrades

In Headlamp: sidebar → [**Stack upgrade**](../plugins/stack-upgrade) → **Upgrade**. It applies the latest bundle
and restarts what runs an older image; saved settings and scale stay. If the page is not there yet,
restart Deployment `headlamp` once and reload. Do not paste `install.yaml` into Headlamp's Create / Apply: that
replaces whole objects, and empties the saved Cloudflare token.

By hand: the Headlamp tag moves with every build of this repo and the pod pulls `Always`:
`kubectl -n headlamp rollout restart deploy/headlamp` picks up a new build. The manager's
`main` tag works the same way (`kubectl -n cloudflare-tunnel rollout restart deploy/cloudflare-tunnel-manager`).

Bundles until 2026-12-31 also put network policies and a Pod Security level on the three namespaces. Applying
this one drops the Pod Security level; the policies stay, and keep working, until somebody switches them off on
Headlamp's **Cloudflare Tunnel** page or deletes them. By hand, delete
`default-deny` first: without the others it would cut off Headlamp.

```bash
for ns in headlamp cloudflare-tunnel keel; do kubectl -n $ns delete networkpolicy default-deny; done
kubectl -n headlamp delete networkpolicy/allow-dns networkpolicy/ingress-from-cloudflared ciliumnetworkpolicy/headlamp-to-apiserver
kubectl -n keel delete networkpolicy/allow-dns networkpolicy/keel-egress networkpolicy/ingress-from-cloudflared ciliumnetworkpolicy/keel-to-apiserver
kubectl -n cloudflare-tunnel delete networkpolicy/allow-dns networkpolicy/cloudflared-egress networkpolicy/cloudflare-tunnel-manager-egress \
  ciliumnetworkpolicy/cloudflare-tunnel-manager-to-apiserver ciliumnetworkpolicy/cloudflare-tunnel-manager-from-apiserver
```

## Editing

Edit the files here, then regenerate the single file (CI fails if it is stale):

```bash
{ echo "# GENERATED by: kubectl kustomize deploy > deploy/install.yaml — edit the files in deploy/, not this."; kubectl kustomize deploy; } > deploy/install.yaml
```
