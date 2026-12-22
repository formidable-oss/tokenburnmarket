# ADR 0011 — Corrections apply to everyone

Accepted 2026-12-22. Adds to ADRs 0006 and 0009.

## Context

When the rules of ADR 0009 went live, several builders lost 21 December because nothing on their machines recorded responses yet. One of them sent a migration that wrote that day's totals for their own account. The numbers came from local files, which ADR 0009 no longer accepts, and the other builders would have kept their gap. Boards, credits and markets all read those rows.

## Decision

- No migration, script or manual query adds or raises usage, credits or scores for a named builder, device or row.
- A correction selects rows by their state, such as a failed check that no longer exists, and treats every builder that matches alike. Migration 0010 is the model.
- Usage that was never accepted is not restored from local totals. If a rule change costs people a day, either everyone affected gets the same remedy through an ADR, or nobody does.
- An admin can still keep out or invalidate a single row through review. That path is audited and never adds usage.

## Enforcement

`apps/web/src/db/migration-guard.test.ts` reads every migration and fails when one names a builder or an id, or writes literal values next to a score table. It runs in CI and before `db:migrate` applies anything. It catches an honest mistake and not a disguised one, so migrations that touch scores still need a careful review.
