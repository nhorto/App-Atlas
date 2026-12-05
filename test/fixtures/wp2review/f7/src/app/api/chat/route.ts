import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { client } from '@/lib/ai';
export async function POST(req: Request) {
  const ai = client();
  const x = await db.chat.create({ data: await req.json() });
  return NextResponse.json(x);
}
