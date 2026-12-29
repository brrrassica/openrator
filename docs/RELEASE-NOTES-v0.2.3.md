# OpenRator v0.2.3 — release notes

![OpenRator horizontal lockup](assets/lockup-horizontal.png)

**Status:** source-only release, 2026-12-26 — APK artifact pending.
**Version:** `0.2.3` · **versionCode:** `6` · **package:** `tech.alatcerdas.openrator`.
**Scope:** Android only, private APK (BYOK, no accounts, no analytics SDK).

## What changed

Ten correctness fixes landed since v0.2.2 (whose entry is in the
[CHANGELOG](CHANGELOG.md)), all
covered by regression tests (273 tests at release). Highlights:

### Secret hygiene
- Persisted key fingerprints no longer embed raw key characters. Previously
  the first 7 characters of the API key were mixed into the stored
  "fingerprint" — the public `sk-or-v` prefix for OpenRouter, but 7 real
  secret characters for OpenCode Zen keys, written to the unencrypted app
  database (#91).

### Sync reliability
- If rebuilding the sync engine fails after the old engine was stopped, the
  old engine is restored instead of leaving background sync permanently dead
  behind a healthy-looking UI (#94).
- All provider clients are now cached per credential, so concurrent requests
  share the single-flight rate-limit queue instead of each getting their own
  (#92).
- Secure-storage read failures no longer masquerade as "value absent" — a
  distinction that previously let a failed key save delete an existing
  management flag (#93, #77).

### Data correctness
- A truncated JSON body or an HTML proxy page served with HTTP 200 no longer
  renders as a fabricated zeroed snapshot; it surfaces as an error (#96).
- Malformed numeric fields in OpenRouter activity are clamped to 0 instead of
  propagating `NaN` into rollups and charts (#97), and `null` entries in list
  responses are skipped instead of failing the whole request (#98).
- The 7-day top-endpoints window is bounded at today, so future-dated rows
  cannot inflate the ranking (#95).
- Switching the Home provider scope can no longer let a slow in-flight read
  from the previous scope overwrite the new scope's data (#99).

### UI
- Keys-pane pull-to-refresh failures are now shown in the pane's error state
  instead of escaping as unhandled rejections (#100).

## Release artifact

Source-only: no APK identity is recorded yet. `docs/release.json` keeps
`status: "source"`, and the release gate validates manifests, versionCode,
the tag and the changelog without a fabricated build record. The APK build,
SHA-256 and device evidence follow the [v0.2.2 checklist](04-qa-checklist.md)
flow once `v0.2.3` is tagged.
