<#
.SYNOPSIS
Installs Headlamp with our plugins, the Cloudflare Tunnel and Keel (deploy/install.yaml) on a
cluster, and publishes Headlamp at a hostname behind a Cloudflare Access login.

.DESCRIPTION
Asks for whatever is not given. Works in Windows PowerShell 5.1 and PowerShell 7; needs kubectl.
Tokens are typed at hidden prompts or taken from CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCESS_TOKEN
and DIGITALOCEAN_ACCESS_TOKEN. See README.md in this folder.
#>
[CmdletBinding()]
param(
    [string]$Kubeconfig,                # default: KUBECONFIG, else .kube\config in your profile
    [string]$Context,                   # default: the kubeconfig's current one
    [string]$Hostname,                  # for Headlamp; "none" installs without publishing it
    [string]$Allow,                     # who may open it: emails and @domains, comma-separated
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

function Confirm-Step($Question) {
    if ($Yes) { return }
    if ("$(Read-Host "$Question [y/N]")".Trim() -notmatch '^(y|yes)$') { throw 'Stopped. Nothing further was changed.' }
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

# Runs kubectl on the chosen cluster and returns its output. Secrets go in through $InputText
# (stdin), never as arguments, which other programs on the computer can see.
function Invoke-Kube([string[]]$Arguments, [string]$InputText, [switch]$AllowMissing) {
    $ErrorActionPreference = 'Continue' # 5.1 turns a program's stderr into an exception otherwise
    $all = @('--kubeconfig', $script:Kubeconfig, '--context', $script:Context) + $Arguments
    if ($InputText) {
        # In a UTF-8 console, 5.1 starts a program's stdin with a byte order mark, which kubectl
        # does not accept, unless the console's encoding is one without the mark.
        $console = $null; try { $console = [Console]::InputEncoding; [Console]::InputEncoding = $OutputEncoding } catch { $null = $_ }
        try { $out = $InputText | & kubectl $all 2>&1; $code = $LASTEXITCODE }
        finally { if ($console) { try { [Console]::InputEncoding = $console } catch { $null = $_ } } }
    } else { $out = & kubectl $all 2>&1; $code = $LASTEXITCODE }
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
    if ($Namespace) { $a += '-n', $Namespace }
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
    foreach ($p in (Get-Object pods -Namespace $ns -Selector "app.kubernetes.io/name=$name").items) {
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

# Adds this computer and the cluster's NAT gateway to the control-plane firewall. The cluster is
# found by its API address, never by name, so a wrong kubeconfig cannot open another cluster.
function Open-Firewall($Server) {
    Write-Host "`nIf the cluster has a DigitalOcean control-plane firewall, a DigitalOcean token lets me add your"
    Write-Host 'address and its NAT gateway. Scopes: kubernetes:read, kubernetes:update, nat_gateway:read. Used once.'
    $token = Read-Secret 'DigitalOcean token, empty to skip' DIGITALOCEAN_ACCESS_TOKEN -Optional
    if (-not $token) { return }
    $address = ([Uri]$Server).Host
    $c = @(Get-DigitalOceanList $token /kubernetes/clusters kubernetes_clusters | Where-Object { $_.endpoint -and ([Uri]$_.endpoint).Host -eq $address })[0]
    if (-not $c) { throw "No DigitalOcean cluster of this token has the API address $address" }
    if (-not $c.control_plane_firewall.enabled) { Write-Host "$($c.name) has no control-plane firewall turned on; nothing to add."; return }

    # Isolated nodes reach the Kubernetes API through the VPC's NAT gateway.
    $nat = @(Get-DigitalOceanList $token /vpc_nat_gateways vpc_nat_gateways |
        Where-Object { $_.state -eq 'ACTIVE' -and @($_.vpcs | ForEach-Object { $_.vpc_uuid }) -contains $c.vpc_uuid } |
        ForEach-Object { $_.egresses.public_gateways } | ForEach-Object { $_.ipv4 } | Where-Object { $_ })
    $me = Get-PublicAddress
    $allowed = @($c.control_plane_firewall.allowed_addresses)
    $add = @(Get-MissingAddress $allowed ($nat + $me))
    Write-Host "$($c.name) ($($c.region)) allows now: $($allowed -join ', ')"
    Write-Host "  This computer: $me"
    $natText = $nat -join ', '; if (-not $nat) { $natText = "none found in the cluster's VPC" }
    Write-Host "  NAT gateway:   $natText"
    if (-not $add) { Write-Host 'Already allowed.'; return }
    Confirm-Step "Add $($add -join ', ') and keep the rest?"

    # Every write replaces the whole list, so read it again right before.
    $c = (Invoke-Api $DigitalOceanApi $token GET "/kubernetes/clusters/$($c.id)").kubernetes_cluster
    if (-not $c.control_plane_firewall.enabled) { throw 'The firewall was turned off meanwhile; nothing was changed.' }
    $list = @(@($c.control_plane_firewall.allowed_addresses) + $add | Where-Object { $_ } | Select-Object -Unique)
    $null = Invoke-Api $DigitalOceanApi $token PUT "/kubernetes/clusters/$($c.id)" @{
        name = $c.name; control_plane_firewall = @{ enabled = $true; allowed_addresses = $list } }
    Write-Host 'Added. DigitalOcean can take a few minutes to apply it.'
}

# --- publishing -------------------------------------------------------------------------------

function Find-Zone($Name, $Zones) {
    @($Zones | Where-Object { $Name -eq $_.name -or $Name.EndsWith(".$($_.name)") } | Sort-Object { $_.name.Length } -Descending)[0]
}

# The Access application that already covers every path of the hostname: its own, else a wildcard's.
function Find-AccessApp($Name, $Apps) {
    $wild = "*.$(($Name -split '\.', 2)[1])"
    foreach ($want in $Name, $wild) {
        foreach ($app in $Apps) {
            if ($app.type -ne 'self_hosted') { continue }
            $uris = @($app.domain) + @($app.destinations | Where-Object { $_.type -eq 'public' } | ForEach-Object { $_.uri })
            if (@($uris | Where-Object { $_ } | ForEach-Object { $_ -replace '/\*?$', '' }) -contains $want) { return $app }
        }
    }
}

# "a@x.com, @y.com" as Access rules: one person; everyone at a domain.
function ConvertTo-AccessRule($Text) {
    $domain = '([a-z0-9-]+\.)+[a-z]{2,63}'
    foreach ($f in @("$Text".ToLower() -split '[,;\s]+' | Where-Object { $_ })) {
        if ($f -match "^@$domain$") { @{ email_domain = @{ domain = $f.Substring(1) } } }
        elseif ($f -match "^[^@]+@$domain$") { @{ email = @{ email = $f } } }
        else { throw "'$f' is neither an email address nor @domain" }
    }
}

# What answers at the public URL: 'login' (Cloudflare Access), 'open' (no login) or 'down'.
function Test-PublicUrl($Name) {
    $r = $null
    try {
        $q = [Net.WebRequest]::Create("https://$Name/"); $q.AllowAutoRedirect = $false; $q.Timeout = 15000
        $r = $q.GetResponse()
        Get-Answer ([int]$r.StatusCode) $r.Headers['Location']
    } catch { 'down' } finally { if ($r) { $r.Close() } }
}

function Get-Answer($Status, $Location) {
    if ($Status -ge 400) { return 'down' }
    if ($Status -ge 300 -and $Location -match '^https://[a-z0-9.-]+\.cloudflareaccess\.com(/|$)') { return 'login' }
    'open'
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
    $set = (Get-Object configmap cloudflare-tunnel-settings $TunnelNs).data
    if ($set.CLOUDFLARE_ACCOUNT_ID -and $set.CLOUDFLARE_ACCOUNT_ID -ne $account) { throw "The cluster's tunnel is in another Cloudflare account than $($zone.name)" }
    $tunnelName = "$($set.TUNNEL_NAME)$($set.TUNNEL_ID)"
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

    # The login. Listing the applications also shows whether the token may manage them.
    $accessToken = $token
    try { $apps = @(Get-CloudflareList $token "/accounts/$account/access/apps") } catch {
        if (401, 403 -notcontains $_.Exception.Data['Status']) { throw }
        Write-Host "`nThat token may not manage Cloudflare Access. A second one is used once and not stored."
        Write-Host '  Account: Access: Apps and Policies Edit.'
        $accessToken = Read-Secret 'Cloudflare Access token' CLOUDFLARE_ACCESS_TOKEN
        $apps = @(Get-CloudflareList $accessToken "/accounts/$account/access/apps")
    }
    $app = Find-AccessApp $name $apps
    $who = $null
    if (-not $app) {
        $who = Read-Value 'Who may open it (emails, or @domain for everyone there)' $Allow '' {
            param($v) try { if (-not @(ConvertTo-AccessRule $v)) { 'Enter at least one' } } catch { "$_" } }
    }
    @{ Name = $name; Token = $token; Account = $account; AccountName = $zone.account.name; Tunnel = $tunnelName
        NewTunnel = $newTunnel; Route = $routeName; AccessToken = $accessToken; App = $app; Who = $who }
}

# The login first, then the hostname, then a look from outside. If Headlamp answers without a
# login, the hostname is withdrawn.
function Publish-Headlamp($P) {
    $url = "https://$($P.Name)"
    if (-not $P.App) {
        Write-Host 'Creating the Cloudflare Access login ...'
        try {
            $null = Invoke-Api $CloudflareApi $P.AccessToken POST "/accounts/$($P.Account)/access/apps" @{
                type = 'self_hosted'; name = "Headlamp $($P.Name)"; domain = $P.Name; session_duration = '24h'
                destinations = @(@{ type = 'public'; uri = $P.Name })
                policies = @(@{ name = 'Allowed people'; decision = 'allow'; precedence = 1; include = @(ConvertTo-AccessRule $P.Who) }) }
        } catch { throw "$_`nHeadlamp is installed but not published. If Zero Trust was never set up on this account, open https://one.dash.cloudflare.com once, then run this again." }
        Start-Sleep -Seconds 10
    }
    Set-Data secret $TunnelNs cloudflare-api @{ CLOUDFLARE_API_TOKEN = $P.Token }
    if ($P.NewTunnel) { Set-Data configmap $TunnelNs cloudflare-tunnel-settings @{ CLOUDFLARE_ACCOUNT_ID = $P.Account; TUNNEL_NAME = $P.Tunnel } }
    $null = Invoke-Kube 'apply', '-f', '-' -InputText (@{
            apiVersion = 'tunnel.risingtidegroup.github.io/v1alpha1'; kind = 'TunnelRoute'
            metadata = @{ name = $P.Route; namespace = $TunnelNs }
            spec = @{ hostname = $P.Name; service = $HeadlampService } } | ConvertTo-Json -Depth 5 -Compress)

    Write-Host 'Waiting for the tunnel and DNS ...'
    $s = @{ Why = 'the tunnel manager has not answered yet'; Open = 0 }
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
    $ok = Wait-Until $WaitSeconds {
        $answer = Test-PublicUrl $P.Name
        # A new Access application can take a moment to reach every Cloudflare location.
        if ($answer -eq 'open') { $s.Open++ }
        $answer -eq 'login' -or $s.Open -ge 4
    }
    if ($s.Open -ge 4) {
        try { $null = Invoke-Kube 'delete', 'tunnelroutes.tunnel.risingtidegroup.github.io', $P.Route, '-n', $TunnelNs }
        catch { throw "$url answers WITHOUT a login and could not be withdrawn ($_). Remove it now: kubectl -n $TunnelNs delete tunnelroute $($P.Route)" }
        throw "$url answered without a login, so it was withdrawn again. Check its Access application in Cloudflare."
    }
    if (-not $ok) {
        $why = Get-RolloutProblem 'cloudflare-tunnel/cloudflared'; if (-not $why) { $why = 'running' }
        throw "$url is published but does not answer yet (cloudflared: $why). DNS on this computer can lag; try the URL in a few minutes."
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
    $parts = foreach ($part in $yaml -split '(?m)^---\r?\n') {
        if ($part -match '(?m)^kind: Deployment\r?$') {
            $name = [regex]::Match($part, '(?m)^  name: (\S+)').Groups[1].Value
            $live = Get-Object deployment $name ([regex]::Match($part, '(?m)^  namespace: (\S+)').Groups[1].Value)
            if ($live) { $part = $part -replace '(?m)^  replicas: \d+', "  replicas: $($live.spec.replicas)" }
        }
        $part
    }
    $parts -join "---`n"
}

# --- the run ----------------------------------------------------------------------------------

function Install-Stack {
    if ($Yes -and -not $Context) { throw '-Yes needs -Context, so the cluster is always named' }
    if (-not (Get-Command kubectl -ErrorAction SilentlyContinue)) {
        throw 'kubectl is not installed. On Windows: winget install -e --id Kubernetes.kubectl  Then open a new window.'
    }
    $default = "$env:KUBECONFIG"; if (-not $default) { $default = Join-Path (Join-Path $HOME .kube) config }
    $script:Kubeconfig = Read-Value 'Kubeconfig file' $Kubeconfig $default { param($v) if (-not (Test-Path -LiteralPath $v -PathType Leaf)) { "No file $v" } }
    if (-not $Context) { $script:Context = "$(& kubectl --kubeconfig $script:Kubeconfig config current-context)".Trim() }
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
    if (-not (Get-Object crd ciliumnetworkpolicies.cilium.io)) { throw 'The cluster does not run Cilium, which the network policies need' }
    $nodes = @((Get-Object nodes).items)
    $ready = @($nodes | Where-Object { (Get-Condition $_ Ready) -eq 'True' }).Count
    Write-Host "Connected: $ready of $($nodes.Count) nodes ready."
    if (-not $ready) { throw 'No node is ready' }
    foreach ($w in $Workloads) {
        $ns, $name = $w -split '/'
        $d = Get-Object deployment $name $ns
        if ($d -and $d.metadata.labels.'app.kubernetes.io/part-of' -ne 'headlamp-plugins') { throw "$w exists already and is not from this bundle; nothing was installed" }
    }

    $p = Get-Publication $view.clusters[0].name
    Write-Host "`nThis will install Headlamp, the Cloudflare Tunnel and Keel on $script:Context."
    if ($p) {
        Write-Host "  Account: $($p.AccountName)`n  Tunnel:  $($p.Tunnel)`n  URL:     https://$($p.Name)"
        if ($p.App) { Write-Host "  Login:   Access application '$($p.App.name)' already covers it; its rules stay as they are" }
        else { Write-Host "  Login:   new Access application, for $($p.Who)" }
    }
    Confirm-Step 'Go ahead?'

    Write-Host "`nInstalling ..."
    $null = Invoke-Kube 'apply', '-f', '-' -InputText (Get-Bundle)
    $null = Invoke-Kube 'wait', '--for=condition=Established', '--timeout=60s', 'crd/tunnelroutes.tunnel.risingtidegroup.github.io'
    if (-not (Get-Object secret keel-auth keel).data.BASIC_AUTH_PASSWORD) {
        $bytes = New-Object byte[] 32
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create(); $rng.GetBytes($bytes); $rng.Dispose()
        Set-Data secret keel keel-auth @{ BASIC_AUTH_USER = 'keel'; BASIC_AUTH_PASSWORD = ([BitConverter]::ToString($bytes) -replace '-').ToLower() }
        Write-Host "Generated Keel's webhook password (Secret keel-auth in namespace keel)."
    }
    if (-not $p) {
        # Without a tunnel token cloudflared waits; that is expected here.
        Wait-Rollouts @($Workloads | Where-Object { $_ -notmatch 'cloudflared$' })
        Write-Host "`nInstalled. To open Headlamp: kubectl -n headlamp port-forward svc/headlamp 4466"
        return
    }
    Publish-Headlamp $p
    Write-Host 'Waiting for every workload ...'
    try { Wait-Rollouts $Workloads } catch { throw "https://$($p.Name) is up, but: $_" }
    Write-Host "`nDone: https://$($p.Name)`nSign in to Cloudflare Access, then to Headlamp with a Kubernetes token."
}

# Dot-sourced (by test.ps1), it only defines the functions.
if ($MyInvocation.InvocationName -ne '.') {
    try { Install-Stack } catch { Write-Host "`nheadlamp-install: $($_.Exception.Message)" -ForegroundColor Red; exit 1 }
}
