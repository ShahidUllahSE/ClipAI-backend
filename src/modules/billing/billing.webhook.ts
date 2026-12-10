import type { Request, Response } from 'express'
import type Stripe from 'stripe'
import { env } from '../../config'
import { PLAN_EDIT_QUOTA, type PlanId } from '../../constants/plans'
import { TokenLedgerModel } from '../admin/models/token-ledger.model'
import { UserModel } from '../user/user.model'
import { PAID_PLAN_IDS, isBillingState, planForPrice, stripe, type PaidPlanId } from './billing.service'

/**
 * Stripe webhook: keeps plans and token balances in step with payments.
 * Mounted before express.json() because Stripe signs the raw request body.
 */

function refId(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null
  return typeof value === 'string' ? value : value.id
}

/** Give the user a plan and a full token balance, and record the change. */
async function applyPlan(input: {
  userId: string
  planId: PlanId
  note: string
  stripeCustomerId?: string | null
  stripeSubscriptionId?: string | null
}) {
  const user = await UserModel.findById(input.userId).exec()
  if (!user) return

  const quota = PLAN_EDIT_QUOTA[input.planId]
  const before = user.remainingEdits ?? 0
  user.planId = input.planId
  user.remainingEdits = quota
  user.billingStatus = 'active'
  if (input.stripeCustomerId) user.stripeCustomerId = input.stripeCustomerId
  if (input.stripeSubscriptionId !== undefined) user.stripeSubscriptionId = input.stripeSubscriptionId
  await user.save()

  await TokenLedgerModel.create({
    userId: user._id,
    delta: quota - before,
    balanceAfter: quota,
    reason: 'plan_change',
    note: input.note.slice(0, 240),
  })
}

async function onCheckoutCompleted(session: Stripe.Checkout.Session) {
  if (session.mode !== 'subscription') return

  const userId = session.metadata?.userId || session.client_reference_id
  const planId = session.metadata?.planId as PaidPlanId | undefined
  if (!userId || !planId || !PAID_PLAN_IDS.includes(planId)) return

  await applyPlan({
    userId,
    planId,
    note: `Subscribed to ${planId} via Stripe checkout`,
    stripeCustomerId: refId(session.customer),
    stripeSubscriptionId: refId(session.subscription),
  })
}

/** Monthly renewal: refill the balance for the user's current plan. */
async function onInvoicePaid(invoice: Stripe.Invoice) {
  // The first invoice is already handled by checkout.session.completed.
  if (invoice.billing_reason !== 'subscription_cycle') return

  const customerId = refId(invoice.customer)
  if (!customerId) return
  const user = await UserModel.findOne({ stripeCustomerId: customerId }).select('planId').lean().exec()
  if (!user) return

  await applyPlan({
    userId: String(user._id),
    planId: user.planId as PlanId,
    note: 'Monthly renewal via Stripe',
  })
}

async function setBillingStatus(customer: string | { id: string } | null | undefined, status: 'past_due') {
  const customerId = refId(customer)
  if (!customerId) return
  await UserModel.updateOne({ stripeCustomerId: customerId }, { $set: { billingStatus: status } }).exec()
}

/**
 * Plan changed in Stripe (upgrade, downgrade, or renewal state). Only refill
 * tokens when the plan or the subscription actually changed, so a repeated
 * event never gives free tokens mid-cycle.
 */
async function onSubscriptionUpdated(subscription: Stripe.Subscription) {
  if (!isBillingState(subscription.status)) return
  const customerId = refId(subscription.customer)
  if (!customerId) return

  const planId = planForPrice(subscription.items.data[0]?.price.id)
  if (!planId) return

  const user = await UserModel.findOne({ stripeCustomerId: customerId }).select('planId stripeSubscriptionId').lean().exec()
  if (!user) return
  if (user.planId === planId && user.stripeSubscriptionId === subscription.id) return

  await applyPlan({
    userId: String(user._id),
    planId,
    note: `Plan changed to ${planId} via Stripe`,
    stripeSubscriptionId: subscription.id,
  })
}

/** Subscription ended: drop back to Basic with the Basic balance. */
async function onSubscriptionEnded(subscription: Stripe.Subscription) {
  const customerId = refId(subscription.customer)
  if (!customerId) return
  const user = await UserModel.findOne({ stripeCustomerId: customerId }).select('_id').lean().exec()
  if (!user) return

  await applyPlan({
    userId: String(user._id),
    planId: 'basic',
    note: 'Subscription ended, moved to Basic',
    stripeSubscriptionId: null,
  })
  await UserModel.updateOne({ _id: user._id }, { $set: { billingStatus: 'canceled' } }).exec()
}

export async function handleStripeWebhook(req: Request, res: Response) {
  if (!env.STRIPE_WEBHOOK_SECRET) {
    res.status(503).send('Webhook is not configured.')
    return
  }

  let event: Stripe.Event
  try {
    event = stripe().webhooks.constructEvent(
      req.body as Buffer,
      String(req.headers['stripe-signature'] ?? ''),
      env.STRIPE_WEBHOOK_SECRET,
    )
  } catch {
    res.status(400).send('Invalid signature.')
    return
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed':
        await onCheckoutCompleted(event.data.object)
        break
      case 'invoice.paid':
        await onInvoicePaid(event.data.object)
        break
      case 'invoice.payment_failed':
        await setBillingStatus(event.data.object.customer, 'past_due')
        break
      case 'customer.subscription.updated':
        await onSubscriptionUpdated(event.data.object)
        break
      case 'customer.subscription.deleted':
        await onSubscriptionEnded(event.data.object)
        break
      default:
        break
    }
    res.json({ received: true })
  } catch (error) {
    // A 500 makes Stripe retry the event later.
    console.error('[billing] webhook failed for', event.type, error)
    res.status(500).send('Webhook handler failed.')
  }
}
