#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('start', 'stop', 'status', 'run-supervisor')][string]$Action,
    # This controller owns exactly one tailnet port.
    [ValidateRange(4178, 4178)][int]$Port = 4178
)

$ErrorActionPreference = 'Stop'
$taskName = 'WiMap-Acquire-Controller'
$repo = Split-Path $PSScriptRoot -Parent
$stateDir = Join-Path $env:LOCALAPPDATA 'WiMap-Acquire'
$logDir = Join-Path $stateDir 'logs'
$stopFile = Join-Path $stateDir 'stop'
$supervisorLog = Join-Path $logDir 'supervisor.log'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$target = "127.0.0.1:$Port"
$nodeArgs = '--title={0}-{1} "{2}" --port {3}' -f $taskName, $identity.User.Value, (Join-Path $repo 'server.js'), $Port
$taskArgs = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" -Action run-supervisor -Port {1}' -f $PSCommandPath, $Port
$legacyPort = 4173
$legacyNodeArgs = '--title={0}-{1} "{2}" --port {3}' -f $taskName, $identity.User.Value, (Join-Path $repo 'server.js'), $legacyPort
$legacyTaskArgs = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" -Action run-supervisor -Port {1}' -f $PSCommandPath, $legacyPort
$windowsPS = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null

function Write-SupervisorLog($message) {
    if ((Get-Item -LiteralPath $supervisorLog -ErrorAction SilentlyContinue).Length -gt 1MB) {
        Move-Item -LiteralPath $supervisorLog -Destination "$supervisorLog.1" -Force
    }
    Add-Content -LiteralPath $supervisorLog -Value ('{0:o} {1}' -f [DateTimeOffset]::Now, $message)
}

# File handles serialize independent controller invocations across logon sessions.
function Open-Lock($name) {
    [IO.File]::Open((Join-Path $stateDir $name), 'OpenOrCreate', 'ReadWrite', 'None')
}

function Get-AcquireTask {
    $task = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
    if ($task -and ($task.Actions.Count -ne 1 -or $task.Actions[0].Execute -ne $windowsPS -or
        $task.Actions[0].Arguments -notin @($taskArgs, $legacyTaskArgs) -or $task.Principal.UserId -notin @($identity.Name, $identity.User.Value, $env:USERNAME))) {
        throw "Task $taskName belongs to a different launcher or user."
    }
    $task
}

function Get-OwnedNodes {
    # The tag, server path and creation time distinguish our process from other listeners and recycled PIDs.
    foreach ($item in Get-CimInstance Win32_Process -Filter "Name='node.exe'") {
        $cmdLine = if ($item.CommandLine) { $item.CommandLine.TrimEnd() } else { '' }
        if (!$cmdLine -or (!$cmdLine.EndsWith(" $nodeArgs", [StringComparison]::OrdinalIgnoreCase) -and
            !$cmdLine.EndsWith(" $legacyNodeArgs", [StringComparison]::OrdinalIgnoreCase))) { continue }
        $proc = Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue
        if ($proc -and $proc.Handle -and [Math]::Abs(($proc.StartTime - $item.CreationDate).TotalMilliseconds) -lt 1) {
            $proc
        }
    }
}

function Stop-Node($proc) {
    try {
        if (!$proc.HasExited) { $proc.Kill() }
        if (!$proc.WaitForExit(5000)) { throw "Node PID $($proc.Id) did not exit." }
    } catch [InvalidOperationException] {
        if (!$proc.HasExited) { throw }
    }
}

function Get-Health {
    try {
        $request = [Net.HttpWebRequest]::Create("http://$target/healthz")
        $request.Proxy = $null
        $request.Timeout = 2000
        $request.ReadWriteTimeout = 2000
        $request.AllowAutoRedirect = $false
        $response = $request.GetResponse()
        try {
            if ([int]$response.StatusCode -eq 200) {
                $reader = [IO.StreamReader]::new($response.GetResponseStream())
                try { $health = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
                if ($health.ok -eq $true -and $health.port -eq $Port -and $health.pid -gt 0) { return $health }
            }
        } finally { $response.Dispose() }
    } catch [Net.WebException] {
        if ($_.Exception.Response) { $_.Exception.Response.Dispose() }
    } catch { return $null }
}

function Invoke-Tailscale([string]$arguments) {
    # Bound every CLI call so a stalled daemon cannot block child checks or shutdown.
    $info = [Diagnostics.ProcessStartInfo]::new((Get-Command tailscale.exe -CommandType Application).Source, $arguments)
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    $process = [Diagnostics.Process]::Start($info)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (!$process.WaitForExit(4000)) {
            $process.Kill()
            throw "tailscale $arguments timed out."
        }
        if ($process.ExitCode -ne 0) { throw "tailscale $arguments failed: $($stderr.Result.Trim()) $($stdout.Result.Trim())" }
        $stdout.Result
    } finally { $process.Dispose() }
}

function Get-TailStatus { (Invoke-Tailscale 'status --peers=false --json') | ConvertFrom-Json }
function Get-ServeConfig { (Invoke-Tailscale 'serve status --json') | ConvertFrom-Json }

function Test-FunnelEntry($config) {
    [bool]($config.AllowFunnel.PSObject.Properties.Name -match ":$Port$")
}

function Test-Forward($config) {
    $rule = $config.TCP."$Port"
    $rule.TCPForward -eq $target -and !$rule.TerminateTLS -and !$rule.ProxyProtocol -and !(Test-FunnelEntry $config)
}

function Get-ProtectedRules($config) {
    foreach ($section in 'TCP', 'Web', 'AllowFunnel') {
        foreach ($entry in ($config.$section.PSObject.Properties | Sort-Object Name)) {
            if ($entry.Name -match '(^|:)(443|8443)$') {
                "$section/$($entry.Name) = $(ConvertTo-Json -InputObject $entry.Value -Compress -Depth 20)"
            }
        }
    }
}

function Sync-Tailnet([bool]$refresh) {
    $status = Get-TailStatus
    if ($status.BackendState -ne 'Running' -or !$status.Self.Online) { return $false }
    $config = Get-ServeConfig
    if (Test-FunnelEntry $config) { throw "Existing Funnel entry on $Port prevents private Serve setup." }
    if ($refresh -or !(Test-Forward $config)) {
        Invoke-Tailscale "serve --bg --tcp=$Port tcp://$target" | Out-Null
        Write-SupervisorLog "Configured tailnet TCP $Port -> $target"
    }
    return $true
}

function Run-Supervisor {
    $lock = Open-Lock 'supervisor.lock'
    $child = $null
    try {
        Get-OwnedNodes | ForEach-Object { Stop-Node $_ }
        $env:HOST = '127.0.0.1'
        $node = (Get-Command node.exe -CommandType Application).Source
        $retryAt = [datetime]::MinValue
        $delay = 1
        $tailCheck = [datetime]::MinValue
        $online = $false
        while (!(Test-Path -LiteralPath $stopFile)) {
            $now = [datetime]::UtcNow
            if (!$child -and $now -ge $retryAt) {
                $child = Start-Process $node -ArgumentList $nodeArgs -WorkingDirectory $repo -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir 'node.out.log') -RedirectStandardError (Join-Path $logDir 'node.err.log')
                Write-SupervisorLog "Started Node PID $($child.Id)"
                $failures = 0
                $started = $now
            }
            $healthy = $child -and !$child.HasExited -and (Get-Health).pid -eq $child.Id
            if ($child) {
                if ($healthy) {
                    $failures = 0
                    if (($now - $started).TotalSeconds -ge 30) { $delay = 1 }
                } else {
                    $failures++
                }
                if ($child.HasExited -or $failures -ge 3) {
                    Write-SupervisorLog "Node PID $($child.Id) exited or failed health checks. Retrying in $delay s."
                    Stop-Node $child
                    $child.Dispose()
                    $child = $null
                    $retryAt = [datetime]::UtcNow.AddSeconds($delay)
                    $delay = [Math]::Min(30, $delay * 2)
                }
            }
            $sinceCheck = ($now - $tailCheck).TotalSeconds
            if ($healthy -and ($sinceCheck -ge 15 -or $sinceCheck -lt 0)) {
                try { $online = Sync-Tailnet (!$online -or $sinceCheck -gt 30) }
                catch { Write-SupervisorLog $_.Exception.Message; $online = $false }
                $tailCheck = $now
            }
            Start-Sleep -Milliseconds 1000
        }
    } catch {
        Write-SupervisorLog $_.Exception.Message
        throw
    } finally {
        try {
            if ($child) { Stop-Node $child; $child.Dispose() }
        } finally { $lock.Dispose() }
    }
}

function Show-Status {
    $task = Get-AcquireTask
    $nodes = @(Get-OwnedNodes)
    $health = Get-Health
    $state = if ($task) { $task.State } else { 'unregistered' }
    $nodeIds = if ($nodes) { $nodes.Id -join ', ' } else { 'none' }
    $healthText = if ($health) { '200 OK ' + (ConvertTo-Json $health -Compress) } else { 'unavailable' }
    Write-Output "Task $taskName = $state", "Supervised Node PID = $nodeIds", "Local /healthz = $healthText", "Windows = http://$target/"
    try {
        $config = Get-ServeConfig
        $rule = $config.TCP."$Port"
        $mapping = if ($rule) { ConvertTo-Json $rule -Compress } else { 'absent' }
        Write-Output "Tailnet TCP $Port = $mapping", "Funnel entry for $Port = $(Test-FunnelEntry $config)"
        $status = Get-TailStatus
        Write-Output "Tailscale = $($status.BackendState)"
        $ipv4 = $status.TailscaleIPs | Where-Object { $_ -notmatch ':' } | Select-Object -First 1
        if ($ipv4) { Write-Output "Mac (IP) = http://$($ipv4):$Port/" }
        if ($status.Self.DNSName) {
            $dns = $status.Self.DNSName.TrimEnd('.')
            Write-Output "Mac (MagicDNS) = http://$($dns.Split('.')[0]):$Port/", "Mac (DNS) = http://$($dns):$Port/"
        }
    } catch { Write-Output $_.Exception.Message }
}

function Start-Controller {
    $task = Get-AcquireTask
    if ($task -and $task.Actions[0].Arguments -eq $legacyTaskArgs) {
        Stop-Controller | Out-Null
        $task = $null
    }
    if (Test-Path -LiteralPath $stopFile) { Remove-Item -LiteralPath $stopFile }
    if (!$task -or $task.State -ne 'Running') {
        $exec = New-ScheduledTaskAction -Execute $windowsPS -Argument $taskArgs -WorkingDirectory $repo
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
        $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
        Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $exec -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
        Start-ScheduledTask -TaskName $taskName -TaskPath '\'
    }
    $deadline = [datetime]::UtcNow.AddSeconds(60)
    do {
        $health = Get-Health
        if ($health -and $health.pid -in @(Get-OwnedNodes).Id -and (Get-AcquireTask).State -eq 'Running') {
            try {
                $status = Get-TailStatus
                if ($status.BackendState -eq 'Running' -and $status.Self.Online -and (Test-Forward (Get-ServeConfig))) {
                    Show-Status
                    return
                }
            } catch { Write-Verbose $_.Exception.Message }
        }
        Start-Sleep -Seconds 1
    } while ([datetime]::UtcNow -lt $deadline)
    Show-Status
    throw "Startup did not become ready in 60 s. See $logDir for recovery logs."
}

function Stop-Controller {
    $task = Get-AcquireTask
    [IO.File]::WriteAllText($stopFile, 'stop')
    if ($task) { Disable-ScheduledTask -TaskName $taskName -TaskPath '\' | Out-Null }
    # Wait for the supervisor's finally block, including any in-flight Serve repair.
    $deadline = [datetime]::UtcNow.AddSeconds(15)
    do {
        try { $lock = Open-Lock 'supervisor.lock'; break } catch [IO.IOException] { Start-Sleep -Milliseconds 250 }
    } while ([datetime]::UtcNow -lt $deadline)
    if (!$lock -and $task) {
        Stop-ScheduledTask -TaskName $taskName -TaskPath '\'
        Start-Sleep -Seconds 1
        $lock = Open-Lock 'supervisor.lock'
    }
    if (!$lock) { throw 'Supervisor is still stopping. Retry stop.' }
    try {
        if ($task) {
            Stop-ScheduledTask -TaskName $taskName -TaskPath '\'
            Unregister-ScheduledTask -TaskName $taskName -TaskPath '\' -Confirm:$false
        }
        Get-OwnedNodes | ForEach-Object { Stop-Node $_ }
        $before = Get-ServeConfig
        if ($before.TCP."$Port") { Invoke-Tailscale "serve --tcp=$Port off" | Out-Null }
        $legacyRule = $before.TCP."$legacyPort"
        if ($legacyRule -and $legacyRule.TCPForward -eq "127.0.0.1:$legacyPort") {
            Invoke-Tailscale "serve --tcp=$legacyPort off" | Out-Null
        }
        $after = Get-ServeConfig
        if ($after.TCP."$Port") { throw "TCP $Port is still configured." }
        $afterLegacy = $after.TCP."$legacyPort"
        if ($afterLegacy -and $afterLegacy.TCPForward -eq "127.0.0.1:$legacyPort") {
            throw "TCP $legacyPort is still configured."
        }
        $protected = @(Get-ProtectedRules $before) -join '|'
        if ($protected -cne (@(Get-ProtectedRules $after) -join '|')) {
            throw 'Serve/Funnel rules for 443 or 8443 differ between the before and after snapshots.'
        }
        Write-Output "Stopped $taskName. TCP $Port is off. Verified Serve/Funnel rules for 443 and 8443 are unchanged."
    } finally { $lock.Dispose() }
}

switch ($Action) {
    'run-supervisor' { Run-Supervisor }
    'status' { Show-Status }
    default {
        $controlLock = Open-Lock 'control.lock'
        try {
            if ($Action -eq 'start') { Start-Controller } else { Stop-Controller }
        } finally { $controlLock.Dispose() }
    }
}
