import fs from 'fs'
import path from 'path'
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import mongoose from 'mongoose'
import multer from 'multer'
import { env } from '../../config'
import { HTTP_STATUS } from '../../constants/http'
import { UPLOAD_LIMITS } from '../../constants/projects'
import { transcribeVideoCaptions } from '../../integrations/caption-transcribe.service'
import { asyncHandler } from '../../utils/asyncHandler'
import { AppError } from '../../utils/AppError'
import { sendSuccess } from '../../utils/response'
import { renderCaptionedVideo } from './caption.render'
import {
  parseOrThrow,
  renderPayloadSchema,
  stylePayloadSchema,
  translatePayloadSchema,
} from './caption.schema'
import { translateCues } from './caption.translate'
import { CaptionStyleModel, MAX_SAVED_CAPTION_STYLES } from './caption-style.model'

const ACCEPT_MIME = [
  ...UPLOAD_LIMITS.acceptMime,
  'audio/wav',
  'audio/x-wav',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/webm',
  'audio/aac',
] as const

/** Render jobs take minutes for long videos, so the request may stay open. */
const RENDER_TIMEOUT_MS = 30 * 60 * 1000
/** The render payload (cues with word timings) travels as a form field. */
const PAYLOAD_FIELD_BYTES = 8 * 1024 * 1024

function captionTmpDir() {
  const dir = path.resolve(process.cwd(), env.UPLOAD_DIR, '.caption-tmp')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

const captionFileFilter: multer.Options['fileFilter'] = (_req, file, cb) => {
  const allowedMime = ACCEPT_MIME.includes(file.mimetype as (typeof ACCEPT_MIME)[number])
  const allowedName = /\.(mp4|mov|webm|wav|mp3|m4a|aac)$/i.test(file.originalname)
  if (!allowedMime && !allowedName) {
    cb(new AppError('Unsupported file. Use MP4, MOV, WebM, or an audio file.', HTTP_STATUS.BAD_REQUEST))
    return
  }
  cb(null, true)
}

const transcribeUpload = multer({
  dest: captionTmpDir(),
  limits: { fileSize: UPLOAD_LIMITS.maxBytes },
  fileFilter: captionFileFilter,
}).single('file')

const renderUpload = multer({
  dest: captionTmpDir(),
  limits: { fileSize: UPLOAD_LIMITS.maxBytes, fieldSize: PAYLOAD_FIELD_BYTES },
  fileFilter: captionFileFilter,
}).single('file')

function unlinkQuiet(filePath?: string) {
  if (!filePath) return
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {
    // ignore
  }
}

/** Shared multer wrapper: turns upload errors into readable 400s. */
function withUpload(middleware: RequestHandler) {
  return (req: Request, res: Response, next: NextFunction) => {
    captionTmpDir()
    middleware(req, res, (err: unknown) => {
      if (err instanceof AppError) return next(err)
      if (err) {
        return next(
          new AppError(err instanceof Error ? err.message : 'Upload failed.', HTTP_STATUS.BAD_REQUEST),
        )
      }
      next()
    })
  }
}

function parsePayloadField(raw: unknown): unknown {
  if (typeof raw !== 'string') {
    throw new AppError('Missing caption payload.', HTTP_STATUS.BAD_REQUEST)
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw new AppError('Caption payload is not valid JSON.', HTTP_STATUS.BAD_REQUEST)
  }
}

function serializeStyle(doc: { _id: unknown; name: string; look?: unknown; createdAt?: Date }) {
  return {
    id: String(doc._id),
    name: doc.name,
    look: doc.look,
    createdAt: doc.createdAt,
  }
}

export const captionController = {
  transcribe: [
    withUpload(transcribeUpload),
    asyncHandler(async (req, res) => {
      if (!req.file) {
        throw new AppError('Video file is required.', HTTP_STATUS.BAD_REQUEST)
      }

      try {
        const result = await transcribeVideoCaptions(req.file.path)
        sendSuccess(res, result)
      } finally {
        unlinkQuiet(req.file.path)
      }
    }),
  ],

  translate: asyncHandler(async (req, res) => {
    const payload = parseOrThrow(translatePayloadSchema, req.body)
    const cues = await translateCues(payload.cues, payload.language)
    sendSuccess(res, { cues })
  }),

  render: [
    withUpload(renderUpload),
    asyncHandler(async (req, res) => {
      req.setTimeout(RENDER_TIMEOUT_MS)
      res.setTimeout(RENDER_TIMEOUT_MS)

      if (!req.file) {
        throw new AppError('Video file is required.', HTTP_STATUS.BAD_REQUEST)
      }

      let workDir: string | undefined
      try {
        const payload = parseOrThrow(renderPayloadSchema, parsePayloadField(req.body?.payload))
        const rendered = await renderCaptionedVideo({
          inputPath: req.file.path,
          cues: payload.cues,
          look: payload.look,
          karaoke: payload.karaoke,
        })
        workDir = rendered.workDir

        const downloadName = `captioned-${payload.look.preset}.mp4`
        res.download(rendered.outputPath, downloadName, () => {
          fs.rmSync(rendered.workDir, { recursive: true, force: true })
          unlinkQuiet(req.file?.path)
        })
      } catch (error) {
        if (workDir) fs.rmSync(workDir, { recursive: true, force: true })
        unlinkQuiet(req.file.path)
        throw error
      }
    }),
  ],

  listStyles: asyncHandler(async (req, res) => {
    const styles = await CaptionStyleModel.find({ userId: req.userId })
      .sort({ createdAt: -1 })
      .lean()
      .exec()
    sendSuccess(res, { styles: styles.map(serializeStyle) })
  }),

  createStyle: asyncHandler(async (req, res) => {
    const payload = parseOrThrow(stylePayloadSchema, req.body)
    const count = await CaptionStyleModel.countDocuments({ userId: req.userId })
    if (count >= MAX_SAVED_CAPTION_STYLES) {
      throw new AppError(
        `You can save up to ${MAX_SAVED_CAPTION_STYLES} caption styles. Delete one to add another.`,
        HTTP_STATUS.CONFLICT,
      )
    }
    const doc = await CaptionStyleModel.create({
      userId: req.userId,
      name: payload.name,
      look: payload.look,
    })
    sendSuccess(res, { style: serializeStyle(doc.toObject()) }, HTTP_STATUS.CREATED)
  }),

  deleteStyle: asyncHandler(async (req, res) => {
    const id = String(req.params.id)
    if (!mongoose.isValidObjectId(id)) {
      throw new AppError('Caption style not found.', HTTP_STATUS.NOT_FOUND)
    }
    const removed = await CaptionStyleModel.findOneAndDelete({ _id: id, userId: req.userId }).exec()
    if (!removed) {
      throw new AppError('Caption style not found.', HTTP_STATUS.NOT_FOUND)
    }
    sendSuccess(res, { ok: true })
  }),
}
