"""Incident transitions. Observations never supply destinations or app identity."""

from datetime import datetime
from zoneinfo import ZoneInfo


def update(state, rule, row, now):
    key = rule["id"]
    status = row["status"]
    prev = state.get("level", "OK")
    changes = []
    if row.get("event_id") and row["event_id"] in state.get("seen", []):
        return changes
    if row.get("event_id"):
        state["seen"] = (state.get("seen", []) + [row["event_id"]])[-24:]
    if status in ("UNKNOWN", "IDLE"):
        state["count"] = 0
        state["unknown"] = state.get("unknown", 0) + 1 if status == "UNKNOWN" else 0
        if state["unknown"] >= 2 and not state.get("blind"):
            state["blind"] = True
            changes.append(f"{key} evidence unavailable")
    else:
        state["unknown"] = 0
        if state.pop("blind", False):
            changes.append(f"{key} evidence restored")
        state["count"] = (
            state.get("count", 0) + 1 if state.get("candidate") == status else 1
        )
        state["candidate"] = status
        limit = (
            rule.get("recover_after", 1)
            if status == "OK"
            else rule.get("fail_after", 1)
        )
        if state["count"] >= limit:
            if status != prev:
                changes.append(f"{key} {prev} to {status}")
                state["level"] = status
            state["row"] = row
    if changes:
        state["last_notice"] = now
    return changes


def digest(p, state, changes, now):
    tz = ZoneInfo(p.get("timezone", "UTC"))

    def when(ts):
        return datetime.fromtimestamp(ts, tz).strftime("%Y-%m-%d %H:%M %Z")

    rules = {r["id"]: r for c in p["checks"] for r in c.get("results", [c])}
    active = []
    critical = False
    for key, item in state.items():
        if key not in rules:
            continue
        level = item.get("level", "OK")
        blind = item.get("blind")
        if level == "OK" and not blind:
            continue
        if now - item.get("last_notice", now) >= p.get("reminder_minutes", 1440) * 60:
            changes.append(f"{key} reminder")
            item["last_notice"] = now
        critical |= level == "CRITICAL"
        lines = []
        if level != "OK":
            row = item["row"]
            val = (
                " = " + f"{row['value']} {row.get('unit', '')}".strip()
                if "value" in row
                else ""
            )
            lines.append(
                f"{key} [{level}] {row['message']}{val} ({when(row['observed_at'])})"
            )
        if blind:
            lines.append(f"{key} [UNKNOWN] Unable to verify current status.")
        if rules[key].get("action"):
            lines.append(rules[key]["action"])
        active.append("\n".join(lines))
    if not changes:
        return None
    severity = "CRITICAL" if critical else "WARNING" if active else "RECOVERED"
    title = f"{p.get('display_name', p['app_id'])} / {p['environment']}"
    subject = f"{severity} | {len(active)} open | {title}"
    body = "\n\n".join([title, when(now), "\n".join(changes), *active])
    return {"subject": " ".join(subject.split())[:99], "message": body}
