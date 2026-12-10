#!/usr/bin/env bash
set -euo pipefail

for command in aws session-manager-plugin; do
  if ! command -v "$command" >/dev/null 2>&1; then
    echo "Missing required command: $command" >&2
    exit 1
  fi
done

cluster=teamspeak6-server-cluster
service=teamspeak6-service

task_output=$(aws ecs list-tasks \
  --cluster "$cluster" \
  --service-name "$service" \
  --desired-status RUNNING \
  --query 'taskArns' \
  --output text \
  --no-cli-pager)
read -r -a tasks <<< "$task_output"
if (( ${#tasks[@]} != 1 )); then
  echo "Expected exactly one running service task, found ${#tasks[@]}. Wait for the deployment to settle and try again." >&2
  exit 1
fi

task_arn=${tasks[0]}
runtime_id=$(aws ecs describe-tasks \
  --cluster "$cluster" \
  --tasks "$task_arn" \
  --query "tasks[0].containers[?name=='teamspeak6'].runtimeId | [0]" \
  --output text \
  --no-cli-pager)
if [[ -z "$runtime_id" || "$runtime_id" == "None" ]]; then
  echo "The TeamSpeak container runtime ID is unavailable; ensure the task is running." >&2
  exit 1
fi

echo "Forwarding localhost:10080 to TeamSpeak WebQuery. Press Ctrl+C to stop."
exec aws ssm start-session \
  --target "ecs:${cluster}_${task_arn##*/}_${runtime_id}" \
  --document-name AWS-StartPortForwardingSession \
  --parameters '{"portNumber":["10080"],"localPortNumber":["10080"]}' \
  --no-cli-pager
