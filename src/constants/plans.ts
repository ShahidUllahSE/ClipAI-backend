export const PLAN_IDS = ['test', 'basic', 'standard', 'pro', 'unlimited'] as const
export type PlanId = (typeof PLAN_IDS)[number]

export const PLAN_EDIT_QUOTA: Record<PlanId, number> = {
  test: 5,
  basic: 80,
  standard: 200,
  pro: 400,
  unlimited: 9999,
}

/** Credits granted once to a new account when its email is verified. */
export const FREE_TRIAL_CREDITS = 10

export const BILLING_STATUSES = [
  'trial',
  'active',
  'past_due',
  'canceled',
  'none',
] as const
export type BillingStatus = (typeof BILLING_STATUSES)[number]

export const TOKEN_TYPES = {
  EMAIL_VERIFY: 'email_verify',
  PASSWORD_RESET: 'password_reset',
} as const

export type TokenType = (typeof TOKEN_TYPES)[keyof typeof TOKEN_TYPES]

export const TOKEN_TTL_MS = {
  EMAIL_VERIFY: 24 * 60 * 60 * 1000,
  PASSWORD_RESET: 60 * 60 * 1000,
} as const
