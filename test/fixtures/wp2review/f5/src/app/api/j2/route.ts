import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { loadContext } from '@/lib/errors';
export async function POST(req: Request) {
  try {
    loadContext(req);
    const x = await db.item.create({ data: await req.json() });
    return NextResponse.json(x);
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
