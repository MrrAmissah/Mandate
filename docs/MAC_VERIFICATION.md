# Verify the Mandate image on a Mac

Start Docker Desktop or Colima on Apple silicon or Intel, select the local Docker context, and open Terminal in a clean checkout of the revision you want to test. Use a current Docker Compose with `up --wait` support. The build needs internet access for image pulls and npm packages. No hosting account, Node installation, database or personal keys are required.

```bash
git rev-parse HEAD
git status --short
bash scripts/verify-containers.sh
```

On macOS the script creates a private random directory under your home directory because Colima can have a separate `/tmp`. If your VM shares a different path, select an existing absolute directory outside the checkout with `MANDATE_VERIFY_PARENT="/path/to/shared/folder" bash scripts/verify-containers.sh`. Use a trusted local folder outside cloud sync. The script removes only its own temporary directory. No `mktemp` wrapper is needed.

If Git lists changes, the result applies to your working tree. Record the revision, printed image ID and architecture, and the final exit status. A pass requires both the smoke success message and exit code zero, including cleanup.

The script builds the production Dockerfile, generates disposable credentials and starts PostgreSQL 16 in memory. Mandate shares its private loopback interface. No ports are published. The migration and role setup commands use a separate deployer credential. The read-only API runs as UID and GID 10001 with the restricted API role and live configuration against synthetic data.

The check covers liveness, database readiness, rejection of an invalid API key, explicit denial, one allowed action, duplicate reservation rejection, completion, signed receipt verification, rejection of modified evidence and exhaustion of the use limit. No external tool is invoked.

On exit the script removes the unique Compose project, temporary credentials and test image tag. Docker may cache dependencies and base images. If Docker stops mid-run, restart it and identify leftovers by the printed `mandate-verify-…` project name. Remove only that project and its matching tag. Avoid sharing secrets or full Docker inspection output.

A pass applies to this local image and architecture. Before consequential use, verify the deployed artifact on its target platform, including routing, remote database TLS, signing key custody and rotation, worker recovery, restore drills, alerts and external tool reconciliation.
