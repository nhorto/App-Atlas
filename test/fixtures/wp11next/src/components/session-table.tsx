/** @fileoverview A server-rendered table of sessions: it renders on the server and only shows ids. */
export function SessionTable({ sessions }: { sessions: { id: string; token: string }[] }) {
  return <table><tbody>{sessions.map((session) => <tr key={session.id}><td>{session.id}</td></tr>)}</tbody></table>;
}
