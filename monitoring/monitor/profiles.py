"""Offline configuration compiler. Lambda receives only compiled JSON."""

import ipaddress
import json
import math
import re
from pathlib import Path
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

import jsonschema
import yaml


class UniqueLoader(yaml.SafeLoader):
    def construct_mapping(self, node, deep=False):
        out = super().construct_mapping(node, deep)
        if len(out) != len(node.value):
            raise ValueError("Duplicate YAML key")
        return out


def require(value, message):
    if not value:
        raise ValueError(message)


def parse(path):
    return yaml.load(path.read_text(encoding="utf-8"), Loader=UniqueLoader)


def validate_target(t):
    kind = t["type"]
    fields = {
        "callback": {"arn"},
        "metric": {"namespace", "metric", "dimensions"},
        "lambda_metric": {"function"},
        "sqs_depth": {"url"},
        "https": {"url"},
        "s3_object": {"bucket", "key"},
    }
    require(
        kind in fields and set(t) == fields[kind] | {"type"}, "Invalid target fields"
    )
    for k, v in t.items():
        if k != "dimensions":
            require(
                isinstance(v, str) and v and not re.search(r"[\s*?]", v),
                "Unsafe target value",
            )
    if kind == "callback":
        require(
            re.fullmatch(
                r"arn:aws:lambda:[a-z0-9-]+:\d{12}:function:[\w-]+:(?!\d+$)[\w-]+",
                t["arn"],
            ),
            "Use an approved callback alias ARN",
        )
    if kind == "sqs_depth":
        require(
            re.fullmatch(
                r"https://sqs\.[a-z0-9-]+\.amazonaws\.com/\d{12}/[\w.-]+", t["url"]
            ),
            "Invalid regional queue URL",
        )
    if kind == "https":
        url = urlsplit(t["url"])
        require(
            url.scheme == "https"
            and url.hostname
            and "." in url.hostname
            and not url.username
            and not url.password
            and not url.fragment
            and url.port in (None, 443)
            and "\\" not in t["url"],
            "Invalid HTTPS target",
        )
        try:
            ip = ipaddress.ip_address(url.hostname)
        except ValueError:
            pass
        else:
            require(ip.is_global, "Private address")
    if kind == "metric":
        require(
            isinstance(t["dimensions"], dict)
            and all(isinstance(v, str) for v in t["dimensions"].values()),
            "Invalid dimensions",
        )
    if kind == "s3_object":
        require(
            re.fullmatch(r"[a-z0-9][a-z0-9.-]{2,62}", t["bucket"]), "Invalid bucket"
        )
    if kind == "lambda_metric":
        require(re.fullmatch(r"[A-Za-z0-9_-]{1,64}", t["function"]), "Invalid function")


def load(path):
    path = Path(path)
    r = parse(path)
    require(
        set(r) == {"schema_version", "targets", "destinations", "profiles"}
        and r["schema_version"] == 1
        and r["profiles"],
        "Bad registry",
    )
    for target in r["targets"].values():
        validate_target(target)
    for dest in r["destinations"].values():
        require(
            dest == "stack"
            or re.fullmatch(r"arn:aws:sns:[a-z0-9-]+:\d{12}:[\w-]+", dest),
            "Invalid topic",
        )
    schema = json.loads(
        (Path(__file__).resolve().parents[1] / "schemas/profile.json").read_text()
    )
    keys = set()
    profiles = []
    budget = 0
    for binding in r["profiles"]:
        p = parse(path.parent / binding["file"])
        jsonschema.validate(p, schema)
        ZoneInfo(p.get("timezone", "UTC"))
        key = (p["app_id"], p["environment"])
        require(
            key == (binding["app_id"], binding["environment"]), "Unapproved identity"
        )
        require(
            isinstance(binding["targets"], list)
            and set(binding["targets"]) <= r["targets"].keys(),
            "Unknown target binding",
        )
        require(key not in keys, "Duplicate app and environment")
        keys.add(key)
        require(
            p["destination"] == binding["destination"]
            and p["destination"] in r["destinations"],
            "Unapproved destination",
        )
        ids = set()
        groups = set()
        for c in p["checks"]:
            kind = c["type"]
            common = {"type", "id", "target", "interval_minutes", "timeout_seconds"}
            thresholds = {"critical_gte", "warning_gte", "critical_lte", "warning_lte"}
            numeric = thresholds | {"action", "fail_after", "recover_after"}
            metric = numeric | {"statistic", "window_minutes", "missing"}
            allowed = {
                "callback": {"results", "window_minutes"},
                "https": {
                    "fields",
                    "expected_status",
                    "action",
                    "fail_after",
                    "recover_after",
                },
                "s3_object": numeric | {"measure"},
                "sqs_depth": numeric,
                "metric": metric,
                "lambda_metric": metric | {"metric"},
            }
            require(set(c) <= common | allowed[kind], "Unsupported field for " + kind)
            require(
                c["target"] in binding["targets"]
                and r["targets"][c["target"]]["type"] == kind,
                "Unapproved target",
            )
            require(c["id"] not in groups, "Duplicate check")
            groups.add(c["id"])
            c.setdefault("interval_minutes", p.get("interval_minutes", 5))
            c.setdefault("timeout_seconds", 5)
            budget += c["timeout_seconds"] + 3
            require(
                (kind == "callback") == ("results" in c),
                "Only callbacks declare results",
            )
            if kind == "lambda_metric":
                require("metric" in c, "Missing Lambda metric")
            if kind == "s3_object":
                require("measure" in c, "Missing object measure")
            if kind == "callback":
                require(
                    not any(k.endswith(("_gte", "_lte")) for k in c),
                    "Configure individual results",
                )
            for rule in c.get("results", [c]):
                require(rule["id"] not in ids, "Duplicate result ID")
                ids.add(rule["id"])
                up = any(k.endswith("_gte") for k in rule)
                down = any(k.endswith("_lte") for k in rule)
                require(not (up and down), "Mixed threshold directions")
                require(
                    up
                    or down
                    or kind in ("callback", "https")
                    or c.get("measure") == "exists",
                    "Threshold required",
                )
                require(
                    rule.get("warning_gte", -math.inf)
                    <= rule.get("critical_gte", math.inf)
                    and rule.get("warning_lte", math.inf)
                    >= rule.get("critical_lte", -math.inf),
                    "Invalid severity order",
                )
        require(len(ids) <= 24, "Too many results in one profile")
        profiles.append(p)
    require(budget + len(profiles) * 12 <= 180, "Registry exceeds run budget")
    r["profiles"] = profiles
    json.dumps(r, allow_nan=False)
    return r
