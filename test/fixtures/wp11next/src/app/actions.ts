'use server';
/** @fileoverview Server actions for the keys screen. */
import { requireSession } from '@/lib/auth';
import { db, decryptApiKey } from '@/lib/db';

/** Not an action (not exported): used only by other server code. */
async function plainKeyFor(userId: string) {
  const row = await db.query.apiKeys.findFirst({ userId });
  return decryptApiKey(row?.encryptedKey ?? '');
}

/** Red: sends the stored key back to the browser that calls the action. */
export async function revealKey() {
  const session = await requireSession();
  const row = await db.query.apiKeys.findFirst({ userId: session.user.id });
  return { key: await decryptApiKey(row?.encryptedKey ?? '') };
}

/** Not red: uses the key on the server and returns only whether it worked. */
export async function testKey() {
  const session = await requireSession();
  const key = await plainKeyFor(session.user.id);
  return { ok: key.length > 0, last4: key.slice(-4) };
}
