import hashlib
import json
import logging
import signal
import threading
import time
from contextlib import contextmanager

from .model import digest, update
from .readers import outcome, read

log = logging.getLogger(__name__)


@contextmanager
def reader_timeout(seconds):
    """On Lambda also bound total read time, including a slow streaming body."""
    if (
        not hasattr(signal, "setitimer")
        or threading.current_thread() != threading.main_thread()
    ):
        yield
        return

    def expired(signum, frame):
        raise TimeoutError("Reader deadline")

    previous = signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


class Store:
    """One conditional item per app holds state and a bounded, atomic outbox."""

    def __init__(self, db, table):
        self.db = db
        self.table = table

    def get(self, key):
        item = self.db.get_item(
            TableName=self.table, Key={"pk": {"S": key}}, ConsistentRead=True
        ).get("Item")
        return (
            json.loads(item["data"]["S"])
            if item
            else {"version": 0, "slot": -1, "checks": {}, "cursors": {}, "pending": []}
        )

    def save(self, key, state):
        old = state["version"]
        state["version"] += 1
        data = json.dumps(state, ensure_ascii=False, allow_nan=False)
        if len(data.encode()) > 380000:
            raise ValueError("State capacity exceeded")
        self.db.put_item(
            TableName=self.table,
            Item={"pk": {"S": key}, "data": {"S": data}, "rev": {"N": str(old + 1)}},
            ConditionExpression="attribute_not_exists(pk) OR rev = :expected",
            ExpressionAttributeValues={":expected": {"N": str(old)}},
        )


def deliver(store, key, state, client):
    while state["pending"]:
        item = state["pending"][0]
        if item.get("lease", 0) > int(time.time()):
            raise RuntimeError("Pending delivery leased")
        item["lease"] = int(time.time()) + 30
        store.save(key, state)
        result = client("sns", 5).publish(
            TopicArn=item["topic"],
            Subject=item["subject"],
            Message=item["message"] + "\n\nReference " + item["id"],
        )
        state["last_delivery"] = {"id": item["id"], "sns": result["MessageId"]}
        state["pending"].pop(0)
        store.save(key, state)


def run_profile(
    p, registry, slot, scope, mode, version, topic, store, client, deadline
):
    key = "/".join((scope, mode, p["app_id"], p["environment"]))
    state = store.get(key)
    if mode == "live" and state["pending"]:
        try:
            deliver(store, key, state, client)
        except Exception:  # noqa: BLE001 - retry the durable outbox
            # Continue collecting even during an SNS outage. Discard local mutations.
            state = store.get(key)
    if slot <= state["slot"]:
        if state["pending"]:
            raise RuntimeError("Unsent digest")
        return None
    configured = {
        rule["id"] for check in p["checks"] for rule in check.get("results", [check])
    }
    # Purge retired rule data when the operator removes a check.
    state["checks"] = {k: v for k, v in state["checks"].items() if k in configured}
    state["cursors"] = {c["id"]: state["cursors"].get(c["id"]) for c in p["checks"]}
    changes = []
    for check in p["checks"]:
        if slot % (check["interval_minutes"] * 60):
            continue
        if time.monotonic() + check["timeout_seconds"] > deadline:
            raise TimeoutError("Run budget exceeded")
        rules = check.get("results", [check])
        source = check["id"]
        try:
            with reader_timeout(check["timeout_seconds"]):
                rows, cursor = read(
                    check,
                    registry["targets"][check["target"]],
                    slot,
                    state["cursors"].get(source),
                    client,
                )
            state["cursors"][source] = cursor
        except Exception as exc:  # noqa: BLE001 - isolate targets and applications
            log.warning("Unreadable check %s %s %s", key, source, type(exc).__name__)
            rows = [outcome(r, "UNKNOWN", "Reader failed", slot) for r in rules]
        for rule, row in zip(rules, rows, strict=True):
            rec = state["checks"].setdefault(rule["id"], {})
            changes.extend(update(rec, rule, row, slot))
    msg = digest(p, state["checks"], changes, slot)
    state.update(slot=slot, registry=version)
    if msg:
        ref = hashlib.sha256(f"{key}/{slot}".encode()).hexdigest()[:24]
        dest = registry["destinations"][p["destination"]]
        if mode == "live":
            if len(state["pending"]) >= 8:
                raise RuntimeError("Delivery backlog full")
            state["pending"].append(
                dict(msg, id=ref, topic=topic if dest == "stack" else dest)
            )
        else:
            log.info("Shadow changes %s %s", key, changes)
    store.save(key, state)
    if mode == "live":
        deliver(store, key, state, client)
    return msg


def run(registry, slot, scope, mode, version, topic, store, client, deadline):
    if mode not in ("shadow", "live") or slot % 300 or not registry["profiles"]:
        raise ValueError("Invalid run")
    failed = []
    for p in registry["profiles"]:
        try:
            run_profile(
                p, registry, slot, scope, mode, version, topic, store, client, deadline
            )
        except Exception as exc:  # noqa: BLE001 - isolate targets and applications
            failed.append(p["app_id"])
            log.error(
                "Monitor failure %s %s %s",
                p["app_id"],
                p["environment"],
                type(exc).__name__,
            )
    if failed:
        raise RuntimeError("Incomplete profiles: " + ",".join(failed))
    client("cloudwatch", 4).put_metric_data(
        Namespace="StandaloneHealth",
        MetricData=[
            {
                "MetricName": "CompletedRun",
                "Value": 1,
                "Dimensions": [
                    {"Name": "Stack", "Value": scope},
                    {"Name": "Mode", "Value": mode},
                ],
            }
        ],
    )
    return {"completed": len(registry["profiles"])}
