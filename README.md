# TeamSpeak 6 ECS server

## Server configuration

`config/teamspeak/tsserver.yaml` controls TeamSpeak process settings such as ports. The task writes it to `/var/tsserver/tsserver.yaml` before starting the server.

Virtual server settings are managed separately:

- Edit `config/teamspeak/server-name.txt` to change the name shown in TeamSpeak.
- Edit `config/teamspeak/welcome-message.txt` to change the message clients see when they connect. Use plain text or TeamSpeak formatting tags such as `[b]bold[/b]`; Markdown syntax is not rendered by TeamSpeak.

On each deployment, an internal task container applies these values through TeamSpeak WebQuery after the server starts. WebQuery listens only on the task's loopback interface and is not exposed through the security group. Its generated API key is kept in AWS Secrets Manager. Changes made in the TeamSpeak client will be replaced by the repository values on the next deployment.

Keep credentials and other secrets out of the configuration files. Base64 is only used to pass the welcome message safely through CloudFormation; it is not encryption.

## Static connection addresses

The stack creates an internet-facing Network Load Balancer with one Elastic IP in each of the first two public subnets. Use either `StaticIpA` or `StaticIpB` from the CloudFormation stack outputs in the TeamSpeak client on port `9987`. The load balancer also forwards file transfers on TCP port `30033`. `ServerAddress` contains the load balancer DNS name.

The task stays behind the load balancer's security group. Cross-zone routing is enabled so either static address can reach the single TeamSpeak task, regardless of which subnet ECS places it in.

## Manual PowerShell deployment

The manual deployment must pass the repository files as CloudFormation parameters and include `CAPABILITY_IAM` for the task execution role:

```powershell
$configBase64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes("config/teamspeak/tsserver.yaml"))
$serverName = [IO.File]::ReadAllText("config/teamspeak/server-name.txt").TrimEnd([char[]]@("`r", "`n"))
$welcomeMessageBase64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes("config/teamspeak/welcome-message.txt"))
$baseParameters = Get-Content -Raw "config/parameters.json" | ConvertFrom-Json
$parameterOverrides = @(
  "VpcId=$env:AWS_VPC_ID"
  "PublicSubnetIds=$env:AWS_PUBLIC_SUBNET_IDS"
  "TeamSpeakConfigBase64=$configBase64"
  "TeamSpeakServerName=$serverName"
  "TeamSpeakWelcomeMessageBase64=$welcomeMessageBase64"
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
