import type { Request } from 'express'
import { Router } from 'express'
import { HTTP_STATUS } from '../../constants/http'
import { requireAuth } from '../../middleware/auth.middleware'
import { asyncHandler } from '../../utils/asyncHandler'
import { AppError } from '../../utils/AppError'
import { sendSuccess } from '../../utils/response'
import { subtitleService } from './subtitle.service'

function requireUserId(req: Request) {
  if (!req.userId) throw new AppError('Not signed in.', HTTP_STATUS.UNAUTHORIZED)
  return req.userId
}

/** Mounted under /api/projects — adds /:id/subtitles endpoints only. */
const router = Router()

router.get(
  '/:id/subtitles',
  requireAuth,
  asyncHandler(async (req, res) => {
    sendSuccess(res, await subtitleService.getForProject(String(req.params.id), requireUserId(req)))
  }),
)

router.post(
  '/:id/subtitles/extract',
  requireAuth,
  asyncHandler(async (req, res) => {
    sendSuccess(res, await subtitleService.retryForProject(String(req.params.id), requireUserId(req)))
  }),
)

router.get(
  '/:id/subtitles/file',
  requireAuth,
  asyncHandler(async (req, res) => {
    const format = String(req.query.format ?? 'srt').toLowerCase()
    const file = await subtitleService.fileForProject(String(req.params.id), requireUserId(req), format)
    const ascii = file.filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '_')
    res.setHeader('Content-Type', file.mime)
    res.setHeader('Content-Disposition', `attachment; filename="${ascii}"`)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.send(file.body)
  }),
)

export const subtitleRoutes = router
