# OpenRator v0.2.4 — release notes

![OpenRator horizontal lockup](assets/lockup-horizontal.png)

**Status:** released 2026-12-29 — signed APK attached (`openrator-0.2.4.apk`).
**Version:** `0.2.4` · **versionCode:** `7` · **package:** `tech.alatcerdas.openrator`.
**Scope:** Android only, private APK (BYOK, no accounts, no analytics SDK).

## What changed

A two-pass self-audit of the whole codebase (transport/sync, UI, state and
credentials) found and fixed 21 unique defects since
[v0.2.3](RELEASE-NOTES-v0.2.3.md). Highlights:

### Sync integrity
- A key rotation racing a long activity crawl can no longer resurrect the
  purged old key's spend forever.
- A broken `/credits` response no longer overwrites the cached balance with
  a fabricated fresh $0.00.
- Rollups now cover the full 35-day retention window instead of silently
  dropping days 31–35.
- Revoking your stored key from the Keys pane drops the credential, its data
  and the poller — no more dead-key 403 loops.

### Credential safety
- Rotating a key now reconciles the management flag with what the API
  reports, so management features can no longer be permanently locked (or
  wrongly unlocked) after a rotation.
- Sign-out and provider removal no longer leave the engine polling with
  stale adapters, stopped, or double-running.

### UX polish
- All five panes got the stale-scope load guard and surfaced refresh
  failures; the policy pane locks preset chips while a write is pending.
- A revealed, minted key requires confirmation before its only copy is
  discarded, and a failed clipboard copy is reported as failed.

The full list is in the [CHANGELOG](CHANGELOG.md). 273 tests, release and
acceptance gates green at release.

## Release artifact

- `openrator-0.2.4.apk` — EAS build `f570394a-d672-4b4d-bc6e-249d852e3daa`,
  commit `7faba6e`, built from tag `v0.2.4` on the `production` profile.
- Size: 86,738,744 bytes · SHA-256:
  `7d6c50793d8e558d3d8cc40b0a88184b5edb93db4dda7e553696672cbbf0c051`.
- Signing certificate SHA-256:
  `389f40887d99b5947ae467e6120554d2c54afc12103123559bbb26f8c30ae79f`
  (shared with the v0.1.1, v0.2.0 and v0.2.1 APKs).
- Sideloaded on a Vivo Y29 (Android 15) via ADB; the two-device evidence pass
  and 72 h soak remain per the [checklist](04-qa-checklist.md).

## Notes
