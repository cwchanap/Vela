/**
 * Shared runtime type-guard helpers for contract parsers across `@vela/common`.
 */
export function createContractReaders(errorPrefix: string) {
  return {
    requireRecord(value: unknown, field: string): Record<string, unknown> {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new TypeError(`${errorPrefix}_${field}`);
      }
      return value as Record<string, unknown>;
    },

    requireString(value: unknown, field: string): string {
      if (typeof value !== 'string') {
        throw new TypeError(`${errorPrefix}_${field}`);
      }
      return value;
    },

    requireBoolean(value: unknown, field: string): boolean {
      if (typeof value !== 'boolean') {
        throw new TypeError(`${errorPrefix}_${field}`);
      }
      return value;
    },
  };
}
