# Tests headlamp-install.ps1: test.ps1 -Assets <folder with etcd, kube-apiserver and kubectl>
#
# Whole runs against a real kube-apiserver. There are no controllers or nodes and no internet
# services: Start-Sleep plays the controllers (each time the installer waits, every Deployment
# becomes available and every TunnelRoute Ready), and Invoke-Api plays Cloudflare and DigitalOcean.
param([Parameter(Mandatory)][string]$Assets)
. (Join-Path $PSScriptRoot headlamp-install.ps1)
$realApi = ${function:Invoke-Api}
$env:PATH = (Resolve-Path $Assets).Path + [IO.Path]::PathSeparator + $env:PATH

$KubectlPath = Find-Kubectl kubectl

function Assert($What, $Ok) { if (-not $Ok) { throw "FAILED: $What" }; Microsoft.PowerShell.Utility\Write-Host "ok  $What" }
function Same($What, $Got, $Want) { Assert "$What ('$Got')" ("$Got" -ceq "$Want") }
function Throws($What, $Block, $Like) {
    $m = $null; try { $null = & $Block } catch { $m = $_.Exception.Message }
    if ("$m" -notlike "*$Like*") { throw "FAILED: ${What}: got '$m'`n$($script:Said -join "`n")" }
    Microsoft.PowerShell.Utility\Write-Host "ok  $What"
}

# --- small functions ---
Same 'missing addresses' (@(Get-MissingAddress @('203.0.113.7', '198.51.100.0/24') @('203.0.113.7', '198.51.100.9', '192.0.2.4', '192.0.2.4')) -join ' ') '192.0.2.4/32'
Same 'empty firewall list' (@(Get-MissingAddress @() @('192.0.2.4')) -join ' ') '192.0.2.4/32'
foreach ($bad in '10.0.0.1', '172.20.0.1', '2001:db8::1', '1', 'x') { Throws "address $bad refused" { Get-MissingAddress @() @($bad) } 'address' }
$zones = [pscustomobject]@{ name = 'example.com' }, [pscustomobject]@{ name = 'sub.example.com' }
Same 'longest zone' (Find-Zone a.sub.example.com $zones).name sub.example.com
Assert 'no zone for a mere suffix' (-not (Find-Zone badexample.com $zones))
Same 'no such kubectl' (Find-Kubectl no-such-program) ''
Same 'a program that is not kubectl' (Find-Kubectl etcd) ''
# The real HTTP call, to a server that answers as Cloudflare does: once with an error, once well.
function Get-Port { $l = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback), 0; $l.Start(); $l.LocalEndpoint.Port; $l.Stop() }
# A job counts as running before its code does, so wait for the port itself.
function Wait-Listening($Port, $Kind) {
    for ($i = 0; $i -lt 240; $i++) {
        $net = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties()
        if (@($net."GetActive${Kind}Listeners"() | Where-Object { $_.Port -eq $Port })) { return }
        Start-Sleep -Milliseconds 250
    }
    throw "FAILED: nothing listens on $Kind port $Port"
}
$web = Get-Port
$job = Start-Job -ArgumentList $web {
    param($port)
    $l = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback), $port; $l.Start()
    foreach ($answer in @('403 Forbidden', '{"success":false,"errors":[{"code":10000,"message":"Authentication error"}]}'), @('200 OK', '{"result":[{"name":"a"}]}')) {
        $c = $l.AcceptTcpClient(); $io = $c.GetStream(); $buffer = New-Object byte[] 65536; $text = ''
        do { $text += [Text.Encoding]::ASCII.GetString($buffer, 0, $io.Read($buffer, 0, 65536)) } until ($text -match "`r`n`r`n" -and ($text -notmatch '^POST' -or $text -match '\}$'))
        $text
        $out = [Text.Encoding]::ASCII.GetBytes("HTTP/1.1 $($answer[0])`r`nContent-Type: application/json`r`nContent-Length: $($answer[1].Length)`r`nConnection: close`r`n`r`n$($answer[1])")
        $io.Write($out, 0, $out.Length); $io.Flush(); Start-Sleep -Milliseconds 200; $c.Close()
    }
}
Wait-Listening $web Tcp
$e = $null; try { & $realApi "http://127.0.0.1:$web" 'my-token' GET '/user?x=1' } catch { $e = $_.Exception }
Same 'HTTP error' $e.Message "GET 127.0.0.1:$web/user: HTTP 403 Authentication error"
Same 'its status' $e.Data['Status'] 403
Same 'HTTP answer' (& $realApi "http://127.0.0.1:$web" 'my-token' POST '/x' @{ a = @(@{ b = 1 }) }).result[0].name a
$seen = (Receive-Job $job -Wait) -join "`n"
Assert 'token and body sent' ($seen -match 'Authorization: Bearer my-token' -and $seen -like '*{"a":`[{"b":1}`]}*')
Remove-Job $job

# DNS over UDP, against a nameserver that knows h.example.com, and one that is a mere resolver (not authoritative).
$dns = Get-Port
$job = Start-Job -ArgumentList $dns {
    param($port)
    $u = New-Object Net.Sockets.UdpClient $port
    for ($i = 0; $i -lt 3; $i++) {
        $from = New-Object Net.IPEndPoint ([Net.IPAddress]::Any), 0; $q = $u.Receive([ref]$from)
        $flags = @(0x84, 0), @(0x84, 3), @(0x81, 0x80); $count = 2, 0, 2
        $a = $q[0..1] + $flags[$i] + @(0, 1, 0, $count[$i], 0, 0, 0, 0) + $q[12..($q.Length - 1)]
        # an alias (CNAME, name spelled out), then the address (name as a pointer)
        if ($count[$i]) { $a += @(1, 104, 0, 0, 5, 0, 1, 0, 0, 1, 44, 0, 2, 0xC0, 12) + @(0xC0, 12, 0, 1, 0, 1, 0, 0, 1, 44, 0, 4, 192, 0, 2, 200) }
        $null = $u.Send([byte[]]$a, $a.Length, $from)
    }
}
Wait-Listening $dns Udp
Same 'address from the nameserver' ((Resolve-At h.example.com 127.0.0.1 $dns).Addresses -join ' ') 192.0.2.200
$none = Resolve-At new.example.com 127.0.0.1 $dns
Assert 'a name it does not have yet' ($none -and -not $none.Addresses)
Assert 'an answer from anybody else does not count' (-not (Resolve-At h.example.com 127.0.0.1 $dns))
$null = Wait-Job $job; Remove-Job $job
Assert 'no answer' (-not (Resolve-At h.example.com 127.0.0.1 $dns))
Assert 'nobody at the address' (Get-UrlProblem h.example.com 127.0.0.1 $dns)

# The same against Cloudflare itself, where the network allows it (GitHub's runners do).
$ns = try { @([Net.Dns]::GetHostAddresses('ns3.cloudflare.com') | Where-Object { $_.AddressFamily -eq 'InterNetwork' })[0].IPAddressToString } catch { $null }
$live = $null; if ($ns) { $live = Resolve-At www.cloudflare.com $ns }
if ($live) {
    Assert 'Cloudflare: a name that exists' ($live.Addresses[0] -match '^\d+(\.\d+){3}$')
    Assert 'Cloudflare: one that does not' (-not (Resolve-At no-such-name-here.cloudflare.com $ns).Addresses)
    $said = Get-UrlProblem www.cloudflare.com $live.Addresses[0]
    Assert "Cloudflare: an HTTP answer ('$said')" (-not $said -or $said -match '^HTTP \d{3}$')
    $said = Get-UrlProblem headlamp.invalid $live.Addresses[0]
    Assert "Cloudflare: no certificate for a name it does not serve ('$said')" ($said -and $said -notmatch '^HTTP')
} else { Write-Host 'skipped: no way to a Cloudflare nameserver from here' }

# --- a Kubernetes API ---
$dir = Join-Path ([IO.Path]::GetTempPath()) "headlamp-install-$([Guid]::NewGuid().ToString('N'))"
$null = New-Item -ItemType Directory $dir
$processes = @()
function Start-Server($Name, $Arguments) {
    $exe = (Get-Command $Name -CommandType Application | Select-Object -First 1).Source
    Start-Process $exe $Arguments -PassThru -RedirectStandardOutput "$dir/$Name.out" -RedirectStandardError "$dir/$Name.log"
}
try {
    $openssl = 'openssl'; if (-not (Get-Command openssl -ErrorAction SilentlyContinue)) { $openssl = 'C:\Program Files\Git\usr\bin\openssl.exe' }
    & { $ErrorActionPreference = 'Continue'; & $openssl genrsa -out "$dir/sa.key" 2048 2>&1 | Out-Null }
    [IO.File]::WriteAllText("$dir/tokens.csv", "admin-token,admin,1,system:masters`nviewer-token,viewer,2`n")
    $etcd = "http://127.0.0.1:$(Get-Port)"; $peer = "http://127.0.0.1:$(Get-Port)"; $port = Get-Port
    $processes += Start-Server etcd @('--data-dir', "$dir/etcd", '--listen-client-urls', $etcd, '--advertise-client-urls', $etcd,
        '--listen-peer-urls', $peer, '--initial-advertise-peer-urls', $peer, '--initial-cluster', "default=$peer", '--unsafe-no-fsync')
    $processes += Start-Server kube-apiserver @('--etcd-servers', $etcd, '--secure-port', $port, '--bind-address', '127.0.0.1', '--cert-dir', "$dir/certs",
        '--service-account-key-file', "$dir/sa.key", '--service-account-signing-key-file', "$dir/sa.key", '--service-account-issuer', 'https://test',
        '--token-auth-file', "$dir/tokens.csv", '--authorization-mode', 'RBAC', '--service-cluster-ip-range', '10.96.0.0/16',
        '--disable-admission-plugins', 'ServiceAccount')
    $server = "https://127.0.0.1:$port"
    $config = @{ apiVersion = 'v1'; kind = 'Config'; 'current-context' = 'test'
        clusters = @(@{ name = 'do-nyc1-test'; cluster = @{ server = $server; 'insecure-skip-tls-verify' = $true } })
        users = @(@{ name = 'admin'; user = @{ token = 'admin-token' } }, @{ name = 'viewer'; user = @{ token = 'viewer-token' } })
        contexts = @(@{ name = 'test'; context = @{ cluster = 'do-nyc1-test'; user = 'admin' } }, @{ name = 'viewer'; context = @{ cluster = 'do-nyc1-test'; user = 'viewer' } }) }
    [IO.File]::WriteAllText("$dir/config", ($config | ConvertTo-Json -Depth 6))
    $Kubeconfig = "$dir/config"; $Context = 'test'
    for ($i = 0; ; $i++) {
        try { if (Get-Object namespace default) { break } } catch { if ($i -gt 60) { throw } }
        Microsoft.PowerShell.Utility\Start-Sleep 1
    }

    # --- the stand-ins ---
    $script:Said = @(); $script:Calls = @(); $script:Answers = @(); $script:Controllers = $false; $script:On = $true
    $script:Firewall = @('192.0.2.50/32')
    function Write-Host($Object) { $script:Said += "$Object" }
    function Read-Host($Prompt, [switch]$AsSecureString) {
        if ($AsSecureString) { throw "asked for a secret: $Prompt" }
        if (-not $script:Answers) { throw "unexpected question: $Prompt" }
        $a, $script:Answers = $script:Answers; $script:Said += "$Prompt $a"; $a
    }
    function Get-PublicAddress { '192.0.2.77' }
    $script:Asked = @(); $script:Lag = 0; $script:Problems = @(); $script:Intercepted = $false
    function Resolve-At($Name, $Server) {
        $script:Asked += $Name
        if ($script:Intercepted) { return }
        if ($Name -ne $Hostname) { return @{ Addresses = @() } }
        if ($script:Lag-- -gt 0) { return @{ Addresses = @() } }
        @{ Addresses = @('192.0.2.200') }
    }
    function Get-UrlProblem($Name, $Address) { if ($script:Problems) { $why, $script:Problems = $script:Problems; $why } }
    function Set-Status($Kind, $Namespace, $Name, $Status) {
        [IO.File]::WriteAllText("$dir/patch", (@{ status = $Status } | ConvertTo-Json -Depth 5))
        $a = 'patch', $Kind, $Name, '--subresource=status', '--type=merge', '--patch-file', "$dir/patch"; if ($Namespace) { $a += '-n', $Namespace }
        $null = Invoke-Kube $a
    }
    function Start-Sleep {
        if (-not $script:Controllers) { return }
        foreach ($w in $Workloads + 'ops/keel') {
            $ns, $name = $w -split '/'; $d = Get-Object deployment $name $ns; if (-not $d) { continue }; $n = [int]$d.spec.replicas
            Set-Status deployment $ns $name @{ observedGeneration = $d.metadata.generation; replicas = $n; updatedReplicas = $n; readyReplicas = $n; availableReplicas = $n }
        }
        $ready = (Get-Object secret cloudflare-api $TunnelNs).data.CLOUDFLARE_API_TOKEN -and "$((Get-Object configmap cloudflare-tunnel-settings $TunnelNs).data | ForEach-Object { $_.TUNNEL_NAME; $_.TUNNEL_ID })".Trim()
        if ($ready) { foreach ($r in (Get-Object tunnelroutes -Namespace $TunnelNs).items) { Set-Status tunnelroute $TunnelNs $r.metadata.name @{ state = 'Ready'; message = 'ok' } } }
    }
    function Invoke-Api($Base, $Token, $Method, $Path, $Body) {
        $script:Calls += [pscustomobject]@{ Call = "$Method $(($Path -split '\?')[0])"; Token = $Token; Body = "$($Body | ConvertTo-Json -Depth 10 -Compress)" }
        $me = @{ id = 'c1'; name = 'test'; region = 'nyc1'; vpc_uuid = 'v1'; endpoint = $server; isolated_workers = $true; control_plane_firewall = @{ enabled = $script:On; allowed_addresses = $script:Firewall } }
        $gw = { param($vpc, $ip) @{ state = 'ACTIVE'; vpcs = @(@{ vpc_uuid = $vpc }); egresses = @{ public_gateways = @(@{ ipv4 = $ip }) } } }
        $r = switch -Wildcard ("$Method $Path") {
            'GET /kubernetes/clusters[?]*' { @{ kubernetes_clusters = @(@{ id = 'c0'; name = 'client'; endpoint = 'https://other.example.com' }, $me) } }
            'GET /kubernetes/clusters/c1' { @{ kubernetes_cluster = $me } }
            'PUT /kubernetes/clusters/c1' { $script:Firewall = $Body.control_plane_firewall.allowed_addresses; $script:On = $Body.control_plane_firewall.enabled; @{} }
            'GET /vpc_nat_gateways*' { @{ vpc_nat_gateways = @((& $gw $script:NatVpc 192.0.2.10), (& $gw v2 192.0.2.99)) } }
            'GET /zones*' { @{ result = @(@{ name = 'example.com'; name_servers = @('127.0.0.1', '127.0.0.1'); account = @{ id = 'acct'; name = 'Acme' } }) } }
            "GET /accounts/acct/cfd_tunnel/$($script:TheirId)" { @{ result = @{ id = $script:TheirId; name = 'old-tunnel'; config_src = $script:Source } } }
            'GET /accounts/acct/cfd_tunnel*name=taken*' { @{ result = @(@{ name = 'taken' }) } }
            'GET /accounts/acct/cfd_tunnel*' { @{ result = @() } }
            default { throw "no such call: $_" }
        }
        $r | ConvertTo-Json -Depth 10 | ConvertFrom-Json
    }
    function Calls($Call) { @($script:Calls | Where-Object { $_.Call -eq $Call }) }
    function Run($Text) { $script:Said = @(); $script:Answers = @($Text -split ' ' | Where-Object { $_ }); Install-Stack; Assert 'every answer used' (-not $script:Answers) }
    function Refused($What, $Text, $Like) {
        Throws $What { Run $Text } $Like
        Assert '  nothing installed' (-not (Get-Object namespace headlamp))
    }
    $env:CLOUDFLARE_API_TOKEN = 'cf-token'; $env:DIGITALOCEAN_ACCESS_TOKEN = 'do-token'
    $Hostname = 'headlamp.example.com'; $script:NatVpc = 'v1'; $Tunnel = 'test'

    # --- which kubectl ---
    $real = $KubectlPath; $named = Join-Path (New-Item -ItemType Directory "$dir/my tools").FullName ('kubectl-v1' + [IO.Path]::GetExtension($real))
    Copy-Item $real $named
    $Kubectl = $named; Throws 'kubectl by path' { Run 'n' } 'Stopped'; Same '  used' $KubectlPath $named
    $Kubectl = 'no-such-program'; Throws 'wrong -Kubectl' { Run '' } 'not a kubectl'; $Kubectl = ''
    $path = $env:PATH; $env:PATH = Split-Path $named
    Throws 'kubectl not found: asked until one fits' { Run 'nope kubectl-v1 n' } 'Stopped'; Same '  used' $KubectlPath $named
    $env:PATH = $path; $KubectlPath = $real

    # --- refusals, before anything is installed ---
    Refused 'wrong cluster' 'n' 'Stopped'
    Same 'outside calls before the cluster was confirmed' $script:Calls.Count 0
    Refused 'firewall declined' 'y n' 'Stopped'
    Same 'firewall writes without a yes' (Calls 'PUT /kubernetes/clusters/c1').Count 0
    Refused 'no nodes yet' 'y y' 'No node is ready'
    Same 'firewall list' ($script:Firewall -join ' ') '192.0.2.50/32 192.0.2.10/32 192.0.2.77/32'

    # A firewall that is off: offered, and only turned on by a yes.
    $script:On = $false; $script:Firewall = @(); $script:Calls = @()
    Refused 'firewall left off' 'y n' 'No node is ready'
    $Yes = $true; Refused 'firewall left off by -Yes' '' 'No node is ready'; $Yes = $false
    $script:NatVpc = 'v9'; Refused 'isolated nodes without a NAT gateway' 'y' 'No node is ready'; $script:NatVpc = 'v1'
    Assert '  and it says why' (($script:Said -join ' ') -like '*would cut them off*')
    Same '  firewall writes' (Calls 'PUT /kubernetes/clusters/c1').Count 0
    Refused 'firewall turned on' 'y y' 'No node is ready'
    Same '  now' "$script:On $($script:Firewall -join ' ')" 'True 192.0.2.10/32 192.0.2.77/32'
    $Context = 'viewer'; Throws 'not an admin' { Run 'y' } 'not a cluster admin'; $Context = 'test'
    $null = Invoke-Kube 'create', '-f', '-' -InputText '{"apiVersion":"v1","kind":"Node","metadata":{"name":"n1"}}'
    Set-Status node '' n1 @{ conditions = @(@{ type = 'Ready'; status = 'True' }) }
    $Hostname = 'headlamp.elsewhere.com'; Refused 'foreign zone' 'y' 'no Cloudflare zone'; $Hostname = 'headlamp.example.com'
    $Tunnel = 'taken'; Refused 'shared tunnel' 'y' 'exists already'; $Tunnel = 'test'
    Refused 'final no' 'y n' 'Stopped'

    $null = Invoke-Kube 'create', 'namespace', 'keel'
    $null = Invoke-Kube 'create', 'deployment', 'keel', '--image=x', '-n', 'keel'
    Refused 'something else called keel/keel' 'y' 'ours needs that name'
    $null = Invoke-Kube 'delete', 'deployment/keel', '-n', 'keel'
    $null = Invoke-Kube 'create', 'deployment', 'both', '--image=keelhq/keel:0.19.1', '--image=x', '-n', 'default'
    Refused 'a Keel that shares its pod' 'y' 'Deployment default/both runs Keel'
    $null = Invoke-Kube 'delete', 'deployment/both', '-n', 'default'

    # --- installs ---
    # First what a run of the former .exe left when it stopped: the bundle, applied server-side, and
    # Keel's password; next to an app of somebody else.
    $script:Controllers = $true
    $null = Invoke-Kube 'create', 'deployment', 'web', '--image=x', '-n', 'default'
    $web = (Get-Object deployment web default).metadata.resourceVersion
    $null = Invoke-Kube 'apply', '--server-side', '--field-manager=headlamp-install', '-f', '-' -InputText (Get-Bundle)
    Set-Data secret keel keel-auth @{ BASIC_AUTH_USER = 'keel'; BASIC_AUTH_PASSWORD = 'a' * 64 }
    function Get-Spec { foreach ($w in $Workloads) { $ns, $name = $w -split '/'; (Get-Object deployment $name $ns).spec | ConvertTo-Json -Depth 30 -Compress } }
    $before = Get-Spec
    $password = (Get-Object secret keel-auth keel).data.BASIC_AUTH_PASSWORD
    Same 'length of the Keel password' ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($password))).Length 64
    Run 'y y'
    Assert 'no Deployment changed, so nothing restarts' ("$(Get-Spec)" -ceq "$before")
    Same 'Keel password of the first run kept' ((Get-Object secret keel-auth keel).data.BASIC_AUTH_PASSWORD -ceq $password) True
    Same 'the other app untouched' (Get-Object deployment web default).metadata.resourceVersion $web
    Assert 'installed' ($script:Said[-1] -like '*Done: https://headlamp.example.com*')
    foreach ($s in 'cf-token', 'do-token') { Assert "$s not printed" (($script:Said -join ' ') -notlike "*$s*") }
    Same 'Cloudflare Access calls' @($script:Calls | Where-Object { $_.Call -like '*/access/*' }).Count 0
    $stored = (Get-Object secret cloudflare-api $TunnelNs).data
    Same 'stored token' ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($stored.CLOUDFLARE_API_TOKEN))) cf-token
    Same 'route' (Get-Object tunnelroute headlamp-example-com $TunnelNs).spec.service $HeadlampService

    # The same run once more changes no workload. DNS and the tunnel take a moment this time.
    $script:Lag = 2; $script:Problems = @('HTTP 530')
    Run 'y y'
    Assert 'waited for DNS and the tunnel' ($script:Lag -lt 0 -and -not $script:Problems)
    Assert 'no Deployment changed, so nothing restarts' ("$(Get-Spec)" -ceq "$before")

    $script:Intercepted = $true; $script:Asked = @(); Run 'y y'; $script:Intercepted = $false
    Same 'on a network that intercepts DNS, the hostname is never asked for' (@($script:Asked | Select-Object -Unique) -join ' ') example.com
    Assert '  and it says so' (($script:Said -join ' ') -like '*was not checked*')
    $keep = $WaitSeconds; $WaitSeconds = 0; $script:Problems = @('HTTP 530')
    Throws 'the reason is shown' { Run 'y y' } 'Last answer: HTTP 530. cloudflared: running'
    $WaitSeconds = $keep

    # Again, with the tunnel stopped meanwhile: scale, password and settings stay.
    $null = Invoke-Kube 'scale', 'deployment/cloudflared', '-n', $TunnelNs, '--replicas=0'
    $Hostname = 'none'; Run 'y y'
    Same 'a stopped tunnel stays stopped' (Get-Object deployment cloudflared $TunnelNs).spec.replicas 0
    Same 'Keel password kept' ((Get-Object secret keel-auth keel).data.BASIC_AUTH_PASSWORD -ceq $password) True
    Same 'token kept' (Get-Object secret cloudflare-api $TunnelNs).data.CLOUDFLARE_API_TOKEN $stored.CLOUDFLARE_API_TOKEN
    $set = (Get-Object configmap cloudflare-tunnel-settings $TunnelNs).data
    Same 'settings kept' "$($set.TUNNEL_NAME) $($set.CLOUDFLARE_ACCOUNT_ID)" 'test acct'

    # --- a cluster with a Keel and a tunnel of its own ---
    function Objects($Yaml) { $null = Invoke-Kube 'apply', '-f', '-' -InputText $Yaml }
    function Secret64($Text) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Text)) }
    function Get-Login { $d = (Get-Object secret keel-auth keel).data; "$(ConvertFrom-Base64 $d.BASIC_AUTH_USER):$(ConvertFrom-Base64 $d.BASIC_AUTH_PASSWORD)" }
    function Get-Workload($Kind, $Ns, $Name, $Image, $Annotations = '{}') {
        "apiVersion: apps/v1`nkind: $Kind`nmetadata: { name: $Name, namespace: $Ns, annotations: $Annotations }`nspec:`n  selector: { matchLabels: { app: $Name } }`n" +
        "  template: { metadata: { labels: { app: $Name } }, spec: { imagePullSecrets: [{ name: pull }, { name: other }], containers: [{ name: c, image: '$Image' }] } }`n---`n"
    }
    $follow = "{ keel.sh/policy: force, keel.sh/matchTag: 'true' }"
    foreach ($ns in 'ops', 'apps', 'edge') { $null = Invoke-Kube 'create', 'namespace', $ns }
    Objects ((Get-Workload Deployment apps web 'ghcr.io/acme/web:main' $follow) + (Get-Workload Deployment apps api 'ghcr.io/acme/api:main' $follow) +
        (Get-Workload Deployment apps idle 'x' '{ keel.sh/policy: never }') + (Get-Workload StatefulSet apps db 'ghcr.io/acme/db:1' $follow) +
        (Get-Workload Deployment edge cf 'cloudflare/cloudflared:2026.1.0'))
    $apps = { foreach ($n in 'web', 'api', 'idle') { (Get-Object deployment $n apps).metadata.resourceVersion } ; (Get-Object deployment cf edge).metadata.resourceVersion }
    $appsBefore = & $apps
    # What the old Keel may do: not app api, and not pull secret "other". In another namespace first.
    $rights = @"
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: old-keel, namespace: apps }
rules:
  - { apiGroups: [apps], resources: [deployments, statefulsets], resourceNames: [web, idle, db], verbs: [get, update] }
  - { apiGroups: [''], resources: [secrets], resourceNames: [pull], verbs: [get] }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: old-keel, namespace: apps }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: old-keel }
subjects: [{ kind: ServiceAccount, name: keel, namespace: ops }]
---
apiVersion: v1
kind: Secret
metadata: { name: login, namespace: ops }
data: { user: $(Secret64 hook), password: $(Secret64 old-password) }
---
apiVersion: v1
kind: Service
metadata: { name: keel-hooks, namespace: ops }
spec: { selector: { app: keel }, ports: [{ port: 80, targetPort: 9300 }] }
---
"@
    $oldKeelYaml = @"
apiVersion: apps/v1
kind: Deployment
metadata: { name: keel, namespace: ops }
spec:
  selector: { matchLabels: { app: keel } }
  template:
    metadata: { labels: { app: keel } }
    spec:
      serviceAccountName: keel
      containers:
        - name: keel
          image: ghcr.io/keel-hq/keel:0.22.4@sha256:$('0' * 64)
          env:
            - { name: POLL, value: 'true' }
            - { name: HELM3_PROVIDER, value: 'false' }
            - { name: SLACK_BOT_TOKEN, value: xoxb-secret }
            - { name: BASIC_AUTH_USER, valueFrom: { secretKeyRef: { name: login, key: user } } }
            - { name: BASIC_AUTH_PASSWORD, valueFrom: { secretKeyRef: { name: login, key: password } } }
"@
    Objects "$rights`n$oldKeelYaml"
    Set-Status deployment ops keel @{ replicas = 1 }
    $null = Invoke-Kube 'delete', 'namespace/keel', '--wait=false' # no controllers, so it goes only by finalizing it
    $gone = Get-Object namespace keel; $gone.spec.finalizers = @()
    foreach ($o in 'deployment/keel', 'service/keel', 'secret/keel-auth') { $null = Invoke-Kube 'delete', $o, '-n', 'keel' }
    $null = Invoke-Kube 'replace', '--raw', '/api/v1/namespaces/keel/finalize', '-f', '-' -InputText ($gone | ConvertTo-Json -Depth 10 -Compress)

    Push-Location $dir
    Throws 'replacing the old Keel declined' { Run 'y n' } 'Stopped'
    Same '  it still runs' (Get-Object deployment keel ops).spec.replicas 1
    $plan = $script:Said -join "`n"
    foreach ($want in 'REPLACES the Keel that runs here: ops/keel (ghcr.io/keel-hq/keel:0.22.4', 'which ours will update: apps/web, apps/db', 'neither will ours: apps/api',
        'user and password of ops/keel are kept', 'Service ops/keel-hooks (port 80, ClusterIP)', 'does not take over: SLACK_BOT_TOKEN.', 'Tunnel already here: edge/cf') { Assert "  it says: $want" $plan.Contains($want) }
    foreach ($s in 'old-password', 'xoxb-secret') { Assert "  $s not printed" (-not $plan.Contains($s)) }

    # Ours does not come up: the old one is stopped but still there, and the next run finishes.
    $script:Controllers = $false; Set-Status deployment ops keel @{ replicas = 0 }; $WaitSeconds = 0
    Throws 'our Keel does not start' { Run 'y y' } 'Not running after'
    Same '  the old one is stopped, not deleted' (Get-Object deployment keel ops).spec.replicas 0
    $script:Controllers = $true; $WaitSeconds = $keep
    Set-Status deployment ops keel @{ replicas = 1 }
    Run 'y y'
    Assert 'the old Keel is gone, ours runs' (-not (Get-Object deployment keel ops) -and (Test-Ours (Get-Object deployment keel keel)))
    Same 'its webhook login is kept' (Get-Login) 'hook:old-password'
    Same 'apps and the other tunnel untouched' "$(& $apps)" "$appsBefore"
    $may = { foreach ($t in @('update', 'apps', 'deployments', 'web'), @('update', 'apps', 'deployments', 'api'), @('update', 'apps', 'statefulsets', 'db'), @('get', '', 'secrets', 'pull'), @('get', '', 'secrets', 'other')) {
            Test-Access keel/keel $t[0] $t[1] $t[2] apps $t[3] } }
    Same 'ours may do what the old one could, and no more' (& $may) 'True False True True False'
    $role = Get-Object role keel-auto-update apps
    Same "the Role is the Keel page's" "$($role.metadata.labels.'app.kubernetes.io/managed-by') $($role.rules.resourceNames -join ' ')" 'headlamp-keel pull web'
    $file = @(Get-ChildItem $dir -Filter 'old-keel-test-*.json' | Sort-Object LastWriteTime)[0].FullName
    $null = Invoke-Kube 'apply', '--dry-run=server', '-f', $file
    Assert 'the saved file can be applied' $true

    # The old one in our namespace, under our names, with rights to everything and its login applied as
    # part of a file; its settings come from a whole Secret.
    foreach ($o in 'deployment/keel', 'service/keel', 'secret/keel-auth') { $null = Invoke-Kube 'delete', $o, '-n', 'keel' }
    $null = Invoke-Kube 'delete', 'role,rolebinding', '--all', '-n', 'apps'
    Objects (@"
apiVersion: v1
kind: Secret
metadata: { name: keel-auth, namespace: keel }
data: { BASIC_AUTH_USER: $(Secret64 hook2), BASIC_AUTH_PASSWORD: $(Secret64 second) }
---
apiVersion: v1
kind: Service
metadata: { name: keel, namespace: keel }
spec: { selector: { app: keel }, ports: [{ port: 9300 }] }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: { name: old-keel }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: cluster-admin }
subjects: [{ kind: ServiceAccount, name: keel, namespace: keel }]
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: keel, namespace: keel, annotations: { meta.helm.sh/release-name: autoupdate } }
spec:
  selector: { matchLabels: { app: keel } }
  template:
    metadata: { labels: { app: keel } }
    spec: { serviceAccountName: keel, containers: [{ name: keel, image: 'keelhq/keel:latest', envFrom: [{ secretRef: { name: keel-auth } }] }] }
"@)
    Run 'y y'
    $plan = $script:Said -join "`n"
    Assert 'a Keel under our names is replaced' ($plan.Contains('REPLACES the Keel that runs here: keel/keel (keelhq/keel:latest)') -and (Test-Ours (Get-Object deployment keel keel)))
    Assert '  Helm is mentioned' $plan.Contains('Helm release autoupdate')
    Same '  our Service finds our Keel' ((Get-Object service keel keel).spec.selector | ConvertTo-Json -Compress) '{"app.kubernetes.io/name":"keel","app.kubernetes.io/part-of":"headlamp-plugins"}'
    Same '  login kept' (Get-Login) 'hook2:second'
    Assert '  rights to everything are gone' (-not (Get-Object clusterrolebinding old-keel) -and -not (Test-Access keel/keel delete apps deployments default web))
    Same '  but those for its apps are there' (& $may) 'True True True True True'
    Run 'y y'
    Assert 'the next run finds nothing to replace' (-not ($script:Said -join ' ').Contains('REPLACES'))
    Same '  login kept' (Get-Login) 'hook2:second'
    Same '  apps untouched' "$(& $apps)" "$appsBefore"

    # --- our namespaces taken, by a tunnel and a Headlamp under our names ---
    function Remove-Namespace($Name) { # no controllers here, so its objects and finalizer have to go by hand
        $null = Invoke-Kube 'delete', 'deployments,secrets,configmaps,services,serviceaccounts,roles,rolebindings,networkpolicies,tunnelroutes', '--all', '-n', $Name
        $null = Invoke-Kube 'delete', "namespace/$Name", '--wait=false'
        $gone = Get-Object namespace $Name; $gone.spec.finalizers = @()
        $null = Invoke-Kube 'replace', '--raw', "/api/v1/namespaces/$Name/finalize", '-f', '-' -InputText ($gone | ConvertTo-Json -Depth 10 -Compress)
    }
    foreach ($ns in $TunnelNs, 'headlamp') { Remove-Namespace $ns; $null = Invoke-Kube 'create', 'namespace', $ns }
    $taken = @"
apiVersion: v1
kind: Secret
metadata: { name: cloudflared-token, namespace: $TunnelNs }
data: { token: $(Secret64 theirs) }
---
apiVersion: v1
kind: Secret
metadata: { name: cloudflare-api, namespace: $TunnelNs }
data: { other: $(Secret64 kept) }
---
apiVersion: v1
kind: Service
metadata: { name: headlamp, namespace: headlamp }
spec: { selector: { app.kubernetes.io/name: headlamp }, ports: [{ port: 80 }] }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: headlamp, namespace: headlamp }
spec:
  selector: { matchLabels: { app.kubernetes.io/name: headlamp } }
  template:
    metadata: { labels: { app.kubernetes.io/name: headlamp } }
    spec: { containers: [{ name: headlamp, image: 'ghcr.io/headlamp-k8s/headlamp:v0.30.0' }] }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: cloudflared, namespace: $TunnelNs }
spec:
  selector: { matchLabels: { app.kubernetes.io/name: cloudflared } }
  template:
    metadata: { labels: { app.kubernetes.io/name: cloudflared } }
    spec: { containers: [{ name: cloudflared, image: 'cloudflare/cloudflared:2026.1.0', env: [{ name: TUNNEL_TOKEN, valueFrom: { secretKeyRef: { name: cloudflared-token, key: token } } }] }] }
"@
    Objects $taken
    function New-Process { # what a run picks is gone when it ends
        $script:Connector = 'cloudflared'; $script:TokenSecret = 'cloudflared-token'; $script:Headlamp = 'headlamp'; $script:TheirTunnels = @(); $script:Adopted = $null; $script:Shared = $false; $script:Openings = @(); $script:Workloads = $usual
    }
    $theirs = { foreach ($o in "deployment cloudflared $TunnelNs", "secret cloudflared-token $TunnelNs", 'deployment headlamp headlamp', 'service headlamp headlamp') { $k, $n, $ns = $o -split ' '; $m = (Get-Object $k $n $ns).metadata; if ($k -eq 'deployment') { "$($m.uid)/$($m.generation)" } else { $m.resourceVersion } } } # a Deployment's version also moves with its status
    $theirsBefore = & $theirs
    $usual = $Workloads; $Hostname = 'headlamp.example.com'
    foreach ($turn in 'first run', 'second run') {
        New-Process; Run 'y y'
        if ($turn -eq 'first run') { Assert 'a tunnel token that cannot be read: not used, and it says so' (($script:Said -join ' ') -like '*Not used for Headlamp: its tunnel token cannot be read*') }
        Assert "${turn}: installed next to their tunnel" ($script:Said[-1] -like '*Done: https://*' -and ($script:Said -join ' ') -like "*Tunnel already here: $TunnelNs/cloudflared*")
        Same '  theirs untouched' "$(& $theirs)" "$theirsBefore"
        if ($turn -eq 'first run') { $generation = (Get-Object deployment headlamp-cloudflared $TunnelNs).metadata.generation }
    }
    $d = Get-Object deployment headlamp-cloudflared $TunnelNs
    Same '  the second run changed nothing' $d.metadata.generation $generation
    Same '  our token has its own Secret' $d.spec.template.spec.containers[0].env[0].valueFrom.secretKeyRef.name headlamp-cloudflared-token
    Same '  which the manager writes' (@((Get-Object deployment cloudflare-tunnel-manager $TunnelNs).spec.template.spec.containers[0].env | Where-Object { $_.name -eq 'TOKEN_SECRET_NAME' })[0].value) headlamp-cloudflared-token
    Assert '  and may write' (Test-Access "$TunnelNs/cloudflare-tunnel-manager" update '' secrets $TunnelNs headlamp-cloudflared-token)
    Assert '  but not theirs' (-not (Test-Access "$TunnelNs/cloudflare-tunnel-manager" update '' secrets $TunnelNs cloudflared-token))
    Same '  the Secret we share keeps their key' (ConvertFrom-Base64 (Get-Object secret cloudflare-api $TunnelNs).data.other) kept
    Same '  our hostname leads to our Headlamp' (Get-Object tunnelroute headlamp-example-com $TunnelNs).spec.service 'http://rtg-headlamp.headlamp.svc.cluster.local:4466'
    Same '  through a Service that finds only ours' ((Get-Object service rtg-headlamp headlamp).spec.selector | ConvertTo-Json -Compress) '{"app.kubernetes.io/name":"headlamp","app.kubernetes.io/part-of":"headlamp-plugins"}'
    $sa = (Get-Object deployment rtg-headlamp headlamp).spec.template.spec.serviceAccountName
    Same '  with its own ServiceAccount' "$sa $((Get-Object serviceaccount $sa headlamp).metadata.name)" 'rtg-headlamp rtg-headlamp'

    # --- their tunnel adopted ---
    $script:TheirId = '11111111-2222-3333-4444-555555555555'; $script:Source = 'cloudflare'
    function Token($Account) { Secret64 "{`"a`":`"$Account`",`"t`":`"$script:TheirId`",`"s`":`"tunnel-secret`"}" }
    function Reset-Theirs($Account) {
        New-Process
        foreach ($ns in $TunnelNs, 'headlamp') { Remove-Namespace $ns; $null = Invoke-Kube 'create', 'namespace', $ns }
        Objects $taken.Replace((Secret64 theirs), (Secret64 (Token $Account)))
        $null = Invoke-Kube 'scale', 'deployment/cloudflared', '-n', $TunnelNs, '--replicas=3'
        $script:TheirsBefore = & $theirs
    }
    function Get-Settings { $s = (Get-Object configmap cloudflare-tunnel-settings $TunnelNs).data; "$($s.CLOUDFLARE_ACCOUNT_ID) $($s.TUNNEL_ID) $($s.TUNNEL_NAME) $($s.TUNNEL_ADOPT)" }

    Reset-Theirs acct
    foreach ($turn in 'first run', 'second run') {
        New-Process; Run 'y y'; $plan = $script:Said -join "`n"
        Assert "${turn}: their tunnel is adopted" ($plan.Contains("$TunnelNs/cloudflared. Headlamp goes on this tunnel") -and $plan.Contains('Tunnel:  old-tunnel') -and $plan.Contains('-Tunnel test is not used') -and $script:Said[-1] -like '*Done: https://*')
        Assert '  no second cloudflared' (-not (Get-Object deployment headlamp-cloudflared $TunnelNs))
        Same '  theirs untouched' "$(& $theirs)" "$script:TheirsBefore"
        Same '  the manager has that tunnel, and keeps its routes' (Get-Settings) "acct $script:TheirId  keep"
        foreach ($s in 'tunnel-secret', (Token acct)) { Assert '  its token is not printed' (-not $plan.Contains($s)) }
    }
    Same '  the manager writes another Secret' (@((Get-Object deployment cloudflare-tunnel-manager $TunnelNs).spec.template.spec.containers[0].env | Where-Object { $_.name -eq 'TOKEN_SECRET_NAME' })[0].value) headlamp-cloudflared-token
    Assert '  and may' (Test-Access "$TunnelNs/cloudflare-tunnel-manager" update '' secrets $TunnelNs headlamp-cloudflared-token)
    Assert '  but not theirs' (-not (Test-Access "$TunnelNs/cloudflare-tunnel-manager" update '' secrets $TunnelNs cloudflared-token))
    $may = (Get-Object role cloudflare-tunnel-operator $TunnelNs).rules | Where-Object { $_.resources -contains 'deployments/scale' }
    Same '  the page may start and stop theirs' $may.resourceNames cloudflared

    Reset-Theirs acct; $Hostname = 'none'; Run 'y y'; $Hostname = 'headlamp.example.com'
    Same 'without a hostname: adopted too' "$(Get-Settings) $(& $theirs)" "acct $script:TheirId  keep $script:TheirsBefore"
    Assert '  no second cloudflared' (-not (Get-Object deployment headlamp-cloudflared $TunnelNs))

    $script:Source = 'local'
    foreach ($case in @('acct', 'its routes are in a file'), @('other', 'its tunnel is in another Cloudflare account')) {
        Reset-Theirs $case[0]; Run 'y y'
        Assert "not adopted: $($case[1])" ($script:Said -join ' ').Contains("Not used for Headlamp: $($case[1])")
        Assert '  ours runs next to it' ([bool](Get-Object deployment headlamp-cloudflared $TunnelNs))
        Same '  theirs untouched, with a tunnel of our own' "$(Get-Settings) $(& $theirs)" "acct  test  $script:TheirsBefore"
    }

    # --- the same in another namespace: ours is there, stopped, until somebody starts it ---
    $script:Source = 'cloudflare'
    function Get-TheirYaml($Name, $Id, $Replicas = 1) {
        $t = Secret64 "{`"a`":`"acct`",`"t`":`"$Id`",`"s`":`"tunnel-secret`"}"
        "apiVersion: apps/v1`nkind: Deployment`nmetadata: { name: $Name, namespace: edge }`nspec:`n  replicas: $Replicas`n  selector: { matchLabels: { app: $Name } }`n" +
        "  template: { metadata: { labels: { app: $Name } }, spec: { containers: [{ name: c, image: 'cloudflare/cloudflared:latest', args: [tunnel, run, --token, $t] }] } }`n---`n"
    }
    function Reset-Edge($Yaml) {
        New-Process
        foreach ($ns in $TunnelNs, 'headlamp', 'edge') { Remove-Namespace $ns; $null = Invoke-Kube 'create', 'namespace', $ns }
        Objects $Yaml
    }
    function Get-Ours { "$((Get-Object deployment cloudflared $TunnelNs).spec.replicas) $(Get-Settings)" }
    Reset-Edge (Get-TheirYaml old $script:TheirId)
    $edge = { (Get-Object deployment old edge).metadata | ForEach-Object { "$($_.uid)/$($_.resourceVersion)" } }; $edgeBefore = & $edge
    Run 'y y'; $plan = $script:Said -join "`n"
    Assert 'a tunnel in another namespace: Headlamp goes on it' ($plan.Contains('edge/old. Headlamp goes on this tunnel') -and $plan.Contains('Tunnel:  old-tunnel') -and $plan.Contains('installed stopped'))
    Same '  ours is stopped, the manager has that tunnel' (Get-Ours) "0 acct $script:TheirId  keep"
    Same '  theirs untouched' (& $edge) $edgeBefore
    Same '  no new tunnel was asked for' @($script:Calls | Where-Object { $_.Call -like 'POST *' }).Count 0
    $null = Invoke-Kube 'scale', 'deployment/cloudflared', '-n', $TunnelNs, '--replicas=2'
    New-Process; Run 'y y'
    Same '  once started, ours stays started' (Get-Ours) "2 acct $script:TheirId  keep"
    $keep = $WaitSeconds; $WaitSeconds = 0; $null = Invoke-Kube 'scale', 'deployment/cloudflared', '-n', $TunnelNs, '--replicas=0'
    $script:Problems = @('HTTP 502'); New-Process
    Throws '  no answer through theirs: it says where to look' { Run 'y y' } 'cloudflared: edge/old. If it runs, a network policy'; $WaitSeconds = $keep

    Reset-Edge (Get-TheirYaml old $script:TheirId 0); Run 'y y'
    Assert 'a stopped one is not used' ($script:Said -join ' ').Contains('Not used for Headlamp: it is stopped')
    Same '  ours runs on a new tunnel' (Get-Ours) '2 acct  test '

    # Their cloudflared may send only to some other app, and namespace headlamp lets in only some other one.
    $closed = (Get-TheirYaml old $script:TheirId) + @"
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: cloudflared-egress, namespace: edge }
spec:
  podSelector: { matchLabels: { app: old } }
  policyTypes: [Egress]
  egress:
    - { ports: [{ port: 7844, protocol: UDP }, { port: 443 }], to: [{ ipBlock: { cidr: 0.0.0.0/0, except: [10.0.0.0/8] } }] }
    - { ports: [{ port: 8080 }], to: [{ namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: public } }, podSelector: { matchExpressions: [{ key: app, operator: In, values: [api, web] }] } }] }
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: other, namespace: edge }
spec: { podSelector: { matchLabels: { app: else } }, policyTypes: [Egress] }
"@
    $policies = { @((Get-Object networkpolicies -Namespace '*').items | ForEach-Object { Get-Id $_ }) -join ' ' }
    Reset-Edge $closed; $before = (Get-Object networkpolicy cloudflared-egress edge).metadata.resourceVersion
    Run 'y n y'; $plan = $script:Said -join "`n"
    Assert 'a policy keeps theirs from Headlamp: it says which' ($plan.Contains('edge/old may not send to namespace headlamp (edge/cloudflared-egress)') -and $plan.Contains('Not used for Headlamp: network policies keep it from Headlamp'))
    Same '  on a no, no policy is added and there is a new tunnel' "$(& $policies) $(Get-Ours)" 'edge/cloudflared-egress edge/other 2 acct  test '
    Reset-Edge $closed; $Yes = $true; Run ''; $Yes = $false
    Same '  -Yes does not add one either' "$(& $policies) $(Get-Ours)" 'edge/cloudflared-egress edge/other 2 acct  test '
    Reset-Edge ($closed + "`n---`napiVersion: networking.k8s.io/v1`nkind: NetworkPolicy`nmetadata: { name: default-deny, namespace: headlamp }`nspec: { podSelector: {}, policyTypes: [Ingress] }")
    Run 'y y y'; $plan = $script:Said -join "`n"
    Assert '  both sides closed: it says so' $plan.Contains('Headlamp may not hear from edge/old (headlamp/default-deny)')
    Same '  on a yes, it adds its own' "$(& $policies) $(Get-Ours)" "edge/cloudflared-egress edge/old-to-headlamp edge/other headlamp/default-deny headlamp/headlamp-from-edge-old 0 acct $script:TheirId  keep"
    New-Process; Run 'y y'
    Assert '  and the next run finds the way open' (-not ($script:Said -join ' ').Contains('network policies block'))
    Same '  theirs untouched' (@((Get-Object networkpolicy cloudflared-egress edge).metadata.generation) -join '') 1

    $here = @{ Namespace = 'edge'; NsLabels = @{ 'kubernetes.io/metadata.name' = 'edge' }; Labels = @{ app = 'old' } }
    $there = @{ Namespace = 'headlamp'; NsLabels = @{ 'kubernetes.io/metadata.name' = 'headlamp'; x = 'true' }; Labels = @{ 'app.kubernetes.io/name' = 'headlamp' } }
    $case = @(
        @('no rule', '[]', 'p'), @('everything', '[{}]', ''), @('the port', '[{ ports: [{ port: 4466 }] }]', ''), @('another port', '[{ ports: [{ port: 80 }] }]', 'p'),
        @('a range', '[{ ports: [{ port: 4000, endPort: 5000 }] }]', ''), @('the port by name', '[{ ports: [{ port: http }] }]', ''), @('UDP only', '[{ ports: [{ port: 4466, protocol: UDP }] }]', 'p'),
        @('every namespace', '[{ to: [{ namespaceSelector: {} }] }]', ''), @('a label of it', "[{ to: [{ namespaceSelector: { matchLabels: { x: 'true' } } }] }]", ''),
        @('its own namespace', '[{ to: [{ podSelector: {} }] }]', 'p'), @('other pods there', '[{ to: [{ namespaceSelector: {}, podSelector: { matchLabels: { a: b } } }] }]', 'p'),
        @('all but one', '[{ to: [{ namespaceSelector: { matchExpressions: [{ key: x, operator: DoesNotExist }] } }] }]', 'p'), @('a second peer', '[{ to: [{ ipBlock: { cidr: 10.0.0.0/8 } }, { namespaceSelector: { matchExpressions: [{ key: x, operator: Exists }] } }] }]', ''))
    foreach ($c in $case) {
        $null = Invoke-Kube 'delete', 'networkpolicies', '--all', '-n', 'edge'
        Objects "apiVersion: networking.k8s.io/v1`nkind: NetworkPolicy`nmetadata: { name: p, namespace: edge }`nspec: { podSelector: { matchLabels: { app: old } }, policyTypes: [Egress], egress: $($c[1]) }"
        Same "egress to $($c[0])" (@(Get-Blocking Egress $here $there) -join ' ') $c[2]
    }
    $null = Invoke-Kube 'delete', 'networkpolicies', '--all', '-n', 'edge'
    Same 'no policy' @(Get-Blocking Egress $here $there).Count 0

    # Two tunnels, one of them run by two workloads.
    $second = '99999999-2222-3333-4444-555555555555'
    $two = (Get-TheirYaml old $script:TheirId) + (Get-TheirYaml old2 $script:TheirId) + (Get-TheirYaml other $second)
    $Hostname = 'none'
    Reset-Edge $two; Run 'y 7 2 y'
    Assert 'several tunnels: listed' ($script:Said -join "`n").Contains('(edge/old, edge/old2)')
    Same '  the chosen one is used' (Get-Ours) "0 acct $second  keep"
    Reset-Edge $two; Run 'y new y'
    Assert '  or none' ((Get-Settings).Trim() -eq '' -and ($script:Said -join ' ').Contains('you chose a new tunnel'))
    Reset-Edge $two; $Tunnel = $second; $Yes = $true; Run ''
    Same '  or the one -Tunnel names' (Get-Ours) "0 acct $second  keep"
    Reset-Edge $two; $Tunnel = ''; Throws '  -Yes does not guess' { Run '' } 'Several tunnels run here'
    Assert '    nothing installed' (-not (Get-Object deployment cloudflare-tunnel-manager $TunnelNs))
    $Yes = $false; $Hostname = 'headlamp.example.com'; $Tunnel = 'test'

    Same 'the tunnel of settings with a list' (Get-SetTunnel ([pscustomobject]@{ TUNNEL_ID = 'x'; TUNNELS = '[{"id":"a"},{"name":"b","run":true}]' })) a
    Same '  of one' (Get-SetTunnel ([pscustomobject]@{ TUNNELS = '[{"name":"b"}]' })) b
    Same '  of none' (Get-SetTunnel $null) ''

    # Every way to hand cloudflared its token.
    foreach ($c in "args: [tunnel, run, --token, '$(Token a1)']", "args: [tunnel, run, '--token=$(Token a1)']", "command: [sh, -c, 'cloudflared tunnel run --token `$T']`n  env: [{ name: T, value: '$(Token a1)' }]",
        "args: [tunnel, --token, '`$(T)']`n  env: [{ name: T, value: '$(Token a1)' }]", "env: [{ name: TUNNEL_TOKEN, value: '$(Token a1)' }]") {
        $pod = Invoke-Kube 'create', '--dry-run=server', '-o', 'json', '-f', '-' -InputText "apiVersion: apps/v1`nkind: Deployment`nmetadata: { name: t, namespace: default }`nspec:`n selector: { matchLabels: { a: b } }`n template:`n  metadata: { labels: { a: b } }`n  spec:`n   containers:`n   - name: c`n     image: cloudflare/cloudflared:latest`n     $($c.Replace("`n  ", "`n     "))`n" | ConvertFrom-Json
        $found = Get-TunnelOf $pod
        Same "tunnel of: $(($c -split '[''`n]')[0])" "$($found.Account) $($found.Id)" "a1 $script:TheirId"
    }
    Same 'setup made no network policies' @((Get-Object networkpolicies -Namespace '*').items).Count 0
    Same '  and no Pod Security level' (@((Get-Object namespaces).items | Where-Object { $_.metadata.labels.'pod-security.kubernetes.io/enforce' }).Count) 0

    Microsoft.PowerShell.Utility\Write-Host "PASS on PowerShell $($PSVersionTable.PSVersion)"
} catch {
    Microsoft.PowerShell.Utility\Write-Host "$_`n$($_.ScriptStackTrace)"
    foreach ($n in 'etcd', 'kube-apiserver') { if (Test-Path "$dir/$n.log") { Get-Content "$dir/$n.log" -Tail 5 } }
    exit 1
} finally {
    Set-Location $PSScriptRoot
    $processes | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue; $_.WaitForExit() }
    Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue
}
