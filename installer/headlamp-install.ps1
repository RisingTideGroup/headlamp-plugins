<#
.SYNOPSIS
Installs Headlamp with our plugins, the Cloudflare Tunnel and Keel (deploy/install.yaml) on a
cluster, and publishes Headlamp at a hostname.

.DESCRIPTION
Asks for whatever is not given. Works in Windows PowerShell 5.1 and PowerShell 7; needs kubectl.
Tokens are typed at hidden prompts or taken from CLOUDFLARE_API_TOKEN and
DIGITALOCEAN_ACCESS_TOKEN. See README.md in this folder.
#>
[CmdletBinding()]
param(
    [string]$Kubectl,                   # name or path of the kubectl program; default: kubectl
    [string]$Kubeconfig,                # default: KUBECONFIG, else .kube\config in your profile
    [string]$Context,                   # default: the kubeconfig's current one
    [string]$Hostname,                  # for Headlamp; "none" installs without publishing it
    [string]$Tunnel,                    # name of the Cloudflare Tunnel to create
    [string]$Ref = 'main',              # branch, tag or commit whose deploy/install.yaml to install
    [switch]$Yes                        # do not ask for confirmation; needs -Context
)
# Keep this file ASCII: Windows PowerShell 5.1 reads it in the computer's own code page.

$ErrorActionPreference = 'Stop'
$OutputEncoding = New-Object Text.UTF8Encoding $false
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$CloudflareApi = 'https://api.cloudflare.com/client/v4'
$DigitalOceanApi = 'https://api.digitalocean.com/v2'
$HeadlampService = 'http://headlamp.headlamp.svc.cluster.local:4466'
$TunnelNs = 'cloudflare-tunnel'
$Workloads = 'headlamp/headlamp', 'cloudflare-tunnel/cloudflare-tunnel-manager', 'cloudflare-tunnel/cloudflared', 'keel/keel'
$WaitSeconds = 300
$Connector = 'cloudflared'               # names of our Deployments; others where these are taken (Select-Names)
$TokenSecret = 'cloudflared-token'
$Headlamp = 'headlamp'
$TheirTunnels = @()                      # what other cloudflareds in the cluster run (Get-TunnelOf)
$Adopted = $null                         # the one of them that Headlamp goes on (Get-Adoption)
$Openings = @()                          # network policies to add, so that it reaches Headlamp (Get-Openings)
$Shared = $false                         # its cloudflared has our Deployment's name and place, so ours is not installed

# --- questions ------------------------------------------------------------------------------

function Read-Value($Question, $Given, $Default, [scriptblock]$Check) {
    # $Check returns what is wrong with a value, or nothing.
    if ($Given) {
        $wrong = & $Check $Given
        if ($wrong) { throw "${Question}: $wrong" }
        return $Given
    }
    while ($true) {
        $text = $Question; if ($Default) { $text += " [$Default]" }
        $value = "$(Read-Host $text)".Trim()
        if (-not $value) { $value = $Default }
        $wrong = & $Check $value
        if (-not $wrong) { return $value }
        Write-Host "  $wrong"
    }
}

function Read-Secret($Question, $Variable, [switch]$Optional) {
    $value = "$([Environment]::GetEnvironmentVariable($Variable))".Trim()
    if ($value) { Write-Host "${Question}: taken from $Variable"; return $value }
    while ($true) {
        $secure = Read-Host "$Question (hidden)" -AsSecureString
        $value = (New-Object Net.NetworkCredential '', $secure).Password.Trim()
        if ($value -or $Optional) { return $value }
    }
}

function Read-Yes($Question) { "$(Read-Host "$Question [y/N]")".Trim() -match '^(y|yes)$' }

function Confirm-Step($Question) {
    if (-not $Yes -and -not (Read-Yes $Question)) { throw 'Stopped. Nothing further was changed.' }
}

function Wait-Until($Seconds, [scriptblock]$Done) {
    $end = (Get-Date).AddSeconds($Seconds)
    while ($true) {
        if (& $Done) { return $true }
        if ((Get-Date) -ge $end) { return $false }
        Start-Sleep -Seconds 3
    }
}

# --- kubectl --------------------------------------------------------------------------------

# The full path of a kubectl given by name (on the PATH) or by path, or nothing if it is not one.
function Find-Kubectl($Name) {
    $ErrorActionPreference = 'Continue'
    $Name = "$Name".Trim().Trim('"', "'")
    if (-not $Name) { return }
    if (Test-Path -LiteralPath $Name -PathType Leaf) { $path = (Resolve-Path -LiteralPath $Name).ProviderPath }
    else { $path = @(Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue)[0].Source }
    if (-not $path) { return }
    try { $said = "$(& $path version --client 2>&1)" } catch { return }
    if ($said -match 'Client Version') { $path }
}

# Runs kubectl on the chosen cluster and returns its output. Secrets go in through $InputText
# (stdin), never as arguments, which other programs on the computer can see.
function Invoke-Kube([string[]]$Arguments, [string]$InputText, [switch]$AllowMissing) {
    $ErrorActionPreference = 'Continue' # 5.1 turns a program's stderr into an exception otherwise
    $all = @('--kubeconfig', $script:Kubeconfig, '--context', $script:Context) + $Arguments
    if ($InputText) {
        # In a UTF-8 console, 5.1 starts a program's stdin with a byte order mark, which kubectl
        # does not accept, unless the console's encoding is one without the mark.
        $console = $null; try { $console = [Console]::InputEncoding; [Console]::InputEncoding = $OutputEncoding } catch { $null = $_ }
        try { $out = $InputText | & $script:KubectlPath $all 2>&1; $code = $LASTEXITCODE }
        finally { if ($console) { try { [Console]::InputEncoding = $console } catch { $null = $_ } } }
    } else { $out = & $script:KubectlPath $all 2>&1; $code = $LASTEXITCODE }
    $err = @($out | Where-Object { $_ -is [Management.Automation.ErrorRecord] } | ForEach-Object { "$_" }) -join "`n"
    $text = @($out | Where-Object { $_ -isnot [Management.Automation.ErrorRecord] }) -join "`n"
    if ($code -ne 0) {
        if ($AllowMissing -and $err -match "\(NotFound\)|the server doesn't have a resource type") { return $null }
        throw "kubectl $($Arguments[0]) failed: $err"
    }
    $text
}

function Get-Object($Kind, $Name, $Namespace, $Selector) {
    $a = @('get', $Kind); if ($Name) { $a += $Name }
    if ($Namespace -eq '*') { $a += '--all-namespaces' } elseif ($Namespace) { $a += '-n', $Namespace }
    if ($Selector) { $a += '-l', $Selector }
    $json = Invoke-Kube ($a + '-o', 'json') -AllowMissing
    if ($json) { $json | ConvertFrom-Json }
}

function Get-Condition($Object, $Type) {
    @($Object.status.conditions | Where-Object { $_.type -eq $Type } | ForEach-Object { $_.status })[0]
}

# Fills keys of a Secret or ConfigMap the bundle ships empty. A raw PUT on purpose: "kubectl
# apply" and "kubectl replace" would record the values as part of the bundle, and applying the
# bundle again would then remove them.
function Set-Data($Kind, $Namespace, $Name, [hashtable]$Values) {
    $o = Get-Object $Kind $Name $Namespace
    if (-not $o.data) { $o | Add-Member -Force data (New-Object PSObject) }
    foreach ($k in $Values.Keys) {
        $v = $Values[$k]
        if ($Kind -eq 'secret') { $v = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v)) }
        $o.data | Add-Member -Force $k $v
    }
    $path = "/api/v1/namespaces/$Namespace/${Kind}s/$Name"
    $null = Invoke-Kube 'replace', '--raw', $path, '-f', '-' -InputText ($o | ConvertTo-Json -Depth 30 -Compress)
}

# Why a Deployment does not run its current version yet; nothing if it does.
function Get-RolloutProblem($Workload) {
    $ns, $name = $Workload -split '/'
    $d = Get-Object deployment $name $ns
    if (-not $d) { return 'missing' }
    $s = $d.status; $want = [int]$d.spec.replicas
    if ($s.observedGeneration -ge $d.metadata.generation -and [int]$s.updatedReplicas -ge $want -and
        [int]$s.availableReplicas -ge $want -and [int]$s.replicas -eq [int]$s.updatedReplicas) { return }
    foreach ($p in (Get-Object pods -Namespace $ns -Selector (@($d.spec.selector.matchLabels.PSObject.Properties | ForEach-Object { "$($_.Name)=$($_.Value)" }) -join ',')).items) {
        foreach ($c in $p.status.containerStatuses) {
            $w = $c.state.waiting
            if ($w.reason -and $w.reason -ne 'ContainerCreating') { return "$($w.reason) $($w.message)".Trim() }
        }
        if ((Get-Condition $p PodScheduled) -eq 'False') { return 'a pod cannot be scheduled' }
    }
    'still starting'
}

function Wait-Rollouts($List) {
    $why = @{}
    $ok = Wait-Until $WaitSeconds {
        $why.Clear()
        foreach ($w in $List) { $p = Get-RolloutProblem $w; if ($p) { $why[$w] = $p } }
        $why.Count -eq 0
    }
    if (-not $ok) { throw "Not running after $WaitSeconds seconds: $(@($why.Keys | ForEach-Object { "$_ ($($why[$_]))" }) -join ', ')" }
}

# --- Cloudflare and DigitalOcean --------------------------------------------------------------

# One API call. The exception carries the HTTP status in Data['Status'], never the token.
function Invoke-Api($Base, $Token, $Method, $Path, $Body) {
    $a = @{ Uri = "$Base$Path"; Method = $Method; Headers = @{ Authorization = "Bearer $Token" }
        ContentType = 'application/json'; MaximumRedirection = 0; TimeoutSec = 30; UseBasicParsing = $true }
    if ($Body) { $a.Body = $Body | ConvertTo-Json -Depth 10 -Compress }
    try { Invoke-RestMethod @a } catch {
        $status = 0; if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
        $why = $_.Exception.Message
        try {
            $j = $_.ErrorDetails.Message | ConvertFrom-Json
            $said = @(@($j.message) + @($j.errors | ForEach-Object { $_.message }) | Where-Object { $_ }) -join '; '
            if ($said) { $why = $said }
        } catch { $null = $_ } # no JSON in the answer: keep the plain message
        $e = New-Object Exception "$Method $($Base -replace '^https?://([^/]+).*', '$1')$(($Path -split '\?')[0]): HTTP $status $why"
        $e.Data['Status'] = $status
        throw $e
    }
}

function Get-CloudflareList($Token, $Path) {
    $sep = '?'; if ($Path.Contains('?')) { $sep = '&' }
    for ($page = 1; ; $page++) {
        $r = Invoke-Api $CloudflareApi $Token GET "$Path${sep}per_page=50&page=$page"
        $r.result
        if ($page -ge [int]$r.result_info.total_pages) { return }
    }
}

function Get-DigitalOceanList($Token, $Path, $Key) {
    for ($page = 1; ; $page++) {
        $r = Invoke-Api $DigitalOceanApi $Token GET "${Path}?per_page=100&page=$page"
        $r.$Key
        if (-not $r.links.pages.next) { return }
    }
}

function ConvertTo-Number($Ip) {
    $a = $null
    if ("$Ip" -notmatch '^\d{1,3}(\.\d{1,3}){3}$' -or -not [Net.IPAddress]::TryParse($Ip, [ref]$a)) { throw "'$Ip' is not an IPv4 address" }
    $n = [uint64]0; foreach ($b in $a.GetAddressBytes()) { $n = $n * 256 + $b }; $n
}

function Test-InRange($Ip, $Cidr) {
    $net, $bits, $null = "$Cidr/32" -split '/'
    $size = [uint64][Math]::Pow(2, 32 - [int]$bits)
    $start = (ConvertTo-Number $net); $start -= $start % $size
    $n = ConvertTo-Number $Ip
    $n -ge $start -and $n -lt $start + $size
}

# The /32 of every address that no entry of the list covers.
function Get-MissingAddress($Allowed, $Addresses) {
    foreach ($ip in @($Addresses | Select-Object -Unique)) {
        foreach ($private in '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/3') {
            if (Test-InRange $ip $private) { throw "$ip is not a public address" }
        }
        if (-not @($Allowed | Where-Object { $_ -and (Test-InRange $ip $_) })) { "$ip/32" }
    }
}

function Get-PublicAddress { "$(Invoke-RestMethod 'https://ipv4.icanhazip.com' -TimeoutSec 15 -UseBasicParsing)".Trim() }

# Adds this computer and the cluster's NAT gateway to the control-plane firewall, and offers to turn
# it on if it is off. The cluster is found by its API address, never by name, so a wrong kubeconfig
# cannot change another cluster. DigitalOcean itself lets in worker nodes that have a public address.
function Open-Firewall($Server) {
    Write-Host "`nOn DigitalOcean, a token lets this script add your address and the cluster's NAT gateway to the"
    Write-Host 'control-plane firewall, and turn it on if it is off. Scopes: kubernetes:read, kubernetes:update, nat_gateway:read. Used once.'
    $token = Read-Secret 'DigitalOcean token, empty to skip' DIGITALOCEAN_ACCESS_TOKEN -Optional
    if (-not $token) { return }
    $address = ([Uri]$Server).Host
    $c = @(Get-DigitalOceanList $token /kubernetes/clusters kubernetes_clusters | Where-Object { $_.endpoint -and ([Uri]$_.endpoint).Host -eq $address })[0]
    if (-not $c) { throw "No DigitalOcean cluster of this token has the API address $address" }
    $on = [bool]$c.control_plane_firewall.enabled

    # Isolated nodes reach the Kubernetes API through the VPC's NAT gateway.
    $nat = @(Get-DigitalOceanList $token /vpc_nat_gateways vpc_nat_gateways |
        Where-Object { $_.state -eq 'ACTIVE' -and @($_.vpcs | ForEach-Object { $_.vpc_uuid }) -contains $c.vpc_uuid } |
        ForEach-Object { $_.egresses.public_gateways } | ForEach-Object { $_.ipv4 } | Where-Object { $_ })
    $me = Get-PublicAddress
    $allowed = @($c.control_plane_firewall.allowed_addresses)
    $add = @(Get-MissingAddress $allowed ($nat + $me))
    if ($on) { Write-Host "$($c.name) ($($c.region)): the firewall is on and allows $($allowed -join ', ')" }
    else { Write-Host "$($c.name) ($($c.region)): the firewall is OFF, so any address can reach the Kubernetes API (a token is still needed)." }
    Write-Host "  This computer: $me"
    $natText = $nat -join ', '; if (-not $nat) { $natText = "none found in the cluster's VPC" }
    Write-Host "  NAT gateway:   $natText"
    if ($on) {
        if (-not $add) { Write-Host 'Already allowed.'; return }
        Confirm-Step "Add $($add -join ', ') and keep the rest?"
    } else {
        $later = "Left off. Headlamp's DO Firewall page can turn it on later."
        if ($c.isolated_workers -and -not $nat) { Write-Host "Its nodes are isolated and no NAT gateway was found, so turning it on would cut them off. $later"; return }
        $only = @($allowed + $add | Where-Object { $_ } | Select-Object -Unique) -join ', '
        if ($Yes -or -not (Read-Yes "Turn it on, allowing only ${only}?")) { Write-Host $later; return }
    }

    # Every write replaces the whole list, so read it again right before.
    $c = (Invoke-Api $DigitalOceanApi $token GET "/kubernetes/clusters/$($c.id)").kubernetes_cluster
    if ([bool]$c.control_plane_firewall.enabled -ne $on) { throw 'The firewall was turned on or off meanwhile; nothing was changed.' }
    $list = @(@($c.control_plane_firewall.allowed_addresses) + $add | Where-Object { $_ } | Select-Object -Unique)
    $null = Invoke-Api $DigitalOceanApi $token PUT "/kubernetes/clusters/$($c.id)" @{
        name = $c.name; control_plane_firewall = @{ enabled = $true; allowed_addresses = $list } }
    Write-Host 'Saved. DigitalOcean can take a few minutes to apply it.'
}

# --- publishing -------------------------------------------------------------------------------

function Find-Zone($Name, $Zones) {
    @($Zones | Where-Object { $Name -eq $_.name -or $Name.EndsWith(".$($_.name)") } | Sort-Object { $_.name.Length } -Descending)[0]
}

# The IPv4 addresses a nameserver itself has for a name, asked over UDP. Never the computer's own DNS:
# asked too early, that remembers "no such name", for 30 minutes on a Cloudflare zone. Nothing if
# there is no answer or it does not come from the nameserver (a network that intercepts DNS).
function Resolve-At($Name, $Server, $Port = 53) {
    $udp = New-Object Net.Sockets.UdpClient
    try {
        $udp.Client.ReceiveTimeout = 3000; $udp.Connect($Server, $Port)
        $id = [byte[]]((Get-Random -Maximum 256), (Get-Random -Maximum 256))
        $q = $id + [byte[]](0, 0, 0, 1, 0, 0, 0, 0, 0, 0)
        foreach ($label in $Name -split '\.') { $q += [byte]$label.Length; $q += [Text.Encoding]::ASCII.GetBytes($label) }
        $q = [byte[]]($q + [byte[]](0, 0, 1, 0, 1)) # end of name, type A, class IN
        $null = $udp.Send($q, $q.Length)
        $from = New-Object Net.IPEndPoint ([Net.IPAddress]::Any), 0
        $a = $udp.Receive([ref]$from)
        if ($a[0] -ne $id[0] -or $a[1] -ne $id[1] -or -not ($a[2] -band 4)) { return } # 4: authoritative
        $found = @(); $at = $q.Length
        for ($n = $a[6] * 256 + $a[7]; $n -gt 0; $n--) {
            while ($a[$at] -and $a[$at] -lt 192) { $at += $a[$at] + 1 }
            if ($a[$at]) { $at += 2 } else { $at++ }
            $size = $a[$at + 8] * 256 + $a[$at + 9]
            if ($a[$at + 1] -eq 1 -and $size -eq 4) { $found += $a[($at + 10)..($at + 13)] -join '.' }
            $at += 10 + $size
        }
        @{ Addresses = $found }
    } catch { $null = $_ } finally { $udp.Close() }
}

# What is wrong with https://<name>/ at this address, or nothing if it answers. The name goes into
# the TLS handshake and the request, so no DNS is involved.
function Get-UrlProblem($Name, $Address, $Port = 443) {
    $tcp = New-Object Net.Sockets.TcpClient; $tls = $null
    try {
        if (-not $tcp.ConnectAsync($Address, $Port).Wait(10000)) { return "no connection to Cloudflare ($Address)" }
        $tcp.ReceiveTimeout = 15000
        $tls = New-Object Net.Security.SslStream $tcp.GetStream()
        $tls.AuthenticateAsClient($Name, $null, [Security.Authentication.SslProtocols]::Tls12, $false)
        $get = [Text.Encoding]::ASCII.GetBytes("GET / HTTP/1.1`r`nHost: $Name`r`nUser-Agent: headlamp-install`r`nConnection: close`r`n`r`n")
        $tls.Write($get, 0, $get.Length)
        $line = "$((New-Object IO.StreamReader $tls).ReadLine())"
        if ($line -notmatch '^HTTP/\S+ (\d{3})') { return 'no HTTP answer' }
        if ([int]$Matches[1] -ge 400) { "HTTP $($Matches[1])" }
    } catch { $_.Exception.GetBaseException().Message } finally { if ($tls) { $tls.Dispose() }; $tcp.Close() }
}

# Waits until the zone's own nameservers have the name and Cloudflare answers for it.
# Returns whether it could look at all.
function Wait-Url($P) {
    $servers = @($P.NameServers | ForEach-Object { try { @([Net.Dns]::GetHostAddresses($_) | Where-Object { $_.AddressFamily -eq 'InterNetwork' })[0].IPAddressToString } catch { $null = $_ } })
    # The zone's own name exists already, so asking for it does no harm on a network that intercepts DNS.
    if (-not $servers -or @($servers | Where-Object { -not (Resolve-At $P.Zone $_) })) { return $false }
    $s = @{ Why = '' }
    $ok = Wait-Until $WaitSeconds {
        $s.Why = "DNS: Cloudflare's nameservers do not have it yet"
        foreach ($server in $servers) { $ip = @((Resolve-At $P.Name $server).Addresses)[0]; if (-not $ip) { return $false } }
        $s.Why = Get-UrlProblem $P.Name $ip
        -not $s.Why
    }
    if (-not $ok) {
        $where = "$TunnelNs/$Connector"; if ($Adopted -and -not $Shared -and -not [int](Get-Object deployment $Connector $TunnelNs).spec.replicas) { $where = $null }
        $why = 'running'
        if ($where) { $w = Get-RolloutProblem $where; if ($w) { $why = $w } } else { $why = "$($Adopted.Where). If it runs, a network policy may keep it from namespace headlamp" }
        throw "https://$($P.Name) is published but does not answer yet. Last answer: $($s.Why). cloudflared: $why. Run this again to check again."
    }
    $true
}

# Everything about the public URL, asked and checked before anything is installed.
function Get-Publication($DefaultTunnel) {
    $name = Read-Value 'Hostname for Headlamp ("none" to skip)' $Hostname '' {
        param($v) if ($v -ne 'none' -and $v -notmatch '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$') { 'Enter a full hostname such as headlamp.example.com' } }
    if ($name -eq 'none') { return }
    $name = $name.ToLower()

    Write-Host "`nThe Cloudflare API token stays in the cluster, for the tunnel manager."
    Write-Host '  Account: Cloudflare Tunnel Edit.  Zone: Zone Read, DNS Edit.'
    $token = Read-Secret 'Cloudflare API token' CLOUDFLARE_API_TOKEN
    $zone = Find-Zone $name @(Get-CloudflareList $token /zones)
    if (-not $zone) { throw "This token sees no Cloudflare zone for $name" }
    $account = $zone.account.id
    if (($name -replace "\.?$([regex]::Escape($zone.name))$", '').Contains('.')) {
        Write-Host "Note: $name is more than one level below $($zone.name). Cloudflare's free certificate covers one level only."
    }

    # The tunnel the cluster already uses, else a new name nobody has: two clusters must not share one.
    Get-Adoption $token $account
    $set = (Get-Object configmap cloudflare-tunnel-settings $TunnelNs).data
    if ($set.CLOUDFLARE_ACCOUNT_ID -and $set.CLOUDFLARE_ACCOUNT_ID -ne $account) { throw "The cluster's tunnel is in another Cloudflare account than $($zone.name)" }
    $tunnelName = Get-SetTunnel $set
    if ($Adopted) { $tunnelName = $Adopted.Name }
    $newTunnel = -not $tunnelName
    if ($newTunnel) {
        $tunnelName = Read-Value 'Name for the new tunnel' $Tunnel $DefaultTunnel {
            param($v)
            if ($v -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$') { return 'Letters, digits, . _ - only, at most 63' }
            $same = @(Get-CloudflareList $token "/accounts/$account/cfd_tunnel?is_deleted=false&name=$v" | Where-Object { $_.name -eq $v })
            if ($same) { "A tunnel named $v exists already; two clusters must not share one" }
        }
    }
    $routeName = $name -replace '\.', '-'
    if ($routeName.Length -gt 60) { $routeName = $routeName.Substring(0, 60).TrimEnd('-') }
    foreach ($r in (Get-Object tunnelroutes.tunnel.risingtidegroup.github.io -Namespace $TunnelNs).items) {
        if ($r.spec.hostname -eq $name -and ($r.spec.service -ne $HeadlampService -or $r.metadata.name -ne $routeName)) {
            throw "$name is already published by TunnelRoute $($r.metadata.name)"
        }
    }
    @{ Name = $name; Token = $token; Account = $account; AccountName = $zone.account.name; Tunnel = $tunnelName
        NewTunnel = $newTunnel; Route = $routeName; Zone = $zone.name; NameServers = @($zone.name_servers) }
}

# The tunnel's settings, then the hostname, then a look from outside.
function Publish-Headlamp($P) {
    $url = "https://$($P.Name)"
    Set-Data secret $TunnelNs cloudflare-api @{ CLOUDFLARE_API_TOKEN = $P.Token }
    if ($P.NewTunnel -and -not $Adopted) { Set-Data configmap $TunnelNs cloudflare-tunnel-settings @{ CLOUDFLARE_ACCOUNT_ID = $P.Account; TUNNEL_NAME = $P.Tunnel } }
    $null = Invoke-Kube 'apply', '-f', '-' -InputText (@{
            apiVersion = 'tunnel.risingtidegroup.github.io/v1alpha1'; kind = 'TunnelRoute'
            metadata = @{ name = $P.Route; namespace = $TunnelNs }
            spec = @{ hostname = $P.Name; service = $HeadlampService } } | ConvertTo-Json -Depth 5 -Compress)

    Write-Host 'Waiting for the tunnel and DNS ...'
    $s = @{ Why = 'the tunnel manager has not answered yet' }
    $ok = Wait-Until $WaitSeconds {
        $status = (Get-Object tunnelroutes.tunnel.risingtidegroup.github.io $P.Route $TunnelNs).status
        if ($status.state -eq 'Ready') { return $true }
        if ($status.state -eq 'Conflict') { throw "$($P.Name) was not published: $($status.message)" }
        if ($status.state) { $s.Why = $status.message; return $false }
        try {
            $m = Invoke-Kube 'get', '--raw', "/api/v1/namespaces/$TunnelNs/services/http:cloudflare-tunnel-manager:http/proxy/api/status" | ConvertFrom-Json
            if ($m.lastPass -and -not $m.lastPass.ok) { $s.Why = $m.lastPass.error }
        } catch {
            $why = Get-RolloutProblem 'cloudflare-tunnel/cloudflare-tunnel-manager'
            if ($why) { $s.Why = "cloudflare-tunnel-manager: $why" }
        }
        $false
    }
    if (-not $ok) { throw "$($P.Name) was not published: $($s.Why)" }

    Write-Host "Waiting for $url ..."
    if (-not (Wait-Url $P)) {
        Write-Host "This network does not let me ask Cloudflare's nameservers, so $url was not checked. Give it a minute before you open it."
    }
}

# deploy/install.yaml: from the clone this script is in, else from GitHub at -Ref. Applying it
# leaves alone what it ships empty (tokens, settings) but would reset each Deployment's scale, so
# the current scale goes in: a stopped tunnel or a paused Keel stays that way.
function Get-Bundle {
    $file = $null; if ($PSScriptRoot) { $file = Join-Path (Split-Path $PSScriptRoot) 'deploy/install.yaml' }
    if ($file -and (Test-Path -LiteralPath $file)) { $yaml = [IO.File]::ReadAllText($file) }
    else {
        $file = "https://raw.githubusercontent.com/RisingTideGroup/headlamp-plugins/$Ref/deploy/install.yaml"
        $yaml = "$(Invoke-RestMethod $file -TimeoutSec 60 -UseBasicParsing)"
    }
    Write-Host "  from $file"
    $parts = foreach ($part in $yaml.Replace("`r`n", "`n") -split '(?m)^---\n') {
        if ($Shared -and $part -cmatch '(?m)^kind: Deployment$' -and $part -cmatch '(?m)^  name: cloudflared$') { continue }
        $part = Rename-Ours $part
        if ($part -match '(?m)^kind: Deployment$') {
            $name = [regex]::Match($part, '(?m)^  name: (\S+)').Groups[1].Value
            $live = Get-Object deployment $name ([regex]::Match($part, '(?m)^  namespace: (\S+)').Groups[1].Value)
            if ($live) { $part = $part -replace '(?m)^  replicas: \d+', "  replicas: $($live.spec.replicas)" }
            # Theirs serves the tunnel. Cloudflare would send ours some of the requests for their hostnames,
            # and an app's network policy may let in only theirs. Start Tunnel in Headlamp starts ours.
            elseif ($Adopted -and $name -eq $Connector) { $part = $part -replace '(?m)^  replicas: \d+', '  replicas: 0' }
        }
        $part
    }
    $parts -join "---`n"
}

# One object of the bundle, under the other names where the usual ones are taken.
function Rename-Ours($Part) {
    $labels = "`$1matchLabels:`n`$1  app.kubernetes.io/part-of: headlamp-plugins`n"
    if ($Part -match "(?m)^  namespace: $TunnelNs$") {
        $Part = $Part -creplace '(?m)\bcloudflared-token$', $TokenSecret -creplace '(?m)^  - cloudflared$', "  - $Connector"
        if ($Connector -ne 'cloudflared' -and $Part -cmatch '(?m)^  name: cloudflared$') { $Part = $Part -creplace '(?m)^  name: cloudflared$', "  name: $Connector" -creplace '(?m)^( +)matchLabels:\n', $labels }
    }
    if ($Headlamp -ne 'headlamp' -and $Part -match '(?m)^  namespace: headlamp$') {
        $Part = $Part -creplace '(?m)^(  name|      serviceAccountName): headlamp$', "`$1: $Headlamp" -creplace '(?m)^( +)matchLabels:\n', $labels
    }
    $Part
}

# Picks names nobody else uses, so that ours can go in next to what is there. Names once picked stay.
function Select-Names($All) {
    $live = @($All | Where-Object { $_.kind -eq 'Deployment' })
    $ids = @($live | ForEach-Object { Get-Id $_ }); $ours = @($live | Where-Object { Test-Ours $_ } | ForEach-Object { Get-Id $_ })
    $token = Get-Object secret cloudflared-token $TunnelNs
    $taken = ($token -and -not $token.metadata.annotations.'tunnel.risingtidegroup.github.io/tunnel-id') -or $ids -contains "$TunnelNs/cloudflared"
    if ($ids -contains "$TunnelNs/headlamp-cloudflared" -or ($taken -and $ours -notcontains "$TunnelNs/cloudflared")) { $script:Connector = 'headlamp-cloudflared'; $script:TokenSecret = 'headlamp-cloudflared-token' }
    $taken = $ids -contains 'headlamp/headlamp' -or (Get-Object service headlamp headlamp)
    if ($ids -contains 'headlamp/rtg-headlamp' -or ($taken -and $ours -notcontains 'headlamp/headlamp')) { $script:Headlamp = 'rtg-headlamp' }
    $script:HeadlampService = "http://$Headlamp.headlamp.svc.cluster.local:4466"
    Set-Workloads
}

function Set-Workloads { $script:Workloads = "headlamp/$Headlamp", "$TunnelNs/cloudflare-tunnel-manager", "$TunnelNs/$Connector", 'keel/keel' }

# The tunnel that a cloudflared runs, read from its tunnel token, or why there is none to read.
# The token itself is a secret and goes nowhere.
function Get-TunnelOf($Workload) {
    $none = @{ Why = 'it does not run with a tunnel token, so its routes are in a file of its own' }
    $c = @(Get-ContainerOf $Workload cloudflared)[0]; if (-not $c) { return @{ Why = 'it does not run cloudflared' } }
    $set = Get-Environment $c $Workload.metadata.namespace
    $token = $set.TUNNEL_TOKEN
    $words = @(@($c.command) + @($c.args) | Where-Object { $_ }) -join ' '
    if ($words -match '--token[= ]\s*["'']?([^\s"'']+)') {
        $token = $Matches[1]
        if ($token -match '^\$[({]?(\w+)[)}]?$') { $token = $set[$Matches[1]] }
    }
    if (-not $token) { return $none }
    try { $t = ConvertFrom-Base64 "$token".Trim() | ConvertFrom-Json } catch { $t = $null }
    if ("$($t.a)" -notmatch '^\w+$' -or "$($t.t)" -notmatch '^[0-9a-fA-F-]{36}$') { return @{ Why = 'its tunnel token cannot be read' } }
    @{ Account = $t.a; Id = "$($t.t)".ToLower(); Name = $t.t }
}

# The id or name of the tunnel the cluster is set to; where it is set to several, the first is the default.
function Get-SetTunnel($Settings) {
    if (-not $Settings.TUNNELS) { return "$($Settings.TUNNEL_NAME)$($Settings.TUNNEL_ID)" }
    $list = $Settings.TUNNELS | ConvertFrom-Json
    "$(@($list)[0] | ForEach-Object { if ($_.id) { $_.id } else { $_.name } })"
}

# Picks the tunnel that Headlamp goes on among those that run here already, in any namespace, and notes why
# others cannot be it. Their cloudflared and its token stay as they are. Without an API token (no hostname
# to publish) Cloudflare is not asked; the manager checks once it has one.
function Get-Adoption($Token, $Account) {
    $set = (Get-Object configmap cloudflare-tunnel-settings $TunnelNs).data
    $isSet = Get-SetTunnel $set
    foreach ($t in $TheirTunnels | Where-Object { -not $_.Why }) {
        if ($isSet -and $isSet -ne $t.Id) { $t.Why = 'the cluster is set to another tunnel'; continue }
        if (-not $isSet -and $t.Stopped) { $t.Why = 'it is stopped'; continue }
        if (-not $Token) { continue }
        if ($t.Account -ne $Account) { $t.Why = 'its tunnel is in another Cloudflare account'; continue }
        try { $cf = (Invoke-Api $CloudflareApi $Token GET "/accounts/$Account/cfd_tunnel/$($t.Id)").result } catch { $t.Why = "Cloudflare does not show its tunnel: $($_.Exception.Message)"; continue }
        if (-not $cf -or $cf.deleted_at) { $t.Why = 'its tunnel was deleted in Cloudflare' }
        elseif ($cf.config_src -eq 'local') { $t.Why = 'its routes are in a file of its own' }
        else { $t.Name = $cf.name }
    }
    $fit = @($TheirTunnels | Where-Object { -not $_.Why })
    $ids = @($fit | ForEach-Object { $_.Id } | Select-Object -Unique)
    if (-not $ids) { return }
    $n = 1
    if ($ids.Count -gt 1) {
        Write-Host "`nTunnels that run here already:"
        for ($i = 1; $i -le $ids.Count; $i++) {
            $same = @($fit | Where-Object { $_.Id -eq $ids[$i - 1] })
            Write-Host "  $i  $($same[0].Name)  ($(@($same | ForEach-Object { $_.Where }) -join ', '))"
            if ($Tunnel -and $same[0].Name, $same[0].Id -contains $Tunnel) { $n = "$i" }
        }
        if ($n -isnot [string]) {
            if ($Yes) { throw 'Several tunnels run here. Name the one for Headlamp with -Tunnel; nothing was installed' }
            $n = Read-Value "Number of the tunnel for Headlamp (`"new`" makes one)" '' '' { param($v) if ($v -ne 'new' -and ($v -notmatch '^\d{1,3}$' -or [int]$v -lt 1 -or [int]$v -gt $ids.Count)) { "1 to $($ids.Count), or new" } }
        }
    }
    if ($n -eq 'new') { foreach ($t in $fit) { $t.Why = 'you chose a new tunnel' }; return }
    $fit | Where-Object { $_.Id -ne $ids[[int]$n - 1] } | ForEach-Object { $_.Why = 'you chose another tunnel' }
    $fit = @($fit | Where-Object { -not $_.Why })
    if ($Token) {
        $script:Openings = @(Get-Openings $fit)
        if ($Openings) {
            Write-Host "`nHeadlamp would not answer on the tunnel that runs here. As far as this script can tell, network policies block the way:"
            foreach ($o in $Openings) { Write-Host "  $($o.Closed)" }
            Write-Host '  It can add these, which open only the way to Headlamp, and change none of yours:'
            foreach ($o in $Openings) { Write-Host "  NetworkPolicy $(Get-Id $o.Policy)" }
            $no = 'Headlamp gets a new tunnel instead'; if ($isSet) { $no = 'Headlamp may then not answer' }
            if ($Yes -or -not (Read-Yes "Add them? (If not, $no.)")) {
                $script:Openings = @()
                if (-not $isSet) { foreach ($t in $fit) { $t.Why = 'network policies keep it from Headlamp' }; return }
                Write-Host "  Not added. $no."
            }
        }
    }
    $script:Adopted = $fit[0]
    if (@($fit | ForEach-Object { $_.Where }) -contains "$TunnelNs/cloudflared" -and -not (Get-Object deployment headlamp-cloudflared $TunnelNs)) {
        $script:Shared = $true; $script:Connector = 'cloudflared'; Set-Workloads
    }
}

# --- network policies ---------------------------------------------------------------------------

function Test-Selector($Selector, [hashtable]$Labels) {
    foreach ($p in @($Selector.matchLabels.PSObject.Properties | Where-Object { $_ })) { if ($Labels[$p.Name] -cne $p.Value) { return $false } }
    foreach ($e in $Selector.matchExpressions) {
        $has = $Labels.ContainsKey($e.key); $in = $has -and $e.values -ccontains $Labels[$e.key]
        if (-not $(switch ($e.operator) { In { $in } NotIn { -not $in } Exists { $has } DoesNotExist { -not $has } })) { return $false }
    }
    $true
}

function Get-Labels($Object) { $all = @{}; foreach ($p in @($Object.metadata.labels.PSObject.Properties | Where-Object { $_ })) { $all[$p.Name] = $p.Value }; $all }

# The network policies that keep a pod from sending to (Egress) or hearing from (Ingress) another, on
# TCP port 4466; none if it may. $Pod and $Peer: Namespace, NsLabels, Labels. Address ranges do not
# count as a way to a pod: Cilium does not apply them to pods. Cilium's own policies are not looked at.
function Get-Blocking($Direction, $Pod, $Peer) {
    $on = @((Get-Object networkpolicies -Namespace $Pod.Namespace).items | Where-Object { $_.spec.policyTypes -contains $Direction -and (Test-Selector $_.spec.podSelector $Pod.Labels) })
    $side = 'to'; if ($Direction -eq 'Ingress') { $side = 'from' }
    foreach ($rule in $on | ForEach-Object { $_.spec.($Direction.ToLower()) } | Where-Object { $null -ne $_ }) {
        $port = -not $rule.ports
        foreach ($p in $rule.ports) {
            if ($p.protocol -and $p.protocol -ne 'TCP') { continue }
            if ($null -eq $p.port -or "$($p.port)" -eq 'http' -or "$($p.port)" -eq '4466' -or ($p.endPort -and [int]$p.port -le 4466 -and [int]$p.endPort -ge 4466)) { $port = $true }
        }
        if (-not $port) { continue }
        if (-not $rule.$side) { return }
        foreach ($to in $rule.$side) {
            if ($to.ipBlock) { continue }
            if ($to.namespaceSelector) { $ns = Test-Selector $to.namespaceSelector $Peer.NsLabels } else { $ns = $Peer.Namespace -eq $Pod.Namespace }
            if ($ns -and (-not $to.podSelector -or (Test-Selector $to.podSelector $Peer.Labels))) { return }
        }
    }
    $on | ForEach-Object { $_.metadata.name }
}

# What has to be added for these cloudflareds to reach Headlamp: one policy for each closed side.
function Get-Openings($Tunnels) {
    $pods = @{ 'app.kubernetes.io/name' = 'headlamp'; 'app.kubernetes.io/part-of' = 'headlamp-plugins' }
    $ns = Get-Labels (Get-Object namespace headlamp)
    $ns['kubernetes.io/metadata.name'] = 'headlamp'; $ns['tunnel.risingtidegroup.github.io/exposable'] = 'true'
    $ours = @{ Namespace = 'headlamp'; NsLabels = $ns; Labels = $pods }
    foreach ($t in $Tunnels) {
        $at, $name = $t.Where -split '/'
        $theirs = @{ Namespace = $at; NsLabels = Get-Labels (Get-Object namespace $at); Labels = Get-Labels $t.Workload.spec.template }
        $ports = @(@{ protocol = 'TCP'; port = 4466 })
        $out = @(Get-Blocking Egress $theirs $ours)
        if ($out) {
            $to = @{ namespaceSelector = @{ matchLabels = @{ 'kubernetes.io/metadata.name' = 'headlamp' } }; podSelector = @{ matchLabels = $pods } }
            @{ Closed = "$($t.Where) may not send to namespace headlamp ($at/$($out -join ", $at/"))"
                Policy = New-Policy $at "$name-to-headlamp" @{ podSelector = $t.Workload.spec.selector; policyTypes = @('Egress'); egress = @(@{ to = @($to); ports = $ports }) } }
        }
        $in = @(Get-Blocking Ingress $ours $theirs)
        if ($in) {
            $from = @{ namespaceSelector = @{ matchLabels = @{ 'kubernetes.io/metadata.name' = $at } }; podSelector = $t.Workload.spec.selector }
            @{ Closed = "Headlamp may not hear from $($t.Where) (headlamp/$($in -join ', headlamp/'))"
                Policy = New-Policy headlamp "headlamp-from-$at-$name" @{ podSelector = @{ matchLabels = $pods }; policyTypes = @('Ingress'); ingress = @(@{ from = @($from); ports = $ports }) } }
        }
    }
}

function New-Policy($Namespace, $Name, $Spec) {
    @{ apiVersion = 'networking.k8s.io/v1'; kind = 'NetworkPolicy'; spec = $Spec
        metadata = @{ name = $Name; namespace = $Namespace; labels = @{ 'app.kubernetes.io/managed-by' = 'headlamp-install' } } }
}

# --- what the cluster already runs --------------------------------------------------------------

function ConvertFrom-Base64($Text) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("$Text")) }

function Get-Id($Object) { "$($Object.metadata.namespace)/$($Object.metadata.name)" }

function Get-PodSpec($Workload) {
    if ($Workload.kind -eq 'CronJob') { $Workload.spec.jobTemplate.spec.template.spec } else { $Workload.spec.template.spec }
}

# The containers of a workload that run an image of this name, from any registry.
function Get-ContainerOf($Workload, $Image) {
    @((Get-PodSpec $Workload).containers | Where-Object { ($_.image -replace '@.*$' -replace ':[^:/]*$') -match "(^|/)$Image$" })
}

function Test-Ours($Workload) { $Workloads -contains (Get-Id $Workload) -and $Workload.metadata.labels.'app.kubernetes.io/part-of' -eq 'headlamp-plugins' }

# A container's environment as its pod gets it. Holds secrets: only its names may be printed.
function Get-Environment($Container, $Namespace) {
    $all = @{}
    foreach ($from in $Container.envFrom) {
        $secret = $from.secretRef; $ref = $secret; if (-not $ref) { $ref = $from.configMapRef }
        $kind = 'configmap'; if ($secret) { $kind = 'secret' }
        foreach ($p in @((Get-Object $kind $ref.name $Namespace).data.PSObject.Properties | Where-Object { $_ })) {
            $v = $p.Value; if ($secret) { $v = ConvertFrom-Base64 $v }
            $all["$($from.prefix)$($p.Name)"] = $v
        }
    }
    foreach ($e in $Container.env) {
        $secret = $e.valueFrom.secretKeyRef; $map = $e.valueFrom.configMapKeyRef; $v = "$($e.value)"
        if ($secret) { $v = ConvertFrom-Base64 (Get-Object secret $secret.name $Namespace).data.$($secret.key) }
        if ($map) { $v = "$((Get-Object configmap $map.name $Namespace).data.$($map.key))" }
        $all[$e.name] = $v
    }
    $all
}

function Test-Access($Account, $Verb, $Group, $Resource, $Namespace, $Name) {
    $ns, $sa = $Account -split '/'
    $review = @{ apiVersion = 'authorization.k8s.io/v1'; kind = 'SubjectAccessReview'; spec = @{
            user = "system:serviceaccount:${ns}:$sa"; groups = @('system:serviceaccounts', "system:serviceaccounts:$ns", 'system:authenticated')
            resourceAttributes = @{ verb = $Verb; group = $Group; resource = $Resource; namespace = $Namespace; name = $Name } } }
    [bool](Invoke-Kube 'create', '--validate=false', '-f', '-', '-o', 'json' -InputText ($review | ConvertTo-Json -Depth 5 -Compress) | ConvertFrom-Json).status.allowed
}

# Whether Keel follows a workload: its policy is in the annotations if one is there, else in the labels.
function Test-Followed($Workload) {
    foreach ($m in $Workload.metadata.annotations, $Workload.metadata.labels) {
        $policy = $m.'keel.sh/policy'; if ($null -eq $policy) { $policy = $m.'keel.observer/policy' }
        if ($null -ne $policy) { return $policy -match '^(force|all|major|minor|patch|(glob|regexp):.+)$' }
    }
    $false
}

# What replacing the Keels found takes. Only reads, and throws if one cannot be replaced.
function Get-KeelPlan($Old, $All) {
    $plan = @{ Old = $Old; Apps = @(); Skipped = @(); Notes = @(); Roles = @(); Login = $null }
    $auth = Get-Object secret keel-auth keel
    if ($auth -and $auth.type -ne 'Opaque') { throw "Secret keel/keel-auth is of type $($auth.type), which ours cannot use. Delete it if nothing else needs it; nothing was installed" }
    $login = ''; if ($auth.data.BASIC_AUTH_PASSWORD) { $login = ConvertFrom-Base64 $auth.data.BASIC_AUTH_PASSWORD }
    $rules = @{} # "<namespace> <role>" -> "<group> <resource> <verb>" -> names
    foreach ($k in $Old) {
        $id = Get-Id $k; $ns = $k.metadata.namespace
        if ($k.kind -ne 'Deployment' -or @($k.spec.template.spec.containers).Count -ne 1) {
            throw "$($k.kind) $id runs Keel, but not as a Deployment of its own, so this script cannot replace it. Remove that Keel first; nothing was installed"
        }
        $account = "$ns/$($k.spec.template.spec.serviceAccountName)"; if ($account.EndsWith('/')) { $account += 'default' }
        $set = Get-Environment $k.spec.template.spec.containers[0] $ns

        # Its apps. Ours gets, by name, the access that it had, and no more.
        $only = $set.RESTRICTED_NAMESPACE; if ($only -eq 'keel') { $only = '' } # what Keel itself makes of it
        foreach ($app in $All) {
            $at = $app.metadata.namespace; $name = $app.metadata.name; $appId = Get-Id $app
            if (($only -and $at -ne $only) -or -not (Test-Followed $app) -or @($Old | Where-Object { (Get-Id $_) -eq $appId })) { continue }
            $group = 'apps'; if ($app.kind -eq 'CronJob') { $group = 'batch' }
            $resource = "$($app.kind)s".ToLower()
            if (-not (Test-Access $account update $group $resource $at $name)) { $plan.Skipped += $appId; continue }
            $plan.Apps += $appId
            # Headlamp's Keel page keeps Role keel-auto-update, and keeps only Deployments in it.
            $role = 'keel-auto-update'
            $there = Get-Object role $role $at
            if ($app.kind -ne 'Deployment' -or ($there -and $there.metadata.labels.'app.kubernetes.io/managed-by' -ne 'headlamp-keel')) { $role = 'keel-auto-update-other' }
            $want = @("$group $resource update $name")
            $secrets = @((Get-PodSpec $app).imagePullSecrets | ForEach-Object { $_.name })
            foreach ($m in $app.metadata.annotations, $app.metadata.labels) { $secrets += $m.'keel.sh/imagePullSecret' }
            foreach ($s in @($secrets | Where-Object { $_ } | Select-Object -Unique)) { if (Test-Access $account get '' secrets $at $s) { $want += " secrets get $s" } }
            if (-not $rules["$at $role"]) { $rules["$at $role"] = @{} }
            foreach ($w in $want) { $i = $w.LastIndexOf(' '); $rules["$at $role"][$w.Substring(0, $i)] += @($w.Substring($i + 1)) }
        }

        if ($set.BASIC_AUTH_USER -and $set.BASIC_AUTH_PASSWORD -and -not $login) {
            $plan.Login = @{ BASIC_AUTH_USER = $set.BASIC_AUTH_USER; BASIC_AUTH_PASSWORD = $set.BASIC_AUTH_PASSWORD }; $login = $set.BASIC_AUTH_PASSWORD
        }
        if ($login -and $set.BASIC_AUTH_PASSWORD -ceq $login) { $plan.Notes += "The webhook user and password of $id are kept." }
        else { $plan.Notes += "Webhooks sent to $id need the user and password in Secret keel/keel-auth from now on." }
        $labels = $k.spec.template.metadata.labels
        foreach ($svc in (Get-Object services -Namespace $ns).items) {
            $pairs = @($svc.spec.selector.PSObject.Properties | Where-Object { $_ })
            if (-not $pairs -or @($pairs | Where-Object { $labels.$($_.Name) -ne $_.Value })) { continue }
            $ports = @($svc.spec.ports | ForEach-Object { $_.port })
            if ((Get-Id $svc) -ne 'keel/keel' -or "$ports" -ne '9300' -or $svc.spec.type -ne 'ClusterIP') {
                $plan.Notes += "Anything that calls Service $(Get-Id $svc) (port $($ports -join ', '), $($svc.spec.type)) must call http://keel.keel.svc.cluster.local:9300 instead."
            }
        }
        $same = 'BASIC_AUTH_USER', 'BASIC_AUTH_PASSWORD', 'AUTHENTICATED_WEBHOOKS', 'NAMESPACE', 'NOTIFICATION_LEVEL', 'AUTH_MODE', 'TOKEN_SECRET', 'DEBUG', 'XDG_DATA_HOME'
        $lost = @($set.Keys | Where-Object { $same -notcontains $_ -and $_ -ne 'POLL' -and "$($set[$_])" -notmatch '^(|0|false)$' } | Sort-Object)
        if ("$($set.POLL)" -match '^(0|f|false)$') { $lost += 'POLL (it did not poll; ours does, for apps with keel.sh/trigger: poll)' }
        if ($lost) { $plan.Notes += "Settings of $id that ours does not take over: $($lost -join ', ')." }
        $release = $k.metadata.annotations.'meta.helm.sh/release-name'
        if ($release) { $plan.Notes += "$id came from Helm release $release. Do not upgrade or uninstall that release later: it would bring the old Keel back, or delete ours." }
    }
    foreach ($key in @($rules.Keys | Sort-Object)) {
        $ns, $name = $key -split ' '
        $owner = 'headlamp-keel'; if ($name -ne 'keel-auto-update') { $owner = 'headlamp-install' }
        $there = Get-Object role $name $ns
        if ($there -and $there.metadata.labels.'app.kubernetes.io/managed-by' -ne $owner) { throw "Role $ns/$name exists and is not ours; nothing was installed" }
        foreach ($r in $there.rules) { $rules[$key]["$($r.apiGroups[0]) $($r.resources[0]) $($r.verbs[0])"] += @($r.resourceNames) }
        $meta = @{ name = $name; namespace = $ns; labels = @{ 'app.kubernetes.io/managed-by' = $owner } }
        $plan.Roles += @{ apiVersion = 'rbac.authorization.k8s.io/v1'; kind = 'Role'; metadata = $meta
            rules = @(foreach ($rule in @($rules[$key].Keys | Sort-Object)) {
                    $g, $r, $v = $rule -split ' '
                    @{ apiGroups = @($g); resources = @($r); verbs = @($v); resourceNames = @($rules[$key][$rule] | Sort-Object -Unique) }
                }) }
        $plan.Roles += @{ apiVersion = 'rbac.authorization.k8s.io/v1'; kind = 'RoleBinding'; metadata = $meta
            roleRef = @{ apiGroup = 'rbac.authorization.k8s.io'; kind = 'Role'; name = $name }
            subjects = @(@{ kind = 'ServiceAccount'; name = 'keel'; namespace = 'keel' }) }
    }
    $plan
}

function Send-Objects($Objects) {
    if ($Objects) { $null = Invoke-Kube 'apply', '-f', '-' -InputText (@{ apiVersion = 'v1'; kind = 'List'; items = @($Objects) } | ConvertTo-Json -Depth 30 -Compress) }
}

# Everything up to the point where ours can be installed: the old Keels are saved to a file and
# stopped (two at once would restart an app twice), and one under our name is deleted.
# Each step can be repeated, so a run that stops half way is finished by the next one.
function Stop-OldKeel($Plan) {
    $here = @($Plan.Old | Where-Object { (Get-Id $_) -eq 'keel/keel' })
    $service = $null; if ($here) { $service = Get-Object service keel keel }
    # Cluster-wide rights of the ServiceAccount whose name ours shares; ours must not inherit them.
    $bindings = @((Get-Object clusterrolebindings).items | Where-Object {
            @($_.subjects | Where-Object { $_.kind -eq 'ServiceAccount' -and $_.namespace -eq 'keel' -and $_.name -eq 'keel' }) -and
            -not ($_.metadata.name -eq 'keel-read-workloads' -and $_.roleRef.name -eq 'keel-read-workloads') })
    $shared = @($bindings | Where-Object { @($_.subjects).Count -gt 1 })
    $bindings = @($bindings | Where-Object { @($_.subjects).Count -eq 1 })

    $file = Join-Path (Get-Location).ProviderPath "old-keel-$($script:Context -replace '[^A-Za-z0-9.-]', '_')-$(Get-Date -Format yyyyMMdd-HHmmss).json"
    $saved = foreach ($o in @($Plan.Old) + $service + $bindings | Where-Object { $_ }) {
        $o = $o | ConvertTo-Json -Depth 100 | ConvertFrom-Json
        $o.PSObject.Properties.Remove('status')
        foreach ($p in 'resourceVersion', 'uid', 'generation', 'creationTimestamp', 'managedFields') { $o.metadata.PSObject.Properties.Remove($p) }
        $o
    }
    [IO.File]::WriteAllText($file, (@{ apiVersion = 'v1'; kind = 'List'; items = @($saved) } | ConvertTo-Json -Depth 100))
    $script:SavedKeel = $file
    Write-Host "Saved the old Keel to $file (it can contain passwords)."

    foreach ($k in $Plan.Old) {
        $ns = $k.metadata.namespace; $name = $k.metadata.name
        $null = Invoke-Kube 'scale', "deployment/$name", '-n', $ns, '--replicas=0'
        if (-not (Wait-Until $WaitSeconds { -not (Get-Object deployment $name $ns).status.replicas })) { throw "$ns/$name does not stop" }
        Write-Host "Stopped $ns/$name."
    }
    Send-Objects $Plan.Roles
    if (-not (Get-Object namespace keel)) { $null = Invoke-Kube 'create', 'namespace', 'keel' }
    if (-not (Get-Object secret keel-auth keel)) { $null = Invoke-Kube 'create', 'secret', 'generic', 'keel-auth', '-n', 'keel' }
    if ($Plan.Login) { Set-Data secret keel keel-auth $Plan.Login }
    foreach ($b in $bindings) { $null = Invoke-Kube 'delete', "clusterrolebinding/$($b.metadata.name)" }
    foreach ($b in $shared) { Write-Host "ClusterRoleBinding $($b.metadata.name) also names others, so it stays, and our Keel has its rights too." }
    if ($service) { $null = Invoke-Kube 'delete', 'service/keel', '-n', 'keel' }
    Remove-OldKeel $here
}

function Remove-OldKeel($Old) {
    foreach ($k in $Old) {
        $null = Invoke-Kube 'delete', "deployment/$($k.metadata.name)", '-n', $k.metadata.namespace, '--ignore-not-found'
        Write-Host "Deleted $(Get-Id $k)."
    }
}

# --- the run ----------------------------------------------------------------------------------

function Install-Stack {
    if ($Yes -and -not $Context) { throw '-Yes needs -Context, so the cluster is always named' }
    $program = $Kubectl
    if (-not $program -and (Find-Kubectl kubectl)) { $program = 'kubectl' }
    if (-not $program) { Write-Host 'No kubectl on the PATH. To install it: winget install -e --id Kubernetes.kubectl  Then open a new window.' }
    $program = Read-Value 'Name or path of the kubectl program' $program '' { param($v) if (-not (Find-Kubectl $v)) { "'$v' is not a kubectl that runs" } }
    $script:KubectlPath = Find-Kubectl $program
    $default = "$env:KUBECONFIG"; if (-not $default) { $default = Join-Path (Join-Path $HOME .kube) config }
    $script:Kubeconfig = Read-Value 'Kubeconfig file' $Kubeconfig $default { param($v) if (-not (Test-Path -LiteralPath $v -PathType Leaf)) { "No file $v" } }
    if (-not $Context) { $script:Context = "$(& $script:KubectlPath --kubeconfig $script:Kubeconfig config current-context)".Trim() }
    if (-not $script:Context) { throw 'The kubeconfig has no current context; name one with -Context' }
    $view = Invoke-Kube 'config', 'view', '--minify', '-o', 'json' | ConvertFrom-Json
    $server = $view.clusters[0].cluster.server

    Write-Host "`nCluster:  $($view.clusters[0].name)`nContext:  $script:Context`nAddress:  $server"
    Confirm-Step 'Is this the cluster to install on?'
    Open-Firewall $server

    Write-Host "`nConnecting to the cluster ..."
    $last = @{}
    if (-not (Wait-Until $WaitSeconds { try { $null = Invoke-Kube 'get', '--raw', '/version', '--request-timeout=10s'; $true } catch { $last.Error = "$_"; $false } })) {
        throw "Cannot reach the cluster. Is your address on its firewall list? $($last.Error)"
    }
    $review = '{"apiVersion":"authorization.k8s.io/v1","kind":"SelfSubjectAccessReview","spec":{"resourceAttributes":{"verb":"*","group":"*","resource":"*"}}}'
    if (-not (Invoke-Kube 'create', '--validate=false', '-f', '-', '-o', 'json' -InputText $review | ConvertFrom-Json).status.allowed) { throw 'This kubeconfig is not a cluster admin' }
    $nodes = @((Get-Object nodes).items)
    $ready = @($nodes | Where-Object { (Get-Condition $_ Ready) -eq 'True' }).Count
    Write-Host "Connected: $ready of $($nodes.Count) nodes ready."
    if (-not $ready) { throw 'No node is ready' }
    $all = @((Get-Object 'deployments,statefulsets,daemonsets,cronjobs' -Namespace '*').items)
    Select-Names $all
    $oldKeel = @($all | Where-Object { (Get-ContainerOf $_ 'keel(-image)?') -and -not (Test-Ours $_) })
    $oldIds = @($oldKeel | ForEach-Object { "$($_.kind) $(Get-Id $_)" })
    $script:TheirTunnels = @(foreach ($w in $all | Where-Object { $_.kind -ne 'CronJob' -and (Get-ContainerOf $_ cloudflared) -and -not (Test-Ours $_) }) {
            $t = Get-TunnelOf $w; $t.Where = Get-Id $w; $t.Workload = $w; $t.Stopped = $w.kind -ne 'DaemonSet' -and [int]$w.spec.replicas -eq 0; $t
        })
    foreach ($o in $all | Where-Object { $_.kind -eq 'Deployment' -and "$TunnelNs/cloudflare-tunnel-manager", 'keel/keel' -contains (Get-Id $_) }) {
        if (-not (Test-Ours $o) -and $oldIds -notcontains "Deployment $(Get-Id $o)") { throw "Deployment $(Get-Id $o) is not from this bundle, and ours needs that name; nothing was installed" }
    }
    $keel = $null; if ($oldKeel) { $keel = Get-KeelPlan $oldKeel $all }

    $p = Get-Publication $view.clusters[0].name
    if (-not $p) { Get-Adoption }
    Write-Host "`nThis will install Headlamp, the Cloudflare Tunnel and Keel on $script:Context."
    if ($p) {
        Write-Host "  Account: $($p.AccountName)`n  Tunnel:  $($p.Tunnel)`n  URL:     https://$($p.Name)"
    }
    foreach ($t in $TheirTunnels) {
        if ($t.Why) { Write-Host "  Tunnel already here: $($t.Where). Not used for Headlamp: $($t.Why). It keeps running as it is." }
        else { Write-Host "  Tunnel already here: $($t.Where). Headlamp goes on this tunnel. It keeps running as it is, with its routes." }
    }
    if ($Adopted -and $Tunnel -and $Adopted.Name, $Adopted.Id -notcontains $Tunnel) { Write-Host "  -Tunnel $Tunnel is not used." }
    foreach ($o in $Openings) { Write-Host "  Adds NetworkPolicy $(Get-Id $o.Policy), which lets that cloudflared reach Headlamp." }
    if ($Shared) { Write-Host '  No second cloudflared is installed.' }
    elseif ($Adopted -and -not (Get-Object deployment $Connector $TunnelNs)) { Write-Host "  Our own cloudflared for it is installed stopped. Start Tunnel in Headlamp starts it." }
    if ($Connector -ne 'cloudflared') { Write-Host "  The name cloudflared is taken in namespace $TunnelNs, so ours is Deployment $Connector." }
    if ($Headlamp -ne 'headlamp') { Write-Host "  The name headlamp is taken in namespace headlamp, so ours is $Headlamp." }
    if ($keel) {
        Write-Host "`nIt REPLACES the Keel that runs here: $(@($oldKeel | ForEach-Object { "$(Get-Id $_) ($($_.spec.template.spec.containers[0].image))" }) -join ', ')"
        $apps = $keel.Apps -join ', '; if (-not $apps) { $apps = 'none found' }
        Write-Host "  Apps it updates, which ours will update: $apps"
        if ($keel.Skipped) { Write-Host "  Apps set up for Keel that it has no right to update; neither will ours: $($keel.Skipped -join ', ')" }
        foreach ($n in $keel.Notes) { Write-Host "  $n" }
    }
    Confirm-Step 'Go ahead?'

    Write-Host "`nInstalling ..."
    $bundle = Get-Bundle # before the old Keel is stopped, in case GitHub cannot be reached
    if ($keel) { Stop-OldKeel $keel; $bundle = Get-Bundle }
    # What the bundle ships empty may be there, applied with its values: without this annotation, applying
    # the bundle does not take them out.
    foreach ($o in 'secret keel-auth keel', "secret cloudflare-api $TunnelNs", "configmap cloudflare-tunnel-settings $TunnelNs") {
        $kind, $name, $ns = $o -split ' '; $there = Get-Object $kind $name $ns
        if ($there.metadata.annotations.'kubectl.kubernetes.io/last-applied-configuration' -match '"data"') {
            $null = Invoke-Kube 'annotate', $kind, $name, '-n', $ns, 'kubectl.kubernetes.io/last-applied-configuration-'
        }
    }
    $null = Invoke-Kube 'apply', '-f', '-' -InputText $bundle
    $null = Invoke-Kube 'wait', '--for=condition=Established', '--timeout=60s', 'crd/tunnelroutes.tunnel.risingtidegroup.github.io'
    if ($Adopted -and -not (Get-SetTunnel (Get-Object configmap cloudflare-tunnel-settings $TunnelNs).data)) {
        # keep: the manager adds its own routes and leaves the others; one that does not know the word refuses the tunnel.
        Set-Data configmap $TunnelNs cloudflare-tunnel-settings @{ CLOUDFLARE_ACCOUNT_ID = $Adopted.Account; TUNNEL_ID = $Adopted.Id; TUNNEL_ADOPT = 'keep' }
    }
    if (-not (Get-Object secret keel-auth keel).data.BASIC_AUTH_PASSWORD) {
        $bytes = New-Object byte[] 32
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create(); $rng.GetBytes($bytes); $rng.Dispose()
        Set-Data secret keel keel-auth @{ BASIC_AUTH_USER = 'keel'; BASIC_AUTH_PASSWORD = ([BitConverter]::ToString($bytes) -replace '-').ToLower() }
        Write-Host "Generated Keel's webhook password (Secret keel-auth in namespace keel)."
    }
    if ($keel) {
        Wait-Rollouts 'keel/keel'
        Remove-OldKeel @($oldKeel | Where-Object { (Get-Id $_) -ne 'keel/keel' })
        $script:SavedKeel = $null
        Write-Host 'Our Keel has taken over.'
    }
    if (-not $p) {
        # Without a tunnel token cloudflared waits; that is expected here.
        Wait-Rollouts @($Workloads | Where-Object { $_ -notmatch 'cloudflared$' })
        Write-Host "`nInstalled. To open Headlamp: kubectl -n headlamp port-forward svc/$Headlamp 4466"
        return
    }
    foreach ($o in $Openings) { $null = Invoke-Kube 'apply', '-f', '-' -InputText ($o.Policy | ConvertTo-Json -Depth 15 -Compress) }
    Publish-Headlamp $p
    Write-Host 'Waiting for every workload ...'
    try { Wait-Rollouts $Workloads } catch { throw "https://$($p.Name) is published, but: $_" }
    Write-Host "`nDone: https://$($p.Name)`nSign in with a Kubernetes token. The page itself is open to everyone."
}

# Dot-sourced (by test.ps1), it only defines the functions.
if ($MyInvocation.InvocationName -ne '.') {
    try { Install-Stack } catch { Write-Host "`nheadlamp-install: $($_.Exception.Message)" -ForegroundColor Red
        if ($script:SavedKeel) { Write-Host "The old Keel is stopped, and saved in $script:SavedKeel. Run this again to continue, or see README.md to bring it back." }
        exit 1
    }
}
