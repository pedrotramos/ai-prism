<#
.SYNOPSIS
AI Prism: the one-time account setup for scheduled turns that run as the user while they are offline (design §15.7, zero-ops §15.15).

.DESCRIPTION
  scripts\schedules-oauth.ps1 [-AccountProfile <ACCOUNT_PROFILE>] [-Catalog <catalog>] [-Schema <schema>] [-RecreateIntegration] [-App <name>] <PROFILE>
  scripts\schedules-oauth.ps1 -VerifyOnly <PROFILE>

Run from the repository root (deploy.ps1 does). PROFILE is the WORKSPACE profile (the deployer, who owns the app schema); the account profile
must belong to an ACCOUNT ADMIN. Same steps as scripts/schedules-oauth.sh (read its header): there is nothing to rotate and no secret is
created, piped or stored (the integration is a PUBLIC client; the token key ring lives in Unity Catalog secrets, owned by the app).
It finds or creates the public integration and reconciles drift, grants the app's service principal USE CATALOG, USE SCHEMA and CREATE SECRET
once (idempotent; when it cannot, the run still succeeds, says UC secrets are unavailable and leaves the schedules disabled), and sets the
client id (not a secret) in the schedules-oauth block of app.yaml. -RecreateIntegration is for incidents only: every user authorizes again.
Without -AccountProfile it prints the one line for the account admin and exits 0.

The scope list below equals OFFLINE_SCOPES + BASE_SCOPES of shared/schedulesOauth.ts (shared/schedulesOauth.test.ts keeps it so).
Works on Windows PowerShell 5.1 and PowerShell 7; needs no Python.
#>
param(
  [Parameter(Mandatory = $true, Position = 0)][string]$Perfil,
  [string]$AccountProfile = '',
  [string]$App = 'ai-prism',
  [string]$Catalog = 'ai_prism',
  [string]$Schema = 'default', # the key ring's schema (keyStoreLocation(): TOOLS_SCHEMA); a parity test keeps it equal to app.yaml and to sh
  [switch]$RecreateIntegration,
  [switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'
$Scopes = @(
  'model-serving'
  'sql'
  'genie'
  'vector-search'
  'ai-gateway'
  'iam.current-user:read'
  'openid'
  'email'
  'offline_access'
)
$PtLine = 'Para ligar os agendamentos, um account admin roda: ./deploy.sh --account-profile <perfil-da-conta> --schedules-oauth-only <PROFILE>'
# the FULL policy (design 15.19.2, T0 Q-l): public client, single-use refresh tokens, a 90-day sliding refresh TTL kept alive by the app, an absolute
# lifetime of 365 days (single-use requires one, max 525600, unset is rejected). Every update sends all four fields, or the API fails. The two
# numbers equal REFRESH_TTL_MINUTES and SESSION_LIFETIME_MINUTES of shared/schedulesOauth.ts (a lint keeps them equal).
$Policy = [ordered]@{ access_token_ttl_in_minutes = 60; refresh_token_ttl_in_minutes = 129600; enable_single_use_refresh_tokens = $true; absolute_session_lifetime_in_minutes = 525600 }
$Utf8 = New-Object System.Text.UTF8Encoding $false

if (-not (Test-Path 'app.yaml')) { Write-Error 'run scripts\schedules-oauth.ps1 from the repository root (app.yaml not found)'; exit 2 }

$script:RecoverHint = ''
function Fail($msg) { [Console]::Error.WriteLine($msg); if ($script:RecoverHint) { [Console]::Error.WriteLine($script:RecoverHint) }; exit 1 }
function Quote-Arg([string]$a) { if ($a -match '[\s"]') { '"' + ($a -replace '"', '\"') + '"' } else { $a } }

# Runs the databricks CLI. Stdin (a string) goes to the process' standard input byte for byte; it is never logged.
function Invoke-Cli([string[]]$CliArgs, [string]$Stdin = $null) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'databricks'
  $psi.Arguments = ($CliArgs | ForEach-Object { Quote-Arg $_ }) -join ' '
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.RedirectStandardInput = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
  $p = [System.Diagnostics.Process]::Start($psi)
  $outTask = $p.StandardOutput.ReadToEndAsync()
  $errTask = $p.StandardError.ReadToEndAsync()
  if ($null -ne $Stdin) {
    $bytes = $Utf8.GetBytes($Stdin)
    $p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $p.StandardInput.BaseStream.Flush()
  }
  $p.StandardInput.Close()
  $p.WaitForExit()
  [pscustomobject]@{ Code = $p.ExitCode; Out = $outTask.Result; Err = $errTask.Result }
}
function Cli-Json([string[]]$CliArgs, [string]$What, [switch]$Quiet) {
  $r = Invoke-Cli $CliArgs
  # -Quiet for a call whose answer or input carries a secret: on failure only the step name and the exit code are printed
  if ($r.Code -ne 0) { if ($Quiet) { Fail "$What failed (exit code $($r.Code))" } else { Fail "$What failed: $($r.Err.Trim())" } }
  if ([string]::IsNullOrWhiteSpace($r.Out)) { return $null }
  try { $r.Out | ConvertFrom-Json } catch { Fail "${What}: the CLI did not answer JSON." }
}
# the body goes through a temp file (--json @path): PowerShell 5.1 mangles quotes in native arguments. It holds no secret.
function Json-Arg($obj) {
  $f = [System.IO.Path]::GetTempFileName()
  [System.IO.File]::WriteAllText($f, ($obj | ConvertTo-Json -Depth 6 -Compress), $Utf8)
  $f
}
function Get-AppInfo {
  $d = Cli-Json @('apps', 'get', $App, '-p', $Perfil, '-o', 'json') "databricks apps get $App"
  $u = if ($d -and $d.url) { ([string]$d.url).TrimEnd('/') } else { '' }
  if (-not $u) { Fail "the app $App has no URL yet (databricks apps get $App -p $Perfil)." }
  [pscustomobject]@{ Url = $u; Sp = [string]$d.service_principal_client_id }
}
function Test-EnvEnabled {
  if (-not (Test-Path 'app.yaml')) { return $false }
  $m = [regex]::Match([System.IO.File]::ReadAllText((Join-Path (Get-Location) 'app.yaml'), $Utf8), '(?s)# BEGIN schedules-oauth\r?\n(.*?)\r?\n\s*# END schedules-oauth')
  $m.Success -and ($m.Groups[1].Value -match '(?m)^\s*- name: OAUTH_CONNECTION_CLIENT_ID')
}
function Invoke-Verify($url) {
  if ($env:SCHEDULES_OAUTH_SKIP_VERIFY -eq '1') { return }
  $target = if ($env:SCHEDULES_OAUTH_VERIFY_URL) { $env:SCHEDULES_OAUTH_VERIFY_URL } else { "$url/api/admin/oauth-connection/verify" }
  try {
    $r = Invoke-Cli @('auth', 'token', '-p', $Perfil, '-o', 'json')
    $token = if ($r.Code -eq 0) { ($r.Out | ConvertFrom-Json).access_token } else { '' }
    if (-not $token) { throw 'no OAuth token for the profile' }
    $res = Invoke-RestMethod -Uri $target -Method Post -Body '{}' -ContentType 'application/json' -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 30
    Write-Host ('==> verify: ' + $(if ($res.ok) { 'ok' } else { "not ready ($(([string]$res.code).Substring(0, [Math]::Min(40, ([string]$res.code).Length))))" }))
  } catch {
    [Console]::Error.WriteLine('WARNING: verify did not complete (' + $_.Exception.GetType().Name + '); run the check again from Settings -> Administrators.')
  }
}

if ($VerifyOnly) { Invoke-Verify (Get-AppInfo).Url; exit 0 }
if (-not $AccountProfile) {
  if (-not (Test-EnvEnabled)) { Write-Host $PtLine }
  exit 0
}

$info = Get-AppInfo
$url = $info.Url
$sp = $info.Sp
$redirect = "$url/api/schedules/grant/callback"
$name = "AI Prism $([char]0x00B7) $App $([char]0x00B7) agendamentos"
$desired = [ordered]@{ name = $name; confidential = $false; redirect_urls = @($redirect); scopes = @($Scopes); token_access_policy = $Policy }

$all = Cli-Json @('account', 'custom-app-integration', 'list', '-p', $AccountProfile, '-o', 'json') 'databricks account custom-app-integration list'
# a single integration comes back unwrapped (Windows PowerShell 5.1), and some CLI versions wrap the list in {apps: [...]}
$items = @($all | ForEach-Object { $_ })
if ($items.Count -eq 1 -and $items[0].PSObject.Properties['apps']) { $items = @($items[0].apps) }
elseif ($items.Count -eq 1 -and $items[0].PSObject.Properties['integrations']) { $items = @($items[0].integrations) }
$existing = @($items | Where-Object { $_ -and $_.name -eq $name })
if ($existing.Count -gt 1) { Fail "$($existing.Count) integrations are named `"$name`": delete the extra ones in the account console and rerun." }
$recover = "scripts/schedules-oauth.ps1 -AccountProfile $AccountProfile -App $App $Perfil"

if ($existing.Count -eq 1 -and -not $RecreateIntegration -and $existing[0].confidential -eq $true) {
  Fail ("the integration `"$name`" is a CONFIDENTIAL client and an update cannot change that. Rerun with -RecreateIntegration: " +
    'it deletes and creates the integration again, and every user must authorize again.')
}

function New-Integration {
  $f = Json-Arg $desired
  try { $d = Cli-Json @('account', 'custom-app-integration', 'create', '--json', "@$f", '-p', $AccountProfile, '-o', 'json') 'databricks account custom-app-integration create' -Quiet }
  finally { Remove-Item -Force $f -ErrorAction SilentlyContinue }
  if (-not $d -or -not $d.client_id) {
    # the create call succeeded: the integration exists, so the rerun finds it by name and reads its client id
    $script:RecoverHint = ''
    Fail "the integration was created but the CLI answer had no client id; rerun to look it up by name: $recover"
  }
  [string]$d.client_id
}

$deleted = $false
if ($existing.Count -eq 1 -and $RecreateIntegration) {
  # said BEFORE the delete: after it every stored grant stops working and every user authorizes again
  Write-Host '==> -RecreateIntegration: deleting the integration and creating it again; every user must authorize again (their stored grants stop working)'
  $r = Invoke-Cli @('account', 'custom-app-integration', 'delete', [string]$existing[0].integration_id, '-p', $AccountProfile)
  if ($r.Code -ne 0) { Fail "deleting the integration failed: $($r.Err.Trim())" }
  $deleted = $true
  $existing = @()
}
if ($existing.Count -eq 0) {
  if ($deleted) { $script:RecoverHint = "The old integration is already deleted and the new one was NOT created. Recover with: $recover" }
  $clientId = New-Integration
  $script:RecoverHint = ''  # created: a later failure must not claim the integration is missing
  Write-Host "==> integration created (public client): $name"
} else {
  $cur = $existing[0]
  $clientId = [string]$cur.client_id
  $curScopes = @(@($cur.scopes) | Sort-Object)
  $drift = (@($cur.redirect_urls) -join '|') -ne $redirect -or (($curScopes -join '|') -ne ((@($Scopes) | Sort-Object) -join '|'))
  foreach ($k in $Policy.Keys) { if ($null -eq $cur.token_access_policy -or $cur.token_access_policy.$k -ne $Policy[$k]) { $drift = $true } }
  if ($drift) {
    $f = Json-Arg ([ordered]@{ redirect_urls = @($redirect); scopes = @($Scopes); token_access_policy = $Policy })
    try { $null = Cli-Json @('account', 'custom-app-integration', 'update', [string]$cur.integration_id, '--json', "@$f", '-p', $AccountProfile) 'databricks account custom-app-integration update' }
    finally { Remove-Item -Force $f -ErrorAction SilentlyContinue }
    Write-Host '==> integration reconciled (redirect URL, scopes or token policy had drifted)'
  } else {
    Write-Host '==> integration up to date'
  }
  if (-not $clientId) { Fail 'the integration has no client id in the CLI answer; rerun with -RecreateIntegration.' }
}

# Idempotent: reads the grants first and updates only what is missing. False when it cannot be made.
function Set-Grant([string]$kind, [string]$fullName, [string[]]$wanted) {
  $g = Invoke-Cli @('grants', 'get', $kind, $fullName, '-p', $Perfil, '-o', 'json')
  if ($g.Code -ne 0) { return $false }
  $have = @()
  try { $have = @(@(($g.Out | ConvertFrom-Json).privilege_assignments) | Where-Object { $_ -and $_.principal -eq $sp } | ForEach-Object { @($_.privileges) }) } catch { return $false }
  $missing = @($wanted | Where-Object { $have -notcontains $_ })
  if ($missing.Count -eq 0) { return $true }
  $f = Json-Arg ([ordered]@{ changes = @([ordered]@{ principal = $sp; add = @($missing) }) })
  try { $u = Invoke-Cli @('grants', 'update', $kind, $fullName, '--json', "@$f", '-p', $Perfil) } finally { Remove-Item -Force $f -ErrorAction SilentlyContinue }
  $u.Code -eq 0
}
# Enables (with the client id) or disables the schedules-oauth env block of app.yaml. Idempotent; rewrites the file only on a change.
function Set-SchedulesEnv([bool]$enabled, [string]$cid) {
  $appPath = Join-Path (Get-Location) 'app.yaml'
  $text = [System.IO.File]::ReadAllText($appPath, $Utf8)
  $m = [regex]::Match($text, '(?s)(# BEGIN schedules-oauth\r?\n)(.*?)(\r?\n\s*# END schedules-oauth)')
  if (-not $m.Success) { Fail 'app.yaml has no "# BEGIN schedules-oauth" block.' }
  $inner = $m.Groups[2].Value
  if ($enabled) {
    $block = [regex]::Replace($inner, '(?m)^(\s*)# (- name: )', '$1$2')
    $block = [regex]::Replace($block, "(?m)^(\s*)(?:# )?(  value: )'[^']*'", { param($x) "$($x.Groups[1].Value)$($x.Groups[2].Value)'$cid'" })
  } else {
    $block = [regex]::Replace($inner, '(?m)^(\s*)(- name: )', '$1# $2')
    $block = [regex]::Replace($block, "(?m)^(\s*)(  value: )'[^']*'", { param($x) "$($x.Groups[1].Value)# $($x.Groups[2].Value)''" })
  }
  if ($block -ne $inner) {
    $text = $text.Substring(0, $m.Groups[2].Index) + $block + $text.Substring($m.Groups[2].Index + $m.Groups[2].Length)
    [System.IO.File]::WriteAllText($appPath, $text, $Utf8)
    Write-Host ('==> app.yaml: the schedules client id is ' + $(if ($enabled) { 'set' } else { 'removed (schedules disabled)' }))
  }
}
# the app owns its key ring in Unity Catalog; without the grant (or without UC secrets) the schedules stay off (D-7)
$granted = [bool]$sp -and (Set-Grant 'catalog' $Catalog @('USE_CATALOG')) -and (Set-Grant 'schema' "$Catalog.$Schema" @('USE_SCHEMA', 'CREATE_SECRET'))
if (-not $granted) {
  Set-SchedulesEnv $false ''  # D-7: disabled means disabled, also when an earlier run had enabled it, and BEFORE any early exit
  [Console]::Error.WriteLine("WARNING: UC secrets are unavailable for the app: could not grant its service principal access to create secrets in $Catalog.$Schema " +
    '(an old metastore, or the deployer does not own the schema). The integration exists, but the schedules stay DISABLED. ' +
    "Fix the grant and rerun: $recover")
  exit 0
}

Set-SchedulesEnv $true $clientId
Write-Host '==> schedules: account setup done'
