export class HttpError extends Error { constructor(public status: number, m: string) { super(m); } }
export function loadContext(req: Request) {
  if (!req.headers.get('x-key')) throw new HttpError(401, 'no key');
}
