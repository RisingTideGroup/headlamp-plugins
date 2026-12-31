# headlamp-install — the whole stack on a new cluster, in one run

Installs [`deploy/install.yaml`](../deploy) (Headlamp with our plugins, the Cloudflare Tunnel,
Keel) and publishes Headlamp at a hostname behind a Cloudflare Access login. One file, no
`kubectl` needed; a kubeconfig that calls `doctl` for its token still needs `doctl`.

```bash
headlamp-install          # asks for everything
```

Download it from [Releases](https://github.com/RisingTideGroup/headlamp-plugins/releases), or
build it: `go build -o headlamp-install ./installer`. The files are not signed. On a Mac or Linux
run `chmod +x <file>` first; on a Mac, `xattr -d com.apple.quarantine <file>` clears the warning.

## What it does

1. Shows the cluster's name and address, and asks if it is the right one.
2. With a DigitalOcean token: finds that cluster by its API address and adds this computer's
   public address and the VPC's NAT gateway to the control-plane firewall. Existing entries stay.
   Skipped without a token, or if the firewall is off.
3. Checks before changing the cluster: admin rights, Cilium, a ready node, no installation made
   another way, the hostname's Cloudflare zone, and that no other cluster has the tunnel's name.
4. Installs, and generates Keel's webhook password.
5. Creates the Access application, then the route. The tunnel manager creates the tunnel and DNS.
6. Opens the URL from outside. If Headlamp answers without a login, it withdraws the hostname
   again and stops.

Run it again to update to the version it was built with, or to finish a run that stopped. It
keeps the tunnel settings, Keel's password, an existing Access application, and the scale of
each Deployment (a stopped tunnel stays stopped).

## Tokens

Typed at a hidden prompt or taken from the environment; never a flag, never printed.

| Variable | Permissions | Kept? |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Account → Cloudflare Tunnel: Edit; Zone → Zone: Read, DNS: Edit | In Secret `cloudflare-api`, for the tunnel manager |
| `CLOUDFLARE_ACCESS_TOKEN` | Account → Access: Apps and Policies: Edit | No. Asked for only if the first token may not do this |
| `DIGITALOCEAN_ACCESS_TOKEN` | `kubernetes:read`, `kubernetes:update`, `nat_gateway:read` | No |

A tunnel token is not needed: the manager creates the tunnel and writes that token itself.

## Without questions

```bash
headlamp-install -yes -context do-nyc1-example -hostname headlamp.example.com -allow @example.com
```

`-hostname none` installs without publishing. `-update-existing` takes over an installation made
with `kubectl apply`; changes made to the bundle's own objects by hand are overwritten.

## Test

```bash
KUBEBUILDER_ASSETS=<folder with etcd and kube-apiserver> go test ./installer
```

Without `KUBEBUILDER_ASSETS` only the unit tests run.
