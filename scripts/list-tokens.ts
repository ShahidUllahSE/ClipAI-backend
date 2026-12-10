/**
 * Print the tokens (edit balances) stored in the database.
 *
 *   npx tsx scripts/list-tokens.ts            → every user's remaining tokens
 *   npx tsx scripts/list-tokens.ts --ledger   → full token ledger history
 *   npx tsx scripts/list-tokens.ts --json     → raw JSON instead of a table
 *
 * Reads MONGODB_URI from .env, same as the server.
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { env } from '../src/config'
import { TokenLedgerModel } from '../src/modules/admin/models/token-ledger.model'
import { UserModel } from '../src/modules/user/user.model'

const args = new Set(process.argv.slice(2))
const asJson = args.has('--json')
const showLedger = args.has('--ledger')

async function main() {
  await mongoose.connect(env.MONGODB_URI)

  if (showLedger) {
    const rows = await TokenLedgerModel.find({})
      .sort({ createdAt: -1 })
      .select('userId delta balanceAfter reason note createdAt')
      .lean()
      .exec()

    if (asJson) {
      console.log(JSON.stringify(rows, null, 2))
    } else {
      console.table(
        rows.map((r) => ({
          when: new Date(r.createdAt as Date).toISOString(),
          userId: String(r.userId),
          delta: r.delta,
          balanceAfter: r.balanceAfter,
          reason: r.reason,
          note: r.note,
        })),
      )
    }
    console.log(`${rows.length} ledger row(s)`)
  } else {
    const users = await UserModel.find({})
      .sort({ createdAt: -1 })
      .select('name email planId remainingEdits isActive role')
      .lean()
      .exec()

    const total = users.reduce((sum, u) => sum + (u.remainingEdits ?? 0), 0)

    if (asJson) {
      console.log(JSON.stringify(users, null, 2))
    } else {
      console.table(
        users.map((u) => ({
          email: u.email,
          name: u.name,
          plan: u.planId,
          tokensLeft: u.remainingEdits,
          role: u.role,
          active: u.isActive,
        })),
      )
    }
    console.log(`${users.length} user(s), ${total} token(s) left in total`)
  }

  await mongoose.disconnect()
}

main().catch(async (error) => {
  console.error('Failed to list tokens:', error instanceof Error ? error.message : error)
  await mongoose.disconnect().catch(() => undefined)
  process.exit(1)
})
