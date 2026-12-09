# HPA-1186 — Mobile online due-card SRS review design

Status: proposed, revised following [design review](https://github.com/cwchanap/Vela/pull/124#pullrequestreview-6253616889).
Linear: [HPA-1186](https://linear.app/cwchanap/issue/HPA-1186/mobile-mvpm2-deliver-the-online-due-card-srs-review-flow).
Parent: [HPA-194](https://linear.app/cwchanap/issue/HPA-194).
Companion: [implementation plan](../plans/2026-12-08-hpa1186-mobile-online-srs-review.md).

## 1. Current seams and scope

M1 child issues HPA-207 and HPA-210 are Done; the operator-amended M1 GO allows M2, but the audio adapter decision remains pending. Home already shows authenticated due count; Review remains a placeholder. This is the first online M2 slice, not the offline exit.

| Existing seam | Decision |
| --- | --- |
| `apps/vela-mobile/src/pages/HomePage.vue`, `composables/useDueReviewCount.ts`, `components/home/due-review-view.ts` | Keep count states; add Start Review only in positive state. Home refetches on every mount and window focus. |
| `apps/vela-mobile/src/pages/ReviewPage.vue`, `router/diagnostic-routes.ts`, `router/mobile-navigation.ts`, `layouts/MobileLayout.vue` | Replace existing authenticated Review stub. Reuse pushMobileRoute and shell. Plain router-view, no keep-alive. |
| `apps/vela-mobile/src/services/mobile-srs.ts`, `mobile-api-client.ts`, `mobile-services.ts` | Extend injected SRS service; reuse authenticated JSON transport, bounded timeout, abort and errors. |
| `apps/vela-mobile/src/services/mobile-auth.ts`, `auth/mobile-feature-session-status.ts`, `features/mystery-messenger/useMysteryMessenger.ts`, `useMysteryAudio.ts` | Follow feature-local pure model / async controller convention and generation/ownership checks; no shared runtime helper. |
| `packages/common/src/contracts/srs.ts`, `index.ts`, `keys.ts` | Share only due-card projection and rating constants. Existing unscoped due/progress cache keys must not be used. |
| `apps/vela-api/src/routes/srs.ts`, `src/utils/srs.ts`, `src/dynamodb.ts` | Existing authenticated GET due / POST review, server-owned SM-2 and persistence. No production backend change. |
| `apps/vela/src/stores/flashcards.ts`, `components/flashcards/FlashcardCard.vue` | Reference four rating values and ruby/rt presentation; no web Pinia/UI import. |

Deliver: up to ten due cards, JP→EN reveal, local furigana toggle, progress, four ratings, saving, confirmed summary, Home return/review again. Fewer than ten cards is valid. Not now: reverse direction, cram, JLPT filtering, pronunciation, daily goal/streak, durable session/outbox, review-event idempotency, realtime cross-client refresh, new assets, native changes, dependencies, API routes/tables or shared review engine.

## 2. Experience

- Home: positive due-count state gets Start Review, using pushMobileRoute(router, '/review'). Zero/loading/cached-error retain existing behavior. The Review tab and Home action both enter the same screen and immediately load a fresh due list when the session is usable. No second confirmation/landing screen.
- Loading, empty and read-error: accessible loading status; one empty state ("No words available for review right now") including all-null vocabulary; Home action. Network/read errors offer Retry (fresh GET). No writes on entry/retry. Use actual usable deck length, not server total.
- Question: progress "1 / 10" (actual deck length), Japanese prompt, ruby/rt reading when available and furigana enabled (default on; local to mounted page). Accessible Reveal answer button; English answer absent from accessible DOM until revealed. Reveal shows translation and Japanese reference; four rating buttons (Again, Hard, Good, Easy) in responsive 2×2 layout.
- Saving: transition synchronously before await; disable all rating actions, keep revealed answer visible and show Saving… until request settles. Confirm advances once, clears reveal for next card, or ends in summary. Any write error stops the run: no next card, no Retry rating, no automatic replay.
- Summary: only confirmed total and counts for each of the four rating values, which sum to the total. No extra accuracy/correctness metric. Back to Home and Review again (fresh GET). Stopped state shows confirmed count and clear uncertainty: "We couldn't confirm whether your last rating was saved. Start a new review when you're connected. Saved ratings remain."
- End session, tab/back exits discard local run; confirmed server writes remain. Pending write may still commit after leaving; aborting observation is not rollback. Use existing navigation helper, no custom gesture or blocking route guard. Sign-out/account switch clears the deck and summary.

Reuse Quasar mobile shell/typography/spacing and q-card, q-btn, q-toggle; 44px minimum action height, wrapped long text, accessible labels/status, no color-only meaning or bottom-nav clipping. No attached mockup; compare with established shell and web flashcard behavior.

## 3. Minimal wire boundary

In `packages/common/src/contracts/srs.ts` add `SRS_QUALITY_RATINGS` (Again=1, Hard=3, Good=4, Easy=5), `SrsQualityRating`, `SrsReviewCard` (id, japanese_word, english_translation, optional hiragana), and `parseSrsDueCards(value): SrsReviewCard[]`; export via index. Parameterize existing record helper's error prefix only where reused; preserve stats error behavior. Web store imports and re-exports its existing rating names/types using these constants. Server continues to accept 0–5.

- `GET srs/due?limit=10`: parse only the consumed items array and each vocabulary object; skip explicit null vocabulary; require nonblank id, japanese_word and english_translation; absent/null hiragana means no reading, malformed nonnull fields reject. Ignore progress and total. No payload owner validation, deduplication or extra cap: JWT-scoped backend queries composite progress key and limits rows already. No independent null-only UI state. If orphaned records ever materially block both clients, fix due selection server-side as a separate issue.
- `POST srs/review`: send only `{ vocabulary_id, quality }`. Existing handler returns HTTP 200 JSON after successful progress update. Treat successful resolution of existing postJson (2xx **and JSON decoding succeeds**) as confirmation; ignore decoded body, no ack shape parser. A malformed/unreadable response body still rejects in MobileApiClient and must stop the run. Do not change transport to bypass this or retry.
- Extend `MobileSrsService` with `getDueCards(options?): Promise<SrsReviewCard[]>` and `recordReview(input: {vocabularyId: string; quality: SrsQualityRating}, options?): Promise<void>` using existing signal/timeout options. No user ID argument, new client or endpoint. Shared parse failures on GET map to invalid_response; existing stats contract unchanged.

## 4. Pure model and async controller

Required feature-local `features/review/model.ts`: pure immutable ReviewRun, with question/revealed/saving/summary/stopped phases, cards/index/confirmed ratings, furigana choice, and functions such as reveal, beginRating, confirmRating, stopRun, selectSummary. Loading/empty/read-error are controller view states, not additional persisted model states. beginRating returns a saving state with captured card and quality or no-op for wrong phase; assign immediately before awaiting. Pure tests cover transitions, counts, one/short/ten-card decks, reveal guard, duplicate begin and confirmation, stopped state. No persistence, Vue, API, SM-2 or generic engine in model.

Required `useOnlineSrsReview.ts`: thin page-owned composable for loading, signal/abort, service calls, reactive model, session watcher and generation token. Load once on mount/first usable session (not repeatedly on refresh), and explicitly on Retry/Review again. If initial auth is recovering, wait for usable state to start; if a live same-user session is transiently recovering, disable new actions without discarding the run. Apply completions only to the still-owned generation; terminal sign-out, owner change (including sign-out and sign-in as same subject) and unmount abort and retire it synchronously. Reuse Mystery Messenger patterns; no new auth system. If gate unmounts, the next mount starts fresh. Deterministic tests cover late resolutions, recovery, exit, account switches, double taps and errors.

Home is unmounted while Review is active. `useDueReviewCount` already uses `refetchOnMount: 'always'` and `refetchOnWindowFocus: 'always'`. Rely on that existing GET stats when returning Home; no QueryClient dependency, mutation invalidation or arithmetic cache updates. Refresh may be temporarily stale if a write is still in flight or the backend has not settled; a later Home remount/focus refresh obtains current state. Do not promise an immediate exact subtraction of the deck size.

### Failure semantics

No mutation retry, offline queue, optimistic progress or batch path. Every write rejection (including timeout/network, 4xx/5xx, auth recovery rejection, or body decode error) stops the owned run and retains only confirmed ratings; one copy/state, no error-class branching. Existing coordinator's single auth refresh/retry on middleware 401 is unchanged: auth rejects before route mutation. New actions require a usable session. An abandoned request may have committed. Fresh GET on explicit restart reconciles with current schedule, but stale GSI results or concurrent requests can expose the same card again; no exactly-once guarantee across runs/clients. Durable event IDs and atomic deduplication belong with the later outbox work.

## 5. Verification and delivery

Common parser/rating, mobile service/model/controller/page/Home, web rating regressions; add API route contract assertions using actual handler outputs in existing srs.test.ts (real-shaped GET fixture through parser; POST successful JSON 200 after update, no ack parser). All error/isolation/duplicate/late-result cases deterministic in unit tests.

One MCP platform: **mobile web in a narrow browser** against the real local API with existing Cognito E2E test account and configured test-account data. Mobile browser normally cannot authenticate because the native Keychain store is unavailable; web's AdminInitiateAuth test client is not the mobile OAuth client. Use a minimal temporary test-only boot composition (existing router/layout/pages/query client and MobileApiClient/MobileSrsService; injected coordinator using a real test-client ID token with the existing local API test-client configuration). No production auth bypass, new test runner, synthetic user, fake backend or DynamoDB Local harness. This validates UI → real API, not native OAuth. See plan for exact setup and acceptance. Use seeded disposable test-account progress only, complete ten, short and empty sessions, verify acknowledged writes and refreshed server stats (aggregate evidence; no per-ID storage audit). Inspect MCP screenshots at ~390×844 and narrower. If real account/API/browser MCP unavailable, record blocked; do not substitute mocks or human acceptance. One draft PR for plan, implementation and evidence.
