# Audit a receipt without contacting Mandate

Run the inspector from a trusted checkout using Node.js 22 or later. It uses the bundled [offline verifier](../packages/receipt-verifier/README.md). No dependency installation, API credentials, signing secrets or network connection are required.

## Establish trust first

1. Obtain a public verification key snapshot from the authenticated discovery service for the correct tenant and environment. Use the original JSON response with a `keys` array or the array itself.
2. Obtain the lowercase SHA-256 digest of the exact snapshot bytes from an independently trusted release or operator record. Pin it in your audit configuration as `TRUSTED_KEYSET_SHA256`. Hashing an untrusted file supplied alongside a receipt would let its sender choose the trust anchor.
3. Check the snapshot's age, scope and revocation status under your own policy. Renew the snapshot and pin together after key changes. Even a trailing newline changes the digest.
4. Save a single version 1.1 execution receipt as `receipt.json`, or save a JSON array ordered from its version 1.1 root through successive version 1.2 corrections as `chain.json`.

```sh
node scripts/inspect-receipt.js keys.json "$TRUSTED_KEYSET_SHA256" receipt.json
node scripts/inspect-receipt.js keys.json "$TRUSTED_KEYSET_SHA256" chain.json
```

Only one JSON result is written to standard output. The inspector omits receipt identifiers, contents, filenames and key material. Each input must be a regular UTF-8 JSON file of at most 1 MiB with unique object field names. Each collection can contain 1–256 entries.

| Exit | Meaning | Example reason |
| --- | --- | --- |
| 0 | All supplied signatures and chain checks passed | `VALID` |
| 1 | Trust, signature, schema or chain check failed | `PIN_MISMATCH`, `INVALID_SIGNATURE`, `INVALID_CHAIN` |
| 2 | Invalid arguments or unreadable, malformed or oversized input | `USAGE`, `INVALID_INPUT` |

## What a passing result establishes

Each supplied statement has a valid signature under an active or retired Ed25519 key in the pinned set. A correction must name its immediate predecessor and include a signed reason. IDs must be distinct. Decision and attempt IDs, principal, agent, mandate, action, resource, execution status, hashes, tool metadata, approval ID and execution and authorization timestamps remain identical. Issuance time, signer and receipt ID may change.

A standalone correction fails because it lacks its predecessor. The inspector rejects a fork inside the supplied array but cannot observe an omitted branch or a newer successor. To establish current completeness, compare the chain tip against a separately authenticated current record. A valid prefix passes. A valid signature cannot establish that an external action succeeded, that the caller reported accurate facts or that any action is authorized now. A correctly signed failed execution can pass inspection.

## Call from another language

Invoke the CLI with an argument list and capture the result without shell interpolation. Treat any timeout, missing process, nonzero exit or unexpected output as an unsuccessful audit. For example, in Python:

```python
import json
import os
import subprocess

audit = subprocess.run(
    ["node", "scripts/inspect-receipt.js", "keys.json",
     os.environ["TRUSTED_KEYSET_SHA256"], "chain.json"],
    check=True, capture_output=True, text=True, timeout=10,
)
if json.loads(audit.stdout) != {"valid": True, "reason": "VALID"}:
    raise RuntimeError("Receipt audit failed")
```

The CLI operates on the original signed data. Calling it avoids differences between JSON serializers across languages. For a single independent signature check without the inspector's chain policy, see [receipt verification](./RECEIPT_VERIFICATION.md). For issuance and correction behavior, see [receipt supersession](./RECEIPT_SUPERSESSION.md).
