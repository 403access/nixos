# Mailr sandbox context

You are OpenCode running inside a KVM microVM, not on the host Mac.

- The project at `/workspace` is a git clone of `403access/mailr`, a SwiftUI
  iOS/iPadOS/macOS mail client.
- The guest is Linux. Xcode, the iOS Simulator, `xcodebuild` and the
  Apple-only `Network.framework` build are not available here. Edit and review
  Swift code, use `git diff`, and run documentation/Node checks. Build and test
  the Apple targets on the Mac after the session.
- The host and other sandboxes are unreachable. Internet access is available
  for providers, package managers and documentation.
- Git commits use the author and committer environment supplied by the
  launcher. Do not rewrite history or force-push. Push from the host or add
  credentials deliberately.
- Keep secrets in the OpenCode auth store (`/share-opencode-data/opencode`) or
  environment variables; never commit them to the repository.
