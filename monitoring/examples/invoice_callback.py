"""Deploy separately as a read-only Lambda. Demo uses synthetic data."""


def handler(event, context):
    # Replace these two fixtures with your own read-only business queries.
    overdue, balanced = 9, True
    observations = {
        "overdue": (
            "WARNING" if overdue > 5 else "OK",
            "Overdue invoices",
            overdue,
        ),
        "reconciliation": (
            "OK" if balanced else "CRITICAL",
            "Ledger balance checked",
            int(balanced),
        ),
    }
    checks = []
    for name in event["check_ids"]:
        status, message, value = observations[name]
        checks.append(
            {
                "id": name,
                "status": status,
                "message": message,
                "value": value,
                "observed_at": event["scheduled_at"],
            }
        )
    return {"schema_version": 1, "complete": True, "checks": checks}
