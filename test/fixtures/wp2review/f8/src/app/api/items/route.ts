import { db } from '../../../lib/db';

export async function POST(req: Request) {
  const item = await db.item.create({ data: await req.json() });
  return Response.json(item);
}
