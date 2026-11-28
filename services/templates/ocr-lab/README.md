# OCR Lab service

The deployable stack lives in the repository at [`ocr-lab/`](../../../ocr-lab/).
The `myOcrLab` NixOS module (`ocr-lab.nix`) copies it to
`/var/lib/projects/ocr-lab` and starts `compose.yaml` with `/mnt/tank` mounted
read-only.

There is deliberately no duplicate source tree here. Keeping one copy means the
dashboard, docs, marketing site and Dockerfile cannot drift apart.

See:

- [`ocr-lab/README.md`](../../../ocr-lab/README.md) — project overview
- [`docs-site`](../../../ocr-lab/docs-site) — full documentation
- [`docs/ocr-lab.md`](../../../docs/ocr-lab.md) — repository-facing summary
