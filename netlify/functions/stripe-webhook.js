import Stripe from 'stripe';
import crypto from 'node:crypto';

// Stripe metadata.product values set at payment intent creation
const PRODUCT_AI = 'AI Content to Cash System';
const PRODUCT_LUXE = 'The Luxe Editorial Vault - Founding Access';

const LUXE_PROVISION_URL =
  'https://luxe-editorial-vault.lovable.app/api/public/provision-luxe-access';

function createLuxeSignature(timestamp, rawBody, secret) {
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`v1:${timestamp}:${rawBody}`)
    .digest('hex');

  return `v1=${digest}`;
}

export const handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method not allowed' };
  }

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  const sig = event.headers['stripe-signature'];

  let stripeEvent;

  try {
    stripeEvent = stripe.webhooks.constructEvent(
      event.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error(
      '[stripe-webhook] Signature verification failed:',
      err.message
    );

    return {
      statusCode: 400,
      body: JSON.stringify({ error: 'Invalid signature' }),
    };
  }

  // ------------------------------------------------------------
  // LUXE REFUNDS
  // ------------------------------------------------------------
  // Stripe sends charge.refunded when a charge has been refunded.
  // The refund event has its own event ID, so LUXE revocation looks
  // up the original purchase by provider_payment_id.
  if (stripeEvent.type === 'charge.refunded') {
    const charge = stripeEvent.data.object;
    const paymentIntentId =
      typeof charge.payment_intent === 'string'
        ? charge.payment_intent
        : charge.payment_intent?.id;

    if (!paymentIntentId) {
      return {
        statusCode: 200,
        body: JSON.stringify({ received: true, skipped: 'no payment intent' }),
      };
    }

    try {
      const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
      const product = paymentIntent.metadata?.product || '';

      if (product !== PRODUCT_LUXE) {
        return {
          statusCode: 200,
          body: JSON.stringify({ received: true }),
        };
      }

      // Only a full refund should revoke LUXE access. Stripe can emit
      // charge.refunded for partial refunds too, so leave membership intact
      // until the total refunded amount reaches the original charge amount.
      if (charge.amount_refunded < charge.amount) {
        console.log(
          '[stripe-webhook] Skipping partial LUXE refund:',
          paymentIntentId,
          charge.amount_refunded,
          '/',
          charge.amount
        );

        return {
          statusCode: 200,
          body: JSON.stringify({ received: true, skipped: 'partial refund' }),
        };
      }

      const email =
        paymentIntent.receipt_email ||
        paymentIntent.metadata?.email ||
        charge.billing_details?.email;

      if (!email) {
        console.error(
          '[stripe-webhook] LUXE refund has no buyer email:',
          paymentIntentId
        );

        return {
          statusCode: 500,
          body: JSON.stringify({ error: 'LUXE refund has no email' }),
        };
      }

      const provisionSecret = process.env.LUXE_PROVISION_SECRET;
      if (!provisionSecret) {
        console.error('[stripe-webhook] LUXE_PROVISION_SECRET missing');
        return {
          statusCode: 500,
          body: JSON.stringify({ error: 'LUXE provisioning not configured' }),
        };
      }

      const timestamp = Math.floor(Date.now() / 1000).toString();
      const provisionPayload = {
        provider: 'stripe',
        provider_event_id: stripeEvent.id,
        provider_payment_id: paymentIntentId,
        product_code: 'LUXE',
        buyer_email: email.toLowerCase().trim(),
        amount_cents: paymentIntent.amount_received ?? paymentIntent.amount,
        currency: paymentIntent.currency,
        purchased_at: new Date(stripeEvent.created * 1000).toISOString(),
        event_type: 'purchase.refunded',
      };

      const rawBody = JSON.stringify(provisionPayload);
      const signature = createLuxeSignature(
        timestamp,
        rawBody,
        provisionSecret
      );

      const provisionResponse = await fetch(LUXE_PROVISION_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-luxe-timestamp': timestamp,
          'x-luxe-signature': signature,
        },
        body: rawBody,
      });

      const provisionData = await provisionResponse.json().catch(() => ({}));

      console.log(
        '[stripe-webhook] LUXE refund provisioning status:',
        provisionResponse.status
      );

      if (!provisionResponse.ok) {
        console.error(
          '[stripe-webhook] LUXE refund provisioning failed:',
          JSON.stringify(provisionData)
        );

        return {
          statusCode: 500,
          body: JSON.stringify({ error: 'LUXE refund provisioning failed' }),
        };
      }

      return {
        statusCode: 200,
        body: JSON.stringify({ received: true, status: provisionData.status }),
      };
    } catch (err) {
      console.error(
        '[stripe-webhook] LUXE refund request failed:',
        err.message
      );

      return {
        statusCode: 500,
        body: JSON.stringify({ error: 'LUXE refund request failed' }),
      };
    }
  }

  if (stripeEvent.type !== 'payment_intent.succeeded') {
    return {
      statusCode: 200,
      body: JSON.stringify({ received: true }),
    };
  }

  const paymentIntent = stripeEvent.data.object;
  const email =
    paymentIntent.receipt_email || paymentIntent.metadata?.email;

  if (!email) {
    console.log(
      '[stripe-webhook] No email on payment_intent:',
      paymentIntent.id
    );

    return {
      statusCode: 200,
      body: JSON.stringify({
        received: true,
        skipped: 'no email',
      }),
    };
  }

  // Identify which product was purchased.
  const product = paymentIntent.metadata?.product || '';

  let groupId;

  if (product === PRODUCT_LUXE) {
    groupId = process.env.SENDER_GROUP_LUXE_BUYER;
  } else if (product === PRODUCT_AI) {
    groupId = process.env.SENDER_GROUP_AI_BUYER;
  } else {
    // Preserve existing behavior for unknown products.
    console.warn(
      '[stripe-webhook] Unknown product metadata:',
      product,
      '— defaulting to AI buyer group'
    );

    groupId = process.env.SENDER_GROUP_AI_BUYER;
  }

  console.log(
    '[stripe-webhook] pi:',
    paymentIntent.id,
    'email:',
    email,
    'product:',
    product,
    'group:',
    groupId
  );

  // ------------------------------------------------------------
  // LUXE ENTITLEMENT PROVISIONING
  // ------------------------------------------------------------
  //
  // This replaces the old dormant:
  // pending_vault_access
  // grant_vault_access_by_email
  //
  // The LUXE entitlement must be established BEFORE Sender.
  // If provisioning fails, return 500 so Stripe can retry.
  //
  if (product === PRODUCT_LUXE) {
    const provisionSecret = process.env.LUXE_PROVISION_SECRET;

    if (!provisionSecret) {
      console.error(
        '[stripe-webhook] LUXE_PROVISION_SECRET missing'
      );

      return {
        statusCode: 500,
        body: JSON.stringify({
          error: 'LUXE provisioning not configured',
        }),
      };
    }

    const timestamp = Math.floor(Date.now() / 1000).toString();

    const provisionPayload = {
      provider: 'stripe',
      provider_event_id: stripeEvent.id,
      provider_payment_id: paymentIntent.id,
      product_code: 'LUXE',
      buyer_email: email.toLowerCase().trim(),
      amount_cents:
        paymentIntent.amount_received ?? paymentIntent.amount,
      currency: paymentIntent.currency,
      purchased_at: new Date(
        stripeEvent.created * 1000
      ).toISOString(),
      event_type: 'purchase.completed',
    };

    const rawBody = JSON.stringify(provisionPayload);

    const signature = createLuxeSignature(
      timestamp,
      rawBody,
      provisionSecret
    );

    try {
      const provisionResponse = await fetch(
        LUXE_PROVISION_URL,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-luxe-timestamp': timestamp,
            'x-luxe-signature': signature,
          },
          body: rawBody,
        }
      );

      const provisionData =
        await provisionResponse.json().catch(() => ({}));

      console.log(
        '[stripe-webhook] LUXE provisioning status:',
        provisionResponse.status
      );

      if (!provisionResponse.ok) {
        console.error(
          '[stripe-webhook] LUXE provisioning failed:',
          JSON.stringify(provisionData)
        );

        return {
          statusCode: 500,
          body: JSON.stringify({
            error: 'LUXE provisioning failed',
          }),
        };
      }
    } catch (err) {
      console.error(
        '[stripe-webhook] LUXE provisioning request failed:',
        err.message
      );

      return {
        statusCode: 500,
        body: JSON.stringify({
          error: 'LUXE provisioning request failed',
        }),
      };
    }
  }

  // ------------------------------------------------------------
  // SENDER
  // ------------------------------------------------------------

  const apiKey = process.env.SENDER_API_KEY;

  if (!apiKey) {
    console.error('[stripe-webhook] SENDER_API_KEY missing');

    return {
      statusCode: 500,
      body: JSON.stringify({
        error: 'Sender not configured',
      }),
    };
  }

  if (!groupId) {
    console.error(
      '[stripe-webhook] Buyer group env var missing for product:',
      product
    );

    return {
      statusCode: 500,
      body: JSON.stringify({
        error: 'Group not configured',
      }),
    };
  }

  try {
    const res = await fetch(
      'https://api.sender.net/v2/subscribers',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          email,
          groups: [groupId],
        }),
      }
    );

    const data = await res.json();

    console.log(
      '[stripe-webhook] Sender status:',
      res.status
    );

    if (!res.ok) {
      console.error(
        '[stripe-webhook] Sender error:',
        JSON.stringify(data)
      );

      return {
        statusCode: 500,
        body: JSON.stringify({
          error: 'Sender error',
          details: data,
        }),
      };
    }

    return {
      statusCode: 200,
      body: JSON.stringify({
        received: true,
      }),
    };
  } catch (err) {
    console.error(
      '[stripe-webhook] fetch error:',
      err.message
    );

    return {
      statusCode: 500,
      body: JSON.stringify({
        error: err.message,
      }),
    };
  }
};