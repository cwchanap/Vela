// Implementation lives in auth-impl.ts so tests can exercise the real module
// directly: several route tests use mock.module() on this file, and in bun's
// test runner module mocks are process-global, so any test importing the real
// middleware through this specifier races with those mocks.
//
// These are local re-export bindings rather than `export * from './auth-impl'`
// because of a second leak: when the real module chain is evaluated before a
// mock registration (test file execution order is filesystem-dependent), bun
// patches the mock's exports onto the already-evaluated module record, and
// with re-export bindings that patch writes through to auth-impl itself —
// poisoning even the direct auth-impl import the middleware tests use.
// Local bindings confine such a patch to this module.
import {
  requireAuth as requireAuthImpl,
  initializeAuthVerifier as initializeAuthVerifierImpl,
} from './auth-impl';

export type { AuthContext } from './auth-impl';

export const requireAuth = requireAuthImpl;
export const initializeAuthVerifier = initializeAuthVerifierImpl;
