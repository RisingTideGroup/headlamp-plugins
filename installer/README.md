# headlamp-install.ps1: the whole stack on a new cluster, in one run

Installs [`deploy/install.yaml`](../deploy) (Headlamp with our plugins, the Cloudflare Tunnel,
Keel) and publishes Headlamp at a hostname behind a Cloudflare Access login.

Needs `kubectl` (`winget install -e --id Kubernetes.kubectl`), and `doctl` if the kubeconfig came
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
   Skipped without a token, or if the firewall is off.
3. Checks before changing the cluster: admin rights, Cilium, a ready node, no other Headlamp,
   `cloudflared` or Keel in the bundle's places, the hostname's Cloudflare zone, and that no other
   cluster has the tunnel's name.
4. Installs, and generates Keel's webhook password.
5. Creates the Access application, then the route. The tunnel manager creates the tunnel and DNS.
6. Opens the URL from outside. If Headlamp answers without a login, it withdraws the hostname
   again and stops.

Run it again to update to the newest bundle, or to finish a run that stopped. It keeps the tunnel
settings, Keel's password, an existing Access application, and a stopped tunnel stays stopped.

## Tokens

Typed at a hidden prompt or taken from the environment; never a parameter, never printed.

| Variable | Permissions | Kept? |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Account: Cloudflare Tunnel Edit; Zone: Zone Read, DNS Edit | In Secret `cloudflare-api`, for the tunnel manager |
| `CLOUDFLARE_ACCESS_TOKEN` | Account: Access: Apps and Policies Edit | No. Asked for only if the first token may not do this |
| `DIGITALOCEAN_ACCESS_TOKEN` | `kubernetes:read`, `kubernetes:update`, `nat_gateway:read` | No |

A tunnel token is not needed: the manager creates the tunnel and writes that token itself.

## Parameters

`-Kubeconfig`, `-Context`, `-Hostname` (`none` installs without publishing), `-Allow`, `-Tunnel`
answer the questions in advance; `-Yes -Context <name>` skips the confirmations. `-Ref` installs
the bundle of another branch, tag or commit than `main`. Run from a clone of this repo, it installs
the clone's `deploy/install.yaml`.

## Test

`installer/test.ps1 -Assets <folder with etcd, kube-apiserver and kubectl>` (the `envtest` archive
of kubernetes-sigs/controller-tools).
