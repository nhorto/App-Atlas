'use client';
/** @fileoverview A chat box that talks to an AI provider. */
export default function Assistant({ apiKey, model }: { apiKey?: string; model: string }) {
  return <div data-model={model}>{apiKey ? 'ready' : 'no key'}</div>;
}
