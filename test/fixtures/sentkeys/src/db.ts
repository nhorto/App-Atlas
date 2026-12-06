/** @fileoverview A stand-in database client for the fixture, and a helper that reads a stored key back in plain text. */
export const db = {
  query: {
    providerKeys: {
      findFirst: async (_where: unknown) => ({ id: 'k1', label: 'main', apiKey: 'x', apiKeyEncrypted: 'x' }),
      findMany: async (_where: unknown) => [{ id: 'k1', label: 'main', apiKey: 'x', apiKeyEncrypted: 'x' }],
    },
  },
};

/** Turns a stored, encrypted provider key back into the plain key. */
export async function decryptProviderKey(encrypted: string): Promise<string> {
  return encrypted;
}

/** Shows only the last four characters of a key. */
export function mask(value: string): string {
  return `••••${value.slice(-4)}`;
}
