# HPA-1383 — Fail fast for interactive chat thread mutations

Date: 2026-12-06  
Linear: [HPA-1383](https://linear.app/cwchanap/issue/HPA-1383/chat-thread-renamedelete-mutations-can-hang-silently-when-offline-or)  
Reviewed main: `198953a34214c7827264b4ada136f5b3b6169e0a`  
Status: design proposal; implementation and verification pending.

## Objective and scope

A user renaming or deleting a saved web chat thread must not be left with a silently paused mutation when offline or when a failed request encounters a hidden tab. Surface the existing failure notification and restore usable controls without waiting for reconnect. This also applies to changing a saved thread's model, because it uses the same PATCH composable. Keep the existing layout, optimistic title/model cache behavior, delete confirmation, session/operation isolation and successful API contracts.

No API, DynamoDB, CDK, native/mobile/extension changes, global retry-default changes, offline mutation outbox, new notification system, shared mutation abstraction, or new assets. No dependency upgrade. One PR including this spec, implementation, tests and acceptance evidence.

## Evidence from current main

- `packages/common/src/config.ts`: shared client retries mutations once; default network mode is online. Do not change defaults for other features.
- `apps/vela/src/composables/queries/useChatThreads.ts`: PATCH and DELETE inherit defaults; the existing save mutation explicitly uses always/no-retry and is the regression pattern. PATCH is shared by sidebar title and saved-thread model changes. It has a per-user/session/thread request queue and issue-order cache settlement, field-scoped optimistic writes/rollbacks, confirmed baselines, staleness fences and slot release on final onSettled. DELETE removes the row only after success and invalidates the initiating user's list. Both invalidate without awaiting a potentially paused list refresh.
- `apps/vela/src/pages/chat/AIChatPage.vue`: onRenameThread catches and notifies; saved-model handler notifies and releases modelPatchPending in finally; deleteThread owns isDeleting, dialogGen, pendingDeletes and cleanup in finally, with operation/session guards. Do not replace them or loosen stale-operation suppression.
- `apps/vela/src/services/chatHistoryService.ts`: existing authenticated PATCH/DELETE via httpJsonAuth. `apps/vela/src/utils/httpClient.ts` already imposes a 30-second fetch/JSON timeout after authentication; it is not an end-to-end auth or browser-suspension deadline. The queue comment claiming no HTTP timeout is outdated. This ticket removes TanStack pause, not every possible hung auth/transport promise.
- `apps/vela-api/src/routes/chat-history.ts`: PATCH can advance updatedAt; model PATCH clears lastLlmAt and advances the request watermark. Repeat DELETE after a completed tombstone returns 404. Neither is safe to describe as a strictly idempotent success. A lost response cannot prove the server did not apply the mutation.
- Lockfile pins @tanstack/query-core and @tanstack/vue-query to 5.108.4. Verified the exact release tag: [retryer.ts](https://github.com/TanStack/query/blob/%40tanstack/query-core%405.108.4/packages/query-core/src/retryer.ts#L183-L188) and [retry decision / delay](https://github.com/TanStack/query/blob/%40tanstack/query-core%405.108.4/packages/query-core/src/retryer.ts#L253-L279): canStart uses canFetch (online check bypassed by always); canContinue requires focus even with always. A rejected attempt with retry disabled rejects before entering retry delay/pause. [queryClient.ts](https://github.com/TanStack/query/blob/%40tanstack/query-core%405.108.4/packages/query-core/src/queryClient.ts#L847-L852) resumes mutations only when online; refocus alone while offline cannot recover the paused mutation. A retry predicate that checks focus/online when the first failure occurs still has a race during retry delay. The broader [network-mode docs](https://tanstack.com/query/latest/docs/framework/vue/guides/network-mode) are insufficient to establish this focus detail; use the pinned implementation and regression tests.

## Decision

| Operation | networkMode | retry | Reason |
| --- | --- | --- | --- |
| PATCH title/model | always | false | Start even if TanStack considers the browser offline, reject rather than wait; model and ordering side effects make automatic replay undesirable. |
| DELETE | always | false | Same settlement guarantee; repeat DELETE after commit may return 404 and misreport a successful deletion. |
| Save and all other mutations | unchanged | unchanged | Save already uses always/false. Other features are out of scope. |

Add the two options locally to useUpdateThread and useDeleteThread. Use the existing TanStack onlineManager to fail an already-offline dispatch with a normal Error before invoking the service (after the existing queue predecessor and stale-session check for PATCH; directly in DELETE's mutationFn). This avoids waiting on authentication for an obviously offline dispatch and is not a replacement for actual fetch failure handling. OnlineManager is a hint: a request attempted while it reports online can fail normally. Do not queue offline intent for later replay. An existing same-thread queue still serializes already-issued intents; its slot is not bypassed, and an intent that reaches dispatch after connectivity returns may run as usual. No separate connectivity listener, timeout wrapper, or custom retry loop.

PATCH no longer has multiple attempts within one logical mutation. Keep slot acquisition/release and confirmed/rollback ordering; remove only retry-specific issued.queued/re-entry bookkeeping if redundant after enforcing retry:false, and update comments. Never release before final settlement, swallow an active-session error, or bypass stale-session fence. Both same-thread and different-thread operations remain independent as before. A failed predecessor must release the slot and let a later legitimate operation progress; a queued stale-session operation must not reach the service. A model PATCH failure must preserve active model/cache evidence and release its lock. Do not await invalidation or add a retry scope.

DELETE retains current success-only cache removal, active-thread reset, pending marker/dialog cleanup and existing notifications. On failure retain the row/transcript, unless existing authoritative query data says otherwise; allow another attempt after reconnect. For a lost response, reload the thread list to reconcile server truth rather than automatically replaying a destructive request or treating any 404 as success. No cross-device reconciliation redesign.

## User-visible behavior

- Already offline: after interaction, existing negative notification, title rollback or delete dialog cleanup; no network mutation when offline at dispatch and no deferred replay on reconnect.
- In-flight failure: a request started online and rejected after hiding/disconnecting settles with the original error and does not enter TanStack's pause state. On immediate refocus while still offline, the existing error feedback and unlocked controls are observable; no requirement to display a persistent toast after arbitrary time in a suspended tab.
- Online success: existing rename/delete/model selection behavior is unchanged. Manual new intent after reconnect is supported; no automatic retries.
- Stale session or superseded operation: retain existing suppression rules and avoid notifying or resetting the wrong chat. Do not claim definite server failure for a lost response; the existing generic failure toast indicates no confirmation, and server truth can be refreshed.

## Acceptance overview

Prove the initial offline start and failure-after-disconnect/hidden/refocus-still-offline cases against production-equivalent mutation defaults, with bounded test deadlines, exact service attempt counts, no paused mutations/reconnect replay, rollback and release of pending UI/queue slots. Cover shared saved-model path and preserve successful flows, session fences and same-thread order. See implementation plan for unit, browser and MCP acceptance. No UI mockup is attached to the Linear ticket; use baseline/final screenshots on desktop and narrow web viewport. No new native or human acceptance requirement. No backend changes; mocked authenticated browser API interactions are sufficient, with existing backend tests unchanged.
