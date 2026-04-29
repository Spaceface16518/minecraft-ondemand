#!/bin/bash
set -euo pipefail

[ -n "${CLUSTER:-}" ] || { echo "CLUSTER env variable must be set"; exit 1; }
[ -n "${SERVICE:-}" ] || { echo "SERVICE env variable must be set"; exit 1; }
[ -n "${SERVERNAME:-}" ] || { echo "SERVERNAME env variable must be set"; exit 1; }
[ -n "${DNSZONE:-}" ] || { echo "DNSZONE env variable must be set"; exit 1; }
[ -n "${RCON_PASSWORD:-}" ] || { echo "RCON_PASSWORD env variable must be set"; exit 1; }

STARTUPMIN="${STARTUPMIN:-10}"
IDLE_TIMEOUT_MINUTES="${IDLE_TIMEOUT_MINUTES:-${SHUTDOWNMIN:-60}}"
RCON_HOST="${RCON_HOST:-127.0.0.1}"
RCON_PORT="${RCON_PORT:-25575}"
POLL_SECONDS="${POLL_SECONDS:-60}"

send_notification() {
  local event="$1"
  local message=""

  [ "$event" = "startup" ] && message="${SERVICE} is online at ${SERVERNAME}"
  [ "$event" = "shutdown" ] && message="Shutting down ${SERVICE} at ${SERVERNAME}"

  if [ -n "${TWILIOFROM:-}" ] && [ -n "${TWILIOTO:-}" ] && [ -n "${TWILIOAID:-}" ] && [ -n "${TWILIOAUTH:-}" ]; then
    echo "Twilio information set, sending ${event} message"
    curl --silent -XPOST \
      -d "Body=${message}" \
      -d "From=${TWILIOFROM}" \
      -d "To=${TWILIOTO}" \
      "https://api.twilio.com/2010-04-01/Accounts/${TWILIOAID}/Messages" \
      -u "${TWILIOAID}:${TWILIOAUTH}" >/dev/null
  fi

  if [ -n "${SNSTOPIC:-}" ]; then
    echo "SNS topic set, sending ${event} message"
    aws sns publish --topic-arn "${SNSTOPIC}" --message "${message}" >/dev/null
  fi
}

rcon() {
  python3 /watchdog/rcon.py \
    --host "${RCON_HOST}" \
    --port "${RCON_PORT}" \
    --password "${RCON_PASSWORD}" \
    "$@"
}

set_desired_count_zero() {
  echo "Setting desired task count to zero."
  aws ecs update-service \
    --cluster "${CLUSTER}" \
    --service "${SERVICE}" \
    --desired-count 0 >/dev/null
}

graceful_shutdown() {
  echo "Starting graceful Minecraft shutdown."
  send_notification shutdown

  if rcon command "say Server is shutting down after ${IDLE_TIMEOUT_MINUTES} idle minutes."; then
    rcon command "save-all flush" || echo "save-all flush failed; continuing shutdown."
    sleep 5
    rcon command "stop" || echo "Minecraft stop command failed; service will still be scaled down."
    sleep 15
  else
    echo "RCON is unavailable; skipping in-game shutdown commands to avoid unsafe writes."
  fi

  set_desired_count_zero
  exit 0
}

sigterm() {
  echo "Received SIGTERM, terminating task."
  graceful_shutdown
}
trap sigterm SIGTERM

metadata_json=$(curl -fsS "${ECS_CONTAINER_METADATA_URI_V4}/task")
task_arn=$(echo "${metadata_json}" | jq -r '.TaskARN')
task_id="${task_arn##*/}"
echo "Detected ECS task ID ${task_id}"

eni=$(aws ecs describe-tasks \
  --cluster "${CLUSTER}" \
  --tasks "${task_id}" \
  --query "tasks[0].attachments[0].details[?name=='networkInterfaceId'].value | [0]" \
  --output text)
echo "Detected task network interface ${eni}"

public_ip=""
for attempt in $(seq 1 30); do
  public_ip=$(aws ec2 describe-network-interfaces \
    --network-interface-ids "${eni}" \
    --query 'NetworkInterfaces[0].Association.PublicIp' \
    --output text)

  if [ -n "${public_ip}" ] && [ "${public_ip}" != "None" ]; then
    break
  fi

  echo "Public IP not assigned yet; retry ${attempt}/30."
  sleep 2
done

if [ -z "${public_ip}" ] || [ "${public_ip}" = "None" ]; then
  echo "Unable to detect public IP for ${eni}; leaving DNS unchanged."
else
  echo "Updating DNS record for ${SERVERNAME} to ${public_ip}."
  change_batch=$(mktemp)
  jq -n \
    --arg serverName "${SERVERNAME}" \
    --arg publicIp "${public_ip}" \
    '{
      Comment: "Fargate Public IP change for Minecraft Server",
      Changes: [{
        Action: "UPSERT",
        ResourceRecordSet: {
          Name: $serverName,
          Type: "A",
          TTL: 30,
          ResourceRecords: [{ Value: $publicIp }]
        }
      }]
    }' > "${change_batch}"
  aws route53 change-resource-record-sets \
    --hosted-zone-id "${DNSZONE}" \
    --change-batch "file://${change_batch}" >/dev/null
fi

echo "Waiting up to ${STARTUPMIN} minutes for RCON to become available."
startup_deadline=$(( $(date +%s) + STARTUPMIN * 60 ))
until rcon command "list" >/dev/null; do
  if [ "$(date +%s)" -ge "${startup_deadline}" ]; then
    echo "RCON did not become available before startup timeout."
    graceful_shutdown
  fi
  sleep 5
done

send_notification startup

echo "Watching RCON player count; idle timeout is ${IDLE_TIMEOUT_MINUTES} minutes."
empty_since=""
while true; do
  if player_count=$(rcon players); then
    now=$(date +%s)
    echo "Detected ${player_count} player(s)."

    if [ "${player_count}" -gt 0 ]; then
      empty_since=""
    else
      if [ -z "${empty_since}" ]; then
        empty_since="${now}"
        echo "Server is empty; starting idle timer."
      fi

      idle_seconds=$(( now - empty_since ))
      if [ "${idle_seconds}" -ge $(( IDLE_TIMEOUT_MINUTES * 60 )) ]; then
        echo "Idle timeout reached."
        graceful_shutdown
      fi
    fi
  else
    echo "RCON player check failed; keeping service running and retrying."
    empty_since=""
  fi

  sleep "${POLL_SECONDS}"
done
