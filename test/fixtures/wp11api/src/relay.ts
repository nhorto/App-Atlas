/** @fileoverview A response helper no door is tied to here: who calls it can't be read from this file. */
import { decryptProviderKey } from './db';

/** Sends a stored key back on whatever response it is given. */
export async function relayKey(res: { json(body: unknown): unknown }, row: { apiKeyEncrypted: string }) {
  const key = await decryptProviderKey(row.apiKeyEncrypted);
  return res.json({ key });
}
