$ErrorActionPreference = 'Stop'

foreach ($command in 'aws', 'session-manager-plugin') {
    if (-not (Get-Command $command -ErrorAction SilentlyContinue)) {
        throw "Missing required command: $command"
    }
}

$cluster = 'teamspeak6-server-cluster'
$service = 'teamspeak6-service'

$taskOutput = aws ecs list-tasks `
    --cluster $cluster `
    --service-name $service `
    --desired-status RUNNING `
    --query 'taskArns' `
    --output text `
    --no-cli-pager
if ($LASTEXITCODE -ne 0) { throw 'Failed to list ECS tasks.' }

$tasks = @(($taskOutput -split '\s+') | Where-Object { $_ })
if ($tasks.Count -ne 1) {
    throw "Expected exactly one running service task, found $($tasks.Count). Wait for the deployment to settle and try again."
}

$taskArn = $tasks[0]
$taskId = $taskArn.Substring($taskArn.LastIndexOf('/') + 1)
$runtimeId = aws ecs describe-tasks `
    --cluster $cluster `
    --tasks $taskArn `
    --query "tasks[0].containers[?name=='teamspeak6'].runtimeId | [0]" `
    --output text `
    --no-cli-pager
if ($LASTEXITCODE -ne 0) { throw 'Failed to describe the ECS task.' }
if (-not $runtimeId -or $runtimeId -eq 'None') {
    throw 'The TeamSpeak container runtime ID is unavailable; ensure the task is running.'
}

# Windows PowerShell 5.1 needs the JSON double quotes escaped for native commands
$parameters = '{\"portNumber\":[\"10080\"],\"localPortNumber\":[\"10080\"]}'
if ($PSVersionTable.PSVersion.Major -ge 7) {
    $parameters = '{"portNumber":["10080"],"localPortNumber":["10080"]}'
}

Write-Host 'Forwarding localhost:10080 to TeamSpeak WebQuery. Press Ctrl+C to stop.'
aws ssm start-session `
    --target "ecs:${cluster}_${taskId}_${runtimeId}" `
    --document-name AWS-StartPortForwardingSession `
    --parameters $parameters `
    --no-cli-pager
exit $LASTEXITCODE
