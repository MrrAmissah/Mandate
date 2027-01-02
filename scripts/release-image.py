"""Build one private OCI candidate from Git and gate that exact image with Trivy."""
import argparse
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
UTC = dt.timezone.utc


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(path):
    sha = hashlib.sha256()
    with path.open("rb") as reader:
        for chunk in iter(lambda: reader.read(1024 * 1024), b""):
            sha.update(chunk)
    return "sha256:" + sha.hexdigest()


def read(path):
    return json.loads(path.read_bytes())


def verify_image(layout, scan_layout, platform, revision):
    def blob(ref):
        require(re.fullmatch(r"sha256:[0-9a-f]{64}", ref["digest"]), "Unsupported OCI digest")
        path = layout / "blobs" / "sha256" / ref["digest"][7:]
        require(path.resolve() == path and path.stat().st_size == ref["size"] and digest(path) == ref["digest"],
                "Corrupt OCI blob")
        return path

    index = layout / "index.json"
    build_digest = read(layout.parent / "build.json")["containerimage.digest"]
    entries = read(index)["manifests"]
    if len(entries) == 1:
        index = blob(entries[0])
        entries = read(index)["manifests"]
    require(digest(index) == build_digest, "Build metadata does not match OCI index")
    require(len(entries) == 2, "Expected one image and its attestation manifest")
    image, = [ref for ref in entries if ref["platform"]["os"] == "linux"]
    evidence, = [ref for ref in entries if ref != image]
    annotations = evidence["annotations"]
    require(annotations["vnd.docker.reference.type"] == "attestation-manifest" and
            annotations["vnd.docker.reference.digest"] == image["digest"], "Wrong attestation reference")
    manifest = read(blob(image))
    config = read(blob(manifest["config"]))
    for target in (image["platform"], config):
        require(target["os"] + "/" + target["architecture"] == platform, "Unexpected platform")
    require(config["config"]["User"] == "10001:10001", "Unexpected runtime identity")
    require(config["config"]["Labels"]["org.opencontainers.image.revision"] == revision, "Wrong source revision")
    require(manifest["layers"], "Empty image")
    # Present exactly one descriptor to the scanner. Hard links preserve the original blobs.
    dest = scan_layout / "blobs" / "sha256"
    dest.mkdir(parents=True)
    for ref in [image, manifest["config"], *manifest["layers"]]:
        source = blob(ref)
        if not (dest / source.name).exists():
            os.link(source, dest / source.name)
    (scan_layout / "oci-layout").write_text('{"imageLayoutVersion":"1.0.0"}')
    (scan_layout / "index.json").write_text(json.dumps({"schemaVersion": 2, "manifests": [image]}))

    attestations = read(blob(evidence))
    blob(attestations["config"])
    found = set()
    for layer in attestations["layers"]:
        require(layer["mediaType"] == "application/vnd.in-toto+json", "Unexpected evidence format")
        source = blob(layer)
        statement = read(source)
        require(statement["subject"] and all(s["digest"]["sha256"] == image["digest"][7:]
                                             for s in statement["subject"]), "Wrong attestation subject")
        kind = statement["predicateType"]
        data = statement["predicate"]
        if kind == "https://spdx.dev/Document":
            require(data["spdxVersion"].startswith("SPDX-") and data["packages"], "Empty SPDX inventory")
            name = "sbom"
        elif kind in ("https://slsa.dev/provenance/v0.2", "https://slsa.dev/provenance/v1"):
            definition = data.get("buildDefinition", data)
            require(definition["buildType"] and (definition.get("resolvedDependencies") or data.get("materials")),
                    "Missing provenance materials")
            name = "provenance"
        else:
            raise ValueError("Unknown attestation predicate")
        require(name not in found, "Duplicate evidence")
        found.add(name)
        shutil.copyfile(source, layout.parent / (name + ".json"))
    require(found == {"sbom", "provenance"}, "Missing SBOM or provenance")
    return {"index": build_digest, "manifest": image["digest"], "config": manifest["config"]["digest"]}


def check_scan(report, config_digest, database, now):
    # Trivy writes RFC3339 with variable fractional precision. Python 3.10 accepts only 3 or 6 digits.
    timestamp = re.sub(r"\.(\d+)", lambda m: "." + m[1][:6].ljust(6, "0"), database["UpdatedAt"])
    updated = dt.datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
    require(dt.timedelta() <= now - updated <= dt.timedelta(hours=24), "Stale or future vulnerability database")
    require(report["ArtifactType"] == "container_image" and report["Metadata"]["ImageID"] == config_digest,
            "Scanner inspected a different image")
    require(not report["Metadata"]["OS"].get("EOSL"), "Unsupported OS")
    packages = set()
    findings = {}
    for result in report["Results"]:
        for package in result.get("Packages", []):
            packages.add((result["Class"], package["Name"]))
        for issue in result.get("Vulnerabilities", []):
            level = issue["Severity"]
            findings[level] = findings.get(level, 0) + 1
    require(report["Metadata"]["OS"].get("Family") == "alpine", "Unexpected OS family")
    require(("os-pkgs", "musl") in packages and ("lang-pkgs", "pg") in packages,
            "Incomplete OS or Node package inventory")
    require(not any(name in {"npm", "yarn", "corepack"} for _, name in packages),
            "Unexpected package manager in runtime")
    require(set(findings) <= {"LOW", "MEDIUM"}, "Blocking vulnerability findings. Review scan.json")
    return findings


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", choices=["linux/amd64", "linux/arm64"])
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    out = args.directory.resolve()
    require(args.directory.is_absolute() and not out.is_relative_to(ROOT), "Use a new absolute path outside Git")
    os.umask(0o077)
    for tool in ("docker", "trivy", "git"):
        require(shutil.which(tool), "Missing " + tool)
    for name in list(os.environ):
        if name.startswith(("TRIVY_", "BUILDX_", "BUILDKIT_")):
            del os.environ[name]

    def output(*cmd):
        return subprocess.check_output(cmd, cwd=ROOT, text=True).strip()

    endpoint = os.getenv("DOCKER_HOST")
    if not endpoint or os.getenv("DOCKER_CONTEXT"):
        endpoint = output("docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}")
    require(endpoint.startswith("unix:///"), "Select a local Docker context")
    os.environ.pop("DOCKER_CONTEXT", None)
    os.environ["DOCKER_HOST"] = endpoint
    require(not output("git", "status", "--porcelain", "--untracked-files=all"), "Clean checkout required")
    revision = output("git", "rev-parse", "--verify", "HEAD")
    out.mkdir(mode=0o700)
    print("Private release evidence:", out, flush=True)
    builder = "mandate-release-" + secrets.token_hex(12)
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        scratch = Path(tmp)
        archive = scratch / "source.tar"
        subprocess.run(["git", "archive", "--format=tar", "-o", archive, revision], cwd=ROOT, check=True)
        print("Temporary builder:", builder, flush=True)
        subprocess.run(["docker", "buildx", "create", "--driver", "docker-container", "--name", builder, endpoint],
                       cwd=out, check=True)
        try:
            with archive.open("rb") as context:
                subprocess.run(["docker", "buildx", "build", "--builder", builder, "--pull",
                                "--tag", "localhost/mandate:" + revision,
                                "--platform", args.platform, "--label", "org.opencontainers.image.revision=" + revision,
                                "--sbom=true", "--provenance=mode=min", "--metadata-file", "build.json",
                                "--output", "type=oci,dest=image,tar=false", "-"], stdin=context, cwd=out, check=True)
        finally:
            subprocess.run(["docker", "buildx", "rm", builder], cwd=out, check=True)
        image = verify_image(out / "image", scratch / "scan", args.platform, revision)
        cache = scratch / "cache"
        subprocess.run(["trivy", "image", "--cache-dir", cache, "--input", scratch / "scan",
                        "--scanners", "vuln", "--offline-scan", "--list-all-pkgs", "--format", "json",
                        "--output", "scan.json", "--no-progress"], cwd=out, check=True)
        shutil.copyfile(cache / "db" / "metadata.json", out / "database.json")
        now = dt.datetime.now(UTC)
        findings = check_scan(read(out / "scan.json"), image["config"], read(out / "database.json"), now)
        evidence = {"revision": revision, "platform": args.platform, "image": image,
                    "context": digest(archive), "scannedAt": now.isoformat(), "findings": findings,
                    "buildx": output("docker", "buildx", "version"), "trivy": output("trivy", "--version"),
                    "files": {p.name: digest(p) for p in out.glob("*.json")}}
    pending = out / "candidate.tmp"
    pending.write_text(json.dumps(evidence, indent=2) + "\n")
    pending.rename(out / "candidate.json")
    print("Local image review candidate:", image["manifest"])


if __name__ == "__main__":
    main()
