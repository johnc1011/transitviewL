import json
import math
import re
from contextlib import closing
from datetime import UTC, datetime
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, build_opener

LIMIT = 65536


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def decode(stream):
    body = stream.read(LIMIT + 1)
    if len(body) > LIMIT:
        raise ValueError("Response too large")
    return json.loads(body)


def outcome(rule, status, message, now, **kwargs):
    return dict(
        id=rule["id"], status=status, message=message, observed_at=now, **kwargs
    )


def assess(rule, row):
    if row["status"] in ("IDLE", "UNKNOWN"):
        return row
    if row.get("samples", 0) < rule.get("min_samples", 0):
        return outcome(rule, "IDLE", "Insufficient samples", row["observed_at"])
    if any(k.endswith(("_lte", "_gte")) for k in rule):
        value = row["value"]
        row["status"] = "OK"
        for level in ("warning", "critical"):
            if value >= rule.get(level + "_gte", math.inf) or value <= rule.get(
                level + "_lte", -math.inf
            ):
                row["status"] = level.upper()
    return row


def validate_response(response, rules, start, now):
    if (
        type(response.get("schema_version")) is not int
        or response["schema_version"] != 1
        or response.get("complete") is not True
    ):
        raise ValueError("Incomplete callback")
    if set(response) - {"schema_version", "complete", "cursor", "checks"}:
        raise ValueError("Unexpected field")
    if (
        not isinstance(response.get("cursor", ""), str)
        or len(response.get("cursor", "")) > 512
    ):
        raise ValueError("Bad cursor")
    rows = response["checks"]
    by_id = {r["id"]: r for r in rows}
    if len(rows) != len(by_id) or set(by_id) != {r["id"] for r in rules}:
        raise ValueError("Unexpected results")
    results = []
    for rule in rules:
        row = by_id[rule["id"]]
        if set(row) - {
            "id",
            "status",
            "message",
            "observed_at",
            "value",
            "unit",
            "samples",
            "event_id",
            "reason",
        }:
            raise ValueError("Invalid field")
        if row["status"] not in ("OK", "WARNING", "CRITICAL", "UNKNOWN", "IDLE"):
            raise ValueError("Bad status")
        if (
            type(row["observed_at"]) is not int
            or not start <= row["observed_at"] <= now + 60
        ):
            raise ValueError("Stale observation")
        if type(row.get("value", 0)) not in (int, float) or not math.isfinite(
            row.get("value", 0)
        ):
            raise ValueError("Invalid value")
        if type(row.get("samples", 0)) is not int or row.get("samples", 0) < 0:
            raise ValueError("Invalid samples")
        if not re.fullmatch(r"[^\x00-\x1f\x7f]{1,300}", row["message"]):
            raise ValueError("Bad evidence")
        if "unit" in row and not re.fullmatch(r"[^\x00-\x1f]{1,24}", row["unit"]):
            raise ValueError("Bad unit")
        for key in ("reason", "event_id"):
            if key in row and not re.fullmatch(r"[A-Za-z0-9_-]{1,48}", row[key]):
                raise ValueError("Bad identifier")
        results.append(assess(rule, row))
    return results, response.get("cursor")


def read(c, t, now, cursor, client):
    kind = c["type"]
    timeout = c["timeout_seconds"]
    start = now - c.get("window_minutes", c["interval_minutes"]) * 60
    if kind == "callback":
        event = {
            "schema_version": 1,
            "scheduled_at": now,
            "window_start": start,
            "window_end": now,
            "check_ids": [rule["id"] for rule in c["results"]],
            "cursor": cursor,
        }
        res = client("lambda", timeout).invoke(
            FunctionName=t["arn"],
            InvocationType="RequestResponse",
            Payload=json.dumps(event).encode(),
        )
        with closing(res["Payload"]) as stream:
            if res.get("FunctionError") or res["StatusCode"] != 200:
                raise ValueError("Callback failed")
            return validate_response(decode(stream), c["results"], start, now)
    if kind == "https":
        try:
            with build_opener(NoRedirect()).open(t["url"], timeout=timeout) as res:
                code = res.status
                ok = code == c.get("expected_status", 200)
                if ok and c.get("fields"):
                    data = decode(res)
                    ok = all(
                        k in data and data[k] == v and type(data[k]) == type(v)
                        for k, v in c["fields"].items()
                    )
        except HTTPError as e:
            e.close()
            code = e.code
            ok = code == c.get("expected_status", 200) and not c.get("fields")
        return [
            outcome(
                c,
                "OK" if ok else "CRITICAL",
                f"HTTP {code}, response " + ("matched" if ok else "did not match"),
                now,
            )
        ], None
    if kind == "sqs_depth":
        attr = "ApproximateNumberOfMessages"
        value = int(
            client("sqs", timeout).get_queue_attributes(
                QueueUrl=t["url"], AttributeNames=[attr]
            )["Attributes"][attr]
        )
    elif kind == "s3_object":
        try:
            obj = client("s3", timeout).head_object(Bucket=t["bucket"], Key=t["key"])
        except Exception as error:
            if getattr(error, "response", {}).get("Error", {}).get("Code") in (
                "404",
                "NoSuchKey",
                "NotFound",
            ):
                return [outcome(c, "CRITICAL", "Object missing", now)], None
            raise
        value = {
            "age_hours": (now - obj["LastModified"].timestamp()) / 3600,
            "size_bytes": obj["ContentLength"],
            "exists": 1,
        }[c["measure"]]
    elif kind in ("metric", "lambda_metric"):
        stat = c.get("statistic", "Sum")
        dims = (
            {"FunctionName": t["function"]}
            if kind == "lambda_metric"
            else t["dimensions"]
        )
        res = client("cloudwatch", timeout).get_metric_statistics(
            Namespace=t.get("namespace", "AWS/Lambda"),
            MetricName=t.get("metric", c.get("metric")),
            Dimensions=[{"Name": k, "Value": v} for k, v in dims.items()],
            StartTime=datetime.fromtimestamp(start, UTC),
            EndTime=datetime.fromtimestamp(now, UTC),
            Period=now - start,
            Statistics=[stat],
        )
        points = res["Datapoints"]
        if len(points) > 1:
            raise ValueError("Unexpected metric window")
        if not points and c.get("missing") != "zero":
            return [
                outcome(
                    c, c.get("missing", "unknown").upper(), "No metric samples", now
                )
            ], None
        value = points[0][stat] if points else 0
    else:
        raise ValueError("Unknown reader")
    return [
        assess(
            c,
            outcome(
                c,
                "OK",
                c.get("measure", c.get("metric", t.get("metric", kind))),
                now,
                value=value,
            ),
        )
    ], None
