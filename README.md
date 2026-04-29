# minecraft-ondemand

On-demand Minecraft Java hosting on AWS. A Route 53 DNS query wakes an ECS
Fargate task, the task runs `itzg/minecraft-server` with Purpur, and a watchdog
sidecar shuts the service back down after the server is idle.

## Architecture

1. A player looks up the Minecraft hostname, for example `minecraft.example.com`.
2. Route 53 query logging writes the DNS query to CloudWatch Logs in `us-east-1`.
3. A CloudWatch Logs subscription invokes a Lambda function.
4. Lambda sets the ECS service desired count to `1`.
5. ECS Fargate starts a task with two containers:
   - `itzg/minecraft-server`, configured with `TYPE=PURPUR`
   - watchdog sidecar, which updates the Route 53 A record and polls RCON
6. The watchdog updates the hostname A record to the task public IP.
7. When RCON reports zero players for the idle timeout, the watchdog announces
   shutdown, runs `save-all flush`, sends `stop`, and sets desired count to `0`.

The stack keeps the original low fixed-cost model: no ALB, NLB, NAT Gateway,
EC2 instance, or always-on poller is added.

## Requirements

- AWS account and credentials available to CDK
- AWS CDK bootstrap in both:
  - `us-east-1` for Route 53 query logging and launcher Lambda
  - the Minecraft server region, default `us-east-1`
- A public Route 53 hosted zone for your root domain
- Docker available for CDK to build the watchdog image asset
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
| `RCON_PARAMETER_NAME` | `/minecraft/rcon-password` | SSM SecureString parameter for RCON. |
| `RCON_SECRET_ARN` | empty | Optional existing Secrets Manager secret ARN for RCON instead of SSM. |
| `MINECRAFT_IMAGE_ENV_VARS_JSON` | `{}` | Extra itzg environment variables. Core Purpur/RCON values are set by CDK. |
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

Create the RCON password before deploy. The default uses SSM Parameter Store,
which avoids adding a Secrets Manager monthly charge:

```bash
aws ssm put-parameter \
  --name /minecraft/rcon-password \
  --type SecureString \
  --value 'replace-with-a-long-random-password'
```

Set `RCON_SECRET_ARN` if you prefer an existing Secrets Manager secret. RCON is
only available inside the ECS task on port `25575`; the public security group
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
the Purpur task definition, IAM policies, and optional SNS notification wiring.

## Migration From The Old Container

- World data remains on EFS and is still mounted at `/data`.
- The Minecraft server image is now `itzg/minecraft-server`.
- Java/Purpur is the supported runtime path; Bedrock-specific behavior was
  removed from the CDK task definition and watchdog.
- Existing custom image environment should move into
  `MINECRAFT_IMAGE_ENV_VARS_JSON`, except for EULA, type, version, memory, and
  RCON settings, which CDK owns.
- The old socket-count idle check is replaced by RCON `list`, so the RCON
  password must be available from SSM Parameter Store or Secrets Manager.

Before deploying over an existing world, take an EFS backup or snapshot through
your normal AWS backup process.

## Cost Notes

Expected fixed costs are Route 53 hosted zones, CloudWatch log retention, and
EFS storage. Compute cost is usage-based while the Fargate task is running. This
stack intentionally does not add NAT Gateway, load balancers, EC2, or an
external scheduler/poller.

## Backups

The stack keeps EFS with `RemovalPolicy.SNAPSHOT`, but it does not add a full
AWS Backup plan yet. TODO: add optional AWS Backup for EFS with configurable
retention and schedule.

## Troubleshooting

- Set `DEBUG=true` to enable Minecraft and watchdog container logs.
- If the hostname wakes the server but Minecraft does not connect, wait for the
  watchdog to update the A record and then refresh the Minecraft server list.
- If the server never shuts down, check watchdog logs for RCON authentication or
  parsing errors.
- If `cdk destroy` fails because the watchdog updated the A record, reset or
  delete the A record and retry.
