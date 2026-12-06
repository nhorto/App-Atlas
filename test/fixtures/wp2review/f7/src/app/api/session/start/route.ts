import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
export async function POST(req: Request) {
  const x = await db.workoutSession.create({ data: await req.json() });
  return NextResponse.json(x);
}
