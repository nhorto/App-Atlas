import { NextResponse, type NextRequest } from 'next/server';
import { getToken } from 'next-auth/jwt';
const PUBLIC = ['/api/public', '/api/webhooks'];
export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  if (PUBLIC.some((p) => pathname.startsWith(p))) return NextResponse.next();
  const token = await getToken({ req });
  if (!token) return NextResponse.redirect(new URL('/login', req.url));
  return NextResponse.next();
}
export const config = { matcher: ['/api/:path*'] };
