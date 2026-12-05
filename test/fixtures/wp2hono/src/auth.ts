// The shape of a typical agent-built Worker's auth helpers: two that refuse, one that only reads.
import { HttpError } from './errors.ts';

type C = { req: { header(name: string): string | undefined }; env: Record<string, string> };

export interface Person {
  id: string;
}

function bearer(c: C): string | null {
  const h = c.req.header('authorization') || '';
  return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : null;
}

// Reads who is signed in. A stranger gets null and the caller carries on.
export async function currentPerson(c: C): Promise<Person | null> {
  const token = c.req.header('cookie');
  if (!token) return null;
  return { id: token };
}

export async function requirePerson(c: C): Promise<Person> {
  const p = await currentPerson(c);
  if (!p) throw new HttpError(401, 'Sign in first.');
  return p;
}

// Refuses at the end, after a loop that returns on a match.
export function requireAgent(c: C): string {
  const t = bearer(c);
  const map: Record<string, string> = JSON.parse(c.env.AGENT_TOKENS || '{}');
  for (const [machine, tok] of Object.entries(map)) if (t && t === tok) return machine;
  throw new HttpError(401, 'Bad agent token.');
}

export function requireOrch(c: C) {
  const t = bearer(c);
  if (!t || !c.env.ORCH_TOKEN || t !== c.env.ORCH_TOKEN) throw new HttpError(401, 'Bad orchestrator token');
}
