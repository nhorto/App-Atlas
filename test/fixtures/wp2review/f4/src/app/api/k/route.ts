import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
export async function DELETE(req: Request) {
  const { searchParams } = new URL(req.url);
  const userId = searchParams.get('userId');
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  await db.item.deleteMany({ where: { userId } });
  return NextResponse.json({ ok: true });
}
