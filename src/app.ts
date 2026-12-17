import path from 'path'
import cors from 'cors'
import express from 'express'
import helmet from 'helmet'
import morgan from 'morgan'
import { env } from './config'
import {
  errorHandler,
  notFoundHandler,
} from './middleware/error.middleware'
import { maintenanceGate } from './middleware/maintenance.middleware'
import { handleStripeWebhook } from './modules/billing'
import { apiRouter } from './routes'
import { isS3Enabled, signedS3Url } from './integrations/s3.service'

export function createApp() {
  const app = express()
  const uploadsDir = path.resolve(process.cwd(), env.UPLOAD_DIR)

  // Serve videos before Helmet. HSTS + upgrade-insecure-requests on HTTP
  // makes the browser try HTTPS, so the player appears but never plays.
  app.use(
    '/uploads',
    (req, res, next) => {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
      // Range + short cache so finished MP4s start playing quickly on revisit.
      // No `immutable` — retries overwrite the same output filename.
      if (/\.(mp4|mov|webm)$/i.test(req.path)) {
        res.setHeader('Accept-Ranges', 'bytes')
        res.setHeader('Cache-Control', 'public, max-age=120')
      }
      if ('download' in req.query) {
        const raw =
          typeof req.query.filename === 'string' && req.query.filename.trim()
            ? req.query.filename.trim()
            : path.basename(req.path) || 'video.mp4'
        const ascii = raw
          .replace(/[^\x20-\x7E]+/g, '_')
          .replace(/"/g, '_')
          .slice(0, 160)
        const encoded = encodeURIComponent(raw.slice(0, 160))
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
        )
        res.setHeader('Cache-Control', 'private, no-store')
      }
      next()
    },
    express.static(uploadsDir, { acceptRanges: true, fallthrough: true }),
  )

  // S3 media: stable URL -> 302 to a 1-hour signed URL (bucket stays private).
  // Supports ?download&filename=... like /uploads.
  app.get(/^\/api\/media\/((?:uploads|outputs)\/[\w.\-]+)$/, async (req, res, next) => {
    try {
      if (!isS3Enabled()) return res.status(404).json({ message: 'Not found' })
      const key = (req.params as Record<string, string>)[0]
      let disposition: string | undefined
      if ('download' in req.query) {
        const raw =
          typeof req.query.filename === 'string' && req.query.filename.trim()
            ? req.query.filename.trim()
            : path.basename(key)
        const ascii = raw.replace(/[^\x20-\x7E]+/g, '_').replace(/"/g, '_').slice(0, 160)
        disposition = `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(raw.slice(0, 160))}`
      }
      res.setHeader('Cache-Control', 'private, no-store')
      res.redirect(302, await signedS3Url(key, 3600, disposition))
    } catch (error) {
      next(error)
    }
  })

  app.use(
    helmet({
      hsts: false,
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  )
  app.use(
    cors({
      origin: env.isDev ? true : [env.CLIENT_URL],
      credentials: true,
    }),
  )
  // Stripe signs the raw body, so the webhook must run before JSON parsing.
  app.post('/api/billing/webhook', express.raw({ type: 'application/json' }), handleStripeWebhook)
  app.use(express.json({ limit: '2mb' }))
  app.use(morgan(env.isDev ? 'dev' : 'combined'))
  app.use(maintenanceGate)

  app.use('/api', apiRouter)

  app.use(notFoundHandler)
  app.use(errorHandler)

  return app
}
