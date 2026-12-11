#!/usr/bin/env bash
# Copies a folder out of a container of the running ECS task through ECS Exec, as a .tgz.
#   scripts/export-ecs-data.sh <container> <path> <output.tgz> [tar --exclude patterns...]
# Needs the AWS CLI, the Session Manager plugin and ecs:ExecuteCommand on the task.
# The archive travels as base64 text between two markers, because ECS Exec only returns
# terminal output.
set -euo pipefail

container=${1:?container name}
path=${2:?folder inside the container}
output=${3:?output .tgz}
shift 3
cluster=${ECS_CLUSTER:-teamspeak6-server-cluster}
service=${ECS_SERVICE:-teamspeak6-service}

excludes=""
for pattern in "$@"; do excludes="$excludes --exclude=$pattern"; done

task=$(aws ecs list-tasks --cluster "$cluster" --service-name "$service" --desired-status RUNNING \
  --query 'taskArns[0]' --output text --no-cli-pager)
if [ -z "$task" ] || [ "$task" = "None" ]; then
  echo "No running task in $cluster/$service" >&2
  exit 1
fi

# The markers are split in the command so an echoed command line can't match them.
remote="cd $path && echo TS6-''EXPORT-BEGIN && tar czf - $excludes . | base64 && echo TS6-''EXPORT-END"
raw=$(mktemp)
trap 'rm -f "$raw"' EXIT
aws ecs execute-command --cluster "$cluster" --task "$task" --container "$container" \
  --interactive --command "sh -c \"$remote\"" --no-cli-pager > "$raw"

awk '/TS6-EXPORT-BEGIN/{on=1; next} /TS6-EXPORT-END/{on=0} on' "$raw" | tr -cd 'A-Za-z0-9+/=' | base64 -d > "$output"
gzip -t "$output"
echo "Exported $container:$path to $output ($(wc -c < "$output") bytes)"
