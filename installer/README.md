# headlamp-install.ps1: the whole stack on a new cluster, in one run

Installs [`deploy/install.yaml`](../deploy) (Headlamp with our plugins, the Cloudflare Tunnel,
Keel) and publishes Headlamp at a hostname.

Needs `kubectl` (`winget install -e --id Kubernetes.kubectl`; if yours has another name or is not on
the PATH, give it with `-Kubectl C:\path\to\it.exe`, or the script asks), and `doctl` if the kubeconfig came
from it. In PowerShell:

```powershell
Invoke-WebRequest -UseBasicParsing https://raw.githubusercontent.com/RisingTideGroup/headlamp-plugins/main/installer/headlamp-install.ps1 -OutFile headlamp-install.ps1
powershell -ExecutionPolicy RemoteSigned -File .\headlamp-install.ps1
```

Windows does not run scripts by default; `-ExecutionPolicy RemoteSigned` allows it for this one
run and changes no setting. If you saved the file with a browser instead, run
`Unblock-File .\headlamp-install.ps1` first. A policy set by your organization still wins. On a
Mac or Linux, use PowerShell 7: `pwsh -File headlamp-install.ps1`.

## What it does

1. Shows the cluster's name and address, and asks if it is the right one.
2. With a DigitalOcean token: finds that cluster by its API address and adds this computer's
   public address and the VPC's NAT gateway to the control-plane firewall. Existing entries stay.
   If the firewall is off, it offers to turn it on with those two addresses; a no leaves it off
   (Headlamp's **DO Firewall** page can turn it on later). Skipped without a token.
3. Checks before changing the cluster: admin rights, a ready node, what is there already (see below),
   the hostname's Cloudflare zone, and that no other cluster has the tunnel's name.
4. Installs, and generates Keel's webhook password.
5. Publishes the hostname: the tunnel manager creates the tunnel and the DNS record.
6. Waits until Cloudflare answers for the URL. It asks the zone's nameservers and Cloudflare directly,
   never this computer's DNS, which would remember a "no such name" for 30 minutes.

The URL is open to the internet. Without a Kubernetes token a visitor gets Headlamp's page, its
plugins and the cluster's version, and nothing else from the cluster. To put a login in front, add
a Cloudflare Access application for the hostname afterwards.

Run it again to finish a run that stopped, or to apply a newer bundle. It keeps the tunnel
settings and Keel's password, a stopped tunnel stays stopped, and nothing restarts unless the
bundle changed. A new build of the Headlamp image needs
`kubectl -n headlamp rollout restart deploy/headlamp`.

## On a cluster that already runs other things

It restricts nothing: no network policies, no Pod Security level. It goes into the namespaces `headlamp`,
`cloudflare-tunnel` and `keel` even if they exist and have other apps in them, and leaves those apps alone.
Where a name is taken, ours uses another, because two objects of one kind cannot share a name in a namespace:

| Taken | Ours |
|---|---|
| Deployment `cloudflared` or Secret `cloudflared-token` | `headlamp-cloudflared`, `headlamp-cloudflared-token` |
| Deployment or Service `headlamp` | `rtg-headlamp` |

On such a cluster, apply newer bundles with this script, not with `kubectl apply`, which would use the usual names.
Two things are shared: if `cloudflare-tunnel` has its own Secret `cloudflare-api` or ConfigMap
`cloudflare-tunnel-settings`, ours adds its keys to it (and replaces `CLOUDFLARE_API_TOKEN` if it has one).
The script stops only if a Deployment `keel/keel` is not Keel, or `cloudflare-tunnel-manager` is not ours.

**An older Keel, in any namespace, is replaced by ours.** Before the last question, the script shows
which Keel it found, which apps it updates, and what does not carry over. `-Yes` replaces it without
asking. On a yes it:

1. saves the old Deployment, and the Service and cluster-wide rights it will delete, to `old-keel-<context>-<time>.json` in the
   current folder (it can contain passwords);
2. stops the old Keel first, because two Keels restart an app twice per release;
3. gives ours the access the old one had to each app that follows Keel, and to its pull secrets, by
   name (the same Role that Headlamp's **Auto-updates (Keel)** page keeps). Apps' own `keel.sh/*`
   settings are not changed, and no app restarts;
4. keeps the old webhook user and password;
5. installs ours, and deletes the old one once ours runs. Only one that is itself called `keel/keel`
   has to go before ours is installed.

Ours always wants the user and password for webhooks, and answers at
`http://keel.keel.svc.cluster.local:9300`; the script says so if that was another address. Our build has
no Helm provider, chat bots, outside notifiers, Pub/Sub or AWS/Google registry logins. It cannot replace
a Keel that shares its Deployment with another container, and stops before changing the cluster.

To bring back the old Keel, pause ours on the Keel page, then `kubectl apply -f old-keel-....json`. If the old
one was itself called `keel/keel`, delete ours first: `kubectl -n keel delete deployment/keel service/keel`.

**A Cloudflare Tunnel keeps running next to ours**, in any namespace. To move a hostname to ours:

1. In Headlamp > **Cloudflare Tunnel**, add a rule for it. It shows Conflict: its DNS still points to the old tunnel.
   If the app's namespace has network policies of its own, allow ingress from pods `cloudflared` in
   namespace `cloudflare-tunnel`; a policy that admits only the old tunnel's namespace blocks ours.
2. In Cloudflare's DNS, edit that record's target to `<id of our tunnel>.cfargotunnel.com` (the page shows
   the id). Edit, do not delete: a missing name can be remembered for 30 minutes. The rule turns Ready within
   about 30 seconds; until then the hostname answers 404.
3. When all are moved, scale the old `cloudflared` to 0.

Do not switch **Config** to the old tunnel instead: the hostnames already on our tunnel, Headlamp's
own included, would show Conflict and stop working.

## Tokens

Typed at a hidden prompt or taken from the environment; never a parameter, never printed.

| Variable | Permissions | Kept? |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Account: Cloudflare Tunnel Edit; Zone: Zone Read, DNS Edit | In Secret `cloudflare-api`, for the tunnel manager |
| `DIGITALOCEAN_ACCESS_TOKEN` | `kubernetes:read`, `kubernetes:update`, `nat_gateway:read` | No |

A tunnel token is not needed: the manager creates the tunnel and writes that token itself.

## Parameters

`-Kubectl`, `-Kubeconfig`, `-Context`, `-Hostname` (`none` installs without publishing) and `-Tunnel` answer
the questions in advance; `-Yes -Context <name>` skips the confirmations, and leaves a firewall
that is off as it is. `-Ref` installs the bundle of another branch, tag or commit than `main`. Run
from a clone of this repo, it installs the clone's `deploy/install.yaml`.

## Test

`installer/test.ps1 -Assets <folder with etcd, kube-apiserver and kubectl>` (the `envtest` archive
of kubernetes-sigs/controller-tools).
