<#
.SYNOPSIS
AI Prism: the one-time account setup for scheduled turns that run as the user while they are offline (design §15.7, zero-ops §15.15).

.DESCRIPTION
  scripts\schedules-oauth.ps1 [-AccountProfile <ACCOUNT_PROFILE>] [-Catalog <catalog>] [-Schema <schema>] [-KeyStore uc|secret_scope] [-RecreateIntegration] [-App <name>] <PROFILE>
  scripts\schedules-oauth.ps1 -VerifyOnly <PROFILE>

Run from the repository root (deploy.ps1 does). PROFILE is the WORKSPACE profile (the deployer, who owns the app schema); the account profile
must belong to an ACCOUNT ADMIN. Same steps as scripts/schedules-oauth.sh (read its header): there is nothing to rotate and no secret is
created, piped or stored (the integration is a PUBLIC client; the token key ring lives in Unity Catalog secrets, owned by the app).
It finds or creates the public integration and reconciles drift, then picks where the app keeps its token key ring by the KEY LADDER (design
15.20.3; the deploy decides, the app never switches on its own): rung 1 uc on the app schema (USE CATALOG, USE SCHEMA, CREATE SECRET for the app SP);
rung 2 uc on an app-SP-owned schema <catalog>.ai_prism_keys, ONLY on the "not applicable ... privilege version" error and ONLY with
SCHEDULES_OWNED_SCHEMA_RUNG=1 (off until the live probe P1 passes); rung 3 secret_scope (a scope the app creates itself; the deploy grants nothing).
Any OTHER grant failure leaves the schedules disabled (D-7), and the script never moves uc to secret_scope by itself. -KeyStore uc|secret_scope is the
operator override. The client id and the key-store values (all plain, none a secret) go into the schedules-oauth block of app.yaml, exactly what
server/keyStores.ts keyStoreConfig() accepts. -RecreateIntegration is for incidents only: every user authorizes again.
Without -AccountProfile it prints the one line for the account admin and exits 0.
AI agent type (2.1.0): the integration is created as an "AI agent" connection (is_agent:true on the REST create, an undocumented field captured from the account console;
read the header of scripts/schedules-oauth.sh). An existing STANDARD integration is never deleted or recreated: a warning with the migration steps, unless the
environment variable SCHEDULES_OAUTH_RECREATE_AS_AGENT=1 creates a new "<name> - agent" integration next to it and switches the client id. An update never sends is_agent.

The scope list below equals OFFLINE_SCOPES + BASE_SCOPES of shared/schedulesOauth.ts (shared/schedulesOauth.test.ts keeps it so).
Works on Windows PowerShell 5.1 and PowerShell 7; needs no Python.
#>
param(
  [Parameter(Mandatory = $true, Position = 0)][string]$Perfil,
  [string]$AccountProfile = '',
  [string]$App = 'ai-prism',
  [string]$Catalog = 'ai_prism',
  [string]$Schema = 'default', # the key ring's schema (keyStoreLocation(): TOOLS_SCHEMA); a parity test keeps it equal to app.yaml and to sh
  [string]$KeyStore = '',
  [switch]$RecreateIntegration,
  [switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'
if ($KeyStore -notin @('', 'uc', 'secret_scope')) { [Console]::Error.WriteLine("-KeyStore must be uc or secret_scope (got: $KeyStore)"); exit 2 }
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
$name = "AI Prism - $App - agendamentos"
# the name before sched-k5 (a middle dot): the consent page mangles it and refuses the authorization. Built from a char code: this file stays ASCII.
$legacyName = "AI Prism $([char]0x00B7) $App $([char]0x00B7) agendamentos"
$desired = [ordered]@{ name = $name; confidential = $false; redirect_urls = @($redirect); scopes = @($Scopes); token_access_policy = $Policy }
$agentName = "$name - agent"
$recreateAsAgent = ($env:SCHEDULES_OAUTH_RECREATE_AS_AGENT -eq '1')

$all = Cli-Json @('account', 'custom-app-integration', 'list', '-p', $AccountProfile, '-o', 'json') 'databricks account custom-app-integration list'
# a single integration comes back unwrapped (Windows PowerShell 5.1), and some CLI versions wrap the list in {apps: [...]}
$items = @($all | ForEach-Object { $_ })
if ($items.Count -eq 1 -and $items[0].PSObject.Properties['apps']) { $items = @($items[0].apps) }
elseif ($items.Count -eq 1 -and $items[0].PSObject.Properties['integrations']) { $items = @($items[0].integrations) }
$existing = @($items | Where-Object { $_ -and $_.name -eq $name })
if ($existing.Count -gt 1) { Fail "$($existing.Count) integrations are named `"$name`": delete the extra ones in the account console and rerun." }
$legacy = @($items | Where-Object { $_ -and $_.name -eq $legacyName })
$agentTwin = @($items | Where-Object { $_ -and $_.name -eq $agentName })
if ($agentTwin.Count -gt 1) { Fail "$($agentTwin.Count) integrations are named `"$agentName`": delete the extra ones in the account console and rerun." }
if ($legacy.Count -gt 1) { Fail "$($legacy.Count) integrations are named `"$legacyName`": delete the extra ones in the account console and rerun." }
$legacyInUse = $false
if ($existing.Count -eq 0 -and $legacy.Count -eq 1) {
  # NEVER a second integration silently: the legacy one is this app's integration. It is reconciled in place and kept (a delete ends every stored authorization); only -RecreateIntegration replaces it.
  $existing = $legacy
  $legacyInUse = $true
}
$recover = "scripts/schedules-oauth.ps1 -AccountProfile $AccountProfile -App $App $Perfil"
if ($agentTwin.Count -eq 1 -and -not $RecreateIntegration) {
  # an earlier SCHEDULES_OAUTH_RECREATE_AS_AGENT=1 run created the agent integration: it is the one in use, the standard one is left alone
  $existing = $agentTwin
  [Console]::Error.WriteLine("NOTE: using the AI agent integration `"$agentName`"; the older standard integration of this app (if any) is not used and was not touched.")
}

if ($existing.Count -eq 1 -and -not $RecreateIntegration -and $existing[0].confidential -eq $true) {
  Fail ("the integration `"$name`" is a CONFIDENTIAL client and an update cannot change that. Rerun with -RecreateIntegration: " +
    'it deletes and creates the integration again, and every user must authorize again.')
}

function Get-AccountId {
  if ($env:SCHEDULES_OAUTH_ACCOUNT_ID) { return $env:SCHEDULES_OAUTH_ACCOUNT_ID.Trim() }
  $r = Invoke-Cli @('auth', 'describe', '-p', $AccountProfile, '-o', 'json')
  $v = ''
  if ($r.Code -eq 0) {
    try {
      $d = $r.Out | ConvertFrom-Json
      if ($d.details -and $d.details.account_id) { $v = [string]$d.details.account_id }
      elseif ($d.details -and $d.details.configuration -and $d.details.configuration.account_id) { $v = [string]$d.details.configuration.account_id.value }
      elseif ($d.account_id) { $v = [string]$d.account_id }
    } catch { $v = '' }
  }
  if (-not $v) { Fail "could not read the account id of the profile $AccountProfile (databricks auth describe); set SCHEDULES_OAUTH_ACCOUNT_ID=<account id> and rerun." }
  $v
}
function Get-ApiPath([string]$Extra = '') {
  $p = "/api/2.0/accounts/$(Get-AccountId)/oauth2/custom-app-integrations"
  if ($Extra) { "$p/$Extra" } else { $p }
}
function Get-ManualSteps([string]$IntName) {
  'Create the connection by hand: Databricks account console > Settings > App connections > Add connection, connection type "AI agent", ' +
    "name `"$IntName`", public client (no client secret), redirect URL $redirect, scopes $(@($Scopes) -join ', '), " +
    'access token 60 min, refresh token 129600 min (90 days) with single-use refresh tokens and an absolute session lifetime of 525600 min (365 days). ' +
    "Then rerun (the script finds it by name): $recover"
}
# GET through the REST API (the typed CLI answer drops fields it does not know, such as is_agent). $null when it cannot be read.
function Get-Integration([string]$IntegrationId) {
  $r = Invoke-Cli @('api', 'get', (Get-ApiPath $IntegrationId), '-p', $AccountProfile)
  if ($r.Code -ne 0) { return $null }
  try { $d = $r.Out | ConvertFrom-Json } catch { return $null }
  if ($d -and $d.PSObject.Properties['integration'] -and $d.integration) { $d.integration } else { $d }
}
# $true / $false when the answer reports is_agent, $null when it does not
function Get-AgentFlag($d) {
  if ($d -and $d.PSObject.Properties['is_agent'] -and ($d.is_agent -is [bool])) { return [bool]$d.is_agent }
  $null
}
function New-Integration([string]$IntName = '') {
  $body = [ordered]@{}
  foreach ($k in $desired.Keys) { $body[$k] = $desired[$k] }
  $body['is_agent'] = $true
  if ($IntName) { $body['name'] = $IntName }
  $f = Json-Arg $body
  try { $r = Invoke-Cli @('api', 'post', (Get-ApiPath), '--json', "@$f", '-p', $AccountProfile, '-o', 'json') }
  finally { Remove-Item -Force $f -ErrorAction SilentlyContinue }
  if ($r.Code -ne 0) {
    if ($r.Err -match 'is_agent' -or $r.Out -match 'is_agent') {
      Fail ('the API rejected the is_agent field (the AI agent connection type is not in the public API reference). Nothing was created. ' + (Get-ManualSteps $body['name']))
    }
    Fail "databricks account custom-app-integration create (REST) failed (exit code $($r.Code))"
  }
  $d = $null
  try { if (-not [string]::IsNullOrWhiteSpace($r.Out)) { $d = $r.Out | ConvertFrom-Json } } catch { $d = $null }
  if (-not $d -or -not $d.client_id) {
    # the create call succeeded: the integration exists, so the rerun finds it by name and reads its client id
    $script:RecoverHint = ''
    Fail "the integration was created but the CLI answer had no client id; rerun to look it up by name: $recover"
  }
  $flag = $null
  if ($d.integration_id) { $flag = Get-AgentFlag (Get-Integration ([string]$d.integration_id)) }
  if ($flag -eq $false) {
    $script:RecoverHint = ''
    Fail ("the integration `"$($body['name'])`" was created but the API reports is_agent=false: it ignored the field, so it is a STANDARD application. It was NOT deleted. Delete it in the account console and create it by hand as `"AI agent`". " + (Get-ManualSteps $body['name']))
  }
  if ($null -eq $flag) {
    $script:RecoverHint = ''
    [Console]::Error.WriteLine('WARNING: the integration was created with is_agent:true but the API answer does not report the type, so it could not be verified. Check in Settings > App connections that the connection type is "AI agent".')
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
  Write-Host "==> integration created (public client, AI agent): $name"
} else {
  $cur = $existing[0]
  $isAgent = $null
  if ($cur.integration_id) { $isAgent = Get-AgentFlag (Get-Integration ([string]$cur.integration_id)) }
  if ($isAgent -eq $false) {
    if ($recreateAsAgent) {
      Write-Host "==> SCHEDULES_OAUTH_RECREATE_AS_AGENT=1: `"$($cur.name)`" is a standard application; creating `"$agentName`" as AI agent next to it (nothing is deleted); every user must authorize again"
      $cur = [pscustomobject]@{ client_id = (New-Integration $agentName); integration_id = ''; redirect_urls = @($redirect); scopes = @($Scopes); token_access_policy = [pscustomobject]$Policy }
      Write-Host "==> integration created (public client, AI agent): $agentName"
    } else {
      [Console]::Error.WriteLine("WARNING: the integration `"$($cur.name)`" is a STANDARD application, not an AI agent connection. The connection type cannot be changed, so the script keeps using this integration and deletes nothing. " +
        "To migrate: create a NEW integration as `"AI agent`" (Settings > App connections, or rerun with SCHEDULES_OAUTH_RECREATE_AS_AGENT=1 and the script creates it as `"$agentName`"), put its client id in app.yaml as " +
        'OAUTH_CONNECTION_CLIENT_ID (the script does it for you), and every user authorizes the schedules again (their stored grants belong to the old client).')
    }
  } elseif ($null -eq $isAgent) {
    [Console]::Error.WriteLine('NOTE: the API does not report the connection type of the existing integration; if it was not created as "AI agent", the type cannot be changed (see SCHEDULES_OAUTH_RECREATE_AS_AGENT).')
  }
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
  if ($legacyInUse) {
    [Console]::Error.WriteLine('WARNING: the integration still has its legacy name (with a middle dot). The Databricks consent page mangles that name and the authorization fails ("Unexpected consent data received"), ' +
      'so no NEW user can authorize until it is replaced. It was left untouched because replacing it ends every stored authorization. Rerun with -RecreateIntegration when you are ready ' +
      "(every user then authorizes again): $recover -RecreateIntegration")
  } elseif ($legacy.Count -gt 0) {
    [Console]::Error.WriteLine('NOTE: an integration with the legacy name (a middle dot) also exists in the account. It is not used and was not touched; delete it in the account console when no one needs it.')
  }
}

# Idempotent: reads the grants first and updates only what is missing. False when it cannot be made.
function Set-Grant([string]$kind, [string]$fullName, [string[]]$wanted) {
  # 'ok', 'not_applicable' (ONLY the privilege-model-1.0 error: "not applicable" AND "privilege version" in the CLI message) or 'failed'. The text is never printed.
  $g = Invoke-Cli @('grants', 'get', $kind, $fullName, '-p', $Perfil, '-o', 'json')
  if ($g.Code -ne 0) { return 'failed' }
  $have = @()
  try { $have = @(@(($g.Out | ConvertFrom-Json).privilege_assignments) | Where-Object { $_ -and $_.principal -eq $sp } | ForEach-Object { @($_.privileges) }) } catch { return 'failed' }
  $missing = @($wanted | Where-Object { $have -notcontains $_ })
  if ($missing.Count -eq 0) { return 'ok' }
  $f = Json-Arg ([ordered]@{ changes = @([ordered]@{ principal = $sp; add = @($missing) }) })
  try { $u = Invoke-Cli @('grants', 'update', $kind, $fullName, '--json', "@$f", '-p', $Perfil) } finally { Remove-Item -Force $f -ErrorAction SilentlyContinue }
  if ($u.Code -eq 0) { return 'ok' }
  $low = "$($u.Err)".ToLowerInvariant()
  if ($low.Contains('not applicable') -and $low.Contains('privilege version')) { return 'not_applicable' }
  'failed'
}
# Rung 1: the schema first (a refusal leaves nothing granted), then the catalog.
function Grant-AppSchema {
  if (-not $sp) { return 'failed' }
  $r = Set-Grant 'schema' "$Catalog.$Schema" @('USE_SCHEMA', 'CREATE_SECRET')
  if ($r -ne 'ok') { return $r }
  if ((Set-Grant 'catalog' $Catalog @('USE_CATALOG')) -eq 'ok') { return 'ok' }
  'failed'
}
# Rung 2: <catalog>.ai_prism_keys owned by the app SP (an owner may create secrets without CREATE SECRET), plus USE CATALOG. Idempotent. Off until P1 passes.
$OwnedSchema = 'ai_prism_keys'
$Rung2On = ($env:SCHEDULES_OWNED_SCHEMA_RUNG -eq '1')
function Initialize-OwnedSchema {
  if (-not $sp) { return $false }
  $full = "$Catalog.$OwnedSchema"
  $owner = $null
  $g = Invoke-Cli @('schemas', 'get', $full, '-p', $Perfil, '-o', 'json')
  if ($g.Code -eq 0) {
    try { $owner = ($g.Out | ConvertFrom-Json).owner } catch { return $false }
  } else {
    $c = Invoke-Cli @('schemas', 'create', $OwnedSchema, $Catalog, '-p', $Perfil, '-o', 'json')
    if ($c.Code -ne 0) { return $false }
  }
  if ($owner -ne $sp) {
    $u = Invoke-Cli @('schemas', 'update', $full, '--owner', $sp, '-p', $Perfil)
    if ($u.Code -ne 0) { return $false }
  }
  (Set-Grant 'catalog' $Catalog @('USE_CATALOG')) -eq 'ok'
}
# The ENABLED entries of the schedules-oauth block of app.yaml as it is now (what an earlier run left).
function Get-BlockValue([string]$name) {
  $appPath = Join-Path (Get-Location) 'app.yaml'
  if (-not (Test-Path $appPath)) { return '' }
  $m = [regex]::Match([System.IO.File]::ReadAllText($appPath, $Utf8), '(?s)# BEGIN schedules-oauth\r?\n(.*?)\r?\n\s*# END schedules-oauth')
  if (-not $m.Success) { return '' }
  $e = [regex]::Match($m.Groups[1].Value, "(?m)^[ \t]*- name: $name\r?\n[ \t]*value: '([^']*)'")
  if ($e.Success) { return $e.Groups[1].Value }
  ''
}
# Writes the schedules-oauth block: every entry named in $values is enabled with that plain value, every OTHER managed entry is commented out (so a value
# of an earlier, different answer never survives). Idempotent; rewrites the file only on a change.
$ManagedEnv = @('OAUTH_CONNECTION_CLIENT_ID', 'SCHEDULES_KEY_STORE', 'SCHEDULES_KEY_SCHEMA', 'SCHEDULES_KEY_SCOPE', 'SCHEDULES_KEY_STORE_REASON')
function Set-SchedulesEnv([hashtable]$values) {
  $appPath = Join-Path (Get-Location) 'app.yaml'
  $text = [System.IO.File]::ReadAllText($appPath, $Utf8)
  $m = [regex]::Match($text, '(?s)(# BEGIN schedules-oauth\r?\n)(.*?)(\r?\n\s*# END schedules-oauth)')
  if (-not $m.Success) { Fail 'app.yaml has no "# BEGIN schedules-oauth" block.' }
  $inner = $m.Groups[2].Value
  $entry = "(?m)^([ \t]*)(?:# )?- name: (\w+)(\r?\n)\1(?:# )?  value: '[^']*'"
  $block = [regex]::Replace($inner, $entry, {
    param($x)
    $i = $x.Groups[1].Value; $n = $x.Groups[2].Value; $nl = $x.Groups[3].Value
    if ($ManagedEnv -notcontains $n) { return $x.Value }
    if ($values.ContainsKey($n)) { return "$i- name: $n$nl$i  value: '$($values[$n])'" }
    "$i# - name: $n$nl$i#   value: ''"
  })
  if ($block -ne $inner) {
    $text = $text.Substring(0, $m.Groups[2].Index) + $block + $text.Substring($m.Groups[2].Index + $m.Groups[2].Length)
    [System.IO.File]::WriteAllText($appPath, $text, $Utf8)
    Write-Host ('==> app.yaml: the schedules settings are ' + $(if ($values.Count -gt 0) { 'set' } else { 'removed (schedules disabled)' }))
  }
}
# Rung 3 / operator secret_scope: the scope the APP creates for itself. $null when the name could not be a valid scope (the app would refuse it).
function Get-ScopeValues([string]$reason) {
  $scope = "aiprism-$App-schedule-keys"
  if ($scope -notmatch '^[A-Za-z0-9_.@-]{1,128}$' -or $scope -match '^\.+$') { return $null }
  @{ SCHEDULES_KEY_STORE = 'secret_scope'; SCHEDULES_KEY_SCOPE = $scope; SCHEDULES_KEY_STORE_REASON = $reason }
}
# secret_scope on a scope that ALREADY exists (an app deleted and recreated gets a NEW service principal and nobody holds an ACL on the old scope): the deployer
# (a workspace admin) gives the app SP MANAGE through put-acl. Idempotent (skipped when the SP already has MANAGE), never removes another ACL, never touches a
# secret (the key ring is kept). No scope yet -> nothing (the app creates it and owns it). $true = nothing left to do; $false = the ACL could not be ensured.
function Confirm-ScopeAcl([string]$Scope) {
  $l = Invoke-Cli @('secrets', 'list-scopes', '-p', $Perfil, '-o', 'json')
  if ($l.Code -ne 0) { return $false }
  $rows = @()
  try {
    $d = if ([string]::IsNullOrWhiteSpace($l.Out)) { @() } else { $l.Out | ConvertFrom-Json }
    $rows = if ($d -and $d.PSObject.Properties['scopes']) { @($d.scopes) } else { @($d) }
  } catch { return $false }
  if (-not (@($rows | Where-Object { $_ -and $_.name -eq $Scope }).Count)) { return $true }
  if (-not $sp) { return $false }
  $a = Invoke-Cli @('secrets', 'list-acls', $Scope, '-p', $Perfil, '-o', 'json')
  if ($a.Code -ne 0) { return $false }
  $acls = @()
  try {
    $d = if ([string]::IsNullOrWhiteSpace($a.Out)) { @() } else { $a.Out | ConvertFrom-Json }
    $acls = if ($d -and $d.PSObject.Properties['items']) { @($d.items) } else { @($d) }
  } catch { return $false }
  if (@($acls | Where-Object { $_ -and $_.principal -eq $sp -and $_.permission -eq 'MANAGE' }).Count) { return $true }
  $p = Invoke-Cli @('secrets', 'put-acl', $Scope, $sp, 'MANAGE', '-p', $Perfil)
  if ($p.Code -ne 0) { return $false }
  Write-Host '==> key store: the app now has MANAGE on the existing secret scope (its key ring is kept)'
  $true
}
function Resolve-ScopeStore([string]$reason) {
  $v = Get-ScopeValues $reason
  if (-not $v) { return @{ Values = $null; Why = 'scope_name' } }
  if (Confirm-ScopeAcl $v.SCHEDULES_KEY_SCOPE) { return @{ Values = $v; Why = '' } }
  @{ Values = $null; Why = 'scope_acl' }
}
# The key ladder (design 15.20.3): returns @{ Values = hashtable-or-$null; Why = '' }.
function Resolve-KeyStore {
  if ($KeyStore -eq 'secret_scope') {
    return Resolve-ScopeStore 'operator'
  }
  $r = Grant-AppSchema
  if ($r -eq 'ok') {
    $v = @{ SCHEDULES_KEY_STORE = 'uc' }
    if ($KeyStore -eq 'uc') { $v['SCHEDULES_KEY_STORE_REASON'] = 'operator' }
    return @{ Values = $v; Why = '' }
  }
  if ($r -ne 'not_applicable' -or $KeyStore) { return @{ Values = $null; Why = 'grant' } }  # D-7: any other failure, or an operator who asked for uc, disables
  $ownedUc = (Get-BlockValue 'SCHEDULES_KEY_STORE') -eq 'uc' -and (Get-BlockValue 'SCHEDULES_KEY_STORE_REASON') -eq 'privilege_model_1_0' -and (Get-BlockValue 'SCHEDULES_KEY_SCHEMA') -eq $OwnedSchema
  if ((Get-BlockValue 'SCHEDULES_KEY_STORE') -eq 'uc' -and -not $ownedUc) {
    return @{ Values = $null; Why = 'sticky_uc' }  # a uc that WORKED (rung 1 or the operator's) is never downgraded by this script
  }
  if (($Rung2On -or $ownedUc) -and (Initialize-OwnedSchema)) {
    return @{ Values = @{ SCHEDULES_KEY_STORE = 'uc'; SCHEDULES_KEY_SCHEMA = $OwnedSchema; SCHEDULES_KEY_STORE_REASON = 'privilege_model_1_0' }; Why = '' }
  }
  if ($ownedUc) { return @{ Values = $null; Why = 'sticky_uc' } }  # rung 2's uc is kept (and re-verified) without the opt-in; if it cannot be verified, disable rather than downgrade
  Resolve-ScopeStore 'privilege_model_1_0'
}

$decision = Resolve-KeyStore
if ($null -eq $decision.Values) {
  Set-SchedulesEnv @{}  # D-7: disabled means disabled, also when an earlier run had enabled it, and BEFORE any early exit
  if ($decision.Why -eq 'sticky_uc') {
    [Console]::Error.WriteLine('WARNING: Unity Catalog reports CREATE SECRET as not applicable, but this app.yaml already uses uc: this script never moves uc to a secret scope by itself. ' +
      "The schedules stay DISABLED. If the move is intended, rerun with -KeyStore secret_scope (an incident tool): $recover")
  } elseif ($decision.Why -eq 'scope_name') {
    [Console]::Error.WriteLine("WARNING: the app name `"$App`" cannot form a valid secret scope name (aiprism-<app>-schedule-keys), so the schedules stay DISABLED.")
  } elseif ($decision.Why -eq 'scope_acl') {
    [Console]::Error.WriteLine('WARNING: the key store is a workspace secret scope that already exists, but this deploy could not give the app access to it (the app may have been recreated, ' +
      'so it is a new service principal; the deployer needs to be a workspace admin or MANAGE on the scope). The schedules stay DISABLED. ' +
      "Fix the access and rerun: $recover")
  } else {
    [Console]::Error.WriteLine("WARNING: UC secrets are unavailable for the app: could not grant its service principal access to create secrets in $Catalog.$Schema " +
      '(an old metastore, or the deployer does not own the schema). The integration exists, but the schedules stay DISABLED. ' +
      "Fix the grant and rerun: $recover")
  }
  exit 0
}

$final = @{ OAUTH_CONNECTION_CLIENT_ID = $clientId }
foreach ($k in $decision.Values.Keys) { $final[$k] = $decision.Values[$k] }
Set-SchedulesEnv $final
$reason = $decision.Values['SCHEDULES_KEY_STORE_REASON']
$where = if ($decision.Values['SCHEDULES_KEY_STORE'] -eq 'uc') {
  $sch = if ($decision.Values['SCHEDULES_KEY_SCHEMA']) { $decision.Values['SCHEDULES_KEY_SCHEMA'] } else { $Schema }
  "$Catalog.$sch"
} else { $decision.Values['SCHEDULES_KEY_SCOPE'] }
Write-Host ("==> key store: $($decision.Values['SCHEDULES_KEY_STORE']) ($where)" + $(if ($reason) { ", reason: $reason" } else { '' }))
Write-Host '==> schedules: account setup done'
