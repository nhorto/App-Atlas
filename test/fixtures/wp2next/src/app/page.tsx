// The home page reads who is signed in to choose a button, and shows everyone the page.
import { auth } from '../lib/auth';

export default async function Home() {
  const session = await auth();
  return <main>{session ? <a href="/dashboard">Open</a> : <a href="/login">Sign in</a>}</main>;
}
