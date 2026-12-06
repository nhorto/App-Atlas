const OPENAI = 'https://api.openai.com/v1';

/** Calls a paid AI service with the app's own key. The address is built from a constant. */
export async function summarize(text) {
  const res = await fetch(`${OPENAI}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: text }] }),
  });
  return res.json();
}
