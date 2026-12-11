#!/usr/bin/env bash
# Copies a folder out of a container of the running ECS task through ECS Exec, as a .tgz.
#   scripts/export-ecs-data.sh <container> <path> <output.tgz> [tar --exclude patterns...]
# Needs the AWS CLI, the Session Manager plugin and ecs:ExecuteCommand on the task.
#
# ECS Exec only returns terminal output, and long outputs can arrive truncated. So the archive
# is built inside the container first, then read back in small base64 chunks between markers.
# Each chunk is size-checked and retried, and the whole file is checked against its SHA-256.
# Remote scripts are sent base64-encoded to avoid quoting problems in the ECS Exec command.
set -euo pipefail

container=${1:?container name}
path=${2:?folder inside the container}
output=${3:?output .tgz}
shift 3
cluster=${ECS_CLUSTER:-teamspeak6-server-cluster}
service=${ECS_SERVICE:-teamspeak6-service}
chunk_size=${CHUNK_SIZE:-49152}
remote_file=/tmp/ts6-export.tgz

excludes=""
for pattern in "$@"; do excludes="$excludes --exclude='$pattern'"; done

task=$(aws ecs list-tasks --cluster "$cluster" --service-name "$service" --desired-status RUNNING \
  --query 'taskArns[0]' --output text --no-cli-pager)
if [ -z "$task" ] || [ "$task" = "None" ]; then
  echo "No running task in $cluster/$service" >&2
  exit 1
fi

# Runs a shell script in the container and prints the terminal output.
run_remote() {
  local encoded
  encoded=$(printf '%s\n' "$1" | base64 | tr -d '\n')
  aws ecs execute-command --cluster "$cluster" --task "$task" --container "$container" \
    --interactive --command "sh -c \"echo $encoded | base64 -d | sh\"" --no-cli-pager 2>&1 | tr -d '\r'
}

size="" sha256=""
for attempt in 1 2 3 4; do
  meta=$(run_remote "set -e
cd '$path'
rm -f $remote_file
tar czf $remote_file $excludes .
printf 'TS6-META %s %s END\n' \"\$(wc -c < $remote_file)\" \"\$(sha256sum $remote_file | cut -d' ' -f1)\"") || true
  read -r size sha256 < <(printf '%s\n' "$meta" | awk '$1 == "TS6-META" && $4 == "END" { print $2, $3; exit }') || true
  if [[ "${size:-}" =~ ^[0-9]+$ && "${sha256:-}" =~ ^[0-9a-f]{64}$ ]]; then break; fi
  if [ "$attempt" = 4 ]; then
    echo "Could not build the archive in $container:$path. Last ECS Exec output:" >&2
    printf '%s\n' "$meta" | head -c 2000 >&2
    exit 1
  fi
  echo "Archive details arrived incomplete, retrying"
done
echo "Archive of $container:$path is $size bytes"

: > "$output"
chunks=$(( (size + chunk_size - 1) / chunk_size ))
for (( i = 0; i < chunks; i++ )); do
  expected=$(( size - i * chunk_size < chunk_size ? size - i * chunk_size : chunk_size ))
  for attempt in 1 2 3 4; do
    raw=$(run_remote "printf 'TS6-%s\n' BEGIN
dd if=$remote_file bs=$chunk_size skip=$i count=1 2>/dev/null | base64
printf 'TS6-%s\n' END") || true
    if printf '%s\n' "$raw" | awk '/^TS6-BEGIN$/{on=1; next} /^TS6-END$/{on=0} on' | tr -d ' \n' | base64 -d > "$output.part" 2>/dev/null \
      && [ "$(wc -c < "$output.part")" -eq "$expected" ]; then
      cat "$output.part" >> "$output"
      break
    fi
    if [ "$attempt" = 4 ]; then
      echo "Chunk $((i + 1))/$chunks failed 4 times. Last ECS Exec output:" >&2
      printf '%s\n' "$raw" | head -c 2000 >&2
      exit 1
    fi
    echo "Chunk $((i + 1))/$chunks arrived incomplete, retrying"
  done
  echo "Chunk $((i + 1))/$chunks ok"
done
rm -f "$output.part"
run_remote "rm -f $remote_file" >/dev/null || true

actual=$(sha256sum "$output" | cut -d' ' -f1)
if [ "$actual" != "$sha256" ]; then
  echo "Checksum mismatch for $output: expected $sha256, got $actual" >&2
  exit 1
fi
gzip -t "$output"
echo "Exported $container:$path to $output ($size bytes, sha256 $sha256)"
