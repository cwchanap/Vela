# HPA-1323 live acceptance decision

**Date:** 2026-11-29  
**Status:** SUPERSEDED FOR THIS TICKET

The earlier live-isolation research was appropriate for a shared production system, but it is not required for this personal hobby project. HPA-1323 will not build a per-run AWS sandbox, a special constrained production runner role, or a pre-merge real-provider suite.

## Decision

Keep the existing live BYOK runner disabled. It is not a merge gate and should not be enabled by this ticket.

Use two simpler acceptance layers:

### Before merge

- focused backend, frontend, mobile, common-package, and CDK tests;
- root type checking, lint, and production builds;
- mocked browser E2E for Settings, Chat, dictionary analysis, account/session changes, and secret-free request contracts;
- the full cleanup round trip against uniquely named DynamoDB Local fixture tables;
- screenshot inspection for Settings and the model picker on one web platform.

### After the maintenance cutover

Use MCP on one deployed web platform with the owner's dedicated test account:

1. save one LLM key and complete a real chat or dictionary-analysis call;
2. save a separate TTS key and generate/play uncached audio;
3. reload and verify configured metadata with empty secret inputs;
4. remove LLM and TTS credentials independently and verify the other purpose remains unaffected;
5. verify normal profile, chat, dictionary, TTS, and settings traffic never returns a saved key;
6. inspect desktop and narrow screenshots for saved, missing, replacement, removal, loading, and error states.

The smoke test must not print keys, JWTs, ciphertext, request bodies, or raw database rows. Keep traces, HAR, video, and automatic failure screenshots disabled when a secret input may be populated.

## Cleanup ownership

The deployed smoke test does not run the full-table cleanup script and does not attempt generalized race-safe cleanup of shared production data. The maintenance cutover runbook performs the one-time targeted cleanup while the API Lambda is throttled.

Test-created chat, dictionary, or audio artifacts may be retained or removed manually if their ownership is obvious; their cleanup is not a release blocker for this hobby project.

## Future trigger for a stronger design

Revisit isolated live infrastructure before Vela has real users, additional operators, automated background writers, material provider spend, or a requirement for repeatable production-like acceptance in CI. Until then, the disabled runner is defensive scaffolding rather than an incomplete release requirement.
