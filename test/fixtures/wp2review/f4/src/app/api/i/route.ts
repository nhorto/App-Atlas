import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { assertAdmin } from '@/lib/auth';
export async function POST(req: Request) {
  assertAdmin(req);
  const x = await db.item.create({ data: await req.json() });
  return NextResponse.json(x);
}
