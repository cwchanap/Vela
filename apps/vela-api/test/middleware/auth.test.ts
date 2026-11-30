import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test';
import { Hono } from 'hono';
import type { AuthContext } from '../../src/middleware/auth-impl';

// Mock aws-jwt-verify before importing auth
const mockVerify = mock(() => Promise.resolve({ sub: 'user-123', email: 'user@example.com' }));
const mockCreate = mock(() => ({ verify: mockVerify }));

mock.module('aws-jwt-verify', () => ({
  CognitoJwtVerifier: { create: mockCreate },
}));

// Import AFTER mocking so the module uses the mocked CognitoJwtVerifier
const { requireAuth, initializeAuthVerifier } = await import('../../src/middleware/auth-impl');

/** Captures console.warn output and provides a restore function. */
function suppressConsoleWarn(): { messages: string[]; restore: () => void } {
  const original = console.warn;
  const messages: string[] = [];
  console.warn = (msg: string) => messages.push(msg);
  return {
    messages,
    restore: () => {
      console.warn = original;
    },
  };
}

/** Captures console.log output and provides a restore function. */
function suppressConsoleLog(): { messages: string[]; restore: () => void } {
  const original = console.log;
  const messages: string[] = [];
  console.log = (msg: string) => messages.push(msg);
  return {
    messages,
    restore: () => {
      console.log = original;
    },
  };
}

/** Captures console.error output and provides a restore function. */
function suppressConsoleError(): { messages: unknown[][]; restore: () => void } {
  const original = console.error;
  const messages: unknown[][] = [];
  console.error = (...args: unknown[]) => messages.push(args);
  return {
    messages,
    restore: () => {
      console.error = original;
    },
  };
}

function createTestApp() {
  const app = new Hono<AuthContext>();
  app.use('*', requireAuth);
  app.get('/test', (c) => c.json({ userId: c.get('userId'), userEmail: c.get('userEmail') }));
  return app;
}

describe('requireAuth middleware', () => {
  beforeEach(() => {
    mockVerify.mockClear();
    mockCreate.mockClear();
    const { restore } = suppressConsoleLog();
    try {
      initializeAuthVerifier('us-east-1_test', 'test-client-id', 'mobile-client-id');
    } finally {
      restore();
    }
  });

  test('returns 401 when Authorization header is missing', async () => {
    const app = createTestApp();
    const res = await app.request('/test');
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('Missing or invalid Authorization header');
  });

  test('returns 401 when Authorization header does not start with Bearer', async () => {
    const app = createTestApp();
    const res = await app.request('/test', {
      headers: { Authorization: 'Basic abc123' },
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('Missing or invalid Authorization header');
  });

  test('returns 401 when token verification fails', async () => {
    // Suppress the expected console.error from the middleware
    const { restore } = suppressConsoleError();

    try {
      mockVerify.mockImplementationOnce(() => Promise.reject(new Error('Token expired')));
      const app = createTestApp();
      const res = await app.request('/test', {
        headers: { Authorization: 'Bearer invalid-token' },
      });
      expect(res.status).toBe(401);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Invalid or expired token');
    } finally {
      restore();
    }
  });

  test('sets userId and userEmail in context on valid token', async () => {
    const app = createTestApp();
    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer valid-token' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { userId: string; userEmail: string };
    expect(body.userId).toBe('user-123');
    expect(body.userEmail).toBe('user@example.com');
  });

  test('sets userEmail to null when email claim is not a string', async () => {
    mockVerify.mockImplementationOnce(
      () =>
        Promise.resolve({ sub: 'user-456', email: 12345 }) as unknown as ReturnType<
          typeof mockVerify
        >,
    );
    const app = createTestApp();
    const res = await app.request('/test', {
      headers: { Authorization: 'Bearer valid-token' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { userId: string; userEmail: null };
    expect(body.userId).toBe('user-456');
    expect(body.userEmail).toBeNull();
  });

  test('returns 401 when verifier rejects with a non-Error value', async () => {
    // Suppress the expected console.error from the middleware
    const { restore } = suppressConsoleError();

    try {
      // Simulates a non-Error rejection (different code path than Error rejection)
      mockVerify.mockImplementationOnce(() => Promise.reject('string error'));
      const app = createTestApp();
      const res = await app.request('/test', {
        headers: { Authorization: 'Bearer malformed-token' },
      });
      expect(res.status).toBe(401);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('Invalid or expired token');
    } finally {
      restore();
    }
  });

  test('calls verifier with the extracted token (without Bearer prefix)', async () => {
    const app = createTestApp();
    await app.request('/test', {
      headers: { Authorization: 'Bearer my-actual-token' },
    });
    expect(mockVerify).toHaveBeenCalledTimes(1);
    expect(mockVerify).toHaveBeenCalledWith('my-actual-token');
  });
});

describe('initializeAuthVerifier', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    mockVerify.mockClear();
    mockCreate.mockClear();
  });

  afterEach(() => {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  test('does not throw with valid config', () => {
    const { restore } = suppressConsoleLog();
    try {
      expect(() =>
        initializeAuthVerifier('us-east-1_test', 'client-id', 'mobile-client-id'),
      ).not.toThrow();
    } finally {
      restore();
    }
  });

  test('configures one verifier for both web and mobile audiences', () => {
    const { restore } = suppressConsoleLog();
    try {
      initializeAuthVerifier('us-east-1_test', 'web-client-id', 'mobile-client-id');
    } finally {
      restore();
    }

    expect(mockCreate).toHaveBeenLastCalledWith({
      userPoolId: 'us-east-1_test',
      tokenUse: 'id',
      clientId: ['web-client-id', 'mobile-client-id'],
    });
  });

  test('configures the web audience and emits one safe warning when mobile is absent', () => {
    const warning = suppressConsoleWarn();
    const logging = suppressConsoleLog();
    try {
      initializeAuthVerifier('us-east-1_test', 'web-client-id');
    } finally {
      logging.restore();
      warning.restore();
    }

    expect(mockCreate).toHaveBeenLastCalledWith({
      userPoolId: 'us-east-1_test',
      tokenUse: 'id',
      clientId: 'web-client-id',
    });
    expect(warning.messages).toEqual([
      'Mobile Cognito client ID missing. Mobile authenticated requests will be rejected.',
    ]);
  });

  test('verifies protected requests after either audience configuration path', async () => {
    const logging = suppressConsoleLog();
    const warning = suppressConsoleWarn();
    try {
      for (const mobileClientId of ['mobile-client-id', undefined]) {
        initializeAuthVerifier('us-east-1_test', 'web-client-id', mobileClientId);
        const res = await createTestApp().request('/test', {
          headers: { Authorization: 'Bearer valid-token' },
        });
        expect(res.status).toBe(200);
      }
    } finally {
      warning.restore();
      logging.restore();
    }

    expect(mockVerify).toHaveBeenCalledTimes(2);
  });

  test('never logs verifier error objects or secret-bearing fields in production', async () => {
    process.env.NODE_ENV = 'production';
    const secretError = {
      name: 'JwtInvalidClaimError_SECRET_NAME',
      message: 'SECRET_MESSAGE',
      rawJwt: 'SECRET_RAW_JWT',
      claims: {
        sub: 'SECRET_SUB',
        email: 'SECRET_EMAIL',
      },
    };
    mockVerify.mockImplementationOnce(() => Promise.reject(secretError));
    const captured = suppressConsoleError();

    try {
      const res = await createTestApp().request('/test', {
        headers: { Authorization: 'Bearer SECRET_REQUEST_TOKEN' },
      });
      expect(res.status).toBe(401);
    } finally {
      captured.restore();
    }

    expect(captured.messages).toEqual([['Token verification failed']]);
    expect(captured.messages.flat()).not.toContain(secretError);
    const serializedLogs = JSON.stringify(captured.messages);
    for (const sentinel of [
      'SECRET_NAME',
      'SECRET_MESSAGE',
      'SECRET_RAW_JWT',
      'SECRET_SUB',
      'SECRET_EMAIL',
      'SECRET_REQUEST_TOKEN',
    ]) {
      expect(serializedLogs).not.toContain(sentinel);
    }
  });

  test('logs only a fixed safe verifier error category in development', async () => {
    process.env.NODE_ENV = 'development';
    mockVerify.mockImplementationOnce(() =>
      Promise.reject({
        name: 'JwtInvalidClaimError',
        message: 'SECRET_MESSAGE',
        rawJwt: 'SECRET_RAW_JWT',
      }),
    );
    const captured = suppressConsoleError();

    try {
      const res = await createTestApp().request('/test', {
        headers: { Authorization: 'Bearer SECRET_REQUEST_TOKEN' },
      });
      expect(res.status).toBe(401);
    } finally {
      captured.restore();
    }

    expect(captured.messages).toEqual([['Token verification failed', 'UnknownVerificationError']]);
    expect(JSON.stringify(captured.messages)).not.toContain('SECRET_');
  });

  test('never logs an all-alphanumeric secret-bearing verifier name in development', async () => {
    process.env.NODE_ENV = 'development';
    const secretError = {
      name: 'SECRETALPHANUMERICNAME',
      message: 'SECRETMESSAGE',
      rawJwt: 'SECRETRAWJWT',
      claims: {
        sub: 'SECRETSUB',
        email: 'SECRETEMAIL',
      },
    };
    mockVerify.mockImplementationOnce(() => Promise.reject(secretError));
    const captured = suppressConsoleError();

    try {
      const res = await createTestApp().request('/test', {
        headers: { Authorization: 'Bearer SECRETREQUESTTOKEN' },
      });
      expect(res.status).toBe(401);
    } finally {
      captured.restore();
    }

    expect(captured.messages).toEqual([['Token verification failed', 'UnknownVerificationError']]);
    expect(captured.messages.flat()).not.toContain(secretError);
    const serializedLogs = JSON.stringify(captured.messages);
    for (const sentinel of [
      'SECRETALPHANUMERICNAME',
      'SECRETMESSAGE',
      'SECRETRAWJWT',
      'SECRETSUB',
      'SECRETEMAIL',
      'SECRETREQUESTTOKEN',
    ]) {
      expect(serializedLogs).not.toContain(sentinel);
    }
  });

  test('warns and returns without throwing when userPoolId is missing', () => {
    const { messages, restore } = suppressConsoleWarn();
    try {
      expect(() => initializeAuthVerifier('', 'client-id')).not.toThrow();
      expect(messages.some((m) => m.includes('Cognito configuration missing'))).toBe(true);
    } finally {
      restore();
    }
  });

  test('warns and returns without throwing when clientId is missing', () => {
    const { messages, restore } = suppressConsoleWarn();
    try {
      expect(() => initializeAuthVerifier('us-east-1_test', '')).not.toThrow();
      expect(messages.some((m) => m.includes('Cognito configuration missing'))).toBe(true);
    } finally {
      restore();
    }
  });

  test('warns and returns without throwing when both args are missing', () => {
    const { messages, restore } = suppressConsoleWarn();
    try {
      expect(() => initializeAuthVerifier('', '')).not.toThrow();
      expect(messages.some((m) => m.includes('Cognito configuration missing'))).toBe(true);
    } finally {
      restore();
    }
  });
});
