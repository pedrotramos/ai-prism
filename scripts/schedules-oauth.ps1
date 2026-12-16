<#
.SYNOPSIS
AI Prism: the one-time account setup for scheduled turns that run as the user while they are offline (design §15.7).

.DESCRIPTION
  scripts\schedules-oauth.ps1 [-AccountProfile <ACCOUNT_PROFILE>] [-RotateClientSecret] [-App <name>] <PROFILE>
  scripts\schedules-oauth.ps1 -VerifyOnly <PROFILE>

Run from the repository root (deploy.ps1 does). PROFILE is the WORKSPACE profile; the account profile must belong to an ACCOUNT ADMIN.
Same steps as scripts/schedules-oauth.sh (read its header): find or create the confidential OAuth app integration by name and reconcile
drift, write the client id and secret to the secret scope ai-prism-schedules through STDIN only (never an argument, never printed),
generate token-keys only when absent, copy bundle/optional/schedules-oauth.yml.example, enable the schedules-oauth block of app.yaml.
Idempotent; -RotateClientSecret deletes and recreates the integration (every user then authorizes again).
Without -AccountProfile it prints the one line for the account admin and exits 0.

The scope list below equals OFFLINE_SCOPES + BASE_SCOPES of shared/schedulesOauth.ts (shared/schedulesOauth.test.ts keeps it so).
Works on Windows PowerShell 5.1 and PowerShell 7; needs no Python.
#>
param(
  [Parameter(Mandatory = $true, Position = 0)][string]$Perfil,
  [string]$AccountProfile = '',
  [string]$App = 'ai-prism',
  [switch]$RotateClientSecret,
  [switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'
$Scopes = @(
  'serving.serving-endpoints'
  'sql'
  'dashboards.genie'
  'genie'
  'vectorsearch.vector-search-endpoints'
  'vectorsearch.vector-search-indexes'
  'ai-gateway'
  'iam.current-user:read'
  'openid'
  'email'
  'offline_access'
)
$Scope = 'ai-prism-schedules'
$PtLine = 'Para ligar os agendamentos, um account admin roda: ./deploy.sh --account-profile <perfil-da-conta> --schedules-oauth-only <PROFILE>'
$Yml = 'bundle/optional/schedules-oauth.yml'
$Policy = [ordered]@{ access_token_ttl_in_minutes = 60; refresh_token_ttl_in_minutes = 43200; enable_single_use_refresh_tokens = $true; absolute_session_lifetime_in_minutes = 525600 }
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
function Get-AppUrl {
  $d = Cli-Json @('apps', 'get', $App, '-p', $Perfil, '-o', 'json') "databricks apps get $App"
  $u = if ($d -and $d.url) { ([string]$d.url).TrimEnd('/') } else { '' }
  if (-not $u) { Fail "the app $App has no URL yet (databricks apps get $App -p $Perfil)." }
  $u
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

if ($VerifyOnly) { Invoke-Verify (Get-AppUrl); exit 0 }
if (-not $AccountProfile) {
  if (-not (Test-Path $Yml)) { Write-Host $PtLine }
  exit 0
}

$url = Get-AppUrl
$redirect = "$url/api/schedules/grant/callback"
$name = "AI Prism $([char]0x00B7) $App $([char]0x00B7) agendamentos"
$desired = [ordered]@{ name = $name; confidential = $true; redirect_urls = @($redirect); scopes = @($Scopes); token_access_policy = $Policy }

function Put-Secret([string]$key, [string]$value) {
  $r = Invoke-Cli @('secrets', 'put-secret', $Scope, $key, '-p', $Perfil) $value
  if ($r.Code -ne 0) {
    # the CLI received the secret on stdin and may echo it: neither its stdout nor its stderr is forwarded
    Fail ("databricks secrets put-secret $Scope $key failed (exit code $($r.Code)); the CLI output is not shown because it may echo the value.`n" +
      "If the account admin is not a workspace user, a workspace admin runs first: databricks secrets put-acl $Scope <account-admin-email> WRITE -p $Perfil")
  }
}

$all = Cli-Json @('account', 'custom-app-integration', 'list', '-p', $AccountProfile, '-o', 'json') 'databricks account custom-app-integration list'
# a single integration comes back unwrapped (Windows PowerShell 5.1), and some CLI versions wrap the list in {apps: [...]}
$items = @($all | ForEach-Object { $_ })
if ($items.Count -eq 1 -and $items[0].PSObject.Properties['apps']) { $items = @($items[0].apps) }
elseif ($items.Count -eq 1 -and $items[0].PSObject.Properties['integrations']) { $items = @($items[0].integrations) }
$existing = @($items | Where-Object { $_ -and $_.name -eq $name })
if ($existing.Count -gt 1) { Fail "$($existing.Count) integrations are named `"$name`": delete the extra ones in the account console and rerun." }

$have = @()
$ls = Invoke-Cli @('secrets', 'list-secrets', $Scope, '-p', $Perfil, '-o', 'json')
if ($ls.Code -ne 0) {
  $cs = Invoke-Cli @('secrets', 'create-scope', $Scope, '-p', $Perfil)
  if ($cs.Code -ne 0 -and $cs.Err -notmatch 'already exists') { Fail "could not create the secret scope ${Scope}: $($cs.Err.Trim())" }
} elseif (-not [string]::IsNullOrWhiteSpace($ls.Out)) {
  try { $have = @(@($ls.Out | ConvertFrom-Json) | ForEach-Object { $_.key }) } catch { $have = @() }
}

function New-Integration {
  $f = Json-Arg $desired
  try { $d = Cli-Json @('account', 'custom-app-integration', 'create', '--json', "@$f", '-p', $AccountProfile, '-o', 'json') 'databricks account custom-app-integration create' -Quiet }
  finally { Remove-Item -Force $f -ErrorAction SilentlyContinue }
  if (-not $d -or -not $d.client_id -or -not $d.client_secret) { Fail 'the integration was created but the CLI returned no client id/secret; delete it in the account console and rerun.' }
  $d
}

$newClient = $null
$recover = "scripts/schedules-oauth.ps1 -AccountProfile $AccountProfile -App $App $Perfil"
$deleted = $false
if ($existing.Count -eq 1 -and $RotateClientSecret) {
  # said BEFORE the delete: after it every stored grant stops working and every user authorizes again
  Write-Host '==> -RotateClientSecret: deleting the integration and creating it again; every user must authorize again (their stored grants stop working)'
  $r = Invoke-Cli @('account', 'custom-app-integration', 'delete', [string]$existing[0].integration_id, '-p', $AccountProfile)
  if ($r.Code -ne 0) { Fail "deleting the integration failed: $($r.Err.Trim())" }
  $deleted = $true
  $existing = @()
}
if ($existing.Count -eq 0) {
  if ($deleted) { $script:RecoverHint = "The old integration is already deleted and the new one was NOT created. Recover with: $recover" }
  $d = New-Integration
  $script:RecoverHint = ''  # created: a later failure (a secret write) must not claim the integration is missing
  $newClient = @([string]$d.client_id, [string]$d.client_secret)
  Write-Host "==> integration created: $name"
} else {
  $cur = $existing[0]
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
  if ($have -notcontains 'client-id') { Put-Secret 'client-id' ([string]$cur.client_id) }
  if ($have -notcontains 'client-secret') { Fail 'the integration exists but the secret client-secret is missing and the CLI cannot show it again: rerun with -RotateClientSecret.' }
}
if ($newClient) {
  Put-Secret 'client-id' $newClient[0]
  Put-Secret 'client-secret' $newClient[1]
}
if ($have -notcontains 'token-keys') {
  $b = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($b); $rng.Dispose()
  Put-Secret 'token-keys' ('k1:' + [Convert]::ToBase64String($b))
}

# the bundle resources and the app env
New-Item -ItemType Directory -Force -Path (Split-Path $Yml) | Out-Null
$wantYml = [System.IO.File]::ReadAllText((Join-Path (Get-Location) "$Yml.example"), $Utf8)
$curYml = if (Test-Path $Yml) { [System.IO.File]::ReadAllText((Join-Path (Get-Location) $Yml), $Utf8) } else { $null }
if ($curYml -ne $wantYml) {
  [System.IO.File]::WriteAllText((Join-Path (Get-Location) $Yml), $wantYml, $Utf8)
  Write-Host "==> $Yml written"
}
$appPath = Join-Path (Get-Location) 'app.yaml'
$text = [System.IO.File]::ReadAllText($appPath, $Utf8)
$m = [regex]::Match($text, '(?s)(# BEGIN schedules-oauth\r?\n)(.*?)(\r?\n\s*# END schedules-oauth)')
if (-not $m.Success) { Fail 'app.yaml has no "# BEGIN schedules-oauth" block.' }
$inner = $m.Groups[2].Value
$block = [regex]::Replace($inner, '(?m)^(\s*)# (- name: |  valueFrom: |  value: )', '$1$2')
if ($block -ne $inner) {
  $text = $text.Substring(0, $m.Groups[2].Index) + $block + $text.Substring($m.Groups[2].Index + $m.Groups[2].Length)
  [System.IO.File]::WriteAllText($appPath, $text, $Utf8)
  Write-Host '==> app.yaml: schedules-oauth env enabled'
}
Write-Host "==> schedules: account setup done (secrets are in the scope $Scope; no value was printed)"
