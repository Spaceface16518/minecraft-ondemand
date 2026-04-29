import * as path from 'path';
import {
  Stack,
  StackProps,
  aws_ec2 as ec2,
  aws_efs as efs,
  aws_iam as iam,
  aws_ecs as ecs,
  aws_logs as logs,
  aws_sns as sns,
  aws_secretsmanager as secretsmanager,
  aws_ssm as ssm,
  RemovalPolicy,
  Arn,
  ArnFormat,
  Duration,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { constants } from './constants';
import { SSMParameterReader } from './ssm-parameter-reader';
import { StackConfig } from './types';
import { isDockerInstalled } from './util';

interface MinecraftStackProps extends StackProps {
  config: Readonly<StackConfig>;
}

export class MinecraftStack extends Stack {
  constructor(scope: Construct, id: string, props: MinecraftStackProps) {
    super(scope, id, props);

    const { config } = props;

    const vpc = config.vpcId
      ? ec2.Vpc.fromLookup(this, 'Vpc', { vpcId: config.vpcId })
      : new ec2.Vpc(this, 'Vpc', {
          maxAzs: 3,
          natGateways: 0,
        });

    const fileSystem = new efs.FileSystem(this, 'FileSystem', {
      vpc,
      removalPolicy: RemovalPolicy.SNAPSHOT,
    });

    const accessPoint = new efs.AccessPoint(this, 'AccessPoint', {
      fileSystem,
      path: '/minecraft',
      posixUser: {
        uid: '1000',
        gid: '1000',
      },
      createAcl: {
        ownerGid: '1000',
        ownerUid: '1000',
        permissions: '0755',
      },
    });

    const efsReadWriteDataPolicy = new iam.Policy(this, 'DataRWPolicy', {
      statements: [
        new iam.PolicyStatement({
          sid: 'AllowReadWriteOnEFS',
          effect: iam.Effect.ALLOW,
          actions: [
            'elasticfilesystem:ClientMount',
            'elasticfilesystem:ClientWrite',
            'elasticfilesystem:DescribeFileSystems',
          ],
          resources: [fileSystem.fileSystemArn],
          conditions: {
            StringEquals: {
              'elasticfilesystem:AccessPointArn': accessPoint.accessPointArn,
            },
          },
        }),
      ],
    });

    const ecsTaskRole = new iam.Role(this, 'TaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: 'Minecraft ECS task role',
    });

    efsReadWriteDataPolicy.attachToRole(ecsTaskRole);

    const cluster = new ecs.Cluster(this, 'Cluster', {
      clusterName: constants.CLUSTER_NAME,
      vpc,
      containerInsightsV2: ecs.ContainerInsights.ENABLED,
      enableFargateCapacityProviders: true,
    });

    const taskDefinition = new ecs.FargateTaskDefinition(
      this,
      'TaskDefinition',
      {
        taskRole: ecsTaskRole,
        memoryLimitMiB: config.taskMemory,
        cpu: config.taskCpu,
        volumes: [
          {
            name: constants.ECS_VOLUME_NAME,
            efsVolumeConfiguration: {
              fileSystemId: fileSystem.fileSystemId,
              transitEncryption: 'ENABLED',
              authorizationConfig: {
                accessPointId: accessPoint.accessPointId,
                iam: 'ENABLED',
              },
            },
          },
        ],
      }
    );

    const rconSecret = config.rconSecretArn
      ? ecs.Secret.fromSecretsManager(
          secretsmanager.Secret.fromSecretCompleteArn(
            this,
            'RconPassword',
            config.rconSecretArn
          )
        )
      : ecs.Secret.fromSsmParameter(
          ssm.StringParameter.fromSecureStringParameterAttributes(
            this,
            'RconPasswordParameter',
            {
              parameterName: config.rconParameterName,
            }
          )
        );

    const minecraftServerContainer = new ecs.ContainerDefinition(
      this,
      'ServerContainer',
      {
        containerName: constants.MC_SERVER_CONTAINER_NAME,
        image: ecs.ContainerImage.fromRegistry(
          constants.JAVA_EDITION_DOCKER_IMAGE
        ),
        portMappings: [
          {
            containerPort: 25565,
            hostPort: 25565,
            protocol: ecs.Protocol.TCP,
          },
        ],
        environment: {
          ...config.minecraftImageEnv,
          EULA: 'TRUE',
          TYPE: 'PURPUR',
          VERSION: config.minecraftVersion,
          PURPUR_BUILD: config.purpurBuild,
          MEMORY: config.minecraftMemory,
          ENABLE_RCON: 'true',
          RCON_PORT: '25575',
        },
        secrets: {
          RCON_PASSWORD: rconSecret,
        },
        essential: false,
        stopTimeout: Duration.seconds(120),
        taskDefinition,
        logging: config.debug
          ? new ecs.AwsLogDriver({
              logRetention: logs.RetentionDays.THREE_DAYS,
              streamPrefix: constants.MC_SERVER_CONTAINER_NAME,
            })
          : undefined,
      }
    );

    minecraftServerContainer.addMountPoints({
      containerPath: '/data',
      sourceVolume: constants.ECS_VOLUME_NAME,
      readOnly: false,
    });

    const serviceSecurityGroup = new ec2.SecurityGroup(
      this,
      'ServiceSecurityGroup',
      {
        vpc,
        description: 'Security group for Minecraft on-demand',
      }
    );

    serviceSecurityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(25565),
      'Minecraft Java server'
    );

    const minecraftServerService = new ecs.FargateService(
      this,
      'FargateService',
      {
        cluster,
        capacityProviderStrategies: [
          {
            capacityProvider: config.useFargateSpot
              ? 'FARGATE_SPOT'
              : 'FARGATE',
            weight: 1,
            base: 1,
          },
        ],
        taskDefinition: taskDefinition,
        platformVersion: ecs.FargatePlatformVersion.VERSION1_4,
        serviceName: constants.SERVICE_NAME,
        desiredCount: 0,
        assignPublicIp: true,
        securityGroups: [serviceSecurityGroup],
      }
    );

    /* Allow access to EFS from Fargate service security group */
    fileSystem.connections.allowDefaultPortFrom(
      minecraftServerService.connections
    );

    const hostedZoneId = new SSMParameterReader(
      this,
      'Route53HostedZoneIdReader',
      {
        parameterName: constants.HOSTED_ZONE_SSM_PARAMETER,
        region: constants.DOMAIN_STACK_REGION,
      }
    ).getParameterValue();

    let snsTopicArn = '';
    /* Create SNS Topic if SNS_EMAIL is provided */
    if (config.snsEmailAddress) {
      const snsTopic = new sns.Topic(this, 'ServerSnsTopic', {
        displayName: 'Minecraft Server Notifications',
      });

      snsTopic.grantPublish(ecsTaskRole);

      const emailSubscription = new sns.Subscription(
        this,
        'EmailSubscription',
        {
          protocol: sns.SubscriptionProtocol.EMAIL,
          topic: snsTopic,
          endpoint: config.snsEmailAddress,
        }
      );
      snsTopicArn = snsTopic.topicArn;
    }

    const watchdogContainer = new ecs.ContainerDefinition(
      this,
      'WatchDogContainer',
      {
        containerName: constants.WATCHDOG_SERVER_CONTAINER_NAME,
        image: isDockerInstalled()
          ? ecs.ContainerImage.fromAsset(
              path.resolve(__dirname, '../../minecraft-ecsfargate-watchdog/')
            )
          : ecs.ContainerImage.fromRegistry(
              'doctorray/minecraft-ecsfargate-watchdog'
            ),
        essential: true,
        taskDefinition: taskDefinition,
        environment: {
          CLUSTER: constants.CLUSTER_NAME,
          SERVICE: constants.SERVICE_NAME,
          DNSZONE: hostedZoneId,
          SERVERNAME: `${config.subdomainPart}.${config.domainName}`,
          SNSTOPIC: snsTopicArn,
          TWILIOFROM: config.twilio.phoneFrom,
          TWILIOTO: config.twilio.phoneTo,
          TWILIOAID: config.twilio.accountId,
          TWILIOAUTH: config.twilio.authCode,
          STARTUPMIN: config.startupMinutes,
          SHUTDOWNMIN: config.shutdownMinutes,
          IDLE_TIMEOUT_MINUTES: config.shutdownMinutes,
          RCON_HOST: '127.0.0.1',
          RCON_PORT: '25575',
        },
        secrets: {
          RCON_PASSWORD: rconSecret,
        },
        logging: config.debug
          ? new ecs.AwsLogDriver({
              logRetention: logs.RetentionDays.THREE_DAYS,
              streamPrefix: constants.WATCHDOG_SERVER_CONTAINER_NAME,
            })
          : undefined,
      }
    );

    const taskArnPattern = Arn.format(
      {
        service: 'ecs',
        resource: 'task',
        resourceName: `${constants.CLUSTER_NAME}/*`,
        arnFormat: ArnFormat.SLASH_RESOURCE_NAME,
      },
      this
    );

    const watchdogServiceControlPolicy = new iam.Policy(
      this,
      'WatchdogServiceControlPolicy',
      {
        statements: [
          new iam.PolicyStatement({
            sid: 'AllowUpdateTargetServiceDesiredCount',
            effect: iam.Effect.ALLOW,
            actions: ['ecs:UpdateService'],
            resources: [minecraftServerService.serviceArn],
          }),
          new iam.PolicyStatement({
            sid: 'AllowDescribeOwnTask',
            effect: iam.Effect.ALLOW,
            actions: ['ecs:DescribeTasks'],
            resources: [taskArnPattern],
          }),
          new iam.PolicyStatement({
            sid: 'AllowDescribeOwnTaskNetworkInterface',
            effect: iam.Effect.ALLOW,
            actions: ['ec2:DescribeNetworkInterfaces'],
            resources: ['*'],
          }),
        ],
      }
    );

    watchdogServiceControlPolicy.attachToRole(ecsTaskRole);

    const launcherServiceControlPolicy = new iam.Policy(
      this,
      'LauncherServiceControlPolicy',
      {
        statements: [
          new iam.PolicyStatement({
            sid: 'AllowStartTargetService',
            effect: iam.Effect.ALLOW,
            actions: ['ecs:DescribeServices', 'ecs:UpdateService'],
            resources: [minecraftServerService.serviceArn],
          }),
        ],
      }
    );

    /**
     * Add service control policy to the launcher lambda from the other stack
     */
    const launcherLambdaRoleArn = new SSMParameterReader(
      this,
      'launcherLambdaRoleArn',
      {
        parameterName: constants.LAUNCHER_LAMBDA_ARN_SSM_PARAMETER,
        region: constants.DOMAIN_STACK_REGION,
      }
    ).getParameterValue();
    const launcherLambdaRole = iam.Role.fromRoleArn(
      this,
      'LauncherLambdaRole',
      launcherLambdaRoleArn
    );
    launcherServiceControlPolicy.attachToRole(launcherLambdaRole);

    /**
     * This policy gives permission to our ECS task to update the A record
     * associated with our minecraft server. Retrieve the hosted zone identifier
     * from Route 53 and place it in the Resource line within this policy.
     */
    const iamRoute53Policy = new iam.Policy(this, 'IamRoute53Policy', {
      statements: [
        new iam.PolicyStatement({
          sid: 'AllowEditRecordSets',
          effect: iam.Effect.ALLOW,
          actions: ['route53:ChangeResourceRecordSets'],
          resources: [`arn:aws:route53:::hostedzone/${hostedZoneId}`],
          conditions: {
            'ForAllValues:StringEquals': {
              'route53:ChangeResourceRecordSetsNormalizedRecordNames': [
                `${config.subdomainPart}.${config.domainName}`.toLowerCase(),
              ],
              'route53:ChangeResourceRecordSetsRecordTypes': ['A'],
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'AllowReadHostedZoneRecords',
          effect: iam.Effect.ALLOW,
          actions: ['route53:GetHostedZone', 'route53:ListResourceRecordSets'],
          resources: [`arn:aws:route53:::hostedzone/${hostedZoneId}`],
        }),
      ],
    });
    iamRoute53Policy.attachToRole(ecsTaskRole);
  }
}
