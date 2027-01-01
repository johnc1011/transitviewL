"""Local run with an in-process callback and no credentials or network."""

import json
from io import BytesIO
from unittest.mock import Mock

from examples.invoice_callback import handler
from monitor.profiles import load
from monitor.runtime import run


class Memory:
    def __init__(self):
        self.state = {
            "version": 0,
            "slot": -1,
            "checks": {},
            "cursors": {},
            "pending": [],
        }

    def get(self, key):
        return self.state

    def save(self, key, state):
        self.state = state


def main():
    registry = load("examples/registry.yaml")
    registry["profiles"] = registry["profiles"][:1]
    clients = Mock()

    def invoke(**kw):
        req = json.loads(kw["Payload"])
        result = handler(req, None)
        if req["scheduled_at"] >= 1800000600:
            result["checks"][0].update(status="OK", message="Backlog resolved", value=0)
        return {"Payload": BytesIO(json.dumps(result).encode()), "StatusCode": 200}

    def publish(**kw):
        print(kw["Subject"], kw["Message"], sep="\n")
        return {"MessageId": "simulated"}

    clients.invoke.side_effect = invoke
    clients.publish.side_effect = publish
    store = Memory()
    for t in (1800000000, 1800000300, 1800000600):
        run(
            registry,
            t,
            "local",
            "live",
            "fixture",
            "local",
            store,
            lambda *a: clients,
            float("inf"),
        )
    assert clients.publish.call_count == 2
    print("Three runs. One warning, one unchanged run, one recovery. No messages sent.")


if __name__ == "__main__":
    main()
