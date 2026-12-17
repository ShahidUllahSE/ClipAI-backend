import Stripe from 'stripe'
import { env } from '../../config'
import { HTTP_STATUS } from '../../constants/http'
import { AppError } from '../../utils/AppError'

/** Every plan is paid through Stripe; nothing is activated without a checkout. */
export const PAID_PLAN_IDS = ['test', 'basic', 'standard', 'pro', 'unlimited'] as const
export type PaidPlanId = (typeof PAID_PLAN_IDS)[number]

/** Subscription states that still bill the customer. */
const BILLING_STATES: Stripe.Subscription.Status[] = ['active', 'trialing', 'past_due']

let stripeClient: Stripe | null = null

export function stripe(): Stripe {
  if (!env.STRIPE_SECRET_KEY) {
    throw new AppError('Payments are not configured yet.', HTTP_STATUS.SERVICE_UNAVAILABLE)
  }
  stripeClient ??= new Stripe(env.STRIPE_SECRET_KEY)
  return stripeClient
}

function priceByPlan(): Record<PaidPlanId, string> {
  return {
    test: env.STRIPE_PRICE_TEST,
    basic: env.STRIPE_PRICE_BASIC,
    standard: env.STRIPE_PRICE_STANDARD,
    pro: env.STRIPE_PRICE_PRO,
    unlimited: env.STRIPE_PRICE_UNLIMITED,
  }
}

export function priceIdFor(planId: PaidPlanId): string {
  const priceId = priceByPlan()[planId]
  if (!priceId) {
    throw new AppError(`The ${planId} plan has no Stripe price configured.`, HTTP_STATUS.SERVICE_UNAVAILABLE)
  }
  return priceId
}

/** Maps a Stripe price back to our plan id (used by the webhook). */
export function planForPrice(priceId: string | undefined): PaidPlanId | null {
  if (!priceId) return null
  const prices = priceByPlan()
  return PAID_PLAN_IDS.find((planId) => prices[planId] === priceId) ?? null
}

export function isBillingState(status: Stripe.Subscription.Status): boolean {
  return BILLING_STATES.includes(status)
}

/**
 * Starts a Stripe Checkout for a paid plan, or moves an existing paid
 * subscription to the new plan in place (so the customer never has two).
 */
export async function startCheckoutOrChange(input: {
  userId: string
  email: string
  planId: PaidPlanId
  stripeSubscriptionId?: string | null
}): Promise<{ url: string } | { changed: true }> {
  if (input.stripeSubscriptionId) {
    const subscription = await stripe().subscriptions.retrieve(input.stripeSubscriptionId)
    if (isBillingState(subscription.status)) {
      const item = subscription.items.data[0]
      const targetPrice = priceIdFor(input.planId)
      if (item.price.id === targetPrice) {
        throw new AppError('You are already on this plan.', HTTP_STATUS.CONFLICT)
      }
      await stripe().subscriptions.update(subscription.id, {
        items: [{ id: item.id, price: targetPrice }],
        proration_behavior: 'create_prorations',
        metadata: { userId: input.userId, planId: input.planId },
      })
      return { changed: true }
    }
  }

  const session = await stripe().checkout.sessions.create({
    mode: 'subscription',
    line_items: [{ price: priceIdFor(input.planId), quantity: 1 }],
    customer_email: input.email,
    client_reference_id: input.userId,
    metadata: { userId: input.userId, planId: input.planId },
    subscription_data: {
      metadata: { userId: input.userId, planId: input.planId },
    },
    success_url: `${env.CLIENT_URL}/app/subscription?status=success`,
    cancel_url: `${env.CLIENT_URL}/app/subscription?status=cancelled`,
  })

  if (!session.url) {
    throw new AppError('Could not start checkout. Try again.', HTTP_STATUS.BAD_GATEWAY)
  }
  return { url: session.url }
}

/** Stops billing right away. Ignores subscriptions Stripe no longer knows about. */
export async function cancelStripeSubscription(subscriptionId: string): Promise<void> {
  try {
    await stripe().subscriptions.cancel(subscriptionId)
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code !== 'resource_missing') throw error
  }
}
