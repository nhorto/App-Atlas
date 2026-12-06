import OpenAI from 'openai';
export function client() {
  if (!process.env.OPENAI_API_KEY) console.error('OPENAI_API_KEY missing - requests will be Unauthorized');
  return new OpenAI();
}
