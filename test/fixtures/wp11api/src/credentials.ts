/** @fileoverview Helpers that load a user's provider settings for the fixture's doors. */
import { db, decryptProviderKey } from './db';

/** Loads the provider settings with the plain key, for code that calls the provider. */
export async function loadProviderCredentials(userId: string) {
  const row = await db.query.providerKeys.findFirst({ userId });
  if (!row) return null;
  return { provider: 'openai', apiKey: await decryptProviderKey(row.apiKeyEncrypted) };
}

/** Loads the provider settings for showing in the settings screen: no key, only its last four. */
export async function loadProviderSummary(userId: string) {
  const row = await db.query.providerKeys.findFirst({ userId });
  if (!row) return null;
  return { provider: 'openai', keyId: row.id, last4: row.apiKeyLast4, hasKey: Boolean(row.apiKeyEncrypted) };
}

/** Calls the provider on the server with the stored key, and hands back only the answer. */
export async function askProvider(userId: string, prompt: string) {
  const creds = await loadProviderCredentials(userId);
  const key = creds?.apiKey ?? '';
  return { answer: `${prompt.length}:${key.length}` };
}
