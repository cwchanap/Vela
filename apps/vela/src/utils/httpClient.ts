import { fetchAuthSession } from 'aws-amplify/auth';

export const DEFAULT_HTTP_TIMEOUT_MS = 30_000;

export interface HttpError extends Error {
  status: number;
}

export class CredentialMutationOutcomeUnknown extends Error {
  constructor() {
    super(
      'The credential change may still complete. Remove the saved key to fence an uncertain save; an uncertain removal may still erase a later save.',
    );
    this.name = 'CredentialMutationOutcomeUnknown';
  }
}

export class CredentialMutationRejected extends Error {
  status: number;

  constructor(status: number, serverMessage?: string) {
    const message =
      status === 503
        ? 'Credential service unavailable; no changes were made by this request. Please try again.'
        : status === 401 || status === 403
          ? 'Authentication required. Please sign in.'
          : (serverMessage ??
            (status === 409
              ? 'Settings changed. Please refresh and try again.'
              : 'Credential change rejected. Check your settings and try again.'));
    super(message);
    this.name = 'CredentialMutationRejected';
    this.status = status;
  }
}

/**
 * Normalize headers to a plain object to handle both Headers instances and plain objects
 */
function normalizeHeaders(
  headers: Record<string, string> | Headers | [string, string][] | undefined,
): Record<string, string> {
  if (!headers) {
    return {};
  }
  // If it's already a Headers instance, convert to plain object
  if (headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }
  // If it's an array of key-value pairs, convert to plain object
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }
  // Otherwise, it's already a plain object
  return headers;
}

function createHttpError(message: string, status: number): HttpError {
  return Object.assign(new Error(message), { status });
}

function getResponseContentType(res: Response): string {
  return res.headers?.get('content-type')?.toLowerCase() ?? '';
}

function isJsonResponse(res: Response): boolean {
  const contentType = getResponseContentType(res);
  return !contentType || contentType.includes('application/json');
}

async function readJsonResponse<T>(res: Response): Promise<T> {
  if (!isJsonResponse(res)) {
    throw createHttpError(
      `Expected JSON response, received ${getResponseContentType(res)}`,
      res.status,
    );
  }

  try {
    return (await res.json()) as T;
  } catch {
    throw createHttpError('Invalid JSON response', res.status);
  }
}

async function getErrorMessage(res: Response): Promise<string> {
  let msg = res.statusText;
  if (!isJsonResponse(res)) {
    return msg;
  }

  try {
    const data = await res.json();
    if (typeof data?.error === 'string') {
      msg = data.error;
    } else if (data?.error !== undefined && data?.error !== null) {
      // Convert non-string error to readable string
      msg = JSON.stringify(data.error);
    }
  } catch {
    // ignore parse error
  }

  return msg;
}

const submittedCredentialSecrets = (init: RequestInit | undefined): string[] => {
  if (typeof init?.body !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(init.body);
    if (!parsed || typeof parsed !== 'object' || !('apiKey' in parsed)) return [];
    const apiKey = (parsed as { apiKey?: unknown }).apiKey;
    if (typeof apiKey !== 'string' || apiKey.length === 0) return [];
    return [...new Set([apiKey, apiKey.trim()])].filter((value) => value.length > 0);
  } catch {
    return [];
  }
};

const credentialServerMessage = (
  detail: string,
  statusText: string,
  init: RequestInit | undefined,
): string | undefined => {
  let message = detail.trim();
  for (const secret of submittedCredentialSecrets(init)) {
    message = message.split(secret).join('[redacted]');
  }
  if (!message || message === statusText) return undefined;
  return message.slice(0, 500);
};

async function fetchJsonWithTimeout<T>(
  input: RequestInfo,
  init: RequestInit | undefined,
  headers: Record<string, string>,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  credentialMutation = false,
  dispatchGuard?: () => boolean,
): Promise<T> {
  const controller = new AbortController();
  // A Request input carries its own signal; an init signal overrides it per
  // the Fetch Standard, while an explicit null opts out of caller
  // cancellation entirely.
  const callerSignal =
    init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
  let onCallerAbort: (() => void) | undefined;
  let onControllerAbort: (() => void) | undefined;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const abortPromise = new Promise<never>((_resolve, reject) => {
    onControllerAbort = () => {
      const reason = controller.signal.reason;
      reject(reason instanceof Error ? reason : new Error(String(reason ?? 'Request aborted')));
    };
    controller.signal.addEventListener('abort', onControllerAbort, { once: true });
  });
  // Prevent an unhandled rejection if fetch rejects first or resolves normally.
  abortPromise.catch(() => {});

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      onCallerAbort = () => controller.abort(callerSignal.reason);
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  timeoutId = setTimeout(() => {
    controller.abort(new Error('Request timed out'));
  }, timeoutMs);

  try {
    if (dispatchGuard && !dispatchGuard()) throw new Error(ACCOUNT_CHANGED_MESSAGE);
    const res = await Promise.race([
      fetch(input, {
        ...init,
        ...(credentialMutation ? { redirect: 'error' as const } : {}),
        signal: controller.signal,
        headers,
      }),
      abortPromise,
    ]);

    if (!res.ok) {
      if (credentialMutation) {
        if (res.status >= 400 && res.status < 500 && res.status !== 408) {
          const detail = await Promise.race([getErrorMessage(res), abortPromise]);
          throw new CredentialMutationRejected(
            res.status,
            credentialServerMessage(detail, res.statusText, init),
          );
        }
        if (res.status === 503 && isJsonResponse(res)) {
          const body = await Promise.race([res.json().catch(() => null), abortPromise]);
          if (body && typeof body === 'object' && body.mutationOutcome === 'not_started') {
            throw new CredentialMutationRejected(503);
          }
        }
        throw new CredentialMutationOutcomeUnknown();
      }
      const msg = await Promise.race([getErrorMessage(res), abortPromise]);
      throw createHttpError(msg, res.status);
    }

    if (credentialMutation && res.status !== 200) {
      throw new CredentialMutationOutcomeUnknown();
    }

    return await Promise.race([readJsonResponse<T>(res), abortPromise]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    if (callerSignal && onCallerAbort) callerSignal.removeEventListener('abort', onCallerAbort);
    if (onControllerAbort) controller.signal.removeEventListener('abort', onControllerAbort);
  }
}

/**
 * Make an unauthenticated JSON request
 */
export async function httpJson<T = unknown>(input: RequestInfo, init?: RequestInit): Promise<T> {
  const normalizedHeaders = normalizeHeaders(init?.headers);
  return fetchJsonWithTimeout<T>(input, init, {
    'Content-Type': 'application/json',
    ...normalizedHeaders,
  });
}

async function getAuthSession(): Promise<{
  headers: Record<string, string>;
  userId: string | null;
}> {
  try {
    const session = await fetchAuthSession();
    const idToken = session.tokens?.idToken;
    const token = idToken?.toString();

    if (!token) {
      throw new Error('No authentication token available');
    }

    return {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      userId: typeof idToken?.payload?.sub === 'string' ? idToken?.payload?.sub : null,
    };
  } catch {
    console.error('Failed to get auth token');
    throw new Error('Authentication required. Please sign in.');
  }
}

function assertExpectedUser(userId: string | null, expectedUserId?: string) {
  if (expectedUserId !== undefined && userId !== expectedUserId) {
    throw new Error(ACCOUNT_CHANGED_MESSAGE);
  }
}

/**
 * Get Authorization header with JWT token from Cognito. Reusable by
 * non-JSON transports (e.g. the SSE dictionary stream) that cannot use
 * httpJsonAuth because they must read the response body incrementally.
 */
export async function getAuthHeaders(expectedUserId?: string): Promise<Record<string, string>> {
  const { headers, userId } = await getAuthSession();
  assertExpectedUser(userId, expectedUserId);
  return headers;
}

const ACCOUNT_CHANGED_MESSAGE = 'Account changed during request. Please try again.';

export function isAccountChangedError(error: unknown): boolean {
  return error instanceof Error && error.message === ACCOUNT_CHANGED_MESSAGE;
}

export function credentialMutationErrorMessage(error: unknown, fallback: string): string {
  if (
    error instanceof CredentialMutationOutcomeUnknown ||
    error instanceof CredentialMutationRejected
  ) {
    return error.message;
  }
  if (isAccountChangedError(error)) return ACCOUNT_CHANGED_MESSAGE;
  if (error instanceof Error && error.message === 'Authentication required. Please sign in.') {
    return 'Authentication required. Please sign in.';
  }
  return fallback;
}

/**
 * Make an authenticated JSON request
 */
export async function httpJsonAuth<T = unknown>(
  input: RequestInfo,
  init?: RequestInit,
  expectedUserId?: string,
  credentialMutation = false,
  dispatchGuard?: () => boolean,
): Promise<T> {
  const { headers: authHeaders, userId } = await getAuthSession();

  if (expectedUserId !== undefined && userId !== expectedUserId) {
    throw new Error(ACCOUNT_CHANGED_MESSAGE);
  }

  const normalizedHeaders = normalizeHeaders(init?.headers);

  try {
    return await fetchJsonWithTimeout<T>(
      input,
      init,
      { ...authHeaders, ...normalizedHeaders },
      DEFAULT_HTTP_TIMEOUT_MS,
      credentialMutation,
      dispatchGuard,
    );
  } catch (error) {
    if (
      credentialMutation &&
      !isAccountChangedError(error) &&
      !(error instanceof CredentialMutationRejected) &&
      !(error instanceof CredentialMutationOutcomeUnknown)
    ) {
      throw new CredentialMutationOutcomeUnknown();
    }
    throw error;
  }
}
