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
  aws_lambda as lambda,
  aws_events as events,
  aws_events_targets as eventsTargets,
  aws_s3 as s3,
  RemovalPolicy,
  Arn,
  ArnFormat,
  Duration,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { constants } from './constants';
import { SSMParameterReader } from './ssm-parameter-reader';
import { StackConfig } from './types';

interface MinecraftStackProps extends StackProps {
  config: Readonly<StackConfig>;
}

const minutesToSeconds = (minutes: string): string =>
  String(Number.parseInt(minutes, 10) * 60);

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

    vpc.addGatewayEndpoint('S3Endpoint', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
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
          ENABLE_AUTOSTOP: 'TRUE',
          AUTOSTOP_TIMEOUT_EST: minutesToSeconds(config.shutdownMinutes),
          AUTOSTOP_TIMEOUT_INIT: minutesToSeconds(config.startupMinutes),
          AUTOSTOP_PERIOD: '10',
        },
        essential: true,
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

    let snsTopic: sns.Topic | undefined;
    /* Create SNS Topic if SNS_EMAIL is provided */
    if (config.snsEmailAddress) {
      snsTopic = new sns.Topic(this, 'ServerSnsTopic', {
        displayName: 'Minecraft Server Notifications',
      });

      const emailSubscription = new sns.Subscription(
        this,
        'EmailSubscription',
        {
          protocol: sns.SubscriptionProtocol.EMAIL,
          topic: snsTopic,
          endpoint: config.snsEmailAddress,
        }
      );
    }

    const taskArnPattern = Arn.format(
      {
        service: 'ecs',
        resource: 'task',
        resourceName: `${constants.CLUSTER_NAME}/*`,
        arnFormat: ArnFormat.SLASH_RESOURCE_NAME,
      },
      this
    );

    const lifecycleLambdaLogGroup = new logs.LogGroup(
      this,
      'LifecycleLambdaLogGroup',
      {
        retention: logs.RetentionDays.THREE_DAYS,
        removalPolicy: RemovalPolicy.DESTROY,
      }
    );

    const lifecycleLambda = new lambda.Function(this, 'LifecycleLambda', {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: 'lifecycle_function.handler',
      timeout: Duration.seconds(60),
      logGroup: lifecycleLambdaLogGroup,
      code: lambda.Code.fromAsset(path.resolve(__dirname, '../../lambda')),
      environment: {
        CLUSTER_ARN: cluster.clusterArn,
        CLUSTER_NAME: constants.CLUSTER_NAME,
        SERVICE_NAME: constants.SERVICE_NAME,
        HOSTED_ZONE_ID: hostedZoneId,
        SERVER_NAME: `${config.subdomainPart}.${config.domainName}`,
        SNS_TOPIC_ARN: snsTopic?.topicArn ?? '',
      },
    });

    lifecycleLambda.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'AllowDescribeTargetTasks',
        actions: ['ecs:DescribeTasks'],
        resources: [taskArnPattern],
      })
    );
    lifecycleLambda.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'AllowStopTargetService',
        actions: ['ecs:UpdateService'],
        resources: [minecraftServerService.serviceArn],
      })
    );
    lifecycleLambda.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'AllowDescribeTaskNetworkInterface',
        actions: ['ec2:DescribeNetworkInterfaces'],
        resources: ['*'],
      })
    );
    lifecycleLambda.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'AllowEditTargetRecordSet',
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
      })
    );
    snsTopic?.grantPublish(lifecycleLambda);

    const shutdownArchiveBucket = new s3.Bucket(this, 'ShutdownArchiveBucket', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          expiration: Duration.days(config.archiveRetentionDays),
        },
      ],
    });

    const archiveLambdaSecurityGroup = new ec2.SecurityGroup(
      this,
      'ArchiveLambdaSecurityGroup',
      {
        vpc,
        description: 'Security group for EFS shutdown archive Lambda',
      }
    );

    const archiveLambdaLogGroup = new logs.LogGroup(
      this,
      'ArchiveLambdaLogGroup',
      {
        retention: logs.RetentionDays.THREE_DAYS,
        removalPolicy: RemovalPolicy.DESTROY,
      }
    );

    const archiveLambda = new lambda.Function(this, 'ArchiveLambda', {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: 'archive_function.handler',
      timeout: Duration.minutes(15),
      memorySize: 1024,
      vpc,
      securityGroups: [archiveLambdaSecurityGroup],
      filesystem: lambda.FileSystem.fromEfsAccessPoint(
        accessPoint,
        '/mnt/minecraft'
      ),
      logGroup: archiveLambdaLogGroup,
      code: lambda.Code.fromAsset(path.resolve(__dirname, '../../lambda')),
      environment: {
        ARCHIVE_BUCKET: shutdownArchiveBucket.bucketName,
        ARCHIVE_PREFIX: 'shutdown-archives',
        CLUSTER_ARN: cluster.clusterArn,
        SERVER_CONTAINER_NAME: constants.MC_SERVER_CONTAINER_NAME,
        SERVICE_NAME: constants.SERVICE_NAME,
      },
    });

    fileSystem.connections.allowDefaultPortFrom(archiveLambda);
    archiveLambda.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'AllowReadMinecraftEfsAccessPoint',
        actions: [
          'elasticfilesystem:ClientMount',
          'elasticfilesystem:DescribeFileSystems',
        ],
        resources: [fileSystem.fileSystemArn],
        conditions: {
          StringEquals: {
            'elasticfilesystem:AccessPointArn': accessPoint.accessPointArn,
          },
        },
      })
    );
    shutdownArchiveBucket.grantPut(archiveLambda);

    const lifecycleEventPattern = {
      source: ['aws.ecs'],
      detailType: ['ECS Task State Change'],
      detail: {
        clusterArn: [cluster.clusterArn],
        group: [`service:${constants.SERVICE_NAME}`],
      },
    };

    new events.Rule(this, 'EcsTaskLifecycleRule', {
      eventPattern: {
        ...lifecycleEventPattern,
        detail: {
          ...lifecycleEventPattern.detail,
          lastStatus: ['RUNNING', 'STOPPED'],
        },
      },
      targets: [new eventsTargets.LambdaFunction(lifecycleLambda)],
    });

    new events.Rule(this, 'EcsStoppedArchiveRule', {
      eventPattern: {
        ...lifecycleEventPattern,
        detail: {
          ...lifecycleEventPattern.detail,
          lastStatus: ['STOPPED'],
        },
      },
      targets: [new eventsTargets.LambdaFunction(archiveLambda)],
    });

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

  }
}
