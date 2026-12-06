/** @fileoverview Not red: the publishable key and a payment's client secret are meant for the browser. */
import { Checkout } from '@/components/checkout';

async function createPaymentIntent() {
  return { client_secret: 'pi_secret_placeholder' };
}

export default async function CheckoutPage() {
  const intent = await createPaymentIntent();
  return <Checkout publishableKey={process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY} clientSecret={intent.client_secret} />;
}
