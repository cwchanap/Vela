# HPA-1383 — Fail-fast mutation defaults and chat thread settlement

Date: 2026-12-06  
Linear: [HPA-1383](https://linear.app/cwchanap/issue/HPA-1383/chat-thread-renamedelete-mutations-can-hang-silently-when-offline-or)  
Reviewed main: `198953a34214c7827264b4ada136f5b3b6169e0a`  
Status: implemented and validated.
Reviews: [first review](https://github.com/cwchanap/Vela/pull/117#pullrequestreview-6212511154), [latest review](https://github.com/cwchanap/Vela/pull/117#pullrequestreview-6212837407).

## Objective and scope

Renaming, deleting or changing the model of a saved web chat thread must not silently pause an interactive mutation when offline or when a failed request encounters a hidden tab. Reuse existing notifications, rollback and lock cleanup. Fix the underlying shared TanStack mutation defaults once rather than adding the same override to every interactive hook.

This deliberately broadens the original hook-only implementation boundary, not the product/UI scope: other consumers of the shared default now also attempt once instead of silently waiting or automatically replaying a write. Keep all query/read defaults, existing explicit mutation overrides, service contracts, page markup, application-level auth and preference reconciliation logic unchanged. No API, DynamoDB, CDK, native/mobile/extension-specific code, new notification system, outbox, retry loop, connectivity guard, shared mutation abstraction, dependency upgrade or assets. One PR.

## Evidence from current main

- `packages/common/src/config.ts`: shared client retries mutations once with implicit online network mode; `config.test.ts` asserts retry:1. Search for useMutation, setMutationDefaults and resumePausedMutations identified the web hooks in chat, auth, progress, vocabulary and personal dictionaries, no app-owned TanStack mutation hooks in mobile/extension or persisted/resumed mutation workflow. All three bootstraps use createQueryClient; do not claim no shared package impact, but no mobile/extension-specific implementation is warranted. Recheck the consumers on implementation head.
- `useProgressQueries.ts` records game sessions via POST; `useVocabularyQueries.ts` adds flashcards via an idempotent POST (deterministic vocabulary ids plus conditional SRS-progress creation); `useMyDictionariesQueries.ts` optimistically removes entries and rolls back on rejection; `useAuthQueries.ts` signs in/out. Apart from flashcard creation, these existing interactive intents do not request replay. A lost response may have committed a write, so a global automatic retry is a poor default. Existing callers/tests should handle one rejected attempt unless a hook proves and declares operation-level idempotency; audit affected uses and run full common/web and workspace CI. Do not redesign these features or remove their explicit business-level recovery.
- `apps/vela/src/composables/queries/useChatThreads.ts`: PATCH and DELETE inherit defaults; the existing save mutation explicitly uses always/no-retry. PATCH serves both title and saved-model changes and has per-user/session/thread request and settlement serialization, field-scoped optimistic rollback, confirmed baselines, generation fences, and slot release on onSettled. DELETE removes the row on success and refreshes the list on final settlement either way, because a lost response may follow a committed tombstone. Neither should await a potentially paused query refresh.
- `apps/vela/src/pages/chat/AIChatPage.vue`: rename catches and notifies; saved-model handler catches and releases modelPatchPending in finally; deleteThread owns isDeleting, dialogGen and pendingDeletes cleanup with session/operation guards. Existing page tests cover rejection behavior. Leave page code and markup unchanged.
- `apps/vela/src/services/chatHistoryService.ts` uses authenticated PATCH/DELETE via httpJsonAuth; `apps/vela/src/utils/httpClient.ts` already has a 30-second fetch/JSON timeout that starts only after authentication. The queue comment must not describe that as a wall-clock bound for a stalled PATCH. This is not an auth SDK timeout or a browser suspension deadline.
- `apps/vela-api/src/routes/chat-history.ts`: PATCH can advance updatedAt, clear lastLlmAt for model changes and advance the request watermark. Repeat DELETE after completed tombstone returns 404. A lost response is not proof the operation failed on the server.
- Lockfile pins @tanstack/query-core and @tanstack/vue-query to 5.108.4. [Pinned retryer](https://github.com/TanStack/query/blob/%40tanstack/query-core%405.108.4/packages/query-core/src/retryer.ts#L183-L188) uses canFetch at start; always bypasses the online gate. canContinue still requires focus with always. [Retry decision/delay](https://github.com/TanStack/query/blob/%40tanstack/query-core%405.108.4/packages/query-core/src/retryer.ts#L253-L279) rejects before pause when retry is false. [Pinned queryClient](https://github.com/TanStack/query/blob/%40tanstack/query-core%405.108.4/packages/query-core/src/queryClient.ts#L847-L852) resumes mutations only when online. Checking online/focus at first failure in a retry predicate cannot close the later retry-delay race.

## Decision

In `packages/common/src/config.ts` set only mutation defaults:

```ts
mutations: {
  // Interactive writes should settle on failure, not pause/replay on
  // connectivity or focus changes. A lost response may have committed.
  networkMode: 'always',
  retry: false,
},
```

| Consumer | Options / behavior |
| --- | --- |
| useUpdateThread (title and model) | Explicitly pin `networkMode: 'always'` and `retry: false`: offline dispatch must reach the service under any client, and the request queue requires one mutationFn invocation per logical mutation. |
| useDeleteThread | Explicitly pin `networkMode: 'always'`; mutation retry remains disabled by the shared/default TanStack policy. Refresh the initiating list on final settlement, success or failure. |
| useSaveChatMessage | Keep existing explicit always/false and behavior. |
| useAddFlashcardMutation | Keep an explicit `retry: 1`: the vocabulary create is idempotent and a cold-start or lost response converges on the existing row/progress. |
| Other shared-client mutations | Inherit new defaults; no feature code changes. Existing deliberate per-hook/service policies remain authoritative. |
| Queries/reads | Unchanged (including retry:2, focus refetch, reconnect policy). |

Do not add onlineManager.isOnline() checks in mutationFn or at the page handlers. The existing save path already relies on transport/auth rejection. The online flag is not proof of connectivity; a false-offline hint must not prevent a successful reachable service. With always, an offline invocation reaches the service; if it rejects, settle and roll back rather than pause. Authentication refresh can fail offline, and fetch has its existing timeout; a never-settling SDK promise is outside this fix. Existing page-level offline declines for send/retry remain unchanged. No special offline wording.

### PATCH queue invariant

Delete IssuedPatch.queued and the retry-only re-entry branch; unwrap the first-attempt slot acquisition and preserve the predecessor await, staleness check after it, stale placeholder, field ownership and serialized settlement. Explicit retry:false on useUpdateThread is mandatory even with the shared default (a custom client may request retries): a second mutationFn entry for the same variables would otherwise wait behind its own unreleased slot. Bridge onMutate to mutationFn through TanStack's per-mutation callback context, not the caller-owned variables object, so reusing one variables object cannot overwrite another logical mutation's slot release. Retain releaseSlot in onSettled, not per HTTP completion, and keep invalidation non-awaited. Update all retry-specific comments and the timeout comment: the 30-second fetch/JSON timeout starts only after authentication, so a stuck auth refresh or predecessor has no wall-clock bound. Keep other concurrency and session behavior intact, including skipping queued PATCH from a dead session.

### DELETE and ambiguous outcomes

Keep success-only cache removal, current dialog and pending marker cleanup, active-thread reset and notifications. On rejection retain the cached row/transcript, do not treat 404 as success and do not automatically replay. Invalidate the initiating thread list on final settlement either way: the extra read is non-awaited and reconciles the ambiguous case where the server committed the tombstone but the response was lost. Explicit new user intent after reconnect remains supported when the row is still present. No claim of exactly-once server execution.

## Acceptance

Use four deterministic composable cases (PATCH/DELETE × offline start and hidden/offline mid-flight rejection), production createQueryClient defaults, and the existing rollback/order/session tests; retain one page-level delete regression because it owns the most UI state. Adapt retry-dependent tests, including the missed auth test, and assert the shared defaults in common. Keep the custom retry-enabled PATCH queue regression to protect the explicit override. Existing mocked chat-sidebar E2E covers success and responsive behavior; no new Playwright suite or redundant model/page cases. Run affected non-chat regression tests and full CI.

Retain the required MCP web E2E and a lightweight screenshot visual check (no attached mockup, no markup/CSS changes): one browser platform/viewport, existing synthetic authenticated harness, representative failed delete and recovery plus normal rename/delete. Check error feedback, controls, retained row/transcript and layout; no separate baseline screenshot matrix or new screenshot framework. Use existing responsive tests for narrow viewport. No human or native acceptance. See plan for details. Unit, page, mocked-browser, MCP behavior and screenshot evidence are recorded in the plan; workspace validation is recorded there.

Known limits: TanStack settlement is guaranteed only after the underlying auth/transport attempt settles and any existing PATCH predecessor settles. Browser suspension and ambiguous server commit are separate concerns; queries can still pause normally. Do not expand this ticket into a generalized offline architecture.
