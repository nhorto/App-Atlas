import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
export async function POST(req: Request) {
  const x = await db.feed.updateMany({ data: { stale: true } });
  return NextResponse.json(x);
}
