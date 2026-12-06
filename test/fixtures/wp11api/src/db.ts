/** @fileoverview A stand-in database client for the fixture: a query builder with the usual shape. */
export const db = {
  query: {
    providerKeys: {
      findFirst: async (_where: unknown) => ({ id: 'k1', userId: 'u1', apiKeyEncrypted: 'x', apiKeyHash: 'h', apiKeyLast4: '1234' }),
      findMany: async (_where: unknown) => [{ id: 'k1', userId: 'u1', apiKeyEncrypted: 'x', apiKeyHash: 'h', apiKeyLast4: '1234' }],
    },
    sessions: {
      findFirst: async (_where: unknown) => ({ id: 's1', token: 't', userId: 'u1' }),
    },
  },
  insert: (_table: unknown) => ({ values: async (_row: unknown) => undefined }),
};

/** Turns a stored, encrypted provider key back into the plain key. */
export async function decryptProviderKey(encrypted: string): Promise<string> {
  return encrypted;
}

/** One-way hash of a key, for looking it up without keeping it. */
export function hashKey(value: string): string {
  return value;
}
