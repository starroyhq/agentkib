# AgentKib desktop release checklist

This guide is for maintainers and testers reviewing a desktop release or
investigating a specific package. AgentKib does not automatically collect
telemetry, upload diagnostics, or send workspace and conversation content.
Feedback is submitted deliberately through [GitHub Issues](https://github.com/starroyhq/agentkib/issues).

## Routine release checks

Follow the [desktop release workflow](release.md#publish-a-release). During
the tagged run, use an isolated local build of the tagged commit to check two
or three behaviors changed in this release. Allow about 15 minutes. If a
release blocker is found, cancel the run before publication. Use a new patch
version if the release is already public.

The release owner chooses a separate pre-publication check for changes to
automatic updates, data migration, session takeover and ownership, or
continuation through an upgrade. Use the
[behavior acceptance table](behavior-acceptance.md) for daily manual and
package checks or major-release preparation. Run the full table before 1.0.0.
The routine release follows the tagged workflow's schedule.

## Published asset checks

Complete this brief check against the immutable GitHub Release and its tagged
workflow run.

- [ ] Confirm the tag, version, release notes, and expected installers. Check the published asset names, sizes, and SHA-256 files.
- [ ] Review the macOS arm64 and x64 jobs for strict code-signature verification, the configured Developer ID and team, the stapled notarization ticket, Gatekeeper, and native startup.
- [ ] Confirm the six published update manifests are available and refer to the expected version and the corresponding packages. See [Electron updater metadata](release.md#electron-updater-metadata).
- [ ] Record the GitHub Release, run and any discrepancy. Use a patch version for product defects.

## Expanded checks for a specific investigation

Use the checks below for the selected path, scheduled package acceptance, or
an explicit investigation. A separate [artifact-only run](release.md#build-artifacts-without-publishing)
can produce packages for a specific functional check. Its macOS packages are
unsigned previews. Use the signed, published assets for Gatekeeper,
notarization and production update checks.

### Five-minute core path

Use a disposable or backed-up workspace. Do not use production secrets for the first pass.

- [ ] Install AgentKib and confirm that it opens without bypass commands or elevated privileges.
- [ ] Add an authorized scan directory and confirm that at least one expected workspace appears.
- [ ] Open that workspace, run Context Doctor, and review its evidence paths and severity counts.
- [ ] If repairable issues exist, generate a ChangeSet, inspect every diff, and apply it. If no repairable issue exists, record the workspace as healthy.
- [ ] Return to Context Doctor and confirm that AgentKib automatically reruns the diagnosis and reports the remaining repairable count.

Applying a ChangeSet is optional. A tester may reject it or close the getting-started guide without changing project files.

### Candidate platform checks

- [ ] Confirm every expected platform artifact is present and its SHA-256 file verifies successfully.
- [ ] Confirm the package launches on representative test systems, accounting for the unsigned macOS candidate limitation.
- [ ] On the Apple Silicon smoke-test Mac, install and launch the arm64 candidate in isolation. Inspect the x64 candidate's package architecture without launching it. Use native Intel CI for x64 startup evidence.
- [ ] Complete the five-minute core path on at least one supported platform.

### Platform installation checks

#### macOS

- [ ] Test the matching Apple Silicon or Intel DMG.
- [ ] Confirm Gatekeeper opens the matching app normally on its native architecture. Releases from v0.3.2 onward must be Developer ID signed and Apple notarized.
- [ ] Confirm the installed app reports the expected version in Settings → General.
- [ ] On the Apple Silicon smoke-test Mac, limit x64 verification to the package's x86_64 architecture, Developer ID signature, stapled notarization ticket, and Gatekeeper assessment. Keep local installation and startup checks on arm64.
- [ ] After upgrading Electron, verify on macOS 26+ that the menu bar popover's native `NSGlassEffectView` still attaches at the bottom layer of `contentView` (below Chromium's web view) with continuous rounded corners and refreshed window shadow across height changes. For terminal troubleshooting, launching the app binary with `AGENTKIB_DISABLE_MENUBAR_GLASS=1` disables native glass and uses vibrancy (apps launched from Finder or Dock do not inherit shell environment variables).
- [ ] After changing `apps/desktop/scripts/menubar-glass.m`, manually stage the native dylib (`node apps/desktop/scripts/stage-menubar-glass.mjs`) and verify native `NSGlassEffectView` attachment and fallback behavior on macOS.

#### Windows

- [ ] Test the x64 installer; treat ARM64 packages as Preview.
- [ ] Record any SmartScreen prompt. Windows installers are not yet Authenticode signed.
- [ ] Confirm uninstall and reinstall do not silently delete AgentKib's local data.

#### Linux

- [ ] Test the x64 AppImage and the package appropriate for the distribution; ARM64 packages are Preview.
- [ ] Confirm executable permissions and desktop integration for the AppImage.
- [ ] Confirm DEB/RPM upgrades remain under the system package manager rather than the in-app installer.

### Update checks

- [ ] Start from the latest supported stable version and use Settings → General → Check for updates.
- [ ] Confirm the displayed version and release notes match the target GitHub Release.
- [ ] For macOS, Windows, and Linux AppImage, complete download, updater checksum verification, installation, and restart.
- [ ] For DEB/RPM, confirm AgentKib opens the matching Release page instead of replacing the system package.
- [ ] After restart, confirm workspaces, preferences, local indexes, and the getting-started acknowledgement remain intact.

### Rollback checks

The updater does not perform downgrades. To test rollback:

1. Back up the AgentKib data directory shown in Settings before changing versions.
2. Close AgentKib and install the previous package from its immutable GitHub Release.
3. Open the previous version and confirm it can read the existing workspaces and preferences.
4. If a regression affects local indexes, preserve the backup and report the exact upgrade and rollback versions rather than deleting evidence.

Never move or overwrite a published tag. Release defects use a new patch version, such as `v0.4.1`.

## Reporting feedback safely

Use the repository's Bug report or Feature request form. Include the AgentKib version, operating system and architecture, related Agent, and minimal reproduction steps.

Before submitting:

- Replace user names, workspace names, and absolute paths with neutral placeholders.
- Remove API keys, tokens, Authorization or Cookie values, environment secrets, and private repository URLs.
- Do not attach complete Codex or Claude Code transcripts.
- Crop screenshots to the relevant UI and inspect visible terminal, path, and notification content.
- Prefer a small disposable reproduction over uploading real project configuration.

AgentKib does not upload this information on your behalf. The tester controls exactly what is shared in GitHub Issues.
