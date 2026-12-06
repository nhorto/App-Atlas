/** @fileoverview A paid AI call with the app's own key — what "can someone run up your bill" is about. */
const AI = 'https://api.openai.com/v1';

/** Sends text to a paid AI service and returns its answer. */
export async function summarize(text: string) {
  const res = await fetch(`${AI}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: JSON.stringify({ model: 'small', messages: [{ role: 'user', content: text }] }),
  });
  return res.json();
}
