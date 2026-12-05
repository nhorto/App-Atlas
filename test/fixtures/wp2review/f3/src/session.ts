import { UnauthorizedError } from './errors';
export async function getUserOrThrow(req: any) {
  const u = req.session?.user;
  if (!u) throw new UnauthorizedError();
  return u;
}
export async function verifyAuth(req: any) {
  const t = req.headers.authorization;
  if (!t) return { ok: false as const };
  return { ok: true as const, user: t };
}
