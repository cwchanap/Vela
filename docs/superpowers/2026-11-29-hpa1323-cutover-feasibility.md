# HPA-1323 cutover decision — maintenance-window release

**Date:** 2026-11-29  
**Status:** OWNER-APPROVED DIRECTION; NOT YET EXECUTED

This decision supersedes the earlier preliminary feasibility analysis in this file. The previous GSI type-guard, replacement-table, formal settlement-proof, and AWS Support investigations remain available in Git history as rejected research; they are no longer release gates for HPA-1323.

## Decision

Use a short, in-place maintenance window for the BYOK cutover:

1. throttle the `vela-api` Lambda by setting reserved concurrency to `0`;
2. wait 120 seconds, twice the configured 60-second Lambda timeout;
3. merge and deploy the strict server-side BYOK implementation while Lambda remains throttled;
4. run the targeted plaintext cleanup as dry-run → apply → dry-run;
5. restore the previous Lambda concurrency setting;
6. rotate/re-enter the owner's provider keys and complete one deployed MCP smoke and visual check.

The 120-second wait is an operational safety margin, not a mathematical proof that every theoretically ambiguous write has settled. The owner explicitly accepts that bounded residual risk because Vela is a personal hobby project with no real users and brief downtime is acceptable.

## Assumptions behind the simplified direction

- Vela currently has no real users whose active sessions must be preserved.
- There is one operator and no intentional direct DynamoDB writer outside the Vela backend and the cleanup tool.
- The API Lambda has no intentional asynchronous/background event source that must be drained separately.
- No deployment, test agent, browser automation, or manual API client will intentionally write during the maintenance window.
- A failed deployment may keep the app unavailable while it is fixed forward.
- Existing provider keys can be rotated and re-entered after the cutover.

If any of these assumptions becomes false before release, stop and revisit the cutover rather than silently applying this risk decision to a real multi-user system.

## Why the AWS questions are no longer required

The earlier memo asked AWS to clarify whether an index-key type violation could act as an authoritative settlement fence for previously admitted DynamoDB writes. Public documentation does not provide the strong guarantee that memo demanded, and even a positive answer would introduce a GSI backfill, index lifecycle controls, extra rollback rules, and special handling for profile versions.

That machinery is disproportionate here. It also does not improve the implemented credential architecture itself. The selected maintenance window avoids depending on either exploratory GSI:

- no `api_key` type-guard index;
- no `preferences_version` type-guard index;
- no replacement serving tables;
- no AWS Support case as a release prerequisite;
- no attempt to prove every hypothetical direct writer or historical deployment path.

## Residual risks explicitly accepted

- A request accepted immediately before throttling could theoretically finish later than expected.
- An unknown writer outside the stated assumptions could reintroduce data.
- historical backups, browser caches, or logs may retain old plaintext even after active rows are cleaned;
- a bad deployment may require a longer maintenance window.

Mitigations are intentionally simple: stop known clients, verify concurrency is `0`, wait 120 seconds, deploy strict code before cleanup, perform an idempotent cleanup with a final zero-count dry-run, rotate old provider keys, and never roll back to plaintext-reading or plaintext-writing code.

## Release boundary

This decision authorizes the direction and documentation change only. It does not itself execute an AWS change, merge, deployment, cleanup, key rotation, or live provider request. Those operations follow the maintained runbook and normal explicit operator actions.

## Outcome

Candidate A is selected in simplified form: **best-effort in-place maintenance cutover with explicit owner risk acceptance**. Candidates B and C, the GSI guards, and the unanswered AWS questions no longer block HPA-1323.
