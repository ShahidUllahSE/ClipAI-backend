import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../../middleware/auth.middleware'
import { HTTP_STATUS } from '../../constants/http'
import { UserModel } from '../user/user.model'
import { asyncHandler } from '../../utils/asyncHandler'
import { AppError } from '../../utils/AppError'
import { sendSuccess } from '../../utils/response'
import { PAID_PLAN_IDS, startCheckoutOrChange } from './billing.service'

const router = Router()

const checkoutSchema = z.object({
  planId: z.enum(PAID_PLAN_IDS),
})

/**
 * Paid plans are only ever granted by Stripe. This returns a Checkout URL for
 * a new subscriber, or changes an existing subscription in place.
 */
router.post(
  '/checkout',
  requireAuth,
  asyncHandler(async (req, res) => {
    const parsed = checkoutSchema.safeParse(req.body)
    if (!parsed.success) {
      throw new AppError('Choose a valid plan.', HTTP_STATUS.BAD_REQUEST)
    }

    const user = await UserModel.findById(req.userId)
      .select('email stripeSubscriptionId')
      .lean()
      .exec()
    if (!user) {
      throw new AppError('Not signed in.', HTTP_STATUS.UNAUTHORIZED)
    }

    const result = await startCheckoutOrChange({
      userId: String(req.userId),
      email: user.email,
      planId: parsed.data.planId,
      stripeSubscriptionId: user.stripeSubscriptionId,
    })
    sendSuccess(res, result)
  }),
)

export const billingRoutes = router
