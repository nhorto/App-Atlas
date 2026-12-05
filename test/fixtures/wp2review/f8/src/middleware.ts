// A hand-written gate: no auth library, nothing named like a check — and it refuses.
import { NextResponse, type NextRequest } from 'next/server';

export function middleware(req: NextRequest) {
  const key = req.headers.get('x-api-key');
  if (!key || key !== process.env.API_KEY) {
    return NextResponse.json({ error: 'missing or wrong key' }, { status: 401 });
  }
  return NextResponse.next();
}

export const config = { matcher: ['/api/:path*'] };
