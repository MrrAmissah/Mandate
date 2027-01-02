# Review a private release image

Use a clean, tested Git checkout with Python 3.10+, Git, a local Docker Unix socket, Buildx with the docker-container driver, and a trusted Trivy CLI with OCI layout support. On a Mac, select the intended Colima or Docker Desktop context first. Allow network access for the builder, base images, SBOM generator, npm dependencies and vulnerability database. Use a private folder outside the repository and outside cloud sync.

```sh
git rev-parse HEAD
python3 scripts/release-image.py linux/amd64 "$HOME/mandate-$(git rev-parse --short HEAD)-amd64"
```

For an ARM64 deployment, repeat on a suitable builder with `linux/arm64` and a different output directory. The script refuses to overwrite a directory. It creates a temporary local builder and removes it after export. If the engine stops, inspect the printed builder name and use `docker buildx rm NAME` only for that builder.

## What passes

The gate builds a tar stream from the recorded Git revision. Buildx assigns the local name `localhost/mandate:<revision>` so both attestation subjects can identify the image. Only the OCI exporter is enabled. No registry is contacted for publication. The output is an OCI directory with a single platform and BuildKit attestations. It checks content digests, the revision label, runtime identity, SPDX inventory, SLSA provenance and each attestation subject. A temporary single-manifest layout hard-links the same blobs for Trivy. The scan must identify the expected config digest and Alpine, its musl package and the Node pg dependency. Detection of npm, Yarn or Corepack blocks the runtime. A clean scanner cache forces a database download. Missing evidence, a database older than 24 hours, an unsupported OS, scanner errors and findings outside LOW or MEDIUM block the gate, even for unfixed issues.

Require exit code zero and `candidate.json`. Review `scan.json` including lower-severity findings. Keep the entire output private, including the `image/` directory, raw build metadata, SBOM, provenance, scanner report, vulnerability database metadata and candidate digest record. Preserve the candidate hash separately in an access-controlled release record. A failed run can leave partial evidence for investigation.

## Promotion remains separate

No image is published, deployed or signed. The local evidence relies on a trusted host, builder and scanner. BuildKit statements here are unsigned. Release owners must review findings, sign or independently attest the approved artifact, preserve its digest through registry transfer and check that the deployed platform manifest matches `image.manifest` in the candidate record. The index digest and config digest have different roles. A rebuild requires a new scan. Recheck database freshness, platform runtime behavior and the [deployment gates](./RELEASE_CHECKS.md) before authorizing live traffic.
