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
for ($i = 0; $i -lt 40 -and $job.State -ne 'Running'; $i++) { Start-Sleep -Milliseconds 250 }
Start-Sleep 2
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
for ($i = 0; $i -lt 40 -and $job.State -ne 'Running'; $i++) { Start-Sleep -Milliseconds 250 }
Start-Sleep 2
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
        foreach ($w in $Workloads) {
            $ns, $name = $w -split '/'; $d = Get-Object deployment $name $ns; $n = [int]$d.spec.replicas
            Set-Status deployment $ns $name @{ observedGeneration = $d.metadata.generation; replicas = $n; updatedReplicas = $n; readyReplicas = $n; availableReplicas = $n }
        }
        $ready = (Get-Object secret cloudflare-api $TunnelNs).data.CLOUDFLARE_API_TOKEN -and (Get-Object configmap cloudflare-tunnel-settings $TunnelNs).data.TUNNEL_NAME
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
    Refused 'no Cilium' 'y y' 'Cilium'
    Same 'firewall list' ($script:Firewall -join ' ') '192.0.2.50/32 192.0.2.10/32 192.0.2.77/32'

    # A firewall that is off: offered, and only turned on by a yes.
    $script:On = $false; $script:Firewall = @(); $script:Calls = @()
    Refused 'firewall left off' 'y n' 'Cilium'
    $Yes = $true; Refused 'firewall left off by -Yes' '' 'Cilium'; $Yes = $false
    $script:NatVpc = 'v9'; Refused 'isolated nodes without a NAT gateway' 'y' 'Cilium'; $script:NatVpc = 'v1'
    Assert '  and it says why' (($script:Said -join ' ') -like '*would cut them off*')
    Same '  firewall writes' (Calls 'PUT /kubernetes/clusters/c1').Count 0
    Refused 'firewall turned on' 'y y' 'Cilium'
    Same '  now' "$script:On $($script:Firewall -join ' ')" 'True 192.0.2.10/32 192.0.2.77/32'
    $Context = 'viewer'; Throws 'not an admin' { Run 'y' } 'not a cluster admin'; $Context = 'test'
    $crd = @{ apiVersion = 'apiextensions.k8s.io/v1'; kind = 'CustomResourceDefinition'; metadata = @{ name = 'ciliumnetworkpolicies.cilium.io' }
        spec = @{ group = 'cilium.io'; scope = 'Namespaced'; names = @{ kind = 'CiliumNetworkPolicy'; plural = 'ciliumnetworkpolicies'; singular = 'ciliumnetworkpolicy' }
            versions = @(@{ name = 'v2'; served = $true; storage = $true; schema = @{ openAPIV3Schema = @{ type = 'object'; 'x-kubernetes-preserve-unknown-fields' = $true } } }) } }
    $null = Invoke-Kube 'apply', '-f', '-' -InputText ($crd | ConvertTo-Json -Depth 10)
    $null = Invoke-Kube 'wait', '--for=condition=Established', '--timeout=60s', 'crd/ciliumnetworkpolicies.cilium.io'
    Refused 'no nodes' 'y' 'No node is ready'
    $null = Invoke-Kube 'create', '-f', '-' -InputText '{"apiVersion":"v1","kind":"Node","metadata":{"name":"n1"}}'
    Set-Status node '' n1 @{ conditions = @(@{ type = 'Ready'; status = 'True' }) }
    $Hostname = 'headlamp.elsewhere.com'; Refused 'foreign zone' 'y' 'no Cloudflare zone'; $Hostname = 'headlamp.example.com'
    $Tunnel = 'taken'; Refused 'shared tunnel' 'y' 'exists already'; $Tunnel = 'test'
    Refused 'final no' 'y n' 'Stopped'

    $null = Invoke-Kube 'create', 'namespace', 'keel'
    $null = Invoke-Kube 'create', 'deployment', 'other-app', '--image=x', '-n', 'keel'
    Refused 'other apps in our namespaces' 'y' 'Deployment other-app'
    $null = Invoke-Kube 'delete', 'deployment/other-app', '-n', 'keel'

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

    # Somebody else's Keel is not touched.
    $null = Invoke-Kube 'label', 'deployment/keel', '-n', 'keel', 'app.kubernetes.io/part-of-'
    Throws 'another Keel' { Run 'y' } 'not from this bundle'
    Microsoft.PowerShell.Utility\Write-Host "PASS on PowerShell $($PSVersionTable.PSVersion)"
} catch {
    Microsoft.PowerShell.Utility\Write-Host "$_`n$($_.ScriptStackTrace)"
    foreach ($n in 'etcd', 'kube-apiserver') { if (Test-Path "$dir/$n.log") { Get-Content "$dir/$n.log" -Tail 5 } }
    exit 1
} finally {
    $processes | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue; $_.WaitForExit() }
    Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue
}
