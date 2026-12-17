# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Structure

This is a **Turborepo monorepo** containing:

- `apps/vela` - Main Vela Japanese learning app (Quasar/Vue.js)
- `apps/vela-api` - API backend (Hono framework, runs on port 9005)
- `apps/vela-ext` - Browser extension for saving Japanese sentences (WXT/Vue.js)
- `apps/vela-mobile` - iOS-first mobile app (Quasar + Capacitor)
- `packages/cdk` - AWS CDK infrastructure (5 stacks: Auth, Database, Storage, Api, StaticWeb)
- `packages/common` - Shared TanStack Query config and query key factories

## Commands

### Monorepo (from root)

```bash
bun run dev          # Start all dev servers in parallel
bun run build        # Build all packages
bun run test         # Run all unit tests
bun run lint         # Lint all packages
bun run lint:fix     # Lint and fix
bun run format       # Format all packages
bun run typecheck    # Typecheck packages that define a typecheck script (currently @vela/mobile only)
bun run clean        # Clean packages that define a clean script (@vela/mobile, @vela/common)
bun run dev:mobile   # Start mobile web dev server
bun run build:mobile # Build mobile web assets
```

Turbo skips workspaces that lack the requested script. Sibling apps use `compile` (api/ext) or rely on build-time typechecking instead of a root-level `typecheck` script.

### Mobile build env injection (ordering requirement)

`apps/vela-mobile/.env.production` is gitignored and must be generated before a production mobile build. It is written by `packages/cdk/scripts/inject-env.ts`, which derives the web app's env from `cdk-outputs.json` and writes an absolute `VITE_MOBILE_API_URL` for the Capacitor app (the web app's relative `/api/` path is unusable in a native WebView). The mobile URL and the web app's Cognito redirect URLs are derived from the `WebsiteOrigin` / `MobileApiURL` CloudFormation outputs (emitted by `StaticWebStack`), so a non-production deployment (different `VELA_DOMAIN_NAME`) routes mobile traffic to its own backend instead of production. `VELA_DOMAIN_NAME` also drives the CloudFront custom domain, CORS defaults (`ApiStack` / `StorageStack`), and Cognito redirect URIs (`AuthStack`).

**Required ordering for any production mobile build (local or CI):**

1. `cdk:deploy` (or `cdk synth` + export outputs) so `cdk-outputs.json` exists in `packages/cdk/`.
2. `bun scripts/inject-env.ts` (from `packages/cdk/`) → writes `apps/vela-mobile/.env.production`.
3. `bun run build:mobile` (or `bun run build` filtered to `@vela/mobile`).

The `validate-mobile-api-url` plugin (in `apps/vela-mobile/build/validate-mobile-api-url.ts`, registered from `quasar.config.ts`) enforces the production contract for SPA and Capacitor production builds. It runs in `configResolved` and reads Quasar v3's resolved `config.define['import.meta.env.VITE_*']` — the exact literals the client bundle receives — so it has no dotenv parser of its own. It throws if `VITE_MOBILE_API_URL` or a required Cognito value is missing, explicitly empty, malformed (an unparseable quoted literal), or resolves to a non-string (`true`, a number, `null`). Quasar loads `.env`, `.env.local` (skipped when ci-info's `isCI` is true), then the `build.env.file` list from `quasar.config.ts`: `.env.production` and `.env.production.local` for production builds, `.env.development` and `.env.development.local` otherwise, with process env taking precedence. The check is **on by default**. CI pipelines that run `inject-env.ts` (or otherwise guarantee `.env.production`) before the build may set `MOBILE_SKIP_ENV_VALIDATION=true` to bypass validation. The PR CI workflow (`build-lint.yml`) does not bypass: it writes a synthetic `apps/vela-mobile/.env.production` (with `https://example.invalid/api/` as `VITE_MOBILE_API_URL` and sentinel Cognito values, mirroring the key set `inject-env.ts` generates) before building, so Quasar's production env-file loading and the normal validation path execute on every PR. If `.env.production` is missing, the app crashes at boot via `src/config/index.ts` `validateConfig`.

iOS `MARKETING_VERSION` in `src-capacitor/ios/App/App.xcodeproj/project.pbxproj` is synced by the same plugin, for Capacitor builds only (development and production, independent of `MOBILE_SKIP_ENV_VALIDATION`). It runs after production env validation, so a misconfigured build fails before it edits the committed Xcode project. It resolves the version from the Quasar-resolved `VITE_APP_VERSION` define when nonempty, otherwise `apps/vela-mobile/package.json` `version`, strips semver metadata to three numeric segments, and skips the write when the version is unchanged. The former standalone `scripts/sync-ios-version.mjs` and `sync:ios-version` script prefix no longer exist.

The standalone `verify:deployed-config` and `verify:m1-foundation` CLIs run outside Quasar and share `loadMobileCliEnv` from `apps/vela-mobile/build/mobile-cli-env.ts`, a small `node:util.parseEnv`-based reader (no `$VAR` expansion; `inject-env.ts` writes literals). It loads `.env`, `.env.local` (skipped in CI, using the same ci-info `isCI` as Quasar for the real `process.env`), `.env.production`, `.env.production.local`, then direct process overrides, and is non-authoritative for compiled values: the Quasar-resolved define remains the source of truth for the bundle.

### Vela App (from apps/vela/)

```bash
bun run dev                                      # Quasar dev server (port 9000)
bun run test:unit                                # Run Vitest unit tests
bun run test:unit -- --coverage                  # Run with coverage (v8 provider)
bun vitest run src/components/auth/AuthForm.test.ts  # Run single test file
bun run test:e2e                                 # Run Playwright e2e tests
bun run test:e2e tests/auth.spec.ts              # Run single e2e test file
bun run test:headed                              # Playwright in headed mode
bun run test:ui                                  # Playwright UI mode
bun run build                                    # Production build
```

The isolated LLM Settings browser suite runs from `apps/vela` with
`bun run test:e2e:mocked` and in the `mocked-settings` CI job, including on
draft PRs. It starts its own local web server on port 9000 and fails if that
port is occupied. It uses synthetic sessions and mocked APIs, and writes
artifacts under the repository-root `.artifacts/`; it does not verify live
Cognito or provider integration.

### Vela API (from apps/vela-api/)

```bash
bun run dev           # Bun watch mode (NODE_ENV=development bun --watch src/index.ts)
bun run test:unit     # Run tests with Bun's built-in test runner
bun run test:coverage # Run with coverage
bun test test/routes/profiles.test.ts  # Run single test file
bun run build         # Bundle for Lambda deployment
```

### Vela Extension (from apps/vela-ext/)

```bash
bun run dev           # WXT dev server for Chrome
bun run dev:firefox   # WXT dev server for Firefox
bun run build         # Build for Chrome
bun run zip           # Create distribution zip
bun run compile       # Type-check via vue-tsc
```

WXT uses an `entrypoints/` directory: `popup/` (Vue SPA), `background.ts` (service worker), `content.ts` (content script). Shared utilities live in `entrypoints/utils/`.

### CDK (from packages/cdk/)

```bash
bun cdk:synth    # Synthesize CloudFormation template
bun cdk:diff     # Diff deployed vs local
bun cdk:deploy   # Deploy to AWS
bun lambda:build # Build Lambda bundle via esbuild
```

CDK unit tests also require the local Lambda asset. In a fresh checkout, run
`bun run lambda:build` from `packages/cdk/` before `bun run test` at the root.

`CDK_SPA_DIST_PATH` env var overrides the SPA dist path that `StaticWebStack`
deploys. `Source.asset` stats the directory at synth time, so a fresh checkout
without a built SPA (`bun run build` in `apps/vela`) fails before any test
runs. The CDK unit tests set `CDK_SPA_DIST_PATH` to a temp directory to break
that dependency; set it explicitly when running `cdk:synth` against a non-default
build output.

## Architecture

### Key cross-package pattern

`@vela/common` provides shared TanStack Query config (`packages/common/src/config.ts`) and query key factories (`packages/common/src/keys.ts`). Both `apps/vela` and `apps/vela-ext` depend on it. If those packages appear broken after pulling, build `@vela/common` first:

```bash
bun run build --filter=@vela/common
```

### Vela App

- **Boot**: `src/boot/query.ts` initializes TanStack Query (stale: 5m, gc: 10m); `src/boot/main.ts` is minimal
- **State**: Pinia stores in `src/stores/` — `auth.ts` manages the full Cognito session lifecycle via AWS Amplify (`aws-amplify/auth`)
- **Layer order**: components → composables (`src/composables/queries/`) → services (`src/services/`) → API. Composables expose TanStack Query hooks; services contain the raw HTTP/Amplify calls.
- **Config**: `src/config/index.ts` validates all env vars at startup — misconfigured env fails fast
- **Routing**: Protected routes use `requiresAuth: true` meta; guest-only use `requiresGuest: true`

### Vela API

Key files:

- `src/index.ts` — Hono app entry point; handles both Lambda and local Bun runtime
- `src/dynamodb.ts` — DynamoDB client and typed operations
- `src/dsql.ts` — Aurora DSQL client (PostgreSQL via `@aws/aurora-dsql-node-postgres-connector`)
- `src/middleware/auth.ts` — JWT verification via `aws-jwt-verify`
- `src/validation.ts` — Zod schemas for request validation

Routes: `auth`, `profiles`, `games`, `progress`, `chat-history`, `llm-chat`, `my-dictionaries`, `tts`, `srs`, `dsql-health`

**Dev vs production**: In development, env vars are loaded from `apps/vela-api/.env` or root `.env`. The Hono app detects Bun runtime automatically and skips the Lambda handler wrapper.

### Development proxy

In development, `quasar.config.ts` proxies all `/api/*` requests from port 9000 → port 9005. No CORS configuration is needed locally. In production, CloudFront routes `/api/*` → API Gateway and `/*` → S3.

### Database

- **DynamoDB**: 11 tables for all current application data (profiles, vocabulary, sentences, game sessions, daily progress, chat history, chat threads, saved sentences, TTS settings, LLM credentials, user vocabulary progress), defined in `packages/cdk/lib/database-stack.ts`
- **Aurora DSQL**: PostgreSQL-compatible serverless cluster in private VPC subnet — the target relational DB for future SQL workloads (migration in progress)

### Infrastructure stacks (packages/cdk/)

```
AuthStack → (no deps)          # Cognito User Pool
DatabaseStack → (no deps)      # DynamoDB + Aurora DSQL + VPC
StorageStack → (no deps)       # S3 for TTS audio
ApiStack → [auth, db, storage] # Lambda + API Gateway
StaticWebStack → [all above]   # CloudFront + S3 static hosting
```

## Authentication

Vela uses **Google-only OAuth** via Cognito Hosted UI. There is no password-based login.

- **Local dev**: Requires a valid Cognito session. Run `bun run dev` and sign in through the Google OAuth flow on `http://localhost:9000/auth/login`. You need the Cognito Google IdP configured and your Google account allow-listed in the user pool.
- **E2E tests**: Use the seeded-token fixture (`e2e/fixtures/auth.ts`) which calls `AdminInitiateAuth` via the AWS SDK to bypass Google's UI. This requires AWS credentials (`aws sso login` or env-injected) and the `VITE_COGNITO_TEST_CLIENT_ID` env var (see `.env.example`).
- **Extension**: Imports tokens from the web app's localStorage via a content script restricted to Vela origins.

### Mobile client (iOS)

Vela Mobile authenticates against the same Cognito user pool as the web app,
through a dedicated **public** app client (`vela-mobile-client`). The client is
configured for authorization-code grant with no client secret bundled in the
app binary. M1 implements PKCE S256, `state`, `nonce`, mobile-client
configuration wiring, and `identity_provider=Google` in the native mobile-auth
coordinator; it opens the system browser through `@capacitor/browser` and
handles callback/app state through `@capacitor/app`.

The current implementation boundaries, including OAuth transaction storage,
Keychain session storage, authenticated transport, query isolation, lifecycle,
and layout policy, are recorded in
[iOS Foundation Architecture](apps/vela-mobile/docs/ios-foundation-architecture.md).
The selected machine evidence and the operator-amended `GO` decision (2026-09-09) are in
[M1 iOS Foundation Verification](apps/vela-mobile/docs/m1-ios-foundation-verification.md).

The iOS callback uses a custom URL scheme registered in `apps/vela-mobile/src-capacitor/ios/App/App/Info.plist`:

| URI                                       | Purpose                                              |
| ----------------------------------------- | ---------------------------------------------------- |
| `dev.cwchanap.vela.oauth:/oauth/callback` | Receives the authorization code after Google sign-in |
| `dev.cwchanap.vela.oauth:/oauth/logout`   | Receives the redirect after Cognito sign-out         |

The scheme is the reverse-DNS of the project-controlled `vela.cwchanap.dev` domain with an `.oauth` suffix (i.e. `dev.cwchanap.vela.oauth`), rather than the bundle id, because `vela.app` is not a controlled namespace and custom URL schemes are an unowned namespace on iOS. The URIs use the RFC 8252 §7.1 private-use URI form (single slash, no authority component) — `scheme:/path`, not `scheme://host/path` — because there is no naming authority for custom URL schemes.

`AppDelegate.application(_:open:options:)` forwards opens to Capacitor's
`ApplicationDelegateProxy`, allowing the implemented `@capacitor/app` callback
path to reach the coordinator. The coordinator also processes launch URLs and
browser-finished events.

CDK env vars (defaults shown):

```dotenv
COGNITO_MOBILE_CALLBACK_URLS=dev.cwchanap.vela.oauth:/oauth/callback
COGNITO_MOBILE_LOGOUT_URLS=dev.cwchanap.vela.oauth:/oauth/logout
```

Both accept comma-separated lists for dev/QA overrides. **Override URIs must use the `dev.cwchanap.vela.oauth:/` scheme** (RFC 8252 §7.1 private-use form, single slash) and an allowed path (`/oauth/callback` or `/oauth/staging-callback` for callbacks; `/oauth/logout` or `/oauth/staging-logout` for logouts) — CDK validates both at synth time and throws otherwise, because iOS only registers that one scheme and the app's router only handles known paths. Vary the path within the allowlist, not the scheme or URI form. The mobile client ID is published as the `CognitoMobileUserPoolClientId` CloudFormation output.

The current live/native limitation is physical observation, not missing M1
OAuth implementation. HPA-538 closed `GO` on an operator-amended
simulator-class basis (2026-09-09): the automated freeze, deployed-config
consistency, and a simulator build/install/launch all passed on one tested
SHA (`97d702d322ce8f35aa0cc5915c9cb0d5e2dc62b6`). The physical callback,
restoration, due-count, audio, IME, keyboard/layout, and navigation
observations were **waived by operator decision, not passed**, and the audio
adapter conclusion remains unrecorded. Do not claim those observations, or an
audio conclusion, until they are actually run in their own evidence class.

## Testing

- **E2E tests** require `TEST_EMAIL`, `TEST_PASSWORD`, and `VITE_COGNITO_TEST_CLIENT_ID` env vars (see `.env.example`). Also requires AWS credentials for `AdminInitiateAuth`.
- **Vitest** uses jsdom environment with globals enabled; setup file at `src/test/setup.ts`
- **Vitest aliases**: `@vela/common` is aliased directly to the source (`packages/common/src/index.ts`) — no build step needed for unit tests
- **API tests** use Bun's built-in test runner (no Vitest)
- **Composable testing**: use `withQueryClient` from `src/test-utils/withQueryClient.ts` to mount composables inside a Vue component with a fresh isolated QueryClient (retry and gcTime set to 0)

### iOS interaction diagnostics — unverified on physical hardware

The iOS interaction diagnostics page (`apps/vela-mobile/src/pages/diagnostics/IosInteractionDiagnosticsPage.vue`) and the `JapaneseInputProbe` were validated only on the iOS Simulator. Two behaviors are **not** confirmed on a physical iPhone and remain unverified:

1. **IME composition flow** — `compositionstart` / `compositionend` / `input` listeners on the native `<input>` (see `JapaneseInputProbe.vue`) and the `isComposing` guard against premature Enter submission. The simulator's software keyboard does not exercise the real iOS Kana IME candidate-selection path.
2. **Native edge-swipe back gesture** — `mobile-navigation.ts` depth tracking and the back-navigation outcome surfacing. The simulator's swipe was a no-op, so the depth-decrement path was not exercised on-device.

The automated gate does not replace those physical observations; the Physical
iPhone Matrix rows in
`apps/vela-mobile/docs/m1-ios-foundation-verification.md` record them as
waived (operator decision, 2026-09-09) rather than passed. Remove this
section once a physical-device run confirms both behaviors.

## Environment Variables

- **Vela App**: `VITE_*` prefix, Cognito config required — validated at startup via `src/config/index.ts`
- **Vela API**: Standard `process.env`; dev mode falls back between `apps/vela-api/.env` and root `.env`
- **Vela Extension**: WXT built-in env handling

## Code Quality

ESLint uses flat config format (v9+). Pre-commit hooks (Husky + lint-staged) run lint and format automatically. TypeScript strict mode is on across all packages with Vue SFC type checking via `vite-plugin-checker` in the Vela app.
