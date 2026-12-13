#
# Move the whole Loup-Garou deployment (code + LIVE data) from the current
# GCP project to another one -- e.g. a friend's project.
#
#   .\migrate-to-new-gcp.ps1 -TargetProjectId <friend-project-id>
#
# What it does, in order:
#   1. Pre-flight: gcloud can see BOTH projects, billing is on in the target,
#      Docker Desktop is running, the source DB password file exists.
#   2. (optional, -FreezeSource) makes the OLD site unreachable for players
#      (proxy ingress -> internal) so no game/ranking is written after the dump.
#   3. Dumps the LIVE Cloud SQL database of the source project (accounts,
#      rankings, everything) to migration-dumps\<timestamp>.dump, plus an
#      exact row count of every table. This is the real data -- NOT the local
#      docker-compose Postgres, which has been stale since the 13 sept deploy.
#   4. Runs deploy-cloudrun.ps1 -ProjectId <target> -RestoreFromDump <dump>:
#      creates Cloud SQL + Artifact Registry + IAM in the target, restores the
#      dump, builds and deploys the 3 Cloud Run services.
#   5. Re-counts every table in the target DB and compares with step 3.
#   6. Health-checks the new server and prints the URL to share.
#
# The source project is never modified except: its Cloud SQL authorized
# networks are opened to THIS machine's IP during the dump and put back
# exactly as they were afterwards, and -FreezeSource if you ask for it.
#
# Requirements: gcloud logged in with an account that is Owner (or
# equivalent) on BOTH projects, Docker Desktop running, run from the repo root.
#
# -DumpOnly : do steps 1 and 3 only (safe dry run against production: it
#             reads the DB, writes nothing anywhere except the local dump).
#
param(
    [Parameter(Mandatory = $true)][string]$TargetProjectId,
    [string]$SourceProjectId = "project-cd86f6ad-153d-482d-a67",
    [switch]$FreezeSource,
    [switch]$DumpOnly
)

# Same reasoning as deploy-cloudrun.ps1: gcloud writes status text to stderr,
# so $LASTEXITCODE is the only reliable failure signal.
$ErrorActionPreference = "Continue"
$PSNativeCommandUseErrorActionPreference = $false

function Assert-LastExitCode([string]$Message) {
    if ($LASTEXITCODE -ne 0) { throw "$Message (exit code $LASTEXITCODE)" }
}

$Region       = "europe-west1"
$SqlInstance  = "loupgarou-db"
$DbName       = "loupgarou"
$DbUser       = "loupgarou"
$PgImage      = "postgres:16"   # same major version as Cloud SQL (POSTGRES_16)

if ($TargetProjectId -eq $SourceProjectId) { throw "Target and source project are the same ($SourceProjectId)." }

Push-Location $PSScriptRoot
$originalGcloudProject = (gcloud config get-value project 2>$null)

function Get-PasswordFile([string]$Project) {
    $perProject = Join-Path $PSScriptRoot ".cloudsql-db-password.$Project.txt"
    if (Test-Path $perProject) { return $perProject }
    # Legacy un-suffixed file = the password of the original production project.
    $legacy = Join-Path $PSScriptRoot ".cloudsql-db-password.txt"
    if (($Project -eq "project-cd86f6ad-153d-482d-a67") -and (Test-Path $legacy)) { return $legacy }
    return $perProject
}

function Get-MyPublicIp {
    try { $ip = (Invoke-RestMethod -Uri "https://api.ipify.org" -ErrorAction Stop).Trim() }
    catch { throw "Could not determine this machine's public IP: $_" }
    if ($ip -notmatch '^\d{1,3}(\.\d{1,3}){3}$') { throw "Got back something that doesn't look like an IP address: '$ip'" }
    return $ip
}

# Opens the instance to this machine's IP, runs $Body, then puts the
# authorized networks back EXACTLY as they were (not blindly cleared, in case
# someone added a network on purpose).
function Invoke-WithSqlAccess([string]$Project, [scriptblock]$Body) {
    $before = @(gcloud sql instances describe $SqlInstance --project=$Project --format="value(settings.ipConfiguration.authorizedNetworks[].value)" 2>$null) -split ';' | Where-Object { $_ }
    Assert-LastExitCode "Could not read the authorized networks of $SqlInstance in $Project"
    $myIp = Get-MyPublicIp
    $list = (@($before) + "$myIp/32" | Select-Object -Unique) -join ','
    Write-Host "Temporarily authorizing $myIp on $SqlInstance ($Project)..." -ForegroundColor Yellow
    gcloud sql instances patch $SqlInstance --project=$Project --authorized-networks="$list" --quiet
    Assert-LastExitCode "Failed to authorize this machine's IP on $Project"
    Write-Host "Waiting 15s for the network authorization to propagate..." -ForegroundColor Yellow
    Start-Sleep -Seconds 15
    try {
        & $Body
    } finally {
        Write-Host "Restoring the authorized networks of $SqlInstance ($Project)..." -ForegroundColor Yellow
        if (@($before).Count -gt 0) {
            gcloud sql instances patch $SqlInstance --project=$Project --authorized-networks="$(@($before) -join ',')" --quiet
        } else {
            gcloud sql instances patch $SqlInstance --project=$Project --clear-authorized-networks --quiet
        }
        if ($LASTEXITCODE -ne 0) {
            Write-Host "WARNING: could not restore the authorized networks on $Project -- do it by hand:  gcloud sql instances patch $SqlInstance --project=$Project --clear-authorized-networks" -ForegroundColor Red
        }
    }
}

# Exact row count of every table in the public schema, as an ordered hashtable.
function Get-RowCounts([string]$Ip, [string]$Password) {
    $sql = "select table_name || '|' || (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name;"
    $lines = docker run --rm -e "PGPASSWORD=$Password" -e PGSSLMODE=require $PgImage psql -At -h $Ip -U $DbUser -d $DbName -c $sql
    Assert-LastExitCode "Row count query failed on $Ip"
    $counts = [ordered]@{}
    foreach ($l in $lines) { if ($l -match '^(.+)\|(\d+)$') { $counts[$Matches[1]] = [int64]$Matches[2] } }
    return $counts
}

try {
    # =====================================================================
    # 1. Pre-flight
    # =====================================================================
    Write-Host "`n--- 1. Pre-flight checks ---" -ForegroundColor Cyan
    foreach ($p in @($SourceProjectId, $TargetProjectId)) {
        gcloud projects describe $p --format="value(projectId)" | Out-Null
        Assert-LastExitCode "Your gcloud account cannot see project $p -- check 'gcloud auth list' and that you were added to its IAM"
    }
    if (-not $DumpOnly) {
        $billing = (gcloud billing projects describe $TargetProjectId --format="value(billingEnabled)" 2>$null)
        if ($LASTEXITCODE -ne 0) {
            Write-Host "Could not read billing status of $TargetProjectId (missing billing permission?) -- continuing, deploy will fail loudly if billing is off." -ForegroundColor Yellow
        } elseif ("$billing" -ne "True") {
            throw "Billing is NOT enabled on $TargetProjectId -- your friend must link a billing account first (Console > Billing)."
        }
    }
    docker info --format "{{.ServerVersion}}" | Out-Null
    Assert-LastExitCode "Docker is not running -- start Docker Desktop"

    $srcPwFile = Get-PasswordFile $SourceProjectId
    if (-not (Test-Path $srcPwFile)) { throw "Source DB password file not found ($srcPwFile)." }
    $srcPassword = (Get-Content $srcPwFile -Raw).Trim()
    $srcIp = gcloud sql instances describe $SqlInstance --project=$SourceProjectId --format="value(ipAddresses[0].ipAddress)"
    Assert-LastExitCode "Could not read the source Cloud SQL IP"
    Write-Host "Source: $SourceProjectId / $SqlInstance ($srcIp)" -ForegroundColor Green
    Write-Host "Target: $TargetProjectId" -ForegroundColor Green

    # =====================================================================
    # 2. Optional freeze of the old site
    # =====================================================================
    if ($FreezeSource -and -not $DumpOnly) {
        Write-Host "`n--- 2. Freezing the old site (proxy ingress -> internal) ---" -ForegroundColor Cyan
        gcloud run services update loupgarou-proxy --project=$SourceProjectId --region=$Region --ingress=internal --quiet
        Assert-LastExitCode "Failed to freeze the old proxy"
        Write-Host "Old site is now unreachable for players. To undo:  gcloud run services update loupgarou-proxy --project=$SourceProjectId --region=$Region --ingress=all" -ForegroundColor Yellow
    } else {
        Write-Host "`n--- 2. Old site left online (no -FreezeSource): anything played after the dump will NOT be copied ---" -ForegroundColor Yellow
    }

    # =====================================================================
    # 3. Dump the LIVE source database
    # =====================================================================
    Write-Host "`n--- 3. Dumping the live database of $SourceProjectId ---" -ForegroundColor Cyan
    $dumpDir = Join-Path $PSScriptRoot "migration-dumps"
    New-Item -ItemType Directory -Force -Path $dumpDir | Out-Null
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $dumpName = "loupgarou-$SourceProjectId-$stamp.dump"
    $dumpFile = Join-Path $dumpDir $dumpName

    $script:srcCounts = $null
    Invoke-WithSqlAccess $SourceProjectId {
        # Custom format (-Fc): binary, compressed, written by the container
        # straight into the mounted folder -- never passes through PowerShell.
        docker run --rm -v "${dumpDir}:/dump" -e "PGPASSWORD=$srcPassword" -e PGSSLMODE=require $PgImage `
            pg_dump -Fc --no-owner --no-privileges -h $srcIp -U $DbUser -d $DbName -f "/dump/$dumpName"
        Assert-LastExitCode "pg_dump of the source database failed"
        $script:srcCounts = Get-RowCounts $srcIp $srcPassword
    }
    if (-not (Test-Path $dumpFile) -or (Get-Item $dumpFile).Length -eq 0) { throw "Dump file is missing or empty: $dumpFile" }
    $srcCounts = $script:srcCounts
    $srcCounts.GetEnumerator() | ForEach-Object { "{0,-30} {1,10}" -f $_.Key, $_.Value } | Set-Content -Path "$dumpFile.counts.txt" -Encoding utf8
    Write-Host ("Dump OK: {0} ({1:N0} KB), {2} tables:" -f $dumpFile, ((Get-Item $dumpFile).Length / 1KB), $srcCounts.Count) -ForegroundColor Green
    $srcCounts.GetEnumerator() | ForEach-Object { Write-Host ("   {0,-30} {1,10}" -f $_.Key, $_.Value) }

    if ($DumpOnly) {
        Write-Host "`n-DumpOnly: stopping here. Nothing was deployed. Dump kept in $dumpFile" -ForegroundColor Green
        return
    }

    # =====================================================================
    # 4. Deploy into the target project, restoring that dump
    # =====================================================================
    Write-Host "`n--- 4. Deploying into $TargetProjectId (deploy-cloudrun.ps1) ---" -ForegroundColor Cyan
    & (Join-Path $PSScriptRoot "deploy-cloudrun.ps1") -ProjectId $TargetProjectId -RestoreFromDump $dumpFile
    # deploy-cloudrun.ps1 throws on any failure, which stops us here too.

    # =====================================================================
    # 5. Verify the data landed: row counts target vs source
    # =====================================================================
    Write-Host "`n--- 5. Verifying row counts in $TargetProjectId ---" -ForegroundColor Cyan
    $dstPwFile = Get-PasswordFile $TargetProjectId
    $dstPassword = (Get-Content $dstPwFile -Raw).Trim()
    $dstIp = gcloud sql instances describe $SqlInstance --project=$TargetProjectId --format="value(ipAddresses[0].ipAddress)"
    Assert-LastExitCode "Could not read the target Cloud SQL IP"
    $script:dstCounts = $null
    Invoke-WithSqlAccess $TargetProjectId { $script:dstCounts = Get-RowCounts $dstIp $dstPassword }
    $dstCounts = $script:dstCounts

    $mismatch = 0
    foreach ($t in $srcCounts.Keys) {
        $d = if ($dstCounts.Contains($t)) { $dstCounts[$t] } else { "MISSING" }
        $ok = ("$d" -eq "$($srcCounts[$t])")
        if (-not $ok) { $mismatch++ }
        Write-Host ("   {0,-30} source {1,10}   target {2,10}   {3}" -f $t, $srcCounts[$t], $d, $(if ($ok) { "OK" } else { "DIFF" })) -ForegroundColor $(if ($ok) { "Gray" } else { "Red" })
    }
    if ($mismatch -gt 0) {
        $hint = if ($FreezeSource) { "" } else { " (the old site stayed online: players may simply have written rows after the dump -- re-run with -FreezeSource for an exact copy)" }
        throw "$mismatch table(s) differ between source and target$hint -- do NOT share the new URL yet. Dump is in $dumpFile."
    }
    Write-Host "All $($srcCounts.Count) tables match." -ForegroundColor Green

    # =====================================================================
    # 6. Health check + final URL
    # =====================================================================
    $serverUrl = gcloud run services describe loupgarou-server --project=$TargetProjectId --region=$Region --format="value(status.url)"
    $proxyUrl  = gcloud run services describe loupgarou-proxy  --project=$TargetProjectId --region=$Region --format="value(status.url)"
    try {
        $h = Invoke-RestMethod -Uri "$serverUrl/health" -ErrorAction Stop
        Write-Host "New server health: $($h.status)" -ForegroundColor Green
    } catch {
        Write-Host "WARNING: health check on $serverUrl/health failed: $_" -ForegroundColor Red
    }

    Write-Host "`n========================================================================" -ForegroundColor Green
    Write-Host " Migration done. New URL to share with players: $proxyUrl" -ForegroundColor White
    Write-Host "========================================================================" -ForegroundColor Green
    Write-Host " - Everyone has to log in again once (new domain + new session secret);" -ForegroundColor Yellow
    Write-Host "   accounts, passwords and rankings are all there." -ForegroundColor Yellow
    Write-Host " - Target DB password: $dstPwFile -- back it up (or give it to your friend)." -ForegroundColor Yellow
    Write-Host " - Test a login + a short game on $proxyUrl, THEN shut the old project down:" -ForegroundColor Yellow
    Write-Host "     gcloud run services delete loupgarou-proxy loupgarou-web loupgarou-server --project=$SourceProjectId --region=$Region" -ForegroundColor White
    Write-Host "     gcloud sql instances delete $SqlInstance --project=$SourceProjectId" -ForegroundColor White
    Write-Host "   (keep $dumpFile somewhere safe before deleting anything)." -ForegroundColor Yellow
} finally {
    if ($originalGcloudProject) { gcloud config set project $originalGcloudProject 2>$null | Out-Null }
    Pop-Location
}
