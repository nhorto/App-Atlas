/** @fileoverview Red: a route handler that sends a stored key back in its response. */
import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth';
import { db, decryptApiKey } from '@/lib/db';

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await requireSession();
  const { id } = await params;
  const row = await db.query.apiKeys.findFirst({ id, userId: session.user.id });
  if (!row) return NextResponse.json({ error: 'not found' }, { status: 404 });
  return NextResponse.json({ id: row.id, apiKey: await decryptApiKey(row.encryptedKey) });
}
