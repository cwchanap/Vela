# HPA-1323 — secure server-side BYOK credentials

**Status:** implementation design, simplified for the current hobby-project stage  
**Delivery:** three-PR stack; PRs #107 and #108 are merged, and [#106](https://github.com/cwchanap/Vela/pull/106) is PR 3/3

This document replaces the earlier exhaustive version. Detailed historical analysis remains in Git history. The implementation keeps the security boundaries that matter while using a much simpler maintenance-window cutover.

## 1. Goals

- Store user-supplied LLM and TTS provider keys encrypted on the server.
- Never return a saved key to a client after submission.
- Keep LLM and TTS credentials independent, even when they use the same provider.
- Resolve keys only in the authenticated backend immediately before provider use.
- Remove legacy plaintext fields without migrating them into ciphertext; users re-enter rotated keys.
- Preserve model/thinking/voice preferences, history, dictionaries, and cached audio.

## 2. Non-goals

- App-funded shared provider keys or billing/quota infrastructure.
- A standalone credential service, per-user KMS keys, Secrets Manager resources, or custom envelope encryption.
- Backward compatibility with raw-key profile/inference contracts.
- Zero-downtime migration, replacement serving tables, GSI type guards, or formal proof of every historical write.
- New providers/models, a broad Settings redesign, or unrelated security hardening.

## 3. Storage and encryption

### LLM

Use `vela-llm-credentials`, keyed by:

- partition key: `user_id` — verified Cognito subject;
- sort key: `provider`.

Each item stores KMS ciphertext, timestamps, and revocation-generation metadata. Status reads return only configured-provider metadata and generation values.

### TTS

Keep one independent encrypted credential in the existing `vela-tts-settings` row beside provider, model, and voice. This keeps replacement of provider/key/model/voice in one atomic DynamoDB update without a cross-table transaction.

### KMS

Use one customer-managed symmetric KMS key for the environment. Encrypt and decrypt with the exact non-secret context:

```text
app=vela
userId=<cognito-sub>
purpose=llm|tts
provider=<provider-id>
```

Trim submissions and enforce KMS's 4,096-byte plaintext limit. No plaintext cache, custom ciphertext format, shared fallback, or browser AWS permission is allowed. The backend fails closed when the KMS key configuration is absent.

## 4. Authentication and API boundary

All credential operations require Cognito authentication and derive ownership from `c.get('userId')`. No endpoint accepts a caller-supplied user ID.

### LLM operations

- status: list configured providers and revocation generations;
- save/replace: submit a new key plus the already loaded expected generation;
- remove: remove ciphertext and advance the generation, including for an absent slot.

### TTS operations

- settings/status: provider, model, voice, `hasApiKey`, and generation only;
- selection read: non-secret provider/model/voice metadata for playback/settings fallback;
- key-bearing save: expected generation is required and provider/key/model/voice are updated atomically;
- settings-only save with blank key: retain only an existing ciphertext for the same provider;
- remove: advance generation and remove ciphertext while retaining provider/model/voice.

Credentials are submitted only through explicit save/replace actions. Saved keys are never returned, revealed, exported, or included in ordinary profile, chat, dictionary, or TTS requests.

## 5. Revocation and concurrency semantics

The server-side generation is a small revocation fence:

- a key-bearing save succeeds only when its expected generation still matches;
- a confirmed remove advances the generation, so an earlier-generation save cannot later commit;
- a stale save returns conflict and is never auto-replayed;
- same-generation concurrent saves remain last-commit-wins;
- ambiguous network outcomes remain unknown to the client;
- a provider request that already acquired plaintext may finish after removal.

The client captures user, session generation, slot generation, and draft synchronously for each key-bearing click. It must not fetch a generation and later bind it to an earlier click. Pending callbacks from an old account/session cannot clear a newer draft or report a misleading result.

This fence protects normal application races. It is not used as formal proof for the one-time production maintenance cutover.

## 6. Feature integration

- Chat and dictionary analysis resolve the selected LLM provider key using the Cognito subject before any upstream request; analysis resolves it before opening SSE.
- TTS checks the existing S3 cache before decrypting. Uncached generation decrypts immediately before the provider request.
- Cached audio retrieval remains available after key removal.
- Missing credentials produce actionable configuration errors and no shared paid fallback.
- Provider adapters keep their existing internal key arguments; raw keys disappear only from public/client contracts.

## 7. Profile and validation boundary

- Remove `keys` from shared/client `LlmPreferences`.
- Reject `preferences.llm.keys`, `preferences.llm_keys`, and inference-body `apiKey` explicitly with fixed safe errors.
- Read old profile rows leniently but project only non-secret thinking/default-model preferences.
- Profile GET/PUT responses must never return raw malformed stored preferences or secret fields.
- If a committed profile update cannot be fully sanitized, return a safe incomplete projection and make the client refetch before another preference write.
- Do not log raw Zod errors, submitted keys, request bodies, SDK/provider messages, ciphertext, or stored provider sentinels.

## 8. Client and Settings behavior

- Keep separate LLM provider cards and the existing TTS section.
- Show configured, missing, loading, and retry/error states.
- Inputs are empty replacement drafts; an eye toggle reveals only the unsaved draft.
- Save/replace and remove are explicit.
- A failed save keeps the draft; a successful save clears it only if the user has not typed a newer value.
- Model selection remains visible when its credential is missing or status is temporarily unknown; the UI does not silently switch defaults.
- Key Settings sections by user/session generation so account changes drop drafts while retaining signed-out guidance.
- Raw keys stay in component-local variables and short-lived service calls, not profile state or retained query-mutation variables.

## 9. Legacy cleanup

Provide a dry-run-by-default, idempotent script that requires explicit region, account, profile table, and TTS table. It performs only conditional targeted `REMOVE` operations for:

- `preferences.llm.keys`;
- `preferences.llm_keys`;
- TTS `api_key`.

It preserves unrelated data, timestamps, `preferences_version`, new ciphertext, and revocation tombstones. Before merge, exercise the complete round trip only against uniquely named DynamoDB Local fixture tables.

## 10. Simplified production cutover

The owner approves a bounded-risk maintenance window because Vela is a personal hobby project with no real users.

Assumptions:

- one operator;
- no intentional direct DynamoDB writer outside the application and cleanup tool;
- no intentional asynchronous Lambda source;
- brief downtime and fix-forward are acceptable;
- provider keys can be rotated and re-entered.

Procedure:

1. record the current `vela-api` reserved-concurrency state;
2. set reserved concurrency to `0` and verify;
3. stop known clients and wait 120 seconds;
4. merge/deploy the strict implementation while concurrency remains `0`;
5. verify the new table/KMS/runtime configuration;
6. cleanup dry-run → apply → dry-run;
7. restore concurrency, rotate/re-enter keys, and run deployed acceptance.

The wait is an operational margin, not formal distributed-settlement proof. The owner accepts that residual risk. Do not pursue GSI type guards, replacement tables, or AWS Support clarification for this ticket.

Never roll back to plaintext-reading or plaintext-writing code. Keep the API throttled and fix forward if deployment or cleanup fails.

## 11. Acceptance criteria

### Before merge

- focused common/API/web/mobile/CDK tests pass;
- API compile, root typecheck, lint, and production builds pass;
- mocked browser E2E covers save/replace/remove, account/session changes, Chat/dictionary availability, secret-free requests, cached audio, and failure recovery;
- DynamoDB Local cleanup dry-run/apply/dry-run reports zero remaining legacy fields and preserves unrelated data;
- MCP inspects Settings/model-picker screenshots at desktop and narrow widths. No mockup is attached, so use screenshot visual checks against the existing UI.

### After deployment

On one web platform through MCP:

- save and use one LLM key in Chat or dictionary analysis;
- save and use a separate TTS key for uncached generation/playback;
- reload and verify metadata-only configured state and empty inputs;
- replace/remove each purpose independently;
- verify normal profile/settings/inference traffic never returns a saved key;
- verify the final cleanup dry-run reports zero active legacy fields;
- inspect saved, missing, replace, remove, loading, and error visuals.

One platform is sufficient. No native-device or human acceptance gate is required.

## 12. References

- [Remaining delivery plan](../plans/2026-11-24-hpa1323-server-byok-credentials.md)
- [Maintenance cutover decision](../2026-11-29-hpa1323-cutover-feasibility.md)
- [Cutover and cleanup runbook](../runbooks/2026-11-24-hpa1323-legacy-api-key-cleanup.md)
- [Implementation handoff](../2026-11-27-hpa1323-implementation-handoff.md)
