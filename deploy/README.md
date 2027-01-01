# deploy — Headlamp + Cloudflare Tunnel + Keel in one apply

One bundle, built only from public images:

| Workload | Namespace | Image |
|---|---|---|
| Headlamp, with every plugin in this repo (Cloudflare Tunnel, DigitalOcean, …) | `headlamp` | `ghcr.io/risingtidegroup/headlamp:rtg-main` (this repo) |
| `cloudflare-tunnel-manager`: creates or adopts the cluster's ONE tunnel, writes its token, keeps routes and DNS in step with `TunnelRoute` objects | `cloudflare-tunnel` | `ghcr.io/risingtidegroup/cloudflare-tunnel-manager:main` (this repo, `backends/`) |
| `cloudflared`: the tunnel connector; it carries the traffic | `cloudflare-tunnel` | `cloudflare/cloudflared:latest` (pulled on every pod start) |
| Keel: rolls a Deployment that opted in when its image tag is pushed again | `keel` | `ghcr.io/risingtidegroup/keel-image` by version ([its repo](https://github.com/RisingTideGroup/keel-image)) |

Plus the `TunnelRoute` CRD, the namespaces (restricted Pod Security, default-deny), the network
policies and the Cilium API-server egress.

## Install

[`headlamp-install.ps1`](../installer) does all of this in one run. By hand:

1. Check the cluster runs Cilium: `kubectl get crd ciliumnetworkpolicies.cilium.io`.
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
   3. pick a **tunnel**, or **+ Create a new tunnel** with a name unique in the account;
   4. **Save**.

   A tunnel that already routes hostnames this cluster did not create (EasyPanel's, another
   cluster's) is refused unless you tick **Replace its existing routes**: taking it over
   replaces ALL of its routes and makes this cluster's `cloudflared` one of its connectors.
   Use a new tunnel for anything that is already serving traffic.
4. **Add Tunnel Rule**: subdomain, domain (the zones the token can see), the cluster Service and
   its port. The manager writes the tunnel route and the DNS record, and each rule shows its state:
   Ready, Invalid, or Conflict (the hostname's DNS already points elsewhere; it is left alone).
   Route Headlamp itself first (`headlamp / headlamp`, port `4466`). To put a
   login in front of it, add a Cloudflare Access application for that hostname.
   A rule can publish a Service in any namespace (except the Kubernetes API server's), so give rule access only to people who may
   publish anything in the cluster. If a namespace has its own default-deny NetworkPolicy, it
   needs an ingress allow from `cloudflared` (isolating it in the next step adds one).
5. **Namespace Isolation**: switch it on per namespace to block traffic from every other
   namespace while the tunnel still gets in. It is one NetworkPolicy, `isolate-namespace`, in
   that namespace; outgoing traffic is not limited. Load balancers, ingress controllers and any
   other tunnel's `cloudflared` are blocked too, so move their hostnames to this tunnel first.
6. **Start Tunnel** / **Stop Tunnel** scales `cloudflared` (2 / 0).

Until the manager has written Secret `cloudflared-token`, the `cloudflared` pods wait in
`CreateContainerConfigError` and start by themselves once it exists.

Keel's pod waits the same way until its webhook password exists:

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
| Tunnel (**required**): an existing one by id, or a name to find/create | same, `TUNNEL_ID` or `TUNNEL_NAME` | none |
| Zones a rule may use | same, `TUNNEL_ZONES` (comma-separated) | every zone the token can see |
| Take over a tunnel that already has routes | same, `TUNNEL_ADOPT=replace` | off |
| Reconcile interval | Deployment env `RECONCILE_SECONDS` | `30` |
| Connector replicas | Deployment `cloudflared`, or Start / Stop | `2` |

Applying the bundle by hand starts a stopped tunnel again: `kubectl apply` sets `replicas` back to
2. `headlamp-install.ps1` keeps the current scale.

## Who may use the page

Every action is a Kubernetes API call with the signed-in person's own credentials.
`cluster-admin` has all of it; for anyone else bind both `cloudflare-tunnel-operator` roles:
the Role in `cloudflare-tunnel` (TunnelRoutes; the manager's service proxy; the settings
ConfigMap and token Secret by name, patch only; `cloudflared`'s scale) and the ClusterRole
(listing Services, for the Service picker). Neither can create Secrets or ConfigMaps anywhere.
Namespace Isolation needs cluster-admin.

```bash
kubectl -n cloudflare-tunnel create rolebinding cloudflare-tunnel-operator-<who> --role cloudflare-tunnel-operator --user <who>
kubectl create clusterrolebinding cloudflare-tunnel-operator-<who> --clusterrole cloudflare-tunnel-operator --user <who>
```

Upgrading from a bundle where `cloudflare-tunnel-operator` was one ClusterRole: anyone bound to
it before needs the RoleBinding above as well (`kubectl get clusterrolebindings -o wide | grep
cloudflare-tunnel-operator` lists them).

## Upgrades

The Headlamp tag moves with every build of this repo and the pod pulls `Always`:
`kubectl -n headlamp rollout restart deploy/headlamp` picks up a new build. The manager's
`main` tag works the same way (`kubectl -n cloudflare-tunnel rollout restart deploy/cloudflare-tunnel-manager`).

From a bundle that required the `exposable` label, without kubectl, in Headlamp:

1. **Create / Apply**: replace everything in the editor with this and apply it.

   ```yaml
   apiVersion: networking.k8s.io/v1
   kind: NetworkPolicy
   metadata:
     name: cloudflared-egress
     namespace: cloudflare-tunnel
   spec:
     podSelector:
       matchLabels:
         app.kubernetes.io/name: cloudflared
     policyTypes: [Egress]
     egress:
       - to:
           - ipBlock:
               cidr: 0.0.0.0/0
               except: [10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16]
       - to:
           - namespaceSelector: {}
   ```
2. Restart Deployment `cloudflare-tunnel-manager` (namespace `cloudflare-tunnel`), then `headlamp`.

Headlamp's own hostname keeps working in either order: both the old and the new policy let
`cloudflared` reach it. Leave the `exposable` label on `headlamp` until the manager has restarted.

## Editing

Edit the files here, then regenerate the single file (CI fails if it is stale):

```bash
{ echo "# GENERATED by: kubectl kustomize deploy > deploy/install.yaml — edit the files in deploy/, not this."; kubectl kustomize deploy; } > deploy/install.yaml
```
