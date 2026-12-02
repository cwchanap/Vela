/**
 * Normalize an error to an allowlisted log shape. Never log raw error values,
 * `error.message` (services can embed response bodies or secrets in it), user
 * IDs, object keys, or bucket names. Only an allowlisted error class name and
 * caller-supplied operation category are emitted.
 *
 * `error.name` is writable and not trusted: third-party or deliberately
 * constructed errors can place arbitrary content in it. Normalize through a
 * finite allowlist and map anything unknown to a fixed value.
 */
const SAFE_ERROR_NAMES = new Set([
  'Error',
  'TypeError',
  'AbortError',
  'TimeoutError',
  'NotFound',
  'NoSuchKey',
  // AWS SDK storage error names — stable, non-secret strings emitted by S3.
  'ServiceUnavailable',
  'AccessDenied',
  'ThrottlingException',
  'SlowDown',
  // Stable KMS error names. Messages remain excluded because service responses
  // can echo caller-provided material or implementation details.
  'AccessDeniedException',
  'DependencyTimeoutException',
  'DisabledException',
  'InvalidArnException',
  'InvalidCiphertextException',
  'InvalidKeyUsageException',
  'KeyUnavailableException',
  'KMSInternalException',
  'KMSInvalidStateException',
  'LimitExceededException',
  'NotFoundException',
  // Stable DynamoDB error names. Messages remain excluded.
  'ResourceNotFoundException',
  'ValidationException',
  'ProvisionedThroughputExceededException',
  'TransactionCanceledException',
  'InternalServerError',
  'ServiceUnavailableException',
  'ConditionalCheckFailedException',
]);

export function extractErrorName(error: unknown): string {
  if (error instanceof Error) return error.name;
  if (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof (error as { name: unknown }).name === 'string'
  ) {
    return (error as { name: string }).name;
  }
  return 'UnknownError';
}

export function sanitizeError<Category extends string>(
  error: unknown,
  category: Category,
): {
  operation: Category;
  errorName: string;
  category: Category;
} {
  const rawName = extractErrorName(error);
  const errorName = SAFE_ERROR_NAMES.has(rawName) ? rawName : 'UnknownError';
  return { operation: category, errorName, category };
}
