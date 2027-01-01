import hashlib
import json
import logging
import os
import time
from datetime import datetime
from functools import lru_cache

import boto3
from botocore.config import Config

from .runtime import Store, run

logging.getLogger("monitor").setLevel(logging.INFO)


@lru_cache(maxsize=32)
def client(service, timeout):
    return boto3.client(
        service,
        config=Config(
            connect_timeout=2, read_timeout=timeout, retries={"total_max_attempts": 1}
        ),
    )


def handler(event, context):
    env = os.environ
    scheduled = datetime.fromisoformat(event["scheduled_at"])
    if scheduled.tzinfo is None or not -60 <= time.time() - scheduled.timestamp() < 300:
        raise ValueError("Invalid scheduler time")
    slot = int(scheduled.timestamp()) // 300 * 300
    obj = client("s3", 5).get_object(Bucket=env["BUCKET"], Key=env["REGISTRY"])
    with obj["Body"] as stream:
        payload = stream.read(262145)
    if len(payload) > 262144:
        raise ValueError("Registry too large")

    if (
        hashlib.sha256(payload).hexdigest()
        != env["REGISTRY"].split("/")[-1].split(".")[0]
    ):
        raise ValueError("Unexpected registry content")
    return run(
        json.loads(payload),
        slot,
        env["SCOPE"],
        env["MODE"],
        env["REGISTRY"],
        env["TOPIC"],
        Store(client("dynamodb", 4), env["TABLE"]),
        client,
        time.monotonic() + context.get_remaining_time_in_millis() / 1000 - 10,
    )
