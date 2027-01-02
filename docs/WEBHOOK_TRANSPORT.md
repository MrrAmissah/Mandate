# Webhook transport and receiver contract

The [transport](../src/webhooks/transport.js) makes a single HTTPS POST for each delivery attempt. The outbox controls retries. Only a trusted deployment may select an endpoint or provide its secret. Use a different random secret for each destination and tenant/environment pair. Generate at least 32 random bytes and provision the same representation on both sides. The transport accepts 32–128 bytes, either a Buffer or a UTF-8 string. It treats base64 text as literal text.

## Wire format

The request carries `Content-Type: application/json` and a raw body of 1–262,144 bytes. A retry can have a new timestamp and signature. Verify every attempt, including duplicates.

| Header | Value |
| --- | --- |
| `X-Mandate-Id` | Stable delivery ID of 1–128 ASCII letters, digits, underscores or hyphens |
| `X-Mandate-Timestamp` | Unix time in whole seconds when the sender signed this attempt |
| `X-Mandate-Signature` | `v1=` followed by the lowercase hexadecimal HMAC-SHA256 digest |

Compute the digest over the UTF-8 bytes of `v1.<id>.<timestamp>.` followed immediately by the unmodified request body. The final period before the body is significant. Do not parse, reformat, decompress or reserialize JSON before verification.

## Receiver checklist

1. Enforce the size limit while reading the request and reject duplicate signature, ID or timestamp headers. Choose the secret from trusted route configuration.
2. Check the timestamp within 300 seconds of the receiver's clock in either direction and compare the digest in constant time. Synchronize both clocks. The helper below performs both checks.
3. After verification, parse JSON and validate the expected event schema and subscription. Treat the event as a notification. Consult the API for current authorization state before taking protected actions.
4. In one transaction, insert a delivery ID unique to this subscription and enqueue local work. A duplicate with the same content can safely receive a success response. Investigate conflicting content for an existing ID. Retain deduplication records throughout the retry and replay horizon.
5. Return 2xx only after durable acceptance. A timeout can occur after a successful commit. Keep business operations idempotent across manual replays too.

Example for Node.js 22 with the receiver's bounded, raw Buffer and Node's lowercase header map or a Fetch Headers object:

```js
import { verifyWebhook } from './src/webhooks/transport.js';

function authenticate(headers, rawBody, secret) {
  if (!verifyWebhook({ headers, body: rawBody, secret })) {
    throw new Error('Invalid webhook');
  }
  return JSON.parse(rawBody.toString('utf8'));
}
```

The helper returns a boolean. It has no persistent replay cache. A valid signature alone cannot establish freshness within the allowed window or guarantee a single delivery.

## Sender constraints

- Configure an exact HTTPS destination on port 443 with an ASCII DNS name and a public, non-secret path. IP literals, URL credentials, query strings, fragments, encoded path characters and redirects are unsupported.
- Each attempt resolves IPv4 once, rejects the entire answer if any address falls in a blocked range and connects directly to the first approved address. TLS uses the original DNS name for certificate verification and SNI. IPv6-only receivers are unsupported.
- Restrict worker egress to approved public receivers. The transport cannot detect private routing behind public addresses. Review DNS ownership, routing and the receiver before enabling deliveries.
- The default five-second deadline covers DNS, connection, upload and response headers. The accepted range is 1–30,000 milliseconds. Budget for this inside the outbox lease. Cancellation stops local waiting but cannot retract data sent to the receiver.
- Only a completed upload followed by 2xx counts as success. The response body is discarded. Treat non-2xx, timeout and network failures as uncertain delivery. Log only safe error codes such as `WEBHOOK_HTTP_503`, never secrets, signatures or payloads.

## Local HTTPS verification

Use Node.js 22 and the OpenSSL 3 command-line tool from the repository root.

```sh
node --test test/webhook-transport.test.js test/webhook-tls.test.js
```

The transport suite substitutes DNS and HTTP responses for deterministic boundary and cancellation checks. The TLS test starts a real HTTPS receiver on a random loopback port. OpenSSL creates a fresh test key and certificate in a private temporary directory. The test removes the directory before starting the server. No system trust store change is required.

Only the test substitutes a DNS answer, routes the socket to loopback and trusts the ephemeral certificate for individual requests. The sender checks the original hostname, negotiates TLS, sends the actual signed bytes and reads the HTTP response. The test verifies the signature at the receiver and checks modified bytes, wrong secrets, untrusted certificates, hostname mismatches, redirects and temporary server failures. A separate loopback DNS answer must still fail before socket creation.

This proves the local transport exchange. It does not exercise public DNS, deployment egress controls, a third-party receiver or durable deduplication. Verify those separately with isolated test data before enabling live notifications.
