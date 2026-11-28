/**
 * Authoritative pre-startup gate logic — pure, offline, deterministic. Runs
 * BEFORE Playwright launches either server (wired into the test:e2e:byok
 * script), so an invalid configuration never starts a server, let alone
 * mutates anything. The live AWS verification layer runs afterwards in the
 * spec's beforeAll; this gate is the first hard failure point.
 */
import {
  collectRequiredEnv,
  checkDisposableAccountAttestation,
  checkDistinctKeys,
  checkRegionAgreement,
  checkSdkRoutingPins,
} from './byokPreflight';
import {
  checkNoEndpointOverrides,
  checkNoRemoteBrowserOverrides,
  checkSharedConfigEndpoints,
} from './byokSafety';

export interface GateResult {
  ok: boolean;
  problems: string[];
}

/**
 * Every offline check that must pass before any server starts. Returns
 * problem descriptions only — never values.
 */
export function runOfflineGate(
  env: Record<string, string | undefined>,
  sharedConfigContent: string | null,
): GateResult {
  const problems: string[] = [];

  // 1. Explicit live gate.
  if (env.E2E_BYOK_LIVE !== '1') {
    problems.push('E2E_BYOK_LIVE must be exactly "1" — the explicit live-run gate');
    return { ok: false, problems };
  }

  // 2. Required environment (includes identity pins).
  const { missing } = collectRequiredEnv(env);
  if (missing.length > 0) {
    problems.push(`missing required env vars: ${missing.join(', ')}`);
    return { ok: false, problems };
  }

  // 3. Disposable-account attestation — part of the startup gate, not just
  // the spec preflight.
  problems.push(...checkDisposableAccountAttestation(env).problems);

  // 4. Key distinctness, region agreement, routing pins.
  problems.push(...checkDistinctKeys(env));
  const { values } = collectRequiredEnv(env);
  problems.push(...checkRegionAgreement(values));
  problems.push(...checkSdkRoutingPins(env, values.AWS_REGION ?? ''));

  // 5. Endpoint overrides: environment-level AND shared-config-level. The
  // shared config cannot be neutralized by blanking env vars — its overrides
  // reroute both runner and server SDK clients.
  problems.push(...checkNoEndpointOverrides(env));
  problems.push(...checkNoRemoteBrowserOverrides(env));
  problems.push(...checkSharedConfigEndpoints(sharedConfigContent));

  // 6. Contradictory identity pins: expected account must be a 12-digit
  // string; the subject pin must be a non-empty UUID-shaped value.
  const account = env.E2E_BYOK_EXPECTED_ACCOUNT ?? '';
  if (!/^\d{12}$/.test(account)) {
    problems.push('E2E_BYOK_EXPECTED_ACCOUNT must be a 12-digit AWS account id');
  }
  const sub = env.E2E_BYOK_EXPECTED_SUB ?? '';
  if (!/^[0-9a-f-]{36}$/i.test(sub)) {
    problems.push('E2E_BYOK_EXPECTED_SUB must be a UUID-shaped Cognito subject');
  }

  return { ok: problems.length === 0, problems };
}
