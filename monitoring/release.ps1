# Build locally by default. -Stage uploads artifacts and prepares an unexecuted change set.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Registry,
    [switch]$Stage,
    [string]$Bucket,
    [string]$Region,
    [ValidatePattern('^[A-Za-z][A-Za-z0-9-]{0,54}$')][string]$StackName = 'StandaloneHealth',
    [ValidateSet('live','shadow')][string]$Mode='shadow',
    [ValidateSet('on','off')][string]$Alarm='off',
    [string]$OperatorTopic=''
)
$ErrorActionPreference='Stop'
$profilePath=(Resolve-Path -LiteralPath $Registry).Path
Push-Location $PSScriptRoot
try {
    python build.py $profilePath
    if ($LASTEXITCODE) { throw 'Build failed' }
    cfn-lint .build/stack.json
    if ($LASTEXITCODE) { throw 'Invalid CloudFormation' }
    if (!$Stage) { return }
    if (!$Region -or !$Bucket) { throw 'Specify the artifact bucket and region' }
    if ($profilePath.StartsWith((Resolve-Path examples).Path) -or $profilePath.StartsWith((Resolve-Path templates).Path)) { throw 'Replace sample targets in a local registry first' }
    if ($Mode -eq 'shadow' -and $Alarm -eq 'on') { throw 'Use a live heartbeat only in live mode' }
    $keys=Get-Content .build/keys.json -Raw | ConvertFrom-Json
    foreach ($name in 'checker.zip','registry.json') {
        aws s3 cp ".build/$name" "s3://$Bucket/$($keys.$name)" --region $Region --only-show-errors
        if ($LASTEXITCODE) { throw "Failed to stage $name" }
    }
    aws cloudformation deploy --no-execute-changeset --stack-name $StackName --region $Region --capabilities CAPABILITY_IAM --template-file .build/stack.json --parameter-overrides "Bucket=$Bucket" "Mode=$Mode" "Alarm=$Alarm" "OperatorTopic=$OperatorTopic"
    if ($LASTEXITCODE) { throw 'Change set creation failed' }
} finally {
    Pop-Location
}
