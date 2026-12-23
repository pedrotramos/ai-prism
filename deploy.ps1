<#
AI Prism - full deploy from PowerShell (Windows), the equivalent of deploy.sh.

  .\deploy.ps1 <PROFILE> [CATALOG] [-Tag 'key=value',...] [-LakebaseSuspendMinutes N]
               [-UsagePolicyId ID] [-ClusterClassico ID] [-SkipSmoke]

  PROFILE   CLI profile (databricks auth login --host <url> --profile <name>).
            No host is hard-coded here: the workspace is the profile's.
  CATALOG   Unity Catalog catalog that holds AI Prism's `default` schema (Python UDF +
            image volume). Default: ai_prism.

Resource tags (optional, see docs/tags.md): -Tag 'key=value','key2=value2' (an array;
one occurrence, values separated by commas). Also accepts -Tag "key=value,key2=value2"
as one string (the form that works with `powershell -File`, where the comma does not
split array elements). And/or TAGS in the environment. Up to 24 operator tags (+ the
built-in ai_prism_app = 25, the Jobs API maximum). ai_prism_app=ai-prism is always added
and cannot be overridden. Key/value: only letters, digits, space and + - = . : / @ (up
to 255 characters), the same rules as server/resourceTags.js.

Lakebase (optional): -LakebaseSuspendMinutes N (or LAKEBASE_SUSPEND_MINUTES), 1 to 10080
idle minutes before the database scales to zero.

Serverless usage (optional): -UsagePolicyId <id> (or SERVERLESS_USAGE_POLICY_ID) to
attribute the App and auto-config job usage to an existing serverless usage policy. The
bundle never creates the policy.

Workspace WITHOUT serverless: -ClusterClassico <id> (or CLASSIC_CLUSTER_ID) of a
Dedicated/Single user classic cluster. The SQL Warehouse becomes classic Pro and the
auto-config runs on that cluster.

Scheduled runs as the user while offline (optional): -AccountProfile <profile of an ACCOUNT ADMIN>
(or AI_PRISM_ACCOUNT_PROFILE) runs scripts\schedules-oauth.ps1 after the auto-config (it needs the schema): it finds or
creates the PUBLIC OAuth app integration (no client secret, nothing to rotate), gives the app's service
principal the one-time UC grants to own its key ring in Unity Catalog secrets, and sets the client id in
app.yaml. Idempotent; if the grant cannot be made the deploy still succeeds and the schedules stay
disabled, with the reason. -RecreateIntegration is for incidents only (every user authorizes again).
-SchedulesOauthOnly runs only that step plus the publish (it builds first). Without -AccountProfile the deploy completes, schedules stay `not_configured`
and the one command for the account admin is printed.

Build and smoke (on by default): the repository does not commit client/dist or server-dist, so
the script always runs `npm ci --include=dev` and `npm run bundle` before deploying (it stops
right away without Node 22 or newer), and `npm run smoke` against the app URL at the end, with
your OAuth token; any of them failing makes the script fail. -SkipSmoke (or AI_PRISM_SKIP_SMOKE=1)
skips the post-deploy smoke. From zero to a running app: docs/setup.md.

What it does: npm ci --include=dev + npm run bundle -> bundle deploy (Lakebase, SQL Warehouse, cost and
operations dashboards, job, app) -> start the app -> run the auto-config (SP role, your
app tables to the owner role, UDF, tags, volume, admin) -> `node scripts/migrate.mjs
prepare` (opens the owner hand-off) -> publish the code -> npm run smoke ->
`node scripts/migrate.mjs up --role <app SP>` as you, the database owner
(least-privilege grants; closes the hand-off). Once opened, every exit path closes the
hand-off and the run only succeeds when it is closed; without node it is never opened
and the run fails at the end. Safe to re-run (idempotent). Needs the Databricks CLI, plus Node 22 + npm; works on Windows PowerShell 5.1 and PowerShell 7.
#>
param(
  [Parameter(Mandatory = $true, Position = 0)][string]$Perfil,
  [Parameter(Position = 1)][string]$Catalogo = 'ai_prism',
  # workspace WITHOUT serverless: id of a Dedicated/Single user classic cluster. The SQL
  # Warehouse becomes classic Pro and the auto-config runs on that cluster.
  [string]$ClusterClassico = $env:CLASSIC_CLUSTER_ID,
  # Resource tags: an array. One occurrence with values separated by commas
  # (-Tag 'a=1','b=2'), NOT -Tag a=1 -Tag b=2 (PowerShell rejects a repeated named
  # parameter). And/or TAGS="a=1,b=2" in the environment.
  [string[]]$Tag = @(),
  [string]$UsagePolicyId = $env:SERVERLESS_USAGE_POLICY_ID,
  # Lakebase (optional): idle minutes before the database scales to zero, 1 to 10080.
  [string]$LakebaseSuspendMinutes = $env:LAKEBASE_SUSPEND_MINUTES,
  # Scheduled runs as the user while offline (design 15.7): profile of an ACCOUNT ADMIN. After `bundle deploy` it runs
  # scripts\schedules-oauth.ps1 (find or create the public OAuth app integration, UC grants for the app, client id in app.yaml).
  # Idempotent. Without it the deploy completes, schedules stay `not_configured` and the command for the account admin is printed.
  [string]$AccountProfile = $env:AI_PRISM_ACCOUNT_PROFILE,
  # Only that account step plus the publish (no build, auto-config, database or smoke). Needs -AccountProfile.
  [switch]$SchedulesOauthOnly,
  # With -AccountProfile, incidents only (the integration was deleted): create it again; every user then authorizes again.
  # With -AccountProfile: where the app keeps its token keys. Normally pass nothing (the deploy tries Unity Catalog secrets and falls back to a workspace secret
  # scope ONLY on privilege model 1.0); this skips that detection (operator override, shown on the admin card).
  [string]$KeyStore = '',
  [switch]$RecreateIntegration,
  # No `npm run smoke` against the deployed app at the end.
  [switch]$SkipSmoke
)
$ErrorActionPreference = 'Stop'
$App = 'ai-prism'
$Target = if ($env:AI_PRISM_TARGET) { $env:AI_PRISM_TARGET } else { 'dev' }
$Job = 'ai_prism_auto_config'
$Utf8 = New-Object System.Text.UTF8Encoding $false
if ($env:AI_PRISM_SKIP_SMOKE -in @('1', 'true')) { $SkipSmoke = $true }

# CLI command that stops the script when it fails (exit code != 0)
function Invoke-Db {
  & databricks @args
  if ($LASTEXITCODE -ne 0) { throw "databricks $($args -join ' ') failed (exit code $LASTEXITCODE)" }
}
function Get-DbJson {
  $out = & databricks @args
  if ($LASTEXITCODE -ne 0) { throw "databricks $($args -join ' ') failed (exit code $LASTEXITCODE)" }
  ($out -join "`n") | ConvertFrom-Json
}
function Invoke-DatabricksCli($cliArgs) {
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $out = & databricks @cliArgs 2>&1
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  $std = @($out | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] } | ForEach-Object { "$_" })
  [pscustomobject]@{ Code = $code; Out = ($std -join "`n") }
}
# Like Invoke-DatabricksCli, but keeps stderr as text (Err) instead of dropping it, so a
# caller can read the CLI's error message. Out stays stdout only (safe to parse as JSON).
function Invoke-DatabricksCliText($cliArgs) {
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $all = @(& databricks @cliArgs 2>&1)
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  $err = @($all | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] } | ForEach-Object { $_.ToString() })
  $std = @($all | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] } | ForEach-Object { "$_" })
  [pscustomobject]@{ Code = $code; Out = ($std -join "`n"); Err = ($err -join "`n") }
}
# `databricks bundle summary` as an object. CLI 1.28 refuses it when the profile's workspace_id
# differs from the workspace it connects to; say how to fix that instead of the raw error.
function Get-BundleSummary($extra) {
  $r = Invoke-DatabricksCliText (@('bundle', 'summary', '-p', $Perfil, '-t', $Target) + @($extra) + @('-o', 'json'))
  if ($r.Code -ne 0) {
    $text = (($r.Err, $r.Out) | Where-Object { $_ }) -join "`n"
    $hint = ''
    if ($text -match 'workspace_id') {
      $right = ''
      if ($text -match 'connected workspace \(ID: (\d+)\)') { $right = " (the connected workspace is $($Matches[1]))" }
      $hint = "`nThe workspace_id saved for profile '$Perfil' does not match the workspace it connects to." +
        "`nFix: in ~/.databrickscfg, correct or remove the workspace_id line of the [$Perfil] profile$right, then rerun .\deploy.ps1."
    }
    # the hint goes out with Write-Host: a thrown message gets re-wrapped by the console
    if ($hint) { Write-Host $hint }
    throw "databricks bundle summary failed (exit code $($r.Code)): $text"
  }
  $r.Out | ConvertFrom-Json
}
# Test seam: when AI_PRISM_TEST_SLEEP_LOG names a file, the poll sleep is appended there ("sleep <secs>") instead of sleeping.
# Unset (every real run): exactly Start-Sleep.
function Invoke-DeploySleep([int]$Seconds) {
  if ($env:AI_PRISM_TEST_SLEEP_LOG) { [System.IO.File]::AppendAllText($env:AI_PRISM_TEST_SLEEP_LOG, "sleep $Seconds`n"); return }
  Start-Sleep -Seconds $Seconds
}
# Waits (bounded) until the app has no deployment in progress: `apps start` triggers one,
# and `apps deploy` fails with "active deployment in progress" while it runs.
# Fails closed: if the state cannot be read, it stops instead of deploying blind.
function Wait-IdleDeployment {
  $limit = 600; $step = 5; $n = 0
  if ($env:AI_PRISM_DEPLOY_WAIT_SECS -and [int]::TryParse($env:AI_PRISM_DEPLOY_WAIT_SECS, [ref]$n)) { $limit = $n }
  if ($limit -lt 0) { $limit = 0 } # a negative limit means no waiting
  if ($env:AI_PRISM_DEPLOY_POLL_SECS -and [int]::TryParse($env:AI_PRISM_DEPLOY_POLL_SECS, [ref]$n)) { $step = $n }
  if ($step -lt 1) { $step = 1 } # never 0: the wait must advance
  $waited = 0; $announced = $false
  while ($true) {
    $r = Invoke-DatabricksCli @('apps', 'get', $App, '-p', $Perfil, '-o', 'json')
    $busy = $null
    if ($r.Code -eq 0) {
      try {
        $d = $r.Out | ConvertFrom-Json
        if ($d -is [pscustomobject]) {
          $busy = ($d.pending_deployment.status.state -eq 'IN_PROGRESS') -or ($d.active_deployment.status.state -eq 'IN_PROGRESS')
        }
      } catch { $busy = $null }
    }
    if ($null -eq $busy) {
      throw ("Could not read the app's deployment status (databricks apps get $App -p $Perfil); not running apps deploy blind. " +
        'Check your connection and the profile, then rerun .\deploy.ps1.')
    }
    if (-not $busy) { return }
    if ($waited -ge $limit) {
      throw ("The app's deployment is still in progress after ${limit}s, so 'apps deploy' would be rejected. " +
        "Check it with 'databricks apps get $App -p $Perfil', wait for it to finish and rerun .\deploy.ps1 " +
        '(or raise AI_PRISM_DEPLOY_WAIT_SECS).')
    }
    if (-not $announced) { Write-Host "==> waiting for the app's deployment in progress to finish (up to ${limit}s)"; $announced = $true }
    Invoke-DeploySleep $step; $waited += $step
  }
}
function Read-Text($path) { [System.IO.File]::ReadAllText($path, $Utf8) }
function Write-Text($path, $text) { [System.IO.File]::WriteAllText($path, $text, $Utf8) }

Set-Location -Path $PSScriptRoot
# Source guard: only tracked files are published. databricks.yml sets the app source to ./, so `bundle deploy`
# uploads the WORKING TREE: an untracked file that .gitignore does not cover (a local notes file, a log) would land in
# the workspace and in the app. In a git checkout the deploy stops, before any CLI call and before the build, and lists
# them. Modified tracked files (app.yaml edited locally) still deploy. AI_PRISM_ALLOW_UNTRACKED=1 is the explicit
# override. A copy without git metadata (or without git installed) is skipped.
function Test-UntrackedSource {
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { return }
  $top = (& git rev-parse --show-toplevel 2>$null)
  if ($LASTEXITCODE -ne 0 -or -not $top) { return }
  if ((Resolve-Path -LiteralPath $top).Path.TrimEnd('\', '/') -ne (Get-Location).Path.TrimEnd('\', '/')) { return }
  # Names stay git-quoted (one per line), so an odd name cannot forge extra lines. Untracked files inside submodules
  # (git does not list them from the parent) are added with their path prefix.
  $untracked = @(& git ls-files --others --exclude-standard 2>$null | Where-Object { $_ })
  $sub = @()
  foreach ($path in @(& git submodule foreach --recursive --quiet 'echo $displaypath' 2>$null | Where-Object { $_ })) {
    $sub += @(& git -C $path ls-files --others --exclude-standard 2>$null | Where-Object { $_ } | ForEach-Object { "$path/$_" })
  }
  $untracked = @($untracked + $sub)
  if ($LASTEXITCODE -ne 0 -or $untracked.Count -eq 0) { return }
  $shown = ($untracked | Select-Object -First 20 | ForEach-Object { "  $_" }) -join "`n"
  if ($untracked.Count -gt 20) { $shown += "`n  ... and more (git ls-files --others --exclude-standard)" }
  if ($env:AI_PRISM_ALLOW_UNTRACKED -eq '1') {
    [Console]::Error.WriteLine("AI_PRISM_ALLOW_UNTRACKED=1: these untracked files will be published with the app:`n$shown")
    return
  }
  throw ("Untracked files (not in .gitignore) would be published to the workspace and into the app:`n$shown`n" +
    "Nothing was deployed. Move them out of this folder, add them to .gitignore (or .git/info/exclude), or commit them;`n" +
    'to publish them on purpose, run again with AI_PRISM_ALLOW_UNTRACKED=1.')
}
Test-UntrackedSource

if (-not (Get-Command databricks -ErrorAction SilentlyContinue)) {
  throw 'Databricks CLI not found. Install it with: winget install Databricks.DatabricksCLI (and open a new PowerShell).'
}
# Databricks CLI >= 1.20: from there the only bundle engine is the direct one (no Terraform).
$cliVersion = ((& databricks --version 2>$null) -join ' ') | Select-String -Pattern '(\d+)\.(\d+)' | Select-Object -First 1
if (-not $cliVersion) { throw 'Could not read the Databricks CLI version: install Databricks CLI >= 1.20.' }
$cliMajor = [int]$cliVersion.Matches[0].Groups[1].Value; $cliMinor = [int]$cliVersion.Matches[0].Groups[2].Value
if ($cliMajor -lt 1 -or ($cliMajor -eq 1 -and $cliMinor -lt 20)) {
  throw "Databricks CLI $($cliVersion.Matches[0].Value) is too old: this release needs >= 1.20. Upgrade it and run again; nothing was deployed."
}
if ($SchedulesOauthOnly -and -not $AccountProfile) { throw '-SchedulesOauthOnly needs -AccountProfile <account admin profile>' }
if ($RecreateIntegration -and -not $AccountProfile) { throw '-RecreateIntegration needs -AccountProfile <account admin profile>' }
if ($KeyStore -notin @('', 'uc', 'secret_scope')) { throw "-KeyStore must be uc or secret_scope (got: $KeyStore)" }
if ($KeyStore -and -not $AccountProfile) { throw '-KeyStore needs -AccountProfile <account admin profile>' }
if ($true) {
  # The build always runs here (client/dist and server-dist are not committed) and needs Node 22 + npm.
  if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    throw ('npm not found: install Node 22 (https://nodejs.org) so the deploy can build the app. ' +
      'Step by step, from zero to a running app: docs/setup.md')
  }
  $nodeVersion = if (Get-Command node -ErrorAction SilentlyContinue) { ((& node --version 2>$null) -join ' ').Trim() } else { '' }
  $nodeMatch = [regex]::Match($nodeVersion, '^v?(\d+)\.')
  if (-not $nodeMatch.Success) {
    throw ('node not found (or its version could not be read): install Node 22 (https://nodejs.org) so the deploy can build the app. ' +
      'Step by step, from zero to a running app: docs/setup.md')
  }
  if ([int]$nodeMatch.Groups[1].Value -lt 22) {
    throw ("Node $nodeVersion is too old: the build needs Node 22 or newer. Install Node 22 (https://nodejs.org) and run again; nothing was deployed. " +
      'Step by step, from zero to a running app: docs/setup.md')
  }
}

$AppYaml = Join-Path $PSScriptRoot 'app.yaml'

# Lakebase (soft delete): an earlier `databricks bundle destroy` leaves the project
# deleted in a reversible way, holding the name. Checked BEFORE the deploy, printing
# both commands; it NEVER purges by itself.
function Test-LakebaseProject($projectId, $perfil) {
  $get = Invoke-DatabricksCli @('postgres', 'get-project', "projects/$projectId", '-p', $perfil, '-o', 'json')
  if ($get.Code -ne 0) { return }  # no such project (fresh install) or API unavailable: do not block
  try { $proj = $get.Out | ConvertFrom-Json } catch { $proj = $null }

  $list = Invoke-DatabricksCli @('postgres', 'list-projects', '-p', $perfil, '-o', 'json')
  if ($list.Code -ne 0) { return }  # could not confirm: let bundle deploy try
  try { $ativos = @(($list.Out | ConvertFrom-Json) | ForEach-Object { $_.project_id }) } catch { return }
  if ($ativos -contains $projectId) { return }  # normal active project

  $deleteTime = $null
  if ($proj) {
    $deleteTime = $proj.delete_time
    if ((-not $deleteTime) -and $proj.status) { $deleteTime = $proj.status.delete_time }
  }
  $when = if ($deleteTime) { " (delete_time=$deleteTime)" } else { '' }
  throw (
    "`nThe Lakebase project 'projects/$projectId' is soft-deleted$when, probably by an earlier " +
    "databricks bundle destroy, and it still holds that name, so this deploy would fail " +
    "trying to recreate it.`n`n" +
    "Pick one and run .\deploy.ps1 again:`n" +
    "  1) Restore the old project (recovers the Lakebase data; NOT destructive):`n" +
    "       databricks postgres undelete-project projects/$projectId -p $perfil`n" +
    "  2) Delete the old project FOR GOOD and free the name (DESTRUCTIVE: its data is " +
    "lost forever; make sure this is what you want before running it):`n" +
    "       databricks postgres delete-project projects/$projectId -p $perfil --purge`n`n" +
    "See docs/onboarding-deployment.md (troubleshooting) for more context.`n"
  )
}
if (-not $SchedulesOauthOnly) {
  Write-Host "==> Lakebase: checking that project $App is not soft-deleted by an earlier destroy"
  Test-LakebaseProject $App $Perfil
}

# Build: client/dist + server-dist are what the App runs. The repository does not commit
# them, so every deploy builds them here, before anything is deployed. .npmrc has
# omit=dev, so the devDependencies the build needs are asked for explicitly.
# Every path that runs `bundle deploy` builds first, -SchedulesOauthOnly included: it deploys too.
Write-Host '==> npm ci --include=dev'
& npm ci --include=dev
if ($LASTEXITCODE -ne 0) {
  throw 'npm ci failed: nothing was deployed. Registry unreachable (ETIMEDOUT) or a proxy in the way? See docs/setup.md, troubleshooting.'
}
Write-Host '==> npm run bundle (client/dist + server-dist)'
& npm run bundle
if ($LASTEXITCODE -ne 0) {
  throw 'npm run bundle failed: nothing was deployed. Fix the build error above; see docs/setup.md, troubleshooting.'
}

Write-Host "==> catalog: $Catalogo  ·  profile: $Perfil  ·  target: $Target"
# The App runtime reads env ONLY from app.yaml (not from the bundle variables), so the
# catalog has to be written there too.
$yaml = Read-Text $AppYaml
$yaml = [regex]::Replace($yaml, "(name: (?:TOOLS_CATALOG|IMAGE_VOLUME_CATALOG)\r?\n\s*value: )'[^']*'", { param($mm) $mm.Groups[1].Value + "'" + $Catalogo + "'" })

$Vars = @('--var', "tools_catalog=$Catalogo", '--var', "image_volume_catalog=$Catalogo")
if ($ClusterClassico) {
  Write-Host "==> no serverless: classic Pro warehouse; auto-config on cluster $ClusterClassico"
  $Vars += @('--var', 'warehouse_serverless=false')
}
if ($UsagePolicyId) {
  $Vars += @('--var', "serverless_usage_policy_id=$UsagePolicyId")
}
if ($LakebaseSuspendMinutes) {
  $min = 0
  if (-not [int]::TryParse($LakebaseSuspendMinutes, [ref]$min) -or $min -lt 1 -or $min -gt 10080) { throw 'LakebaseSuspendMinutes must be a number from 1 to 10080 (minutes)' }
  Write-Host "==> Lakebase scales to zero after $min min idle"
  $Vars += @('--var', "lakebase_suspend_timeout=$($min * 60)s")
}

# Resource tags. resource_tags/resource_tags_list are COMPLEX variables (map/list):
# they go through .databricks/bundle/<target>/variable-overrides.json. resource_tags_json
# (a plain string) goes through $env:BUNDLE_VAR_resource_tags_json.
# Each -Tag element is also split on commas: under `powershell -File`, -Tag 'a=1','b=2'
# arrives as one element "a=1,b=2". On an element without a comma (native invocation)
# the split does nothing.
$TagPairs = @($Tag | ForEach-Object { $_ -split ',' } | Where-Object { $_.Trim() })
if ($env:TAGS) { $TagPairs = @($env:TAGS -split ',' | Where-Object { $_.Trim() }) + $TagPairs }
# Key/value: the same explicit Unicode-category class as server/resourceTags.js
# (\p{L}\p{N}, + '_'). .NET's \w is not the same set (it accepts combining marks).
$TagRe = '^[\p{L}\p{N}_+\-=.:/@ ]{1,255}$'
# Jobs API: at most 25 tags in total. 24 from the operator + ai_prism_app = 25.
# The letter-case collision check runs BEFORE any write, comparing ToLowerInvariant()
# by hand (PowerShell's hashtable is already case-insensitive and would silently
# overwrite one key with the other).
$MaxOperatorTags = 24
$ResourceTags = [ordered]@{}
$SeenKeysByLowerCase = @{}
foreach ($pair in $TagPairs) {
  if ($pair -notmatch '=') { throw "invalid tag (use key=value): $pair" }
  $idx = $pair.IndexOf('=')
  $k = $pair.Substring(0, $idx).Trim()
  $v = $pair.Substring($idx + 1).Trim()
  $kLower = $k.ToLowerInvariant()
  if ($kLower -eq 'ai_prism_app') {
    Write-Warning "the '$k' tag is built in and cannot be overridden; the value given was ignored."
    continue
  }
  if ($kLower -eq 'application') {
    Write-Warning "the '$k' tag is reserved (it attributes cost to AI Prism); the value given was ignored."
    continue
  }
  if ($k -cnotmatch $TagRe) { throw "invalid tag key '$k': use only letters, digits, space and + - = . : / @ (up to 255 characters)" }
  if ($v -ne '' -and $v -cnotmatch $TagRe) { throw "invalid tag value for '$k' ('$v'): use only letters, digits, space and + - = . : / @ (up to 255 characters)" }
  if ($SeenKeysByLowerCase.ContainsKey($kLower)) {
    throw "tag '$k' differs from '$($SeenKeysByLowerCase[$kLower])' only by letter case; use one spelling"
  }
  if ($ResourceTags.Count -ge $MaxOperatorTags) {
    throw "more than $MaxOperatorTags operator tags (Jobs API limit: 25 in total, including the built-in ai_prism_app tag); remove some and run again"
  }
  $ResourceTags[$k] = $v
  $SeenKeysByLowerCase[$kLower] = $k
}
$ResourceTags['ai_prism_app'] = $App
$ResourceTagsList = @($ResourceTags.Keys | ForEach-Object { [ordered]@{ key = $_; value = $ResourceTags[$_] } })
$ResourceTagsJson = $ResourceTags | ConvertTo-Json -Compress
Write-Host "==> resource tags: $(($ResourceTags.Keys | ForEach-Object { "$_=$($ResourceTags[$_])" }) -join ', ')"

# AI_PRISM_RESOURCE_TAGS in app.yaml (read at runtime by server/resourceTags.js).
# [regex]::Replace with a callback, so the JSON is not escaped for the regex engine.
$yaml = [regex]::Replace($yaml, "(name: AI_PRISM_RESOURCE_TAGS\r?\n\s*value: )'[^']*'", { param($mm) $mm.Groups[1].Value + "'" + $ResourceTagsJson + "'" })
Write-Text $AppYaml $yaml

$OverridesDir = Join-Path $PSScriptRoot ".databricks\bundle\$Target"
New-Item -ItemType Directory -Force -Path $OverridesDir | Out-Null
$OverridesPath = Join-Path $OverridesDir 'variable-overrides.json'
# PSCustomObject (not a hashtable): ConvertFrom-Json -AsHashtable only exists in PowerShell 6+,
# and this script also runs on 5.1.
$Overrides = if (Test-Path $OverridesPath) { try { Read-Text $OverridesPath | ConvertFrom-Json } catch { [pscustomobject]@{} } } else { [pscustomobject]@{} }
if ($null -eq $Overrides) { $Overrides = [pscustomobject]@{} }
$Overrides | Add-Member -NotePropertyName 'resource_tags' -NotePropertyValue $ResourceTags -Force
$Overrides | Add-Member -NotePropertyName 'resource_tags_list' -NotePropertyValue $ResourceTagsList -Force
Write-Text $OverridesPath ($Overrides | ConvertTo-Json -Depth 10)
$env:BUNDLE_VAR_resource_tags_json = $ResourceTagsJson

# A value of app.yaml (uncommented `- name: X` + `value: 'v'`), trimmed; empty when absent. The key ring's location is read the way
# server/keyStores.ts keyStoreLocation() reads it: SCHEDULES_KEY_CATALOG / SCHEDULES_KEY_SCHEMA win over TOOLS_CATALOG / TOOLS_SCHEMA. The schedules-oauth
# block is SKIPPED: its values are the OUTPUT of an earlier run of scripts/schedules-oauth.ps1 (the key ladder), and an output must never steer the next
# run's input (a leftover SCHEDULES_KEY_SCHEMA=ai_prism_keys would otherwise move rung 1 off the app schema).
function Get-AppYamlValue([string]$name) {
  $text = [regex]::Replace((Read-Text $AppYaml), '(?s)# BEGIN schedules-oauth.*?# END schedules-oauth', '')
  $m = [regex]::Match($text, "(?m)^[ \t]*- name: $([regex]::Escape($name))\r?\n[ \t]*value: '([^']*)'")
  if ($m.Success) { $m.Groups[1].Value.Trim() } else { '' }
}

# Scheduled runs as the user (design 15.7, 15.20.6): the one-time account step. It needs the app (it exists after `bundle deploy`) AND the schema the
# key ring lives in (the auto-config creates it), so a full deploy runs it right after the auto-config, still BEFORE the database hand-off and
# `apps deploy`, and a first deploy is ONE pass. No secrets and no bundle resources, so no second `bundle deploy`.
# The step edits the LOCAL app.yaml (the client id and the key-store values, plain), but `apps deploy` publishes the WORKSPACE source that `bundle deploy`
# synced BEFORE the edit (K1a QA r1, B1). So when the step changed app.yaml, ONE `bundle sync` (no resources, no second deploy) puts it there; a failing
# sync stops the deploy, because publishing without it would silently leave the schedules off.
function Invoke-SchedulesOauthSetup {
  $appYamlBefore = Read-Text $AppYaml
  $keyCatalog = Get-AppYamlValue 'SCHEDULES_KEY_CATALOG'; if (-not $keyCatalog) { $keyCatalog = Get-AppYamlValue 'TOOLS_CATALOG' }; if (-not $keyCatalog) { $keyCatalog = $Catalogo }
  $keySchema = Get-AppYamlValue 'SCHEDULES_KEY_SCHEMA'; if (-not $keySchema) { $keySchema = Get-AppYamlValue 'TOOLS_SCHEMA' }; if (-not $keySchema) { $keySchema = 'default' }
  $oauthArgs = @{ Perfil = $Perfil; App = $App; Catalog = $keyCatalog; Schema = $keySchema }
  if ($AccountProfile) { $oauthArgs.AccountProfile = $AccountProfile }
  if ($RecreateIntegration) { $oauthArgs.RecreateIntegration = $true }
  if ($KeyStore) { $oauthArgs.KeyStore = $KeyStore }
  & (Join-Path $PSScriptRoot 'scripts/schedules-oauth.ps1') @oauthArgs
  if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw "scripts/schedules-oauth.ps1 failed (exit code $LASTEXITCODE)" }
  if ((Read-Text $AppYaml) -ne $appYamlBefore) {
    Write-Host '==> bundle sync (the schedules settings changed app.yaml: the published source must carry them)'
    try { Invoke-Db bundle sync -p $Perfil -t $Target @Vars }
    catch { throw "bundle sync failed: the app was NOT published, because it would run without the schedules settings ($($_.Exception.Message)). Fix the error and rerun .\deploy.ps1." }
  }
}
function Invoke-SchedulesOauthVerify {
  & (Join-Path $PSScriptRoot 'scripts/schedules-oauth.ps1') -Perfil $Perfil -App $App -VerifyOnly
}

Write-Host '==> bundle deploy'
Invoke-Db bundle deploy -p $Perfil -t $Target @Vars

if ($SchedulesOauthOnly) {
  Write-Host '==> schedules: one-time account setup'
  Invoke-SchedulesOauthSetup
  $Src = (Get-BundleSummary @()).workspace.file_path
  Wait-IdleDeployment
  Write-Host "==> apps deploy ($Src)"
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  & databricks apps deploy $App --source-code-path $Src -p $Perfil > $null
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  if ($code -ne 0) { throw "databricks apps deploy failed (exit code $code)" }
  try { Invoke-SchedulesOauthVerify } catch { Write-Warning "verify did not complete: $($_.Exception.Message)" }
  Write-Host ''
  Write-Host 'Done: schedules account setup applied.'
  exit 0
}

Write-Host '==> start the app (ignored if it is already running)'
$prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
& databricks apps start $App -p $Perfil *> $null
$ErrorActionPreference = $prev

Write-Host '==> auto-config (SP role + app tables to the owner role in Lakebase, UDF, volume, tags, admin)'
if (-not $ClusterClassico) {
  Invoke-Db bundle run $Job -p $Perfil -t $Target @Vars
} else {
  # same task as the job (parameters already resolved by the bundle), as a one-off
  # run on the classic cluster: the bundle job would use serverless compute
  $JobId = (Get-BundleSummary $Vars).resources.jobs.$Job.id
  $task = (Get-DbJson jobs get $JobId -p $Perfil -o json).settings.tasks[0]
  $submit = @{ run_name = 'ai-prism auto-config (classic cluster)'; tasks = @(@{
      task_key = $task.task_key; notebook_task = $task.notebook_task; existing_cluster_id = $ClusterClassico }) }
  $tmp = [System.IO.Path]::GetTempFileName()
  Write-Text $tmp ($submit | ConvertTo-Json -Depth 10)
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $out = (& databricks jobs submit --json "@$tmp" -p $Perfil --timeout 40m -o json 2>&1) -join "`n"
  $ErrorActionPreference = $prev
  Remove-Item $tmp -Force
  # the command can exit 0 with the run FAILED: check result_state explicitly
  $i = $out.IndexOf('{')
  if ($i -lt 0) { throw "auto-config: the run did not finish (CLI output: $($out.Trim()))" }
  $run = $out.Substring($i) | ConvertFrom-Json
  $states = @($run.state) + @($run.tasks | ForEach-Object { $_.state })
  $bad = @($states | Where-Object { $_.result_state -ne 'SUCCESS' })
  if ($bad.Count -gt 0) { throw "auto-config FAILED ($($bad[0].state_message)); see the run: $($run.run_page_url)" }
  Write-Host '    auto-config done'
}

# the auto-config created the catalog and schema: now the account step can grant the app SP on them (K1a, design 15.20.6)
Write-Host '==> schedules: one-time account setup'
Invoke-SchedulesOauthSetup

# Database: the owner hand-off (server/db/grants.js), opened and closed here. The
# auto-config handed your app tables to the owner role. Right before the code is
# published, `migrate.mjs prepare` lets the app SP act as that role, so the new
# code's first request (the smoke) can move every table into the ai_prism schema
# (migration 0002). From then on EVERY exit path runs `migrate.mjs up --role <SP>`
# (finally): least-privilege grants, or the revoke alone when 0002 is still
# deferred. The deploy only reports success when the hand-off is closed. The
# database credential is minted with the CLI and only reaches node's environment;
# it is never printed. Without node the hand-off is not opened at all: the app
# keeps running on the public schema and the run fails at the end.
$DbEp = "projects/$App/branches/production/endpoints/primary"
$DbManual = 'node scripts/migrate.mjs up --role <app SP client id>   (as the database owner; docs/operations.md §6.4)'
$DbCloseManual = 'node scripts/migrate.mjs close --role <app SP client id>   (as the database owner; docs/operations.md §6.4)'
$script:Handoff = $false
$script:Published = $false
$NoNode = $false
# runs `node scripts/migrate.mjs <args>` as you, with a fresh database credential; returns its exit code
# (90 = node was NOT started, no credential: nothing can have changed)
function Invoke-Migrate([string[]]$MigArgs) {
  $cred = Invoke-DatabricksCli @('postgres', 'generate-database-credential', $DbEp, '-p', $Perfil, '-o', 'json')
  $tokenValue = ''
  if ($cred.Code -eq 0) { try { $tokenValue = ($cred.Out | ConvertFrom-Json).token } catch { $tokenValue = '' } }
  if (-not $tokenValue) {
    Write-Host "database: could not mint a database credential for $DbEp (databricks postgres generate-database-credential)."
    return 90
  }
  $saved = @{}
  $dbEnv = @{ PGHOST = $DbHost; PGPORT = '5432'; PGUSER = $DbUser; PGPASSWORD = $tokenValue; PGDATABASE = 'databricks_postgres'; PGSSLMODE = 'require' }
  try {
    foreach ($k in $dbEnv.Keys) { $saved[$k] = [Environment]::GetEnvironmentVariable($k); [Environment]::SetEnvironmentVariable($k, $dbEnv[$k]) }
    $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    # Out-Host: node's output must not become this function's return value
    & node scripts/migrate.mjs @MigArgs 2>&1 | ForEach-Object { "$_" } | Out-Host
    $migCode = $LASTEXITCODE
    $ErrorActionPreference = $prev
  } finally {
    foreach ($k in $dbEnv.Keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k]) }
    $tokenValue = $null
  }
  return $migCode
}
# $true when the hand-off is closed (or was never opened). Before the new code is
# published: revoke only (`close`); `up` could move the schema under the old release
# that is still serving. After: `up --role`.
function Complete-Handoff {
  if (-not $script:Handoff) { return $true }
  $script:Handoff = $false
  if (-not $script:Published) {
    Write-Host '==> database: revoke the owner hand-off (the new code was not published)'
    $closeCode = Invoke-Migrate @('close', '--role', $DbSp)
    if ($closeCode -eq 0) {
      Write-Host 'database: owner hand-off closed; the new code was NOT published.'
      return $true
    }
    Write-Host ("database: could not confirm that the owner hand-off is closed (exit code $closeCode): the app SP may still " +
      "be able to act as the table owner (still OPEN until revoked). Run, as the database owner: $DbCloseManual")
    return $false
  }
  Write-Host '==> database: migrate up + grants for the app SP (closes the owner hand-off)'
  $dbCode = Invoke-Migrate @('up', '--role', $DbSp)
  if ($dbCode -eq 0) { return $true }
  if ($dbCode -eq 3) {
    Write-Host ('database: migration 0002 is still deferred (no request reached the new code), so the least-privilege ' +
      'grants were NOT applied; the owner hand-off was closed and the app keeps running on the public schema. ' +
      'Run .\deploy.ps1 again (without -SkipSmoke: the smoke makes the app apply it).')
  } elseif ($dbCode -eq 4) {
    Write-Host ('database: the owner hand-off is still OPEN (the app SP can act as the table owner). ' +
      "Close it now, as the database owner that ran this deploy: $DbManual")
  } else {
    Write-Host ("database: migrate up + grants FAILED (exit code $dbCode); the owner hand-off may still be open. " +
      "Fix the cause and run, as the database owner: $DbManual (or, to only revoke it: $DbCloseManual)")
  }
  return $false
}
$closed = $true
try {
  # every exit once prepare may have run (a failed or interrupted prepare included,
  # a failed apps deploy, smoke, ...) closes the hand-off (finally)
  if (Get-Command node -ErrorAction SilentlyContinue) {
    $DbSp = ''; $DbHost = ''; $DbUser = ''
    try { $DbSp = (Get-DbJson apps get $App -p $Perfil -o json).service_principal_client_id } catch { $DbSp = '' }
    try { $DbHost = (Get-DbJson postgres get-endpoint $DbEp -p $Perfil -o json).status.hosts.host } catch { $DbHost = '' }
    try { $DbUser = (Get-DbJson current-user me -p $Perfil -o json).userName } catch { $DbUser = '' }
    if (-not $DbSp -or -not $DbHost -or -not $DbUser) {
      throw ("database: could not resolve the app SP, the Lakebase endpoint $DbEp or your user name; " +
        'the new code was NOT published. Fix it and rerun .\deploy.ps1.')
    }
    Write-Host '==> database: open the owner hand-off for the app SP (closed again after the smoke)'
    # armed BEFORE prepare: prepare commits the SP's membership in the database, and a
    # failure or an interrupt can come after that commit (QA round 2)
    $script:Handoff = $true
    $prepCode = Invoke-Migrate @('prepare', '--role', $DbSp)
    if ($prepCode -eq 90) { $script:Handoff = $false } # node never started: nothing was opened
    if ($prepCode -ne 0) { throw 'database: prepare FAILED; the new code was NOT published. Fix it and rerun .\deploy.ps1.' }
  } else {
    $NoNode = $true
    Write-Warning ('node not found: the owner hand-off is NOT opened; the app will keep running on the public schema ' +
      'and this run will fail at the end (install Node 22 and rerun .\deploy.ps1).')
  }

  $Src = (Get-BundleSummary @()).workspace.file_path
  Wait-IdleDeployment
  Write-Host "==> apps deploy ($Src)"
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  & databricks apps deploy $App --source-code-path $Src -p $Perfil > $null
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  if ($code -ne 0) { throw "databricks apps deploy failed (exit code $code)" }
  $script:Published = $true

  $Url = (Get-DbJson apps get $App -p $Perfil -o json).url
  if ($AccountProfile) { try { Invoke-SchedulesOauthVerify } catch { Write-Warning "verify did not complete: $($_.Exception.Message)" } }

  # Post-deploy smoke: the real user path against the deployed app. scripts/smoke.mjs
  # signs in with your OAuth token (the Apps proxy forwards your identity), runs one chat
  # turn, reads it back and deletes the test chat. The token only goes to the smoke's
  # environment; it is never printed. A failure does not roll anything back: the new
  # version is live, so read the table above before giving users access.
  if ($SkipSmoke) {
    Write-Host '==> smoke skipped (-SkipSmoke)'
  } elseif (-not $Url) {
    throw "smoke: the app has no URL yet (databricks apps get $App -p $Perfil); pass -SkipSmoke to skip it."
  } else {
    Write-Host "==> npm run smoke ($Url)"
    $tok = Invoke-DatabricksCli @('auth', 'token', '-p', $Perfil, '-o', 'json')
    $SmokeToken = ''
    if ($tok.Code -eq 0) { try { $SmokeToken = ($tok.Out | ConvertFrom-Json).access_token } catch { $SmokeToken = '' } }
    if (-not $SmokeToken) {
      throw ("smoke: could not get an OAuth token for profile $Perfil (databricks auth token -p $Perfil). " +
        "The app is deployed; log in again (databricks auth login -p $Perfil) and rerun, or pass -SkipSmoke.")
    }
    $prevUrl = $env:APP_URL; $prevToken = $env:DATABRICKS_TOKEN
    try {
      $env:APP_URL = $Url; $env:DATABRICKS_TOKEN = $SmokeToken
      & npm run smoke
      $smokeCode = $LASTEXITCODE
    } finally {
      $env:APP_URL = $prevUrl; $env:DATABRICKS_TOKEN = $prevToken
    }
    if ($smokeCode -ne 0) {
      throw ("smoke FAILED against ${Url}: the new version is deployed, but a user path is broken (see the table above). " +
        'Fix it and rerun .\deploy.ps1, or pass -SkipSmoke to deploy without this check.')
    }
  }

  if ($NoNode) {
    throw ('database: node not found, so the least-privilege step did not run: the app runs on the public schema ' +
      "with the app SP's old privileges. Install Node 22 (``npm ci``) and rerun .\deploy.ps1.")
  }
} finally {
  # any exit after the hand-off is opened (a failed apps deploy, smoke, ...) closes it
  $closed = Complete-Handoff
}
if (-not $closed) { throw 'database: the owner hand-off step did not complete (see above).' }

Write-Host ''
Write-Host "Done: $Url"
Write-Host "Next step: open the app as an admin (the deployer is the bootstrap admin) and, to let"
Write-Host "users in, grant Can Use in Compute -> Apps -> $App -> Permissions."
