# minecraft-ondemand

On-demand Minecraft Java hosting on AWS. A Route 53 DNS query wakes an ECS
Fargate task, the task runs `itzg/minecraft-server` with Purpur, and the image's
built-in autostop shuts Minecraft down after the server is idle.

## Architecture

1. A player looks up the Minecraft hostname, for example `minecraft.example.com`.
2. Route 53 query logging writes the DNS query to CloudWatch Logs in `us-east-1`.
3. A CloudWatch Logs subscription invokes a Lambda function.
4. Lambda sets the ECS service desired count to `1`.
5. ECS Fargate starts `itzg/minecraft-server`, configured with `TYPE=PURPUR`.
6. An EventBridge ECS task state event invokes a lifecycle Lambda when the task
   reaches `RUNNING`; Lambda resolves the task public IP and updates Route 53.
7. The itzg image autostop logic monitors client connections and stops the
   Minecraft process after the configured idle timeout.
8. An EventBridge `STOPPED` task event invokes the lifecycle Lambda again; Lambda
   sets ECS desired count back to `0`.
9. A separate archive Lambda mounts EFS and streams `/data` to S3 as a
   compressed tar archive when the Minecraft container exits cleanly.

The stack keeps the original low fixed-cost model: no ALB, NLB, NAT Gateway,
EC2 instance, custom sidecar, or always-on poller is added.

## Requirements

- AWS account and credentials available to CDK
- AWS CDK bootstrap in both:
  - `us-east-1` for Route 53 query logging and launcher Lambda
  - the Minecraft server region, default `us-east-1`
- A public Route 53 hosted zone for your root domain
- Node/npm only inside a container if you are following this repo's local setup

Example containerized dependency install:

```bash
docker run --rm -u "$(id -u):$(id -g)" \
  -e npm_config_cache=/tmp/npm-cache \
  -v "$PWD:/repo" -w /repo/cdk \
  node:22-bookworm npm ci --cache /tmp/npm-cache --prefer-offline
```

## Configuration

Copy `cdk/.env.sample` to `cdk/.env` and set at least `DOMAIN_NAME`.

| Setting | Default | Notes |
| --- | --- | --- |
| `DOMAIN_NAME` | required | Existing Route 53 public hosted zone, such as `example.com`. |
| `SUBDOMAIN_PART` | `minecraft` | Creates and watches `minecraft.example.com`. |
| `SERVER_REGION` | `us-east-1` | Region for ECS, EFS, and the Minecraft task. |
| `STARTUP_MINUTES` | `10` | Time to wait for RCON before shutting down a failed start. |
| `IDLE_TIMEOUT_MINUTES` | `60` | Zero-player idle time before graceful shutdown. |
| `USE_FARGATE_SPOT` | `false` | Set `true` to prefer Fargate Spot. |
| `TASK_CPU` | `1024` | Fargate CPU units. |
| `TASK_MEMORY` | `2048` | Task memory in MiB. |
| `MINECRAFT_VERSION` | `1.21.8` | Explicit Minecraft version for `itzg/minecraft-server`. |
| `PURPUR_BUILD` | `LATEST` | Purpur build or a specific build number. |
| `MINECRAFT_MEMORY` | `2G` | Heap size passed to the Minecraft container. |
| `ARCHIVE_RETENTION_DAYS` | `30` | Number of days to retain clean shutdown EFS archives in S3. |
| `MINECRAFT_IMAGE_ENV_VARS_JSON` | `{}` | Extra itzg environment variables. Core Purpur/autostop values are set by CDK. |
| `SNS_EMAIL_ADDRESS` | empty | Optional startup/shutdown email notifications. |
| `DEBUG` | `false` | Enables container log drivers with 3-day retention. |

The same Minecraft controls can also be passed with CDK context:

```bash
docker run --rm -u "$(id -u):$(id -g)" \
  -e npm_config_cache=/tmp/npm-cache \
  -v "$PWD:/repo" -w /repo/cdk \
  node:22-bookworm npm run deploy -- \
  -c minecraftVersion=1.21.8 \
  -c purpurBuild=LATEST \
  -c minecraftMemory=4G \
  -c idleTimeoutMinutes=60
```

RCON is not exposed or configured by this stack. The maintained image may use
internal control paths for lifecycle features, but the public security group
opens only TCP `25565`.

## Deploy

From the repository root:

```bash
cp cdk/.env.sample cdk/.env
# edit cdk/.env

docker run --rm -u "$(id -u):$(id -g)" \
  -e npm_config_cache=/tmp/npm-cache \
  -v "$PWD:/repo" -w /repo/cdk \
  node:22-bookworm npm ci --cache /tmp/npm-cache --prefer-offline

docker run --rm -u "$(id -u):$(id -g)" \
  -e npm_config_cache=/tmp/npm-cache \
  -v "$PWD:/repo" -w /repo/cdk \
  node:22-bookworm npm run build --cache /tmp/npm-cache --prefer-offline

docker run --rm -u "$(id -u):$(id -g)" \
  -e npm_config_cache=/tmp/npm-cache \
  -v "$PWD:/repo" -w /repo/cdk \
  node:22-bookworm npm run bootstrap -- aws://ACCOUNT_ID/us-east-1

docker run --rm -u "$(id -u):$(id -g)" \
  -e npm_config_cache=/tmp/npm-cache \
  -v "$PWD:/repo" -w /repo/cdk \
  node:22-bookworm npm run bootstrap -- aws://ACCOUNT_ID/$SERVER_REGION

docker run --rm -u "$(id -u):$(id -g)" \
  -e npm_config_cache=/tmp/npm-cache \
  -v "$PWD:/repo" -w /repo/cdk \
  node:22-bookworm npm run deploy
```

The domain stack creates a delegated hosted zone for the Minecraft hostname and
adds an NS record in the root hosted zone. The server stack creates the VPC if
one is not supplied, EFS with an access point mounted at `/data`, ECS Fargate,
the Purpur task definition, EventBridge task lifecycle orchestration, an S3
shutdown archive bucket, IAM policies, and optional SNS notification wiring.

## Shutdown Archives

After an ECS task reaches `STOPPED`, the archive Lambda checks the
`minecraft-server` container exit code. If it is `0`, Lambda mounts the EFS
access point and streams `/data` into:

```text
s3://<shutdown-archive-bucket>/shutdown-archives/<timestamp>-minecraft-server-<task-id>.tar.gz
```

Crash exits are skipped so a failed startup does not overwrite the last clean
rollback point. The archive bucket is retained if the stack is deleted, and
archives expire after `ARCHIVE_RETENTION_DAYS`.

This is intentionally simpler than AWS Backup. It is good for rollback before
trying a newer Minecraft/Purpur version, but Lambda still has a 15-minute limit.
Very large worlds may need AWS Backup or DataSync instead.

## Migration From The Old Container

- World data remains on EFS and is still mounted at `/data`.
- The Minecraft server image is now `itzg/minecraft-server`.
- Java/Purpur is the supported runtime path; Bedrock-specific behavior was
  removed from the CDK task definition.
- Existing custom image environment should move into
  `MINECRAFT_IMAGE_ENV_VARS_JSON`, except for EULA, type, version, memory, and
  autostop settings, which CDK owns.
- The old custom watchdog image is removed. Route 53 public IP updates and ECS
  scale-down now run in Lambda from ECS task state events.

Before deploying over an existing world, take an EFS backup or snapshot through
your normal AWS backup process.

## Cost Notes

Expected fixed costs are Route 53 hosted zones, CloudWatch log retention, EFS
storage, and S3 archive storage. Compute cost is usage-based while the Fargate
task or shutdown archive Lambda is running. This stack intentionally does not add
NAT Gateway, load balancers, EC2, a custom watchdog image, or an external
scheduler/poller. The S3 gateway VPC endpoint has no hourly charge.

## Restore Notes

To roll back, download or copy the desired archive from S3, restore its `data/`
contents into the EFS access point, set `MINECRAFT_VERSION` back to the known
compatible version, and redeploy/start the service. Do this while the ECS service
desired count is `0`.

## Troubleshooting

- Set `DEBUG=true` to enable Minecraft container logs.
- If the hostname wakes the server but Minecraft does not connect, wait for the
  lifecycle Lambda to update the A record and then refresh the Minecraft server
  list.
- If the server never shuts down, check Minecraft logs for autostop messages and
  the lifecycle Lambda logs for ECS desired count updates.
- If `cdk destroy` fails because the watchdog updated the A record, reset or
  delete the A record and retry.
