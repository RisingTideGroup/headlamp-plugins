# keel (Headlamp plugin)

A Headlamp page for [Keel](https://github.com/RisingTideGroup/keel-image), which restarts an app
when a new image is pushed to its tag.

**Where:** sidebar → **Auto-updates (Keel)** (`/c/<cluster>/keel`). Refreshes every 10 seconds.

It has no backend. Every action is a Kubernetes API call with the signed-in person's own
credentials. It expects Deployment, container and ServiceAccount `keel` in namespace `keel`.

| Action | What it does |
|---|---|
| **Pause / Resume** | Scales Deployment `keel/keel` to 0 / 1. |
| **Webhook login** | Shows, sets or generates the user and password that callers of Keel's webhooks (GitHub, for example) sign in with: `BASIC_AUTH_USER` and `BASIC_AUTH_PASSWORD` in Secret `keel/keel-auth`, also when that Secret is empty or missing. Saving restarts Keel, which reads them only when it starts. Callers with the old login fail until they get the new one. |
| **Turn on / Edit** | Adds the Deployment and its pull secrets, by name, to Role `keel-auto-update` in the app's namespace (bound to Keel's ServiceAccount), then sets the `keel.sh/*` annotations: `policy=force`, `matchTag=true`, `trigger=poll`, `pollSchedule`. With **Always pull the image**, also sets `imagePullPolicy: Always`, which restarts the app once. An app already following versions (`minor`, `glob:…`) keeps that policy. |
| **Turn off** | Sets `keel.sh/policy=never` and takes the app out of the Role; the last one out removes the Role and RoleBinding. |
| **Give access** | Shown when Keel may not update an app that is on; only the Role part of Turn on. |
| **Restart** | `kubectl rollout restart`. |

State is read from the cluster: access from `SubjectAccessReview` (pull secrets are never read), the
last update and history from the `kubernetes.io/change-cause` Keel writes, and errors from the
last hour of Keel's log.

**Who may use it:** `cluster-admin`. Anyone else needs to list and patch Deployments, manage
Roles and RoleBindings, hold what they grant (`update` on the Deployment, `get` on its pull
secrets), read Keel's pods and logs, and create `subjectaccessreviews`; for **Webhook login**, also get,
create and patch Secrets in namespace `keel`.

**Limits**

- **Webhook login** works only if Deployment `keel/keel` takes both values from Secret `keel-auth`, as
  [`deploy/keel.yaml`](../../deploy/keel.yaml) does. Otherwise it says so and changes nothing.
- Deployments only. Keel can also follow StatefulSets, DaemonSets and CronJobs; they are not shown.
- An image pinned to a digest has no tag to follow. Give it a tag first.
- No approvals. Keel's own API wants its password in the `Authorization` header, which the
  Kubernetes API server removes when proxying to a Service, so a page in Headlamp cannot call it.
- If the app is deployed from a file that sets `keel.sh/*` annotations, the next deploy puts the
  file's values back.

```bash
npm ci && npm run tsc && npm run lint && npm test && npm run build   # dist/main.js + dist/package.json
```
