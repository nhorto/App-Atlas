import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
export async function POST(req: Request) {
  const { noteId, userId } = await req.json();
  const note = await db.note.findUnique({ where: { id: noteId } });
  if (note?.ownerId !== userId) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  await db.note.delete({ where: { id: noteId } });
  return NextResponse.json({ ok: true });
}
