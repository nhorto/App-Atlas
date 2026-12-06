import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { db } from '@/lib/db';
import { errorResponse } from '@/lib/errors';
export async function POST(req: Request) {
  const session = await getServerSession();
  if (!session) return errorResponse('Unauthorized', 401);
  const x = await db.item.create({ data: await req.json() });
  return NextResponse.json(x);
}
