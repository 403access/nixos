# Mailr sandbox context

You are OpenCode running inside a KVM microVM, not on the host Mac.

- The project at `/workspace` is a git clone of `403access/mailr`, a SwiftUI
  iOS/iPadOS/macOS mail client.
- The guest is Linux. Xcode and the iOS Simulator are unavailable, but the
  image ships Swift and xtool. `ios-build` builds a SwiftPM iOS app inside the
  sandbox by default; `ios-build --remote` streams the workspace to a Mac when
  the optional remote builder is configured. Edit and review Swift code, use
  `git diff`, and run documentation/Node checks.
- Check `ios-setup --status` before the first in-sandbox build. If the Darwin
  SDK is missing, ask the user to make an `Xcode.xip` available and run
  `ios-setup`; do not try to download Xcode or bypass Apple's login. xtool
  builds `Package.swift` apps (add `xtool.yml` for bundle/Info.plist
  settings); it does not build a plain `.xcodeproj` with the released CLI.
- Device installation needs USB and signing, which the guest does not have.
  Build for a device or run in the simulator on a Mac.
- The host and other sandboxes are unreachable. Internet access is available
  for providers, package managers and documentation.
- Git commits use the author and committer environment supplied by the
  launcher. Do not rewrite history or force-push. Push from the host or add
  credentials deliberately.
- Keep secrets in the OpenCode auth store (`/share-opencode-data/opencode`) or
  environment variables; never commit them to the repository.
