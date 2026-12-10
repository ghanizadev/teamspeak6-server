# TeamSpeak 6 ECS server

## Server configuration

`config/teamspeak/tsserver.yaml` controls TeamSpeak process settings such as ports. The task writes it to `/var/tsserver/tsserver.yaml` before starting the server.

Virtual server settings are configured separately, but are not currently applied automatically because the `apply-server-settings` container is commented out:

- `config/teamspeak/server-name.txt` contains the name shown in TeamSpeak.
- `config/teamspeak/welcome-message.txt` contains the message clients see when they connect. Use plain text or TeamSpeak formatting tags such as `[b]bold[/b]`; Markdown syntax is not rendered by TeamSpeak.

If re-enabled, the internal task container applies these values through TeamSpeak WebQuery after the server starts, replacing changes made in the TeamSpeak client on the next deployment. The deployment passes `scripts/apply-server-settings.mjs` to the container as a gzip-compressed, base64-encoded CloudFormation parameter (at most 4096 characters); the stock Node image does not contain repository files. WebQuery listens only on the task's loopback interface and is not exposed through the security group. Its generated API key is kept in AWS Secrets Manager.

Keep credentials and other secrets out of the configuration files. Base64 is only used to pass the welcome message safely through CloudFormation; it is not encryption.

## Static connection addresses

The stack creates an internet-facing Network Load Balancer with one Elastic IP in each of the first two public subnets. Use either `StaticIpA` or `StaticIpB` from the CloudFormation stack outputs in the TeamSpeak client on port `9987`. The load balancer also forwards file transfers on TCP port `30033`. `ServerAddress` contains the load balancer DNS name.

The task stays behind the load balancer's security group. Cross-zone routing is enabled so either static address can reach the single TeamSpeak task, regardless of which subnet ECS places it in.

ECS deployments stop the existing task before starting its replacement (`MinimumHealthyPercent: 0` and `MaximumPercent: 100`). Availability Zone rebalancing is disabled because it requires a higher maximum. This prevents two running service tasks from sharing the EFS data, but makes the server unavailable during deployment.

## Manual PowerShell deployment

The manual deployment must pass the repository files as CloudFormation parameters and include `CAPABILITY_IAM` for the task execution role:

```powershell
$configBase64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes("config/teamspeak/tsserver.yaml"))
$serverName = [IO.File]::ReadAllText("config/teamspeak/server-name.txt").TrimEnd([char[]]@("`r", "`n"))
$welcomeMessageBase64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes("config/teamspeak/welcome-message.txt"))
$scriptBytes = [IO.File]::ReadAllBytes("scripts/apply-server-settings.mjs")
$compressedScript = [IO.MemoryStream]::new()
$gzip = [IO.Compression.GZipStream]::new($compressedScript, [IO.Compression.CompressionMode]::Compress, $true)
try {
  $gzip.Write($scriptBytes, 0, $scriptBytes.Length)
} finally {
  $gzip.Dispose()
}
$settingsScriptGzipBase64 = [Convert]::ToBase64String($compressedScript.ToArray())
$compressedScript.Dispose()
if ($settingsScriptGzipBase64.Length -eq 0 -or $settingsScriptGzipBase64.Length -gt 4096) {
  throw "Compressed settings applier script must encode to between 1 and 4096 characters"
}
$baseParameters = Get-Content -Raw "config/parameters.json" | ConvertFrom-Json
$parameterOverrides = @(
  "VpcId=$env:AWS_VPC_ID"
  "PublicSubnetIds=$env:AWS_PUBLIC_SUBNET_IDS"
  "TeamSpeakConfigBase64=$configBase64"
  "TeamSpeakServerName=$serverName"
  "TeamSpeakWelcomeMessageBase64=$welcomeMessageBase64"
  "TeamSpeakSettingsScriptGzipBase64=$settingsScriptGzipBase64"
)
$parameterOverrides += @($baseParameters | ForEach-Object { "$($_.ParameterKey)=$($_.ParameterValue)" })

aws cloudformation deploy `
  --template-file infra/teamspeak6-ecs.yaml `
  --stack-name teamspeak6-server `
  --region $env:AWS_REGION `
  --capabilities CAPABILITY_IAM `
  --parameter-overrides $parameterOverrides
```

The deployment IAM policy in `infra/teamspeak6-deploy-policy.json` includes the permissions needed to create the task execution role, query API secret, Elastic IPs, and load balancer resources.
Apply policy changes to the IAM identity used for deployment before rerunning a deployment; updating this file does not update IAM automatically.
