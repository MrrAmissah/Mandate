# Contributing to Mandate

Start with a real tool call. In a [use case issue](https://github.com/MrrAmissah/Mandate/issues/new), describe the agent, resource, permitted action, who can approve it and the consequence of a duplicate execution. Use synthetic data. Keep credentials, private receipts and exploitable security details out of public issues.

## Good first contributions

- Add a denial example for a document-sharing agent. Assert the provider was never called.
- Add a cross-language receipt fixture with synthetic keys and one altered field. Check both results against the offline verifier.
- Improve playground keyboard navigation. Include a narrow screen check and explain how focus moves after a vote.

## Local checks

Use Node 22.23.1 and Python 3.10 or newer and OpenSSL 3. Run `npm ci --ignore-scripts` and `npm run check`. For the full local gate install PostgreSQL 16 server and client tools, Docker and Compose, then run `npm run verify:local` as a non-root user. The script creates a disposable database. Never point integration tests at production.

Use a fresh branch. Include the behavior, tests run, remaining limitations and any migration or rollback implications. Keep the [API contract](openapi.yaml), [policy examples](docs/POLICY.md) and [roadmap](docs/ROADMAP.md) in sync. Add negative tests for changes that grant authority.
