import datetime as dt
import os
import queue
import tarfile
import threading

import boto3
from boto3.s3.transfer import TransferConfig

s3 = boto3.client("s3")

ARCHIVE_BUCKET = os.environ["ARCHIVE_BUCKET"]
ARCHIVE_PREFIX = os.environ.get("ARCHIVE_PREFIX", "shutdown-archives").strip("/")
CLUSTER_ARN = os.environ["CLUSTER_ARN"]
SERVER_CONTAINER_NAME = os.environ["SERVER_CONTAINER_NAME"]
SERVICE_NAME = os.environ["SERVICE_NAME"]
MINECRAFT_DATA_DIR = "/mnt/minecraft"


def server_container_exit_code(detail):
    for container in detail.get("containers", []):
        if container.get("name") == SERVER_CONTAINER_NAME:
            return container.get("exitCode")
    return None


def archive_key(task_arn):
    timestamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    task_id = task_arn.rsplit("/", 1)[-1] if task_arn else "unknown-task"
    return f"{ARCHIVE_PREFIX}/{timestamp}-{SERVICE_NAME}-{task_id}.tar.gz"


def write_tar_stream(write_file):
    with write_file:
        with tarfile.open(fileobj=write_file, mode="w|gz") as archive:
            archive.add(MINECRAFT_DATA_DIR, arcname="data", recursive=True)


def upload_archive(key):
    read_fd, write_fd = os.pipe()
    writer_errors = queue.Queue(maxsize=1)

    def write_archive():
        try:
            write_tar_stream(os.fdopen(write_fd, "wb"))
        except Exception as exc:
            writer_errors.put(exc)

    with os.fdopen(read_fd, "rb") as read_file:
        writer = threading.Thread(target=write_archive)
        writer.start()
        try:
            s3.upload_fileobj(
                read_file,
                ARCHIVE_BUCKET,
                key,
                Config=TransferConfig(use_threads=False),
            )
        finally:
            writer.join()

    if not writer_errors.empty():
        raise writer_errors.get()


def handler(event, context):
    detail = event.get("detail", {})
    if detail.get("clusterArn") != CLUSTER_ARN:
        print("Ignoring event for a different cluster")
        return

    if detail.get("lastStatus") != "STOPPED":
        print(f"Ignoring lastStatus={detail.get('lastStatus')}")
        return

    group = detail.get("group", "")
    if group != f"service:{SERVICE_NAME}":
        print(f"Ignoring task group {group}")
        return

    exit_code = server_container_exit_code(detail)
    if exit_code != 0:
        print(f"Skipping archive because {SERVER_CONTAINER_NAME} exitCode={exit_code}")
        return

    key = archive_key(detail.get("taskArn", ""))
    print(f"Archiving {MINECRAFT_DATA_DIR} to s3://{ARCHIVE_BUCKET}/{key}")
    upload_archive(key)
    print(f"Archive complete: s3://{ARCHIVE_BUCKET}/{key}")
