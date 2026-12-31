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
3. Checks before changing the cluster: admin rights, Cilium, a ready node, nobody else's apps in
   the namespaces `headlamp`, `cloudflare-tunnel` and `keel`, the hostname's Cloudflare zone, and that no other
   cluster has the tunnel's name.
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

On a cluster that already runs other things, it touches only those three namespaces and the
bundle's own cluster-wide objects. A Headlamp, `cloudflared` or Keel elsewhere stays, and runs
next to these.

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
