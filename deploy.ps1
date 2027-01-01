param(
    [string]$Profile = '',
    [string]$Region = '',
    [string]$StackName = '',
    [string]$ArtifactBucket = '',
    [string]$StaticDeployDir = '',
    [switch]$Bootstrap,
    [switch]$SkipTests
)

$ErrorActionPreference = 'Stop'

# Load canonical application configuration (transitview.config.json) and optional git-ignored local overrides (deploy.local.psd1).
$appConfigPath = Join-Path $PSScriptRoot 'transitview.config.json'
$appConfig = Get-Content $appConfigPath -Raw | ConvertFrom-Json
$localConfigPath = Join-Path $PSScriptRoot 'deploy.local.psd1'
$localConfig = if (Test-Path $localConfigPath) { Import-PowerShellDataFile $localConfigPath } else { @{} }
if (-not $Profile -and $localConfig.Profile) { $Profile = [string]$localConfig.Profile }
if (-not $Region -and $localConfig.Region) { $Region = [string]$localConfig.Region }
if (-not $StackName -and $localConfig.StackName) { $StackName = [string]$localConfig.StackName }
if (-not $ArtifactBucket -and $localConfig.ArtifactBucket) { $ArtifactBucket = [string]$localConfig.ArtifactBucket }
if (-not $StaticDeployDir -and $localConfig.StaticDeployDir) { $StaticDeployDir = [string]$localConfig.StaticDeployDir }

if (-not $Region) { $Region = if ($env:AWS_REGION) { $env:AWS_REGION } else { [string]$appConfig.deployment.defaultRegion } }
if (-not $StackName) { $StackName = [string]$appConfig.deployment.defaultStackName }

$aws = (Get-Command aws -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
if (-not $aws) { $aws = 'C:\Program Files\Amazon\AWSCLIV2\aws.exe' }
if (-not (Test-Path $aws)) { throw 'AWS CLI not found on PATH or at default Windows install path.' }

$region = $Region
$profile = $Profile
$functionName = $StackName
$profileArgs = if ($profile) { @('--profile', $profile) } else { @() }

function Invoke-AwsProbe([string[]]$AwsArgs) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & $aws @AwsArgs @profileArgs 2>$null
        return @{ ExitCode = $LASTEXITCODE; Output = ($output -join "`n") }
    } finally {
        $ErrorActionPreference = $prev
    }
}

function New-RandomSecretHex([int]$ByteCount = 32) {
    $bytes = New-Object byte[] $ByteCount
    [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
    return ([System.BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
}

function Get-Sha256Hex([string]$Value) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $hash = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($Value))
        return ([System.BitConverter]::ToString($hash) -replace '-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

# Guard against silently stripping required Web Function secret hashes on updates.
$startupSecretHash = $env:BTV_STARTUP_SECRET_SHA256
$originSecretHash = $env:BTV_ORIGIN_SECRET_SHA256
if (-not $startupSecretHash -or -not $originSecretHash) {
    $probe = Invoke-AwsProbe @('lambda-web', 'list-web-function-endpoints', '--function-name', $functionName, '--region', $region, '--no-cli-pager')
    $endpointsJson = $probe.Output
    if ($probe.ExitCode -eq 0 -and $endpointsJson) {
        $endpoints = ($endpointsJson | ConvertFrom-Json).endpoints
        $devEndpoint = $endpoints | Where-Object { $_.endpointName -eq 'dev' } | Select-Object -First 1
        if (-not $devEndpoint) { $devEndpoint = $endpoints | Select-Object -First 1 }
        $liveRevId = $devEndpoint.revisionWeights | Select-Object -First 1 -ExpandProperty revisionId
        if ($liveRevId) {
            $revJson = & $aws lambda-web get-web-function-revision --function-name $functionName --revision-id $liveRevId --region $region @profileArgs --no-cli-pager
            if ($LASTEXITCODE -eq 0 -and $revJson) {
                $liveEnv = ($revJson | ConvertFrom-Json).serviceConfig.environmentVariables
                if (-not $startupSecretHash -and $liveEnv.BTV_STARTUP_SECRET_SHA256) {
                    $startupSecretHash = $liveEnv.BTV_STARTUP_SECRET_SHA256
                    Write-Host "Preserved BTV_STARTUP_SECRET_SHA256 from live revision $liveRevId"
                }
                if (-not $originSecretHash -and $liveEnv.BTV_ORIGIN_SECRET_SHA256) {
                    $originSecretHash = $liveEnv.BTV_ORIGIN_SECRET_SHA256
                    Write-Host "Preserved BTV_ORIGIN_SECRET_SHA256 from live revision $liveRevId"
                }
            }
        }
    }
}

if ($Bootstrap -and (-not $startupSecretHash -or -not $originSecretHash)) {
    $generated = @()
    if (-not $startupSecretHash) {
        $rawStartup = New-RandomSecretHex
        $startupSecretHash = Get-Sha256Hex $rawStartup
        $generated += "BTV_STARTUP_SECRET=$rawStartup"
        $generated += "BTV_STARTUP_SECRET_SHA256=$startupSecretHash"
    }
    if (-not $originSecretHash) {
        $rawOrigin = New-RandomSecretHex
        $originSecretHash = Get-Sha256Hex $rawOrigin
        $generated += "BTV_ORIGIN_SECRET=$rawOrigin"
        $generated += "BTV_ORIGIN_SECRET_SHA256=$originSecretHash"
    }
    $secretsFile = Join-Path $PSScriptRoot '.env.secrets.local'
    $generated | Set-Content $secretsFile -Encoding utf8
    Write-Host "Generated new origin/startup secrets and saved them to .env.secrets.local (git-ignored). Copy the plaintext values to your edge proxy environment."
}

$sha256Pattern = '^[a-f0-9]{64}$'
if (-not $startupSecretHash -or $startupSecretHash -notmatch $sha256Pattern) {
    throw 'Missing or invalid BTV_STARTUP_SECRET_SHA256. Set $env:BTV_STARTUP_SECRET_SHA256 (64 lowercase hex chars), use -Bootstrap for a fresh install, or verify the live Web Function revision.'
}
if (-not $originSecretHash -or $originSecretHash -notmatch $sha256Pattern) {
    throw 'Missing or invalid BTV_ORIGIN_SECRET_SHA256. Set $env:BTV_ORIGIN_SECRET_SHA256 (64 lowercase hex chars), use -Bootstrap for a fresh install, or verify the live Web Function revision.'
}

if (-not $ArtifactBucket) {
    $bucketProbe = Invoke-AwsProbe @('cloudformation', 'describe-stacks', '--stack-name', $StackName, '--region', $region, '--query', "Stacks[0].Outputs[?OutputKey=='DataBucket'].OutputValue", '--output', 'text', '--no-cli-pager')
    $existingBucket = $bucketProbe.Output
    if ($bucketProbe.ExitCode -eq 0 -and $existingBucket -and $existingBucket.Trim() -ne 'None') {
        $ArtifactBucket = $existingBucket.Trim()
    } else {
        throw 'Specify -ArtifactBucket <s3-bucket> when creating a new stack from scratch.'
    }
}

if ($Bootstrap) {
    $bucketExists = Invoke-AwsProbe @('s3api', 'head-bucket', '--bucket', $ArtifactBucket, '--region', $region, '--no-cli-pager')
    if ($bucketExists.ExitCode -ne 0) {
        Write-Host "Creating artifact bucket s3://$ArtifactBucket in $region..."
        $createArgs = @('s3api', 'create-bucket', '--bucket', $ArtifactBucket, '--region', $region, '--no-cli-pager')
        if ($region -ne 'us-east-1') {
            $createArgs += @('--create-bucket-configuration', "LocationConstraint=$region")
        }
        & $aws @createArgs @profileArgs | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Failed creating artifact bucket $ArtifactBucket" }
        & $aws s3api put-public-access-block --bucket $ArtifactBucket --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true --region $region @profileArgs --no-cli-pager | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Failed blocking public access on $ArtifactBucket" }
    }
}

npm ci
if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed' }
npm run build
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
if (-not $SkipTests) {
    npm test
    if ($LASTEXITCODE -ne 0) { throw 'JavaScript tests failed' }
    python -m pytest -q
    if ($LASTEXITCODE -ne 0) { throw 'Python tests failed' }
}

# Package Collector and Refresh deterministically and upload to S3 before CloudFormation deploy.
Remove-Item -Recurse -Force .aws-build\collector -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force .aws-build\collector | Out-Null
# Install portable Linux wheels, never copy this machine's Python environment.
python -m pip install --platform manylinux2014_x86_64 --implementation cp --python-version 3.13 --only-binary=:all: --target .aws-build/collector -r realtime/requirements.txt --upgrade
if ($LASTEXITCODE -ne 0) { throw 'Collector dependency installation failed' }
New-Item -ItemType Directory -Force .aws-build\collector\realtime | Out-Null
Copy-Item realtime\*.py .aws-build\collector\realtime -Force
Copy-Item transitview.config.json .aws-build\collector\transitview.config.json -Force
'from realtime.runtime import handler' | Set-Content .aws-build/collector/index.py -Encoding utf8
@'
import pathlib, sys, zipfile
root = pathlib.Path(sys.argv[1])
dest = pathlib.Path(sys.argv[2])
with zipfile.ZipFile(dest, 'w', zipfile.ZIP_DEFLATED) as z:
    for p in sorted(root.rglob('*')):
        rel = p.relative_to(root).as_posix()
        if p.is_file() and '__pycache__' not in p.parts and not rel.startswith('realtime/realtime/'):
            info = zipfile.ZipInfo(rel, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = (0o755 if p.suffix == '.so' else 0o644) << 16
            z.writestr(info, p.read_bytes())
'@ | Set-Content .aws-build/make_zip.py -Encoding utf8
python .aws-build/make_zip.py .aws-build/collector .aws-build/collector.zip
if ($LASTEXITCODE -ne 0) { throw 'Collector packaging failed' }

Remove-Item -Recurse -Force .aws-build\refresh -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force .aws-build\refresh\static_data | Out-Null
Copy-Item static_data\*.py .aws-build\refresh\static_data -Force
Copy-Item transitview.config.json .aws-build\refresh\transitview.config.json -Force
python .aws-build/make_zip.py .aws-build/refresh .aws-build/refresh.zip
if ($LASTEXITCODE -ne 0) { throw 'Refresh packaging failed' }

$collectorSha = (Get-FileHash .aws-build\collector.zip -Algorithm SHA256).Hash.ToLower()
$refreshSha = (Get-FileHash .aws-build\refresh.zip -Algorithm SHA256).Hash.ToLower()
$collectorKey = "deploy-artifacts/collector-$collectorSha.zip"
$refreshKey = "deploy-artifacts/refresh-$refreshSha.zip"

foreach ($artifact in @(
    @{ Path = '.aws-build/collector.zip'; Key = $collectorKey },
    @{ Path = '.aws-build/refresh.zip'; Key = $refreshKey }
)) {
    $head = Invoke-AwsProbe @('s3api', 'head-object', '--bucket', $ArtifactBucket, '--key', $artifact.Key, '--region', $region, '--no-cli-pager')
    if ($head.ExitCode -ne 0) {
        & $aws s3 cp $artifact.Path "s3://$ArtifactBucket/$($artifact.Key)" --region $region @profileArgs --no-cli-pager | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Failed uploading $($artifact.Key) to s3://$ArtifactBucket" }
    }
}

$cfnParams = @(
    "ArtifactBucket=$ArtifactBucket",
    "CollectorCodeKey=$collectorKey",
    "RefreshCodeKey=$refreshKey",
    "Timezone=$($appConfig.city.timezone)",
    "DailyRefreshScheduleExpression=$($appConfig.deployment.dailyRefreshSchedule)",
    "CollectorScheduleExpression=$($appConfig.deployment.collectorSchedule)",
    "LogRetentionDays=$($appConfig.deployment.logRetentionDays)",
    "NoncurrentVersionExpirationDays=$($appConfig.deployment.noncurrentVersionExpirationDays)",
    "SnapshotKey=$($appConfig.storage.realtimeSnapshotKey)",
    "DemandKeyId=$($appConfig.storage.demandKeyId)",
    "DemandInactivitySeconds=$($appConfig.realtime.inactivitySeconds)",
    "MetricNamespace=$($appConfig.deployment.metricNamespace)",
    "CollectorMetricNamespace=$($appConfig.deployment.collectorMetricNamespace)"
)
& $aws cloudformation deploy --stack-name $StackName --template-file infrastructure.yaml --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset --parameter-overrides @cfnParams --region $region @profileArgs --no-cli-pager
if ($LASTEXITCODE -ne 0) { throw 'Infrastructure deployment failed' }

$outputs = & $aws cloudformation describe-stacks --stack-name $StackName --region $region @profileArgs --query 'Stacks[0].Outputs' --output json | ConvertFrom-Json
$table = ($outputs | Where-Object OutputKey -eq TableName).OutputValue
$role = ($outputs | Where-Object OutputKey -eq RoleArn).OutputValue
$bucket = ($outputs | Where-Object OutputKey -eq DataBucket).OutputValue
$refresh = ($outputs | Where-Object OutputKey -eq RefreshFunction).OutputValue
$demand = ($outputs | Where-Object OutputKey -eq DemandTable).OutputValue
$realtime = ($outputs | Where-Object OutputKey -eq RealtimeBucket).OutputValue
$collector = ($outputs | Where-Object OutputKey -eq CollectorFunction).OutputValue

$staticPointerKey = [string]$appConfig.storage.staticPointerKey
$currentProbe = Invoke-AwsProbe @('s3api', 'head-object', '--bucket', $bucket, '--key', $staticPointerKey, '--region', $region, '--no-cli-pager')
if ($currentProbe.ExitCode -ne 0) {
    if ($Bootstrap) {
        Write-Host "No published transit data yet; invoking $refresh synchronously (this may take 1-3 minutes)..."
        & $aws lambda invoke --function-name $refresh --payload '{}' --cli-binary-format raw-in-base64-out --cli-read-timeout 900 .aws-build/refresh-init.json --region $region @profileArgs --no-cli-pager | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Initial $refresh invocation failed. Check CloudWatch logs for /aws/lambda/$refresh." }
        $currentProbe = Invoke-AwsProbe @('s3api', 'head-object', '--bucket', $bucket, '--key', $staticPointerKey, '--region', $region, '--no-cli-pager')
        if ($currentProbe.ExitCode -ne 0) { throw "Initial $refresh completed without publishing $staticPointerKey. Check CloudWatch logs." }
    } else {
        throw "No published transit data. Re-run with -Bootstrap or invoke $refresh and check its logs before deploying the web function."
    }
}

Remove-Item -Recurse -Force .aws-build\web -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force .aws-build\web | Out-Null
npx esbuild backend-build/index.js --bundle --platform=node --target=node24 --format=esm --minify --external:node:sqlite "--banner:js=import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" --outfile=.aws-build/web/index.js
if ($LASTEXITCODE -ne 0) { throw 'Web bundle packaging failed' }
Copy-Item transitview.config.json .aws-build\web\transitview.config.json -Force
'{"type":"module"}' | Set-Content .aws-build/web/package.json -Encoding utf8
$webEnvironment = @(
    '--env', "SESSION_TABLE=$table", '--env', "DATA_BUCKET=$bucket",
    '--env', "DEMAND_TABLE=$demand", '--env', "REALTIME_BUCKET=$realtime",
    '--env', "COLLECTOR_FUNCTION=$collector",
    '--env', "BTV_STARTUP_SECRET_SHA256=$startupSecretHash",
    '--env', "BTV_ORIGIN_SECRET_SHA256=$originSecretHash"
)
& $aws lambda-web deploy --name $functionName --code .aws-build/web --entry-point index.js --execution-role-arn $role @webEnvironment --region $region @profileArgs --endpoint-type HomeRegion --auth-type ApplicationManaged --max-environments $appConfig.deployment.webMaxEnvironments --rate-limit $appConfig.deployment.webRateLimit --create --no-cli-pager
if ($LASTEXITCODE -ne 0) { throw 'Web Function deployment failed' }

$cleanupArgs = @('scripts/cleanup_deployments.py', '--apply', '--region', $region, '--function-name', $functionName)
if ($profile) { $cleanupArgs += @('--profile', $profile) }
python @cleanupArgs
if ($LASTEXITCODE -ne 0) { throw 'Deployment package cleanup failed; deployment succeeded' }

foreach ($group in @("/aws/lambda/web/$functionName", "/aws/lambda/web/$functionName.local")) {
    $logProbe = Invoke-AwsProbe @('logs', 'describe-log-groups', '--log-group-name-prefix', $group, '--region', $region, '--query', "logGroups[?logGroupName=='$group'].logGroupName", '--output', 'text', '--no-cli-pager')
    if ($logProbe.ExitCode -eq 0 -and $logProbe.Output.Trim() -eq $group) {
        & $aws logs put-retention-policy --log-group-name $group --retention-in-days $appConfig.deployment.logRetentionDays --region $region @profileArgs
        if ($LASTEXITCODE -ne 0) { throw "Could not set retention on $group" }
    }
}

if ($Bootstrap) {
    $alertArgs = @('scripts/transit_alerts.py', $refresh, '--function-name', $functionName, '--region', $region)
    if ($profile) { $alertArgs += @('--profile', $profile) }
    python @alertArgs
    if ($LASTEXITCODE -ne 0) { Write-Warning 'Metric filter provisioning failed; run scripts/transit_alerts.py manually after logs initialize.' }
}

if ($StaticDeployDir) {
    node scripts/stage_static.mjs $StaticDeployDir
    if ($LASTEXITCODE -ne 0) { throw "Static frontend staging to $StaticDeployDir failed" }
} elseif (Test-Path (Join-Path $PSScriptRoot 'site-config.json')) {
    Write-Host 'Reminder: when updating static hosting (e.g. Cloudflare Pages), run "npm run stage:web -- <target-dir>" or include local site-config.json alongside index.html, favicon.svg, transitview.min.js, and transitview.min.css.'
}
