// A helper with an ownership check, one hop from the handler: it signs the caller in
// through requirePerson (a second hop) and refuses anybody who is not the card's owner.
import { requirePerson } from './auth.ts';
import { HttpError } from './errors.ts';

type C = { req: { header(name: string): string | undefined }; env: Record<string, string> };

export async function ownCard(c: C, id: string) {
  const me = await requirePerson(c);
  const card = { id, owner: 'someone' };
  if (card.owner !== me.id) throw new HttpError(403, 'Not your card.');
  return card;
}
