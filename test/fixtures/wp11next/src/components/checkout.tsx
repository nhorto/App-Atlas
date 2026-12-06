'use client';
/** @fileoverview The payment form, which needs the publishable key and the payment's client secret. */
export function Checkout({ publishableKey, clientSecret }: { publishableKey?: string; clientSecret: string }) {
  return <form data-key={publishableKey} data-secret={clientSecret.length} />;
}
