/** @fileoverview A stand-in database client and key helpers for the fixture. */
export const db = {
  query: {
    apiKeys: {
      findFirst: async (_where: unknown) => ({ id: 'k1', userId: 'u1', encryptedKey: 'x', keyLast4: '1234' }),
    },
  },
};

/** Turns a stored, encrypted key back into the plain key. */
export async function decryptApiKey(encrypted: string): Promise<string> {
  return encrypted;
}
