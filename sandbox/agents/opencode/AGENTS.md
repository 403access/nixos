# Mailr sandbox context

You are OpenCode running inside a KVM microVM, not on the host Mac.

- The project at `/workspace` is a git clone of `403access/mailr`, a SwiftUI
  iOS/iPadOS/macOS mail client.
- The guest is Linux. Xcode, the iOS Simulator, `xcodebuild` and the
  Apple-only `Network.framework` build are not available here. Edit and review
  Swift code, use `git diff`, and run documentation/Node checks.
- If the sandbox has an optional remote iOS builder (`IOS_BUILDER` is set),
  run `ios-build` from `/workspace`. It streams the workspace to a Mac, runs
  `make ios-build` there, and prints the build log. The Mac executes the
  repository's Makefile, so only use the builder for a trusted repository;
  otherwise leave it disabled and build on the Mac.
- The host and other sandboxes are unreachable. Internet access is available
  for providers, package managers and documentation.
- Git commits use the author and committer environment supplied by the
  launcher. Do not rewrite history or force-push. Push from the host or add
  credentials deliberately.
- Keep secrets in the OpenCode auth store (`/share-opencode-data/opencode`) or
  environment variables; never commit them to the repository.
