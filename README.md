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

## Secure administrative access

ECS Exec is enabled for the service, with the required SSM messaging permissions on a dedicated task role. It provides IAM-controlled shell access to the running container without exposing SSH or the WebQuery API publicly. The operator's IAM identity needs `ecs:ExecuteCommand` access to this service's tasks, and the AWS CLI Session Manager plugin must be installed. Updating the stack replaces the task; Exec will not work on a task started before it was enabled.

Find the running task ARN:

```sh
aws ecs list-tasks \
  --cluster teamspeak6-server-cluster \
  --service-name teamspeak6-service \
  --desired-status RUNNING \
  --query 'taskArns[0]' \
  --output text
```

Then open a shell in the TeamSpeak container:

```sh
aws ecs execute-command \
  --cluster teamspeak6-server-cluster \
  --task <task-arn> \
  --container teamspeak6 \
  --interactive \
  --command "/bin/sh"
```

To access WebQuery from a local HTTP client, run `scripts/forward-webquery.sh` (or `scripts/forward-webquery.ps1` on Windows PowerShell) with the AWS CLI and Session Manager plugin installed and the AWS region and credentials configured. The IAM identity needs `ecs:ListTasks`, `ecs:DescribeTasks`, and permission to start an SSM session with `AWS-StartPortForwardingSession`. Keep the script running while using the client; press Ctrl+C to close the tunnel. This opens a direct SSM session rather than an ECS Exec session, and Session Manager does not log the forwarded traffic.

Retrieve the WebQuery API key securely from Secrets Manager; reading it requires `secretsmanager:GetSecretValue`:

```sh
aws secretsmanager get-secret-value \
  --secret-id teamspeak6-server-query-admin-api-key \
  --query SecretString \
  --output text \
  --no-cli-pager
```

The AWS CLI must be configured for the stack's region. If you deployed with a different CloudFormation stack name, the secret name is `<stack-name>-query-admin-api-key`. Do not share the key or store it in the repository.

Send a `POST` to `http://127.0.0.1:10080/1/serveredit`, with `content-type: application/json`, the secret as the `x-api-key` header, and a JSON body such as `{"virtualserver_name":"My Server"}`. A successful response has a status code of `0`.

To create a server-group privilege key, send a `POST` to `http://127.0.0.1:10080/1/privilegekeyadd` with the same headers and a body like:

```json
{
  "tokentype": 0,
  "tokenid1": 6,
  "tokenid2": 0,
  "tokendescription": "Invite key"
}
```

Replace `tokenid1` with the ID of the server group to grant. On success, the response includes the generated token. Keep it private.

## Music bot sidecar (TS6 Roadie)

The task can run the [TS6 Roadie](https://github.com/knkwebservices/ts6-roadie) music bot as a second container named `roadie`. It connects to the server on `127.0.0.1:9987` as a normal voice client, so it needs no query access.

- `bot/Dockerfile` builds the image (Roadie version and yt-dlp version are build arguments). `bot/config.json` is baked into the image.
- The deploy workflow builds and pushes the image to the ECR repository `teamspeak6-server-roadie`, creating the repository if it does not exist. The tag is the git hash of the `bot/` folder, so the image is rebuilt only when something in `bot/` changes. The deployment identity needs ECR permissions to create the repository and push images.
- The container is not essential and has a restart policy: if the bot crashes, ECS restarts only the bot and the TeamSpeak server keeps running. Any change in `bot/` still replaces the whole task, which briefly takes the server offline.
- Bot data (`identity.json`, playlists, state) is stored on the existing EFS file system under `/roadie`. Keep `identity.json`: it is the bot's TeamSpeak account.
- Leave the `RoadieImage` parameter empty to run the task without the bot.

After the bot joins, give it a server group with `i_channel_join_power`, `i_client_talk_power` and `i_channel_subscribe_power`. Add your TeamSpeak unique ID (send `!whoami` to the bot) to `admins` in `bot/config.json`.

### YouTube cookies

YouTube often blocks downloads from AWS addresses ("Sign in to confirm you're not a bot"). Radio streams are not affected. The bot passes a cookies file to yt-dlp, taken from the Secrets Manager secret `teamspeak6-server-roadie-youtube-cookies`. Use a throwaway Google account, never a personal one, and never commit the cookies.

1. Export the cookies as described in the [yt-dlp FAQ](https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp): sign in to YouTube in a private window, open `https://www.youtube.com/robots.txt` in the same tab, export with the "Get cookies.txt LOCALLY" extension, then close the private window without signing out.
2. In the Secrets Manager console, open `teamspeak6-server-roadie-youtube-cookies`, choose **Retrieve secret value → Edit → Plaintext**, replace the value with the whole file and save.
3. Force a new deployment of `teamspeak6-service` in the ECS console (Update service → Force new deployment). ECS reads secrets only when a task starts. This briefly takes the server offline.

The startup script converts Windows line endings. While the secret holds the placeholder `none`, the bot runs without cookies. When YouTube starts blocking again, export fresh cookies and repeat steps 2 and 3.

## Recovering from deleted target groups

If a stack update is rolled back to a template without load balancers, ECS can retain references to target groups that CloudFormation subsequently deletes. The ECS console then shows target-health errors even though the task is running. Check the stack events and compare the target group ARNs in the ECS service with the existing target groups before using this recovery procedure.

After confirming that the service references deleted target groups, remove the stale associations and wait for the service deployment to stabilize:

```sh
aws ecs update-service \
  --cluster teamspeak6-server-cluster \
  --service teamspeak6-service \
  --deployment-configuration 'minimumHealthyPercent=0,maximumPercent=100' \
  --load-balancers '[]'
aws ecs wait services-stable \
  --cluster teamspeak6-server-cluster \
  --services teamspeak6-service
```

This triggers an ECS deployment and temporarily leaves the service without a load balancer. Then redeploy the CloudFormation template below to create the load balancer and target groups and attach them to the service. Check the new target groups' health and stack outputs afterward; recreated Elastic IPs can differ from the previous addresses.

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
