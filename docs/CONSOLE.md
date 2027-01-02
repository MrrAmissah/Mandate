# Mandate Console

Use Node 22.23.1 on a trusted development machine. From the repository root run

```sh
npm ci --ignore-scripts
npm run console
```

Open the printed loopback address on that machine. The Console starts its own in-memory Mandate API and generates temporary credentials. Anyone with access to the local service can act as the sample operator. Keep it on loopback, avoid port forwarding and use fictional data.

1. Open **Approvals** and inspect the weekly report export. One of two reviewers has approved it. Add a reason and approve as the second sample reviewer.
2. Inspect the **Audit trail**. Approval permits resubmission for another policy check. It never runs the export.
3. Create a mandate, find it under **Mandates** and revoke it. Check the recorded reason in the audit trail.
4. Open **Receipts** and verify a sample receipt using the session's signing identity. Independent verification requires a separately trusted public key.

Tabs share one workspace. If a command fails or another tab changes the workspace, refresh and inspect the current state before deciding again. Reset replaces the sample data and keys for all tabs. Ctrl+C stops the process and discards the workspace.

This demo exercises API calls with simulated roles. It cannot establish independent human identities, administer a deployed environment or demonstrate durable storage.
