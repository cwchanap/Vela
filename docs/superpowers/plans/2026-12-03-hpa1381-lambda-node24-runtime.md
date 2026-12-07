# HPA-1381 — Single-PR implementation plan

Date: 2026-12-03
Updated: 2026-12-07 (review feedback; main `198953a`)
Status: Proposed; implementation and deployment pending.
Linear: https://linear.app/cwchanap/issue/HPA-1381/upgrade-api-lambda-off-deprecated-nodejs-20-runtime
Design: [Runtime and origin design](../specs/2026-12-03-hpa1381-lambda-node24-runtime-design.md)

## 1. Align runtime, build and test toolchain

- [ ] Sync with current main; inspect latest ticket/reviews. Install with `bun install --frozen-lockfile`. Use a supported exact Node 24 LTS patch for `.node-version`; confirm Node on PATH is the pinned major. No unrelated dependency changes.
- [ ] In `packages/cdk/lib/api-stack.ts`, export `API_LAMBDA_RUNTIME = Runtime.NODEJS_24_X` and use it for vela-api. Keep function identity, configuration and handler.
- [ ] In `packages/cdk/package.json`, set `lambda:build` to target node24, remove `--external:@aws-sdk/*`, keep the same CommonJS artifact path and flags. Build shared common and the actual Lambda asset with `bun --cwd=packages/common run build` and `bun --cwd=packages/cdk run lambda:build`. Resolve real packaging failures only; no speculative layers, broad externals or size audit.
- [ ] In `packages/cdk/test/api-stack.test.ts`, find the synthesized vela-api Lambda, assert Runtime matches the exported runtime and Handler is index.handler; derive the major from the runtime name and check both the esbuild target in package.json and repo .node-version. Use paths relative to the test, not process cwd. Require valid parse results; mismatches fail rather than silently skipping.
- [ ] Add `packages/cdk/test/lambda-bundle.test.ts` as a regular Bun CDK test. Copy the real dist/lambda/index.js into an isolated mkdtemp directory and write a small CommonJS Node driver (no workspace imports). Invoke via spawnSync with timeout and explicit synthetic env allowlist: required production-like config, valid-format Cognito pool ID, web/mobile client IDs, AWS region, AWS_EC2_METADATA_DISABLED=true; no inherited AWS credentials, NODE_PATH or NODE_OPTIONS. Assert the child reports the expected runtime major, verifier initialized, root handler returns 200 and expected Vela API welcome text, and missing-auth GET /api/chat-history/threads returns 401. Use v1 API Gateway events; no network or providers. Fail on missing asset, module, incorrect result or exit; clean temp directory in finally. Use real Node, not Bun's Node compatibility version.
- [ ] Update stale Node 20 references in `apps/vela-api/test/routes/my-dictionaries-lambda.test.ts` and its `lambda-sse-entry.ts` fixture; retain byte-stream and unencoded SSE assertions. The API and CDK jobs already consume .node-version; CDK tests run after lambda:build. No new CI step.

## 2. Replace website origin

- [ ] Replace the S3Origin import and constructor with S3StaticWebsiteOrigin in `packages/cdk/lib/static-web-stack.ts`. Do not change other origin, bucket, routing or cache configuration.
- [ ] In `packages/cdk/test/static-web-stack.test.ts`, resolve the default behavior's TargetOriginId and assert that origin targets the bucket website domain and is http-only. Use existing synth helper. The reviewer reported equivalent synthesized origin templates; no dual-template fixture or migration branch.

## 3. Pre-merge checks

- [ ] Run targeted `bun --cwd=apps/vela-api run compile` (not covered by root typecheck). Run the targeted CDK/real-Node SSE tests while implementing; mark ready when implementation is complete and verify Build & Lint, Unit Test and E2E Tests are green on the final head via GitHub MCP, including cdk-tests and api-tests and no required skipped cases. Do not repeat all CI commands manually. No workflow additions.
- [ ] Build assets and run the normal read-only CDK diff/synth against deployed stacks with the same account, region us-east-1 and real deployment config (not placeholder OAuth values for the live diff). Expect only runtime and Lambda asset changes for ApiStack and no semantic VelaStack changes; inspect any ordinary rebuilt SPA asset hash change. No unrelated stack changes, replacement, permission or routing changes. Relevant Node 20/S3Origin warnings must disappear. Stop on unexpected infrastructure diff and fix within the narrow scope; do not add a separate baseline template process.
- [ ] Immediately before merge (which auto-deploys), confirm no active/pending competing deploy or BYOK maintenance window. Read `aws lambda get-function-concurrency --function-name vela-api --region us-east-1`: reserved concurrency absent or positive, never 0. GET the deployed WebsiteOrigin's /api/chat-history/threads without auth and require 401 JSON (not 429, HTML or 5xx). Check /api/internal/dsql-health and record status as the baseline. No HPA-1323 cleanup evidence/closure gate or concurrency mutation. If the limited window check cannot pass or access is missing, keep unmerged.

## 4. Merge, deploy and MCP E2E

- [ ] Merge the implementation in this PR only after section 3. Observe normal serialized Deploy run for the merged SHA via GitHub MCP. Verify deployed Lambda: `aws lambda get-function-configuration --function-name vela-api --region us-east-1 --query '{Runtime:Runtime,State:State,LastUpdateStatus:LastUpdateStatus}'` returns nodejs24.x, Active, Successful. Use only safe fields.
- [ ] Through deployed WebsiteOrigin (use stack output, not the API stage URL), verify deep link /settings returns HTML (SPA), one actual referenced hashed JS asset returns 200, and unauthenticated /api/chat-history/threads returns 401 JSON. Use browser/Playwright MCP to capture and inspect one rendered login or stable app screenshot at a normal viewport for missing assets or obvious layout regression. No mockup, required pre-merge visual capture, authenticated baseline, or native/human acceptance.
- [ ] Run the existing chat-history scenario against the actual deployed backend using MCP and an existing accepted production web session: POST /api/chat-history/save with a unique disposable ThreadId and user message (use current request schema from `apps/vela/e2e/api.spec.ts`), GET /api/chat-history/threads and /api/chat-history/messages?thread_id=... to assert persisted ID and message, DELETE /api/chat-history/thread/:id and assert disappearance/404. Ensure cleanup of only the test-created ID in finally if needed. No provider call or new runner.
- [ ] Note why the unmodified spec is not a production runner: `api.spec.ts` expects a Lambda welcome response at API_BASE_URL/ and uses AdminInitiateAuth on the dedicated test client; `api-stack.ts` exposes only /api and /api/{proxy+}, and production auth-impl.ts accepts the web/mobile client IDs only. Keep existing local/CI spec unchanged; do not point it at production and accept auth skips or alter Cognito audiences. Use the MCP flow above, not a new test-client or token bridge. No redundant HPA-824 profile or BYOK metadata assertions.
- [ ] GET /api/internal/dsql-health again; require success if healthy before, record any pre-existing failure explicitly and investigate regressions. Review accessible Lambda logs for init/module errors. No KMS encrypt/decrypt, LLM or TTS provider exercise required; disclose this coverage gap.
- [ ] Record safe SHA/runtime/status, CI/Deploy links, diff, window check, live request outcomes and screenshot evidence on PR/Linear. Do not log tokens, key values, credentials or commit generated artifacts. Leave issue open if mandatory checks are blocked or fail.

## Acceptance

- [ ] Runtime, esbuild target and actual Node executable/host major agree at 24; isolated real bundle and SSE regression pass. Existing CI passes and API compile succeeds.
- [ ] CDK diff/synth confirms intended maintenance only, website endpoint and routing preserved, targeted warnings gone.
- [ ] Limited pre-merge deployment window check passed, expected SHA deployed and runtime active. Actual authenticated deployed chat-history write/read/delete and cleanup, unauthenticated and SPA routing/asset smoke and DSQL comparison completed via MCP.
- [ ] One deployed screenshot inspected via MCP; no visual or asset regression apparent. No native/human acceptance. Record coverage limits and close HPA-1381 only once required evidence is complete.

If validation fails, fix forward or revert this PR while the previous runtime remains supported. No BYOK cleanup/rollback work, new CI framework, staging stack or separate implementation PR.
