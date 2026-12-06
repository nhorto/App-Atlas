import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { assertAdmin } from '@/lib/auth';
export async function POST(req: Request) {
  try {
    const body = await req.json();
    assertAdmin(req);
    const x = await db.item.create({ data: body });
    return NextResponse.json(x);
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
