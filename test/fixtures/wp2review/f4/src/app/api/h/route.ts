import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { errorResponse } from '@/lib/errors';
export async function POST(req: Request) {
  if (req.headers.get('x-admin-key') !== process.env.ADMIN_KEY) return errorResponse('Unauthorized', 401);
  const x = await db.item.create({ data: await req.json() });
  return NextResponse.json(x);
}
