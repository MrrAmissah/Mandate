# Mandate Python client

Python 3.10+ with no third-party runtime dependencies. From the repository root, install the local package in a virtual environment and run the loopback test.

```sh
python3 -m pip install ./packages/python
node --test test/python-sdk.test.js
```

The [lifecycle example](lifecycle.py) runs against a temporary Mandate HTTP server created by the Node test. It exercises owner, agent and reviewer credentials, checks a denied action, requests approval, rechecks policy, reserves one attempt, records a result and verifies the signed receipt. It also tests retries, a conflicting idempotency key and a modified receipt.

## Request permission

The application must save an idempotency key before its first request. Generate a distinct UUID for each operation. Reuse it only with identical inputs and credentials when recovering the same operation.

```python
import os
from mandate_client import Client

agent = Client(os.environ["MANDATE_ORIGIN"], os.environ["MANDATE_AGENT_KEY"])
request = {
    "mandateId": os.environ["MANDATE_ID"],
    "agentId": "reports",
    "resource": "report:weekly",
    "action": "export",
}
decision = agent.authorize(request, key=os.environ["AUTHORIZATION_KEY"])
if decision["outcome"] != "ALLOW":
    raise SystemExit(decision["outcome"])
attempt = agent.reserve(decision, key=os.environ["RESERVATION_KEY"])
print(attempt["id"], attempt["expiresAt"])
```

This example stops after reserving. An unused reservation expires. A real executor must durably claim the attempt ID once before executing and respect the deadline. An idempotent replay returns the original response and does not grant a second execution. Reconcile uncertain tool outcomes with the provider before retrying. Record evidence with `complete`, request a signed `receipt` and check it with `verify`. Verification uses the configured API.

If approval is required, call `request_approval` and have a separately authenticated reviewer call `decide`. While the result is `PENDING`, wait. Only after `APPROVED` may the caller submit the original authorization again with the approval ID and a fresh operation key. Stop on rejection, expiry or error.

## Client boundaries

- Use a trusted HTTPS origin without paths, credentials, queries or fragments. HTTP is restricted to literal loopback addresses. The client uses the standard TLS trust store and follows no redirects.
- Each method needs a keyword-only `key` of 1–128 letters, digits, underscores or hyphens. Input objects use Mandate's JSON field names.
- The default socket timeout is ten seconds per blocking operation. Set `timeout` up to 60 seconds. Apply an overall deadline in the calling system as needed.
- Transport failures, HTTP errors and unexpected responses raise `MandateError` with a safe `code` and numeric `status` where available. Invalid inputs can raise `ValueError` or `TypeError`. Never infer permission from an error.
- The client accepts at most 1 MiB of response data. It never retries requests automatically, invokes tools, stores credentials on disk or prints API keys.
