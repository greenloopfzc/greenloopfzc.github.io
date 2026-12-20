# Pending for Parts sidebar badge

Pending for Parts now uses the same red badge style as the other sidebar counts. It shows the complete active phone total from `get_lab_parts_holds_v1({p_offset: 0})`, rather than counting the visible table rows. The existing page permission is Laboratory view; a verified zero is displayed as a red `0` badge. No migration, new permission, database write or business-record change is included.

The count loads on page entry, Refresh sidebar counts, and the existing notifications-changed signal after confirmed local receive/transfer or Issue Back. One bounded existing read supplies the complete total, and the shared client coalesces concurrent first-page reads with the page table. No focus, visibility, reconnect, storage, realtime or recurring count refresh is added. Responses predating a local save, sign-out, changed user, permission change, Office lock or page hide cannot restore stale/private counts. Failed reads preserve a marked stale count; initial failures remain hidden without an invented zero. Failures of this reader and the other sidebar aggregate are handled independently.

Both published copies of `part-notifications.js` are updated. All 30 HTML consumers use the new `20261220-pending-parts-badge-2` cache version.

## Verification

`tools/test-pending-parts-badge.cjs` runs the real shared navigation and notification scripts against intercepted, synthetic RPC responses in headless Chromium. It checks desktop/mobile and Light/Dark appearance, exact totals above 50, verified zero visibility, duplicate-script protection, manual/local-save refresh, no passive reads, failure recovery, malformed pages, concurrent saves, access revocation, stale replies, and the actual Pending for Parts page's Issue Back flow with a mocked confirmed save.

Provide Playwright through Node module resolution or `PLAYWRIGHT_MODULE`; use `CHROME_BIN` when Chromium needs an explicit executable. Screenshots can be saved with `BADGE_EVIDENCE_DIR`. Example when Playwright and its browser are installed:

```sh
node tools/test-pending-parts-badge.cjs
```

## Local Mac application

The task deliverable `Apply-GreenLoop-Pending-Parts-Badge.sh` contains the reviewed local file update. Running it applies/verifies files in `~/Documents/ChatGPT/Greenloop`; `--target /absolute/path` selects another local checkout. `--check` performs a preflight without writing. It verifies payload and existing file contents, checks JavaScript syntax, backs up files before replacements, restores its replacements if applying fails, and accepts an already-applied update without rewriting it. Unexpected local edits are rejected before any replacements.

The script performs no Git commit/push, network request, deployment, Supabase connection or SQL execution. Its `LOCAL - VERIFIED` result confirms local file application only. The live website remains unchanged until publishing is separately requested.

The separate user-run `Publish-GreenLoop-Pending-Parts-Badge.sh` performs the full live workflow. It verifies the existing Supabase marker, authenticates as the verified contributor `zeeeafridi`, checks write permission for `greenloopfzc/greenloopfzc.github.io`, publishes only the reviewed files from an isolated main checkout, then verifies the live files. The repository owner and authenticated contributor need not have the same username. The first login uses the official checksum-verified GitHub CLI browser flow with a project-specific authentication configuration; a valid saved login is reused. Other GitHub accounts and global Git settings are preserved. A failed login/write-permission check stops before cloning or pushing. The agent prepares and tests this publisher; the user runs it in Terminal.
