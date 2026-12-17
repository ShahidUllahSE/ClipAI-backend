import fs from 'fs'
import os from 'os'
import path from 'path'
import { env } from '../../config'
import { HTTP_STATUS } from '../../constants/http'
import { transcribeVideoCaptions } from '../../integrations/caption-transcribe.service'
import { probeDuration, probeHasAudio } from '../../integrations/ffmpeg'
import { transcribeSourceAudio } from '../../integrations/groq-transcribe'
import type { CaptionCue } from '../../integrations/timed-edit'
import { AppError } from '../../utils/AppError'
import { ProjectModel } from '../project/project.model'
import { UploadModel } from '../upload/upload.model'
import { cuesFromWords, SUBTITLE_FORMATS, tidyCues, type SubtitleFormat } from './subtitle.format'

/**
 * Subtitle extraction on upload.
 *
 * Every finished upload is transcribed in the background (Groq Whisper, with
 * Gemini as a fallback). The result is stored on the Upload document, so all
 * projects made from that upload share it. Groq results are cached by file
 * content, so a later Talking-head / Rapid-cut edit of the same upload reuses
 * the transcript instead of paying for it twice.
 */

export type SubtitleStatus =
  | 'none' // uploaded before this feature existed
  | 'queued'
  | 'processing'
  | 'ready'
  | 'empty' // no speech found
  | 'skipped' // no audio, or no transcription key configured
  | 'failed'

export interface StoredSubtitles {
  status: SubtitleStatus
  cues: CaptionCue[]
  transcript: string
  provider: '' | 'groq' | 'gemini'
  error: string
  startedAt?: Date | null
  finishedAt?: Date | null
}

export interface PublicSubtitles {
  status: SubtitleStatus
  cues: CaptionCue[]
  cueCount: number
  transcript: string
  provider: string
  error?: string
  finishedAt?: string
}

/** Set AUTO_SUBTITLES=false in .env to turn extraction on upload off. */
function autoEnabled() {
  return String(process.env.AUTO_SUBTITLES ?? 'true').toLowerCase() !== 'false'
}

function empty(status: SubtitleStatus, error = ''): StoredSubtitles {
  return { status, cues: [], transcript: '', provider: '', error, startedAt: null, finishedAt: null }
}

/* ------------------------------------------------------------------ */
/* Small in-process queue: one extraction at a time.                   */
/* ------------------------------------------------------------------ */

const pending: string[] = []
let running = false

async function drain() {
  if (running) return
  running = true
  try {
    while (pending.length) {
      const uploadId = pending.shift()!
      try {
        await extract(uploadId)
      } catch (error) {
        console.error('[subtitles] extraction crashed', uploadId, error)
      }
    }
  } finally {
    running = false
  }
}

async function setSubtitles(uploadId: string, value: StoredSubtitles) {
  await UploadModel.updateOne({ _id: uploadId }, { $set: { subtitles: value } })
}

function failureMessage(error: unknown) {
  if (error instanceof AppError) return error.message
  const raw = error instanceof Error ? error.message : String(error)
  if (/rate.?limit|429/i.test(raw)) return 'The transcription service is busy. Try again in a minute.'
  if (raw.length > 200) return 'Transcription failed for this video.'
  return raw || 'Transcription failed for this video.'
}

async function transcribe(filePath: string, durationSeconds: number) {
  let groqError: unknown = null

  if (env.GROQ_API_KEY) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipai-subs-'))
    try {
      const result = await transcribeSourceAudio(filePath, durationSeconds, tempDir)
      const cues = result.words.length ? cuesFromWords(result.words) : tidyCues(result.phrases)
      if (cues.length || result.transcript.trim()) {
        return { cues, transcript: result.transcript.trim(), provider: 'groq' as const }
      }
      return { cues: [], transcript: '', provider: 'groq' as const }
    } catch (error) {
      groqError = error
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  }

  if (env.GEMINI_API_KEY) {
    const result = await transcribeVideoCaptions(filePath)
    return { cues: tidyCues(result.cues), transcript: result.transcript, provider: 'gemini' as const }
  }

  if (groqError) throw groqError
  return null
}

async function extract(uploadId: string) {
  const upload = await UploadModel.findById(uploadId)
  if (!upload) return
  const filePath = upload.storagePath

  if (!filePath || !fs.existsSync(filePath)) {
    await setSubtitles(uploadId, empty('failed', 'The uploaded file is no longer on the server.'))
    return
  }

  if (!env.GROQ_API_KEY && !env.GEMINI_API_KEY) {
    await setSubtitles(
      uploadId,
      empty('skipped', 'Subtitle extraction is not configured on this server (no GROQ_API_KEY or GEMINI_API_KEY).'),
    )
    return
  }

  await setSubtitles(uploadId, { ...empty('processing'), startedAt: new Date() })

  try {
    if (!(await probeHasAudio(filePath))) {
      await setSubtitles(uploadId, empty('skipped', 'This video has no audio track.'))
      return
    }
    const duration = upload.durationSeconds || (await probeDuration(filePath))
    const result = await transcribe(filePath, duration)
    if (!result) {
      await setSubtitles(uploadId, empty('skipped', 'Subtitle extraction is not configured on this server.'))
      return
    }
    await setSubtitles(uploadId, {
      status: result.cues.length ? 'ready' : 'empty',
      cues: result.cues,
      transcript: result.transcript,
      provider: result.provider,
      error: result.cues.length ? '' : 'No speech was found in this video.',
      finishedAt: new Date(),
    })
  } catch (error) {
    await setSubtitles(uploadId, { ...empty('failed', failureMessage(error)), finishedAt: new Date() })
  }
}

/* ------------------------------------------------------------------ */

function toPublic(raw: unknown): PublicSubtitles {
  const s = (raw ?? null) as Partial<StoredSubtitles> | null
  if (!s || !s.status) {
    return { status: 'none', cues: [], cueCount: 0, transcript: '', provider: '' }
  }
  const cues = Array.isArray(s.cues) ? s.cues : []
  return {
    status: s.status,
    cues,
    cueCount: cues.length,
    transcript: s.transcript ?? '',
    provider: s.provider ?? '',
    error: s.error || undefined,
    finishedAt: s.finishedAt ? new Date(s.finishedAt).toISOString() : undefined,
  }
}

async function uploadForProject(projectId: string, userId: string) {
  const project = await ProjectModel.findOne({ _id: projectId, userId }).select('uploadId title').lean()
  if (!project) throw new AppError('Project not found.', HTTP_STATUS.NOT_FOUND)
  const upload = await UploadModel.findOne({ _id: project.uploadId, userId }).select('subtitles').lean()
  if (!upload) throw new AppError('Upload not found.', HTTP_STATUS.NOT_FOUND)
  return { project, upload }
}

function fileBase(title: string) {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'subtitles'
  )
}

export const subtitleService = {
  /** Called right after an upload is stored. Never throws. */
  enqueue(uploadId: string) {
    if (!autoEnabled()) return
    void setSubtitles(uploadId, empty('queued'))
      .then(() => {
        if (!pending.includes(uploadId)) pending.push(uploadId)
        void drain()
      })
      .catch((error) => console.error('[subtitles] could not queue', uploadId, error))
  },

  /** Re-queue anything interrupted by a server restart. */
  async resumePending() {
    if (!autoEnabled()) return
    const rows = await UploadModel.find({
      'subtitles.status': { $in: ['queued', 'processing'] },
    })
      .select('_id storagePath')
      .lean()
    // Only resume uploads stored on THIS server. If several servers share one
    // database (e.g. local + live), never touch another server's uploads.
    const stuck = rows.filter((row) => row.storagePath && fs.existsSync(row.storagePath))
    for (const row of stuck) {
      const id = String(row._id)
      if (!pending.includes(id)) pending.push(id)
    }
    if (stuck.length) {
      console.log(`[subtitles] resuming ${stuck.length} extraction(s)`)
      void drain()
    }
  },

  async getForProject(projectId: string, userId: string) {
    const { upload } = await uploadForProject(projectId, userId)
    return { subtitles: toPublic((upload as { subtitles?: unknown }).subtitles) }
  },

  /** Start (or restart) extraction for a project's upload. */
  async retryForProject(projectId: string, userId: string) {
    const { project, upload } = await uploadForProject(projectId, userId)
    const current = toPublic((upload as { subtitles?: unknown }).subtitles)
    if (current.status === 'queued' || current.status === 'processing') {
      return { subtitles: current }
    }
    const uploadId = String(project.uploadId)
    await setSubtitles(uploadId, empty('queued'))
    if (!pending.includes(uploadId)) pending.push(uploadId)
    void drain()
    return { subtitles: toPublic(empty('queued')) }
  },

  async fileForProject(projectId: string, userId: string, format: string) {
    if (!(format in SUBTITLE_FORMATS)) {
      throw new AppError('Format must be srt, vtt or txt.', HTTP_STATUS.BAD_REQUEST)
    }
    const { project, upload } = await uploadForProject(projectId, userId)
    const subs = toPublic((upload as { subtitles?: unknown }).subtitles)
    if (subs.status !== 'ready' || !subs.cues.length) {
      throw new AppError('Subtitles are not ready for this video yet.', HTTP_STATUS.CONFLICT)
    }
    const spec = SUBTITLE_FORMATS[format as SubtitleFormat]
    return {
      filename: `${fileBase(project.title)}.${format}`,
      mime: spec.mime,
      body: spec.render(subs.cues, subs.transcript),
    }
  },
}
