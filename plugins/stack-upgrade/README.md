# stack-upgrade (Headlamp plugin)

Upgrades a cluster that [`deploy/install.yaml`](../../deploy) was installed on (by
[`headlamp-install.ps1`](../../installer) or by hand), from Headlamp itself.

**Where:** sidebar → **Stack upgrade** (`/c/<cluster>/stack-upgrade`). It lists what differs from the
latest build, and **Upgrade** applies it.

**The first time**, on a cluster whose Headlamp has no such page: open Deployment `headlamp` in
namespace `headlamp` (`rtg-headlamp` if the installer named it so), press **Restart**, and reload.

It has no backend. The browser asks GitHub for the last Build run on `main` that passed, and for that
commit's `deploy/install.yaml`; the cluster calls are Kubernetes API calls with the signed-in person's own
credentials, who needs `cluster-admin`.

| What | How |
|---|---|
| Definitions, rights, Services, Deployments | Server-side apply of the bundle. What the bundle does not set stays (`keel.sh/*` annotations, say). A value somebody changed here that the bundle does set goes back to the bundle's; the list marks it. |
| Secrets and ConfigMaps shipped empty | Created if missing, never touched otherwise: saved tokens, tunnel settings and Keel's password stay. |
| Scale | Kept, so a stopped tunnel stays stopped. |
| Our images (`rtg-main`, `main`) | Their tags move, so a Deployment whose pods started before the build was published is restarted to pull it. |
| `cloudflared:latest` | Not restarted for a newer image; each pod start pulls it. |
| Parts that do not run here, or are not ours | Left alone. Names the installer changed (`headlamp-cloudflared`, `rtg-headlamp`) are kept. |
| Fields a newer bundle dropped | Removed if `kubectl apply` or this page set them, except on Namespaces. |
| Objects a newer bundle dropped | Stay, such as the network policies from before 2027. |

It goes in order (definitions and rights, tunnel manager, Keel and `cloudflared`, Headlamp last), waits
for each Deployment to run, and stops at the first failure. Running it again continues. A
Headlamp that runs outside the cluster, such as in EasyPanel, is not part of it: redeploy that one there.

GitHub allows 60 lookups an hour from one address; each check uses one.

```bash
npm ci && npm run tsc && npm run lint && npm test && npm run build   # dist/main.js + dist/package.json
KUBEBUILDER_ASSETS=<folder with etcd, kube-apiserver, kubectl> npm test   # also whole upgrades from older bundles
```
