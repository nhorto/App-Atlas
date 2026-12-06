'use client';
/** @fileoverview Lists the signed-in person's sessions and lets them sign one out. */
export function SessionList({ sessions }: { sessions: { id: string; token?: string; lastFour?: string }[] }) {
  return <ul>{sessions.map((session) => <li key={session.id}>{session.lastFour ?? session.id}</li>)}</ul>;
}
