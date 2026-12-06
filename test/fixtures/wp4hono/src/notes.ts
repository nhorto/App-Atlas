import { db } from './db';

/** One hop from the handler: writes the note. */
export async function saveNote(text: string) {
  return db.note.create({ data: { text } });
}

/** Two hops from the handler: the write is one call further down. */
export async function archiveNote(id: string) {
  return markArchived(id);
}

async function markArchived(id: string) {
  return db.note.update({ where: { id }, data: { archived: true } });
}

/** Three hops: further than App Atlas follows. */
export async function purgeNotes() {
  return stepOne();
}
async function stepOne() {
  return stepTwo();
}
async function stepTwo() {
  return db.note.deleteMany({});
}

/** Removes a user's saved favorite — the id comes from whoever calls this. */
export async function removeFavorite(userId: string, recipeId: string) {
  return db.favorite.deleteMany({ where: { userId, recipeId } });
}
