/** @fileoverview Red: a secret environment variable passed straight into a client component. */
import Assistant from '@/components/assistant';

export default function AssistantPage() {
  return <Assistant model="gpt" apiKey={process.env.OPENAI_API_KEY} />;
}
