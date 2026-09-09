# Implementation Work Report

This file records implementation work, review findings, verification, and current status.

## 2026-09-09 — Dynamic Startup Page and Lock Return

### Status

**Complete — implementation and regression coverage verified; no open findings.**

### Scope reviewed

- Dynamic `/` destination from the first saved Main Navi item.
- Planner fallback when Main Navi settings cannot be loaded.
- Preservation of an interrupted internal route across manual, idle, and authentication-expiry locks.
- Safe post-unlock destination validation and dynamic-default fallback.
- Removal of fixed Notes and Planner post-unlock destinations.
- Affected router, session, settings, API, shell, view, and browser-test paths.

### Implementation assessment

- `router.ts` reuses the settings store and redirects `/` to the first ordered navigation item, with `/planner` as the empty/error fallback.
- The global route guard records `to.fullPath` when an unauthenticated navigation is redirected to `/unlock`.
- `AppShell.vue` records the current `fullPath` when the reactive session state changes to locked, covering manual lock, idle expiry, and API-triggered local lock paths.
- `UnlockView.vue` accepts only matched internal paths and otherwise returns through `/`, allowing the dynamic startup route to resolve the fallback.
- No functional defect was found in the production code.

### Follow-up completed

- Added route-level coverage for a real saved-order load, Settings resolving through `/settings/tags`, and failed-load fallback to Planner.
- Added AppShell coverage for preserving the interrupted `fullPath` when the shared session state becomes locked. Existing session and planner-store tests cover idle and authentication-expiry state transitions without duplicating the shell assertion per source.
- Added table-driven coverage for missing, external, `/unlock`, repeated-array, and unmatched redirect values.
- Updated the portrait Notes E2E scenario to navigate through the visible mobile dialog.
- Removed the Tracker E2E test's obsolete post-unlock navigation click because `/tracker` is now restored directly.
- Scoped the note mouse-drag E2E scenario to desktop Chromium because it explicitly forces a 1200×900 desktop viewport; the separate portrait Notes scenario continues to run in both projects.

### Independent critic review

- A separate critic agent reviewed the complete diff after implementation and verification.
- No production correctness, security, regression, or test-validity issues were found.
- The deliberate mobile skip was accepted because the skipped test is desktop-specific and mobile behavior remains covered by the portrait scenario.

### Plan coverage

| Scenario | Status |
| --- | --- |
| First saved Main Navi item opens from `/` | Covered with `/schedule` |
| Settings first resolves to `/settings/tags` | Covered |
| Settings-load failure falls back to Planner | Covered at route level |
| Manual lock returns to interrupted page | Covered through the shared lock watcher |
| Idle expiry returns to interrupted page | Covered through session expiry and the shared lock watcher |
| Authentication expiry returns to interrupted page | Covered through API-expiry and the shared lock watcher |
| Fresh unlock uses dynamic `/` fallback | Covered |
| Unknown route falls back safely | Covered |
| External, `/unlock`, repeated, missing, or unknown redirect falls back safely | Covered |

### Verification

- `npm test`: **passed** — 172 tests: 17 shared, 29 API, and 126 web.
- `npm run typecheck -w apps/web`: **passed**.
- `npm run build`: **passed**.
- `npm run e2e`: **passed** — Chromium 8 passed; mobile 7 passed with the desktop-only drag scenario deliberately skipped.
- `git diff --check` and `git diff --cached --check`: **passed**.

### Files reviewed

- `apps/web/src/router.ts`
- `apps/web/src/components/AppShell.vue`
- `apps/web/src/views/UnlockView.vue`
- `apps/web/src/tests/settingsRoutes.test.ts`
- `apps/web/src/tests/unlockView.test.ts`
- `apps/web/src/tests/appShell.test.ts`
- `tests/e2e/notes.spec.ts`
- `tests/e2e/planner.spec.ts`
- `tests/e2e/tracker.spec.ts`

### Next action

None.
