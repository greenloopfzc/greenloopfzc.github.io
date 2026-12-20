# IMEI Search: Pending for Parts

IMEI Search shows Pending for Parts while the exact current Lab/Glass job has an active, unreleased hold. A released hold, an older job's hold, a different device or a non-Lab/Glass current job does not override its saved stage. The existing final Chaman custody renderer remains authoritative. The patch preserves the existing reader, Office and IMEI Search view checks, phone details, grades and history. It does not require Laboratory entry access or change business records.

Migration 20261218_433_imei_search_pending_for_parts.sql patches the reviewed reader inside one transaction, accepts LF/CRLF and spacing between SQL tokens, reseals only matching prior installation receipts, and verifies the result before commit. Unexpected definitions, registrations, receipts or an altered prior installation are rejected. Repeating a valid installation is supported.

The new read-only get_imei_search_parts_hold_version() marker returns 20261220-imei-search-parts-hold-1 only when the protected installation receipts, existing prerequisites, reader patch, Office registration, grants and private RLS protection verify. It exposes no IMEI or business data.

## Verification

tools/test-imei-parts-hold-sql.cjs executes the actual SQL267 reader and delivered SQL433 installer in a reduced, disposable PGlite database. Tests cover active/released/previous-job holds, four Lab/Glass statuses, other stages, IMEI2, preserved history/data, existing final custody rendering, role/Office/view boundaries, LF/CRLF, spacing, repeat, malformed prerequisites/registrations, late-failure rollback and verifier protection. This is a local reduced-schema test, not a production database test.

Provide @electric-sql/pglite through Node module resolution or PGLITE_MODULE. Run node tools/test-imei-parts-hold-sql.cjs first. It writes only local evidence under work/imei-parts-hold-tests.

tools/test-imei-parts-hold-browser.cjs uses those real local SQL responses with the existing IMEI Search page and intercepted RPCs in headless Playwright. Supply Playwright through normal module resolution or PLAYWRIGHT_MODULE, and CHROME_BIN if a browser executable must be specified.

## User-run Mac publication

Run the delivered Publish-GreenLoop-IMEI-Search-Pending-Parts.sh in Mac Terminal. It checks the local package, then:

1. If already installed, verifies the exact new marker. Otherwise it verifies the existing prerequisites, copies only the reviewed SQL433 to the clipboard, and opens this GreenLoop project's Supabase SQL Editor in Chrome.
2. The user pastes and runs SQL. Expected result: installed_imei_search_parts_hold_version = 20261220-imei-search-parts-hold-1.
3. Enter returns to the Terminal verifier; Enter alone never authorizes GitHub publication. A missing/failed marker blocks the push.
4. After SUPABASE - VERIFIED, reuse the saved zeeeafridi login, check repository write permission, publish only this task's reviewed files, and verify both published files and the installed backend marker.

The publisher reuses local Git objects, preserves drafts, and displays success/failure/waiting colors. --check is offline preflight only. The agent prepares/tests the script; the user runs SQL and the live publisher.
