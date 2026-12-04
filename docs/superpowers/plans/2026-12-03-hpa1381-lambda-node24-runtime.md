# HPA-1381 — Single-PR implementation plan

Date: 2026-12-03
Status: Proposed; no implementation or deployment in this planning commit.
Linear: https://linear.app/cwchanap/issue/HPA-1381/upgrade-api-lambda-off-deprecated-nodejs-20-runtime
Design: [API Lambda runtime and origin design](../specs/2026-12-03-hpa1381-lambda-node24-runtime-design.md)

## 0. Establish a clean baseline

- [ ] Sync this draft branch with current main before coding, particularly the merged HPA-1323 changes; inspect the latest ticket/comments.
- [ ] From the root: `bun install --frozen-lockfile`, `bun --cwd=packages/common run build`, `bun --cwd=packages/cdk run lambda:build`.
- [ ] Run the existing CDK tests and synth on the baseline. Use an identical real SPA build or temporary nonempty SPA fixture through CDK_SPA_DIST_PATH for both template syntheses; no committed generated files. Use the existing synth placeholder OAuth path only for local synth. Record the target region us-east-1 and relevant warnings; record deployed baseline runtime and website/API smoke if AWS credentials are available.
- [ ] Confirm the installed CDK exposes Runtime.NODEJS_24_X and S3StaticWebsiteOrigin. The pinned CDK is expected to suffice. No unrelated dependency updates.

## 1. Runtime and actual bundle

- [ ] In `packages/cdk/test/api-stack.test.ts`, add a named vela-api resource assertion for Runtime: nodejs24.x and Handler: index.handler. Observe the test fail before the runtime change.
- [ ] In `packages/cdk/lib/api-stack.ts` change NODEJS_20_X to NODEJS_24_X only.
- [ ] In `packages/cdk/package.json` change the actual lambda:build esbuild target to node24 and remove the AWS SDK external wildcard, retaining --bundle, --platform=node, --format=cjs and dist/lambda/index.js. Verify the resulting artifact remains within the Lambda uncompressed ZIP limit of 250 MB (and existing S3 asset deploy path); no runtime dependency on workspace node_modules.
- [ ] Add a focused `packages/cdk/test/lambda-bundle-smoke.cjs` (or equivalently small script outside Bun test discovery) to load an isolated copy of the actual index.js from a temp directory using Node 24, with NODE_PATH unset and synthetic production-like env; assert the handler exists and awaits a v1 API Gateway event. Verify root handler welcome body (direct handler invocation) and unauthenticated GET /api/chat-history/threads returns 401, including appropriate requestContext/headers. No AWS calls, credentials, network requests or real provider costs. Fail on incorrect Node major or missing module/handler, nonzero exit, timeout, or incorrect status. Clean temporary outputs in finally. Use the actual esbuild bundle, not the unrelated Bun development build. Prefer no new dependencies.
- [ ] In the existing `.github/workflows/build-lint.yml` build-and-lint job, reuse the built Lambda asset and existing Bun; add a small targeted setup-node step for 24.x and run the isolated bundle smoke plus existing dictionary SSE regression in that Node environment. Place these after other host-toolchain-dependent checks or restore the repository Node pin if subsequent checks require it. No extra matrix/job. Existing draft skip behavior is unchanged; explicitly run the job or mark ready only once implementation is complete to get final-head evidence.
- [ ] Update stale Node 20 references in `apps/vela-api/test/routes/my-dictionaries-lambda.test.ts` and `apps/vela-api/test/fixtures/lambda-sse-entry.ts` to describe current runtime/real Node test. Keep existing byte-stream and raw SSE assertions. Run `bun --cwd=apps/vela-api test --isolate test/routes/my-dictionaries-lambda.test.ts` with node --version showing 24.x on PATH. Do not count Node 22 or Bun-only tests as runtime-equivalent.

## 2. Behavior-preserving origin replacement

- [ ] In `packages/cdk/test/static-web-stack.test.ts` assert the default behavior's TargetOriginId resolves to the S3 website endpoint with CustomOriginConfig.OriginProtocolPolicy = http-only, viewer HTTPS redirect, existing SPA rewrite association, website index/error settings, and no OAI/OAC resource introduced. Assert both api and api/* behaviors point to the existing API origin with caching disabled, all methods, and the existing origin request policy. Prefer existing synth helper and focused assertions, not giant snapshots.
- [ ] In `packages/cdk/lib/static-web-stack.ts` replace the S3Origin import and construction with S3StaticWebsiteOrigin. Do not change website bucket properties, identifiers, policies or other behaviors.
- [ ] Compare synthesized base/current templates using identical config; normalize only expected asset hash/runtime changes. Check all stack logical IDs, routing and IAM remain stable. If equivalence fails, stop the origin change, document why and keep the runtime task small; explicitly track the origin follow-up rather than silently changing behavior.

## 3. Pre-merge validation

Run from root using the existing Bun workspace tooling:

- [ ] `bun --cwd=packages/common run test:unit`
- [ ] `bun --cwd=apps/vela-api run compile`
- [ ] `bun --cwd=apps/vela-api run test:unit`
- [ ] `bun --cwd=packages/cdk run lambda:build`
- [ ] `bun --cwd=packages/cdk run test:unit`
- [ ] `bun --cwd=packages/cdk run cdk:synth` (provide real SPA assets or CDK_SPA_DIST_PATH fixture; existing local OAuth placeholders). Verify ApiStack template runtime and no relevant Node 20/S3Origin warnings; check VelaStack template behavior.
- [ ] `bun run lint`, `bun run typecheck`, `bun run build` using the existing CI synthetic production env generation for web/mobile if needed. Check targeted Node 24 smoke and dictionary SSE regression as above.
- [ ] `bun --cwd=apps/vela run test:e2e:mocked`; existing unauthenticated E2E job must pass. Inspect workflow logs/results via GitHub MCP on final implementation head; check no skipped required cases. Do not treat the mock or local Bun server as deployed backend acceptance.
- [ ] Verify a normal CDK diff against deployed stacks before merge using the existing AWS context (no replacement or unrelated IAM, routing or data changes). If AWS context isn't available, note it and don't assert a real diff was performed.
- [ ] Confirm only scoped files and documentation changed. No lockfile changes unless necessary to resolve an actual packaging failure; no checked-in artifacts, no new frontend or native code.

## 4. Deployment and MCP E2E (after normal merge/deployment, no second PR)

- [ ] Check HPA-1323 deployment/cleanup state and live function concurrency/health. Do not deploy during the BYOK maintenance throttle; coordinate normal serialized deploy, do not reset concurrency yourself as part of this change.
- [ ] Observe existing Deploy workflow for merged SHA and successful CloudFormation completion using GitHub MCP. In us-east-1 obtain only safe fields from `aws lambda get-function-configuration --function-name vela-api --region us-east-1 --query '{Runtime:Runtime,State:State,LastUpdateStatus:LastUpdateStatus}'` or equivalent deployed evidence; require nodejs24.x, Active, Successful. Do not log environment variables.
- [ ] Use browser/Playwright MCP on the deployed WebsiteOrigin (default https://vela.cwchanap.dev). Verify login page/deep-link reload and static JS/CSS assets served through CloudFront. Check that GET /api/chat-history/threads without auth returns 401 from the deployed API rather than HTML or 5xx.
- [ ] Authenticate with an existing valid session or existing configured test account. Use the real web app/API to fetch the profile/due count and read BYOK credential metadata; assert expected successful responses, no secret fields returned. Make a uniquely identified disposable chat thread via POST /api/chat-history/save, read it via /api/chat-history/threads and /api/chat-history/messages, and delete it with DELETE /api/chat-history/thread/:id. Re-read to confirm removal. Use the server's current authenticated request schema, not old client key fields; no provider call is required for this write/read/delete E2E. Ensure only the disposable test thread is deleted even on assertion failure.
- [ ] Check /api/internal/dsql-health before/after if healthy at baseline, since the DSQL connector and signer are in the bundle. If there was a pre-existing DSQL failure, record both results, do not label the route passed. Existing safe BYOK credentials may support additional real chat and uncached TTS smoke if available; no secret entry, provider spending, or HPA-1323 cutover repetition is required solely for this ticket. Record optional coverage honestly.
- [ ] Through MCP inspect baseline/after web screenshots at matching viewport (login and stable authenticated page such as Home/Settings), no mockup attached; confirm no missing assets, clipping, layout or navigation regression. Check console/network and accessible Lambda logs for init/module/runtime errors. Use one web platform only; no native or manual/human acceptance.
- [ ] Attach safe evidence to the same PR/Linear issue: deployment SHA, workflow run link, runtime/status, actual endpoint assertions, screenshots/artifact links, and limitations. Never include tokens, API keys, test account credentials or generated artifacts in git. Keep issue open if mandatory deployed smoke is blocked by auth/AWS access or an actual failure.

## Acceptance checklist

- [ ] Production Lambda configuration is nodejs24.x; actual deployment asset runs under Node 24 in isolation; runtime SDK imports resolved from packaged locked dependencies.
- [ ] CDK unit tests and synth pass, targeted warnings gone; CloudFormation preserves function identity and website origin behavior without replacement.
- [ ] API compile/unit, lint/build, existing browser regression and actual deployed API read/write/cleanup E2E pass, verified through MCP.
- [ ] SPA routing/static assets and screenshot visual parity against existing layout pass through MCP. No UI mockup, native run or human acceptance required.
- [ ] Successful normal deployment verified, no unrelated schema/permission changes, no secrets in evidence, and no outstanding required acceptance. Single PR remains the delivery vehicle.

## Failure handling

If deploy fails, inspect normal CDK/Lambda diagnostics and fix forward; if necessary restore only the previous infrastructure runtime/asset while AWS still accepts it, never revert the merged BYOK application changes or restore plaintext credential behavior. Do not mark done on CI-only or mocked evidence.
