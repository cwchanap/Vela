// Implementation lives in auth-impl.ts so tests can exercise the real module
// directly: several route tests use mock.module() on this file, and in bun's
// test runner module mocks are process-global, so any test importing the real
// middleware through this specifier races with those mocks.
export * from './auth-impl';
