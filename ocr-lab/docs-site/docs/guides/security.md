---
id: security
title: Security and privacy
sidebar_position: 4
---

# Security and privacy

OCR Lab is a local tool that reads sensitive documents. The security model is
built around three claims: **the corpus is read-only**, **inference is local**,
and **the data directory is as sensitive as the pool**.

## Read-only guarantee

The Docker Compose file mounts the pool as:

```yaml
- "${TANK_PATH:-/mnt/tank}:/tank:ro"
```

The kernel enforces `ro`. The application also:

- resolves every corpus path and rejects anything outside `OCR_LAB_TANK`;
- refuses symlinks and symlinked final targets (`realpath` check);
- opens files with `O_RDONLY | O_NOFOLLOW`;
- skips `.zfs`, `lost+found` and configured credential segments during a walk;
- writes page renders only under `OCR_LAB_CACHE`, never under the corpus;
- serves page images only if the resolved path is inside the corpus or the page
  cache.

The API has no endpoint that accepts a write path. The command engine is trusted
configuration, but it receives a rendered page or corpus path as an argument and
is expected to print text to stdout; the lab does not give it a writable corpus.

Verify the mount on the host:

```bash
docker inspect ocr-lab-ocr-lab-1 \
  --format '{{range .Mounts}}{{.Source}} -> {{.Destination}} rw={{.RW}}{{println}}{{end}}'
docker exec -i ocr-lab-ocr-lab-1 \
  bun -e "await Bun.write('/tank/nope','x')"
# EROFS: read-only file system
```

## Local-only inference

Engine URLs are validated at startup. Only `localhost`, `127.0.0.1`, `::1`,
`host.docker.internal` and single-label Docker Compose service names are accepted
by default. A non-local URL requires `OCR_LAB_ALLOW_REMOTE=1`; the server refuses
a non-loopback bind without a token or an explicit `OCR_LAB_TRUST_PROXY=1`
(internal network behind a loopback proxy).

There is no cloud provider integration. Model weights may be downloaded once
into a local cache; that is a deployment action, not a per-page request.

## Path and command safety

- All SQL uses prepared statements.
- CLI engines are spawned with an argv array, never through a shell.
- The command adapter is only active when explicitly configured; it is trusted
  input, not user input from the dashboard.
- `/api/ocr` accepts base64 images, writes them to the data volume with a random
  name, runs one engine, and deletes the temporary file.
- Request bodies are bounded (8 MB JSON default, 40 MB image in the ad-hoc
  endpoint, 100 MB corpus admission by default).

## Sensitive content

The scanner excludes credential-looking path segments by default. The content
filter withholds OCR output that matches private keys, password/API-key
assignments, PIN/TAN patterns, seed phrases or card/IBAN patterns. A reference
that matches is dropped and labelled `filtered-sensitive`.

The filter is conservative and not a classification system. It will miss
secrets and can withhold legitimate text. Keep it enabled unless you have a
specific reason, and treat the data directory accordingly.

The SQLite database contains OCR text, references, scores, paths, pipeline
graphs and simulation outputs. The page cache contains rendered images. Both are
under the data volume; back them up and protect them like the corpus. Deleting a
pipeline cascades to its simulations and tests.

## Authentication

The API is loopback-only by default. Set `OCR_LAB_TOKEN` for a shared or remote
deployment; the dashboard prompts for it once, stores it in `localStorage` and
sends `Authorization: Bearer …`. Downloads accept a `?token=` query parameter
because an `<a>` cannot attach a header. The docs and marketing site are public
static files; they contain no corpus data.

## Model supply chain

The HF bridge uses `trust_remote_code=True`. That executes code published with
the model. Pin `OCRIA_NANO_REVISION` to a reviewed commit and use a local path or
mirror for production. GGUF/Ollama models are also executable artifacts; treat a
model pull like a software install.

The lab records engine errors and metadata, but it does not verify model
provenance. That is a deployment responsibility.

## Prompt injection and untrusted text

OCR output is untrusted. It may contain instructions aimed at a later LLM
pipeline. Never feed raw OCR text into an agent with tools without a trust
boundary. This applies to:

- documents that contain “ignore previous instructions” text;
- Jev, which sees both the page and the candidate text;
- any downstream summarizer or indexer.

Jev scores are a quality signal, not a security decision. A malicious document
can influence a model’s output; it cannot change the read-only mount.

## Denial of service and limits

| Limit | Default |
| --- | --- |
| Corpus file size | 100 MB |
| Scan files per pass | 5,000 |
| Pages per file per run | 8 |
| Planned pages per run | 1,000 |
| Results per run export | 50,000 |
| Engine timeout | 900 s |
| Image upload | 40 MB |
| Text stored per result | 200,000 chars |

Set conservative limits on a shared host and run OCR Lab on a trusted Docker
network. CPU engines can saturate every core; there is no scheduler beyond the
run concurrency setting.

## Threat model summary

| Threat | Mitigation |
| --- | --- |
| Accidental write to the pool | kernel `:ro`, path guard, no write API |
| Symlink escape | skip symlinks during walk, `realpath` check, `O_NOFOLLOW` |
| Cloud data exfiltration | local URL validation, no provider code |
| Credential exposure | path excludes, content filter, loopback API |
| Arbitrary command execution | trusted engine config only, argv spawn |
| SQL injection | prepared statements |
| Remote unauthenticated access | loopback bind, required token for non-loopback |
| Malicious model code | pin revisions, review artifacts |
| Prompt injection downstream | documented trust boundary |

## Limitations

- The sensitive filter is heuristic.
- Docker network isolation is not egress filtering; use an internal network and
  proxy if you need a hard guarantee.
- The HTTP server has no per-user accounts or rate limiting.
- The API returns OCR text; a compromised local client can read what the corpus
  contains.
- Model servers may log prompts; configure them accordingly.
