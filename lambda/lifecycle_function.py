import os

import boto3

ecs = boto3.client("ecs")
ec2 = boto3.client("ec2")
route53 = boto3.client("route53")
sns = boto3.client("sns")

CLUSTER_ARN = os.environ["CLUSTER_ARN"]
CLUSTER_NAME = os.environ["CLUSTER_NAME"]
SERVICE_NAME = os.environ["SERVICE_NAME"]
HOSTED_ZONE_ID = os.environ["HOSTED_ZONE_ID"]
SERVER_NAME = os.environ["SERVER_NAME"]
SNS_TOPIC_ARN = os.environ.get("SNS_TOPIC_ARN", "")


def publish(message):
    if SNS_TOPIC_ARN:
        sns.publish(TopicArn=SNS_TOPIC_ARN, Message=message)


def update_dns(task_arn):
    task = ecs.describe_tasks(cluster=CLUSTER_ARN, tasks=[task_arn])["tasks"][0]
    eni = next(
        detail["value"]
        for attachment in task.get("attachments", [])
        for detail in attachment.get("details", [])
        if detail["name"] == "networkInterfaceId"
    )
    network_interface = ec2.describe_network_interfaces(NetworkInterfaceIds=[eni])
    public_ip = (
        network_interface["NetworkInterfaces"][0]
        .get("Association", {})
        .get("PublicIp")
    )
    if not public_ip:
        print(f"No public IP found for {eni}; leaving DNS unchanged")
        return

    route53.change_resource_record_sets(
        HostedZoneId=HOSTED_ZONE_ID,
        ChangeBatch={
            "Comment": "Fargate Public IP change for Minecraft Server",
            "Changes": [
                {
                    "Action": "UPSERT",
                    "ResourceRecordSet": {
                        "Name": SERVER_NAME,
                        "Type": "A",
                        "TTL": 30,
                        "ResourceRecords": [{"Value": public_ip}],
                    },
                }
            ],
        },
    )
    publish(f"{SERVICE_NAME} is online at {SERVER_NAME}")
    print(f"Updated {SERVER_NAME} to {public_ip}")


def stop_service():
    ecs.update_service(cluster=CLUSTER_NAME, service=SERVICE_NAME, desiredCount=0)
    publish(f"Shut down {SERVICE_NAME} at {SERVER_NAME}")
    print("Updated desiredCount to 0")


def handler(event, context):
    detail = event.get("detail", {})
    if detail.get("clusterArn") != CLUSTER_ARN:
        print("Ignoring event for a different cluster")
        return

    task_arn = detail.get("taskArn", "")
    last_status = detail.get("lastStatus")
    desired_status = detail.get("desiredStatus")
    group = detail.get("group", "")

    if group != f"service:{SERVICE_NAME}":
        print(f"Ignoring task group {group}")
        return

    if last_status == "RUNNING":
        update_dns(task_arn)
    elif last_status == "STOPPED" and desired_status == "STOPPED":
        stop_service()
    else:
        print(f"No action for lastStatus={last_status}, desiredStatus={desired_status}")
