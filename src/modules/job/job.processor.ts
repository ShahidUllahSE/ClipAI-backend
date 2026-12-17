import path from 'path'
import fs from 'fs'
import { env } from '../../config'
import { normalizeRandomPool, type ProjectStatus } from '../../constants/projects'
import { processTalkingHead } from '../../integrations/talking-head.service'
import { processAsmrUnboxing } from '../../integrations/asmr.service'
import { processRapidCut } from '../../integrations/rapid-cut.service'
import {
  applyExportPolish,
  burnTimedCaptions,
  makeTempSibling,
} from '../../integrations/export-polish.service'
import { prepareExportCaptionsSrt } from '../../integrations/caption-transcribe.service'
import {
  concatSourceVideos,
  probeDuration,
  type ClipMotion,
} from '../../integrations/ffmpeg'
import {
  hasZoomKeyframes,
  stripClipEffects,
  wantsRandomClipEffects,
} from '../../integrations/timeline-fx'
import {
  planBeautifulCombine,
  renderHighlightCombine,
} from '../../integrations/ai-combine.service'
import { analyzeVideoUnderstanding } from '../../integrations/understanding.service'
import {
  filenameFromTitle,
  generateProjectName,
} from '../../integrations/naming.service'
import { renderEditedVideo } from '../../integrations/render.service'
import { analyzeSpeech } from '../../integrations/speech.service'
import { UploadModel } from '../upload/upload.model'
import { userService } from '../user/user.service'
import { ProjectModel } from '../project/project.model'
import type { ProjectOptionsDto } from '../project/project.types'
import { JobModel } from './job.model'
import { buildEditPlan } from './edit-plan'
import {
  isCloudinaryEnabled,
  uploadLocalVideo,
} from '../../integrations/cloudinary.service'
import {
  ensureLocalFile,
  isS3Enabled,
  uploadFileToS3,
} from '../../integrations/s3.service'

async function publishOutputUrl(
  localPath: string,
  projectId: string,
  fallbackUrl: string,
  notes: string[],
): Promise<string> {
  if (isS3Enabled()) {
    try {
      const saved = await uploadFileToS3({
        localPath,
        key: `outputs/${projectId}.mp4`,
      })
      notes.push('Stored on Amazon S3')
      return saved.url
    } catch (error) {
      notes.push(
        `S3 upload failed: ${
          error instanceof Error ? error.message.slice(0, 120) : 'unknown'
        }`,
      )
      return fallbackUrl
    }
  }
  if (!isCloudinaryEnabled()) return fallbackUrl
  try {
    const uploaded = await uploadLocalVideo({
      localPath,
      publicId: projectId,
      folder: 'clipai/outputs',
    })
    notes.push('Delivered via Cloudinary CDN')
    return uploaded.url
  } catch (error) {
    notes.push(
      `Cloudinary upload skipped: ${
        error instanceof Error ? error.message.slice(0, 120) : 'unknown'
      }`,
    )
    return fallbackUrl
  }
}

function normalizeOptions(raw: ProjectOptionsDto): ProjectOptionsDto {
  const zoomEffect = raw.zoomEffect ?? 'none'
  // An explicit zoom choice is the user's latest pick — stale editor
  // clip effects (e.g. an old Randomize) must not override it.
  const timelineJson =
    zoomEffect !== 'none'
      ? stripClipEffects(raw.timelineJson ?? null)
      : raw.timelineJson ?? null
  return {
    captions: raw.captions ?? true,
    captionPosition: raw.captionPosition ?? 'bottom',
    captionFontFamily: raw.captionFontFamily ?? 'arial',
    captionFontSize: raw.captionFontSize ?? 22,
    captionColor: raw.captionColor ?? 'white',
    aspectRatio: raw.aspectRatio ?? '9:16',
    silenceSensitivity: raw.silenceSensitivity ?? 'medium',
    pacing: raw.pacing ?? 'fast',
    speedRamp: raw.speedRamp ?? 'light',
    keyframing: raw.keyframing ?? true,
    keyframePreset: raw.keyframePreset ?? 'speaker-punch-in',
    zoomEffect,
    randomPool: normalizeRandomPool(raw.randomPool),
    keepAudio: raw.keepAudio ?? true,
    audioNormalize: raw.audioNormalize ?? true,
    removeMistakes: raw.removeMistakes ?? false,
    removeMistakesStrength:
      raw.removeMistakesStrength === 'light' ||
      raw.removeMistakesStrength === 'strong'
        ? raw.removeMistakesStrength
        : 'balanced',
    cropPreset: raw.cropPreset ?? 'center',
    colorGrade: raw.colorGrade ?? 'clean',
    fadeInOut: raw.fadeInOut ?? true,
    mirrorHorizontal: raw.mirrorHorizontal ?? false,
    introTitleCard: raw.introTitleCard ?? true,
    timelineJson,
  }
}

async function finalizeExport(input: {
  projectId: string
  cutPath: string
  outputPath: string
  options: ProjectOptionsDto
  title?: string
  captionLine?: string
  existingCaptionsPath?: string
  segmentSpeedApplied?: boolean
  durationSeconds: number
  ignoreTimelineZoom?: boolean
}): Promise<{ notes: string[]; durationSeconds: number; captionsPath?: string }> {
  const captionsPath = await prepareExportCaptionsSrt({
    enabled: input.options.captions,
    videoPath: input.cutPath,
    srtPath: path.join(
      path.dirname(input.outputPath),
      `${input.projectId}.captions.srt`,
    ),
    existingPath: input.existingCaptionsPath,
  })

  if (env.skipExportPolish || input.durationSeconds > 120) {
    if (captionsPath) {
      try {
        await burnTimedCaptions({
          inputPath: input.cutPath,
          outputPath: input.outputPath,
          captionsPath,
          options: input.options,
        })
        return {
          notes: [
            env.fastExport
              ? 'FAST_EXPORT: cut + burned captions'
              : input.durationSeconds > 120
                ? 'Long-form: skipped studio polish — burned captions'
                : 'Skipped studio polish — burned captions',
          ],
          durationSeconds: input.durationSeconds,
          captionsPath,
        }
      } catch (error) {
        fs.copyFileSync(input.cutPath, input.outputPath)
        return {
          notes: [
            `Caption burn skipped: ${
              error instanceof Error ? error.message.slice(0, 120) : 'ffmpeg error'
            }`,
          ],
          durationSeconds: input.durationSeconds,
          captionsPath,
        }
      }
    }

    fs.copyFileSync(input.cutPath, input.outputPath)
    return {
      notes: [
        env.fastExport
          ? 'FAST_EXPORT: skipped studio polish (cut only)'
          : input.durationSeconds > 120
            ? 'Long-form: skipped studio polish (cut only)'
            : 'Skipped studio polish (SKIP_EXPORT_POLISH)',
      ],
      durationSeconds: input.durationSeconds,
    }
  }

  const polish = await applyExportPolish({
    inputPath: input.cutPath,
    outputPath: input.outputPath,
    options: input.options,
    title: input.title,
    captionLine: input.captionLine,
    captionsPath,
    segmentSpeedApplied: input.segmentSpeedApplied,
    durationSeconds: input.durationSeconds,
    ignoreTimelineZoom: input.ignoreTimelineZoom,
  })
  return { ...polish, captionsPath }
}

function unlinkQuiet(filePath?: string) {
  if (!filePath) return
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {
    /* ignore */
  }
}

async function resolveInputPath(
  project: {
    extraUploadIds?: Array<{ toString(): string }> | null
    durationSeconds: number
  },
  upload: { storagePath: string; s3Key?: string | null },
  outputPath: string,
): Promise<{ inputPath: string; durationSeconds: number; joinedPath?: string }> {
  await ensureLocalFile(upload.storagePath, upload.s3Key)
  const ids = (project.extraUploadIds ?? []).map((id) => id.toString()).filter(Boolean)
  if (!ids.length) {
    return {
      inputPath: upload.storagePath,
      durationSeconds: project.durationSeconds,
    }
  }

  const extras = await UploadModel.find({ _id: { $in: ids } })
  const byId = new Map(extras.map((item) => [item._id.toString(), item]))
  const paths = [upload.storagePath]
  for (const id of ids) {
    const extra = byId.get(id)
    if (extra?.storagePath && extra.s3Key) {
      await ensureLocalFile(extra.storagePath, extra.s3Key).catch(() => null)
    }
    if (!extra?.storagePath || !fs.existsSync(extra.storagePath)) {
      throw new Error(
        'One of the joined clips is missing. Upload the files again.',
      )
    }
    paths.push(extra.storagePath)
  }

  const joinedPath = makeTempSibling(outputPath, 'joined')
  await concatSourceVideos(paths, joinedPath)
  const durationSeconds =
    (await probeDuration(joinedPath).catch(() => 0)) || project.durationSeconds
  return { inputPath: joinedPath, durationSeconds, joinedPath }
}

function clipMotionFromTimeline(
  timelineJson: unknown,
  options?: {
    keyframing?: boolean
    keyframePreset?: string
    zoomEffect?: string
  },
): ClipMotion {
  // Randomize must win before keyframing — keyframing defaults to zoom-in and
  // was making batch exports look like "zoom in only" when random was intended.
  const zoom = options?.zoomEffect
  if (zoom === 'random' || wantsRandomClipEffects(timelineJson)) {
    return 'random'
  }
  if (
    zoom === 'zoom-in' ||
    zoom === 'zoom-out' ||
    zoom === 'ken-burns' ||
    zoom === 'punch'
  ) {
    return zoom
  }

  const json = timelineJson as {
    timeline?: { transition?: { type?: string } | null }
    output?: { transition?: { type?: string } | null }
  } | null
  const fromTimeline =
    json?.timeline?.transition?.type ?? json?.output?.transition?.type
  if (fromTimeline === 'random') return 'random'
  if (
    fromTimeline === 'zoom-in' ||
    fromTimeline === 'zoom-out' ||
    fromTimeline === 'ken-burns' ||
    fromTimeline === 'fade' ||
    fromTimeline === 'punch' ||
    fromTimeline === 'slide-left' ||
    fromTimeline === 'slide-right' ||
    fromTimeline === 'blur' ||
    fromTimeline === 'flash' ||
    fromTimeline === 'shake' ||
    fromTimeline === 'bounce'
  ) {
    return fromTimeline
  }
  // Editor "None" was picked (transition is null then) — no motion.
  const pick = (timelineJson as { timeline?: { transitionPick?: unknown } } | null)
    ?.timeline?.transitionPick
  if (typeof pick === 'number' && pick > 0 && !fromTimeline) return 'none'
  // "None" is a choice — no motion. Keyframing (on by default) used to turn
  // it into zoom-in. Keyframing only fills in when no zoom was sent at all.
  if (zoom === 'none') return 'none'
  if (options?.keyframing && (zoom == null || zoom === '')) {
    if (options.keyframePreset === 'slow-zoom-out') return 'zoom-out'
    return 'zoom-in'
  }
  if (zoom === 'none' || fromTimeline === 'none') return 'none'
  return 'punch'
}

const STATUS_PROGRESS: Record<string, number> = {
  Queued: 6,
  Analyzing: 20,
  'Preparing edit': 48,
  Rendering: 62,
  Completed: 100,
}

async function setProgress(
  projectId: string,
  percent: number,
  note?: string,
) {
  const progressPercent = Math.round(Math.min(100, Math.max(0, percent)))
  await ProjectModel.updateOne(
    { _id: projectId },
    {
      $set: {
        progressPercent,
        ...(note ? { progressNote: note } : {}),
      },
    },
  )
}

function createProgressWriter(projectId: string) {
  let lastAt = 0
  let lastPercent = -1
  return (percent: number, note?: string) => {
    const next = Math.round(Math.min(99, Math.max(0, percent)))
    const now = Date.now()
    if (next === lastPercent) return
    if (now - lastAt < 400 && next < lastPercent + 2 && next < 99) return
    lastAt = now
    lastPercent = next
    void setProgress(projectId, next, note)
  }
}

async function setStatus(
  projectId: string,
  jobId: string,
  status: ProjectStatus,
  note = '',
) {
  const progressPercent = STATUS_PROGRESS[status]
  await Promise.all([
    ProjectModel.updateOne(
      { _id: projectId },
      {
        $set: {
          status,
          errorMessage: status === 'Failed' ? note : '',
          ...(progressPercent != null
            ? { progressPercent, progressNote: note }
            : {}),
        },
      },
    ),
    JobModel.updateOne(
      { _id: jobId },
      {
        $set: { status },
        $push: { steps: { status, at: new Date(), note } },
      },
    ),
  ])
}

export async function runJobPipeline(jobId: string, projectId: string) {
  const project = await ProjectModel.findById(projectId)
  const job = await JobModel.findById(jobId)
  if (!project || !job) return

  try {
    await setStatus(projectId, jobId, 'Queued', 'Job queued')
    await delay(200)

    // ——— AI Combine: Gemini vision picks beautiful moments + FFmpeg blend ———
    if (project.mode === 'ai-combine') {
      await setStatus(
        projectId,
        jobId,
        'Analyzing',
        'Sampling frames & finding beautiful moments',
      )

      const uploadA = await UploadModel.findById(project.uploadId)
      const uploadB = project.secondaryUploadId
        ? await UploadModel.findById(project.secondaryUploadId)
        : null

      if (!uploadA?.storagePath || !uploadB?.storagePath) {
        throw new Error('Both source videos are required for AI Combine.')
      }
      await ensureLocalFile(uploadA.storagePath, uploadA.s3Key)
      await ensureLocalFile(uploadB.storagePath, uploadB.s3Key)

      const options = normalizeOptions(
        project.options as unknown as ProjectOptionsDto,
      )

      const [durationA, durationB] = await Promise.all([
        probeDuration(uploadA.storagePath),
        probeDuration(uploadB.storagePath),
      ])

      const plan = await planBeautifulCombine({
        pathA: uploadA.storagePath,
        pathB: uploadB.storagePath,
        filenameA: uploadA.originalFilename,
        filenameB: uploadB.originalFilename,
        durationA: durationA || uploadA.durationSeconds || 1,
        durationB: durationB || uploadB.durationSeconds || 1,
      })

      await setStatus(
        projectId,
        jobId,
        'Preparing edit',
        `${plan.provider}: ${plan.clips.length} highlight moments`,
      )

      const outputName = `${project._id.toString()}.mp4`
      const outputPath = path.resolve(
        process.cwd(),
        env.UPLOAD_DIR,
        'outputs',
        outputName,
      )
      const outputUrl = `${env.PUBLIC_API_URL}/uploads/outputs/${outputName}`

      await setStatus(
        projectId,
        jobId,
        'Rendering',
        'Fast single-pass highlight render',
      )

      // Render straight to final path — skip slow second-pass polish for AI Combine.
      const [combine, naming] = await Promise.all([
        renderHighlightCombine({
          pathA: uploadA.storagePath,
          pathB: uploadB.storagePath,
          outputPath,
          plan,
          keepAudio: options.keepAudio,
        }),
        generateProjectName({
          originalFilename: project.originalFilename,
          mode: project.mode,
          summary: `${plan.titleHint}. ${plan.reason}`,
        }),
      ])

      const polishNotes = ['Skipped studio polish (AI Combine fast path)']
      const polishDuration = combine.outputDurationSeconds

      const allNotes = [
        ...combine.notes,
        plan.reason,
        plan.pacingNote,
        ...polishNotes,
      ]

      const deliveryUrl = await publishOutputUrl(
        outputPath,
        projectId,
        outputUrl,
        allNotes,
      )

      job.namingResult = naming
      job.renderResult = {
        provider: `gemini-vision+ffmpeg-fast`,
        outputUrl: deliveryUrl,
        status: 'done',
        message: allNotes.join(' | '),
      }
      await job.save()

      project.analysis = {
        combinePlan: plan,
        notes: allNotes,
        outputDurationSeconds: polishDuration,
      }
      project.editPlan = {
        mode: 'ai-combine',
        clips: plan.clips,
        notes: allNotes,
      }
      project.generatedTitle = naming.title || plan.titleHint
      project.title = naming.title || plan.titleHint
      project.outputFilename = filenameFromTitle(
        naming.title || plan.titleHint,
      )
      project.durationSeconds = polishDuration

      if (!project.creditCharged) {
        await userService.useEditCredit(project.userId.toString())
        project.creditCharged = true
      }

      project.outputUrl = deliveryUrl
      project.status = 'Completed'
      project.progressPercent = 100
      project.progressNote = 'Done'
      project.errorMessage = ''
      await project.save()

      job.status = 'Completed'
      job.finishedAt = new Date()
      job.steps.push({
        status: 'Completed',
        at: new Date(),
        note: `AI Combine highlights via ${plan.provider} + fast FFmpeg`,
      })
      await job.save()
      return
    }

    // ——— Talking-head: real free FFmpeg pipeline ———
    if (project.mode === 'talking-head') {
      await setStatus(
        projectId,
        jobId,
        'Analyzing',
        'Detecting silence with FFmpeg',
      )

      const upload = await UploadModel.findById(project.uploadId)
      if (upload?.storagePath && upload.s3Key) {
        await ensureLocalFile(upload.storagePath, upload.s3Key).catch(() => null)
      }
      if (!upload?.storagePath || !fs.existsSync(upload.storagePath)) {
        throw new Error(
          'Source video is not on this server. Upload the file again from this site.',
        )
      }

      const options = normalizeOptions(
        project.options as unknown as ProjectOptionsDto,
      )
      const outputName = `${project._id.toString()}.mp4`
      const outputPath = path.resolve(
        process.cwd(),
        env.UPLOAD_DIR,
        'outputs',
        outputName,
      )
      const cutPath = makeTempSibling(outputPath, 'cut')
      const outputUrl = `${env.PUBLIC_API_URL}/uploads/outputs/${outputName}`
      const source = await resolveInputPath(project, upload, outputPath)

      await setStatus(
        projectId,
        jobId,
        'Preparing edit',
        source.joinedPath
          ? 'Joining clips, then building speech keep-segments'
          : 'Building speech keep-segments',
      )

      await setStatus(projectId, jobId, 'Rendering', 'Cutting silence with FFmpeg')

      const writeProgress = createProgressWriter(projectId)
      const result = await processTalkingHead({
        inputPath: source.inputPath,
        outputPath: cutPath,
        outputUrl,
        silenceSensitivity: options.silenceSensitivity,
        keepAudio: options.keepAudio,
        speedRamp: options.speedRamp,
        captions: Boolean(options.captions),
        captionOptions: options,
        durationSeconds: source.durationSeconds,
        motion: clipMotionFromTimeline(options.timelineJson, options),
        timelineJson: options.timelineJson,
        randomPool: options.randomPool,
        aspectRatio: options.aspectRatio,
        removeMistakes: Boolean(options.removeMistakes),
        removeMistakesStrength: options.removeMistakesStrength,
        restoreMistakes: project.restoreMistakes ?? [],
        manualEdits: project.manualEdits ?? undefined,
        onProgress: writeProgress,
      })

      await setStatus(
        projectId,
        jobId,
        'Rendering',
        options.captions
          ? 'Adding captions to the export'
          : 'Applying ClipAI studio polish',
      )

      const naming = await generateProjectName({
        originalFilename: project.originalFilename,
        mode: project.mode,
        transcript: result.transcript,
        summary: result.notes.join('; '),
      })

      let polishNotes: string[] = []
      let polishDuration = result.outputDurationSeconds
      let exportCaptionsPath: string | undefined

      try {
        if (result.captionsBurned) {
          fs.copyFileSync(cutPath, outputPath)
          polishNotes = ['Talking-head cut with burned captions']
          polishDuration = result.outputDurationSeconds
          exportCaptionsPath = result.captionsPath
        } else if (options.captions && !result.captionsPath) {
          const captionsPath = await prepareExportCaptionsSrt({
            enabled: true,
            videoPath: cutPath,
            srtPath: path.join(
              path.dirname(outputPath),
              `${projectId}.captions.srt`,
            ),
          })
          if (captionsPath) {
            try {
              await burnTimedCaptions({
                inputPath: cutPath,
                outputPath,
                captionsPath,
                options,
              })
              polishNotes = [
                'Talking-head fallback kept the punch cuts and burned captions',
              ]
              exportCaptionsPath = captionsPath
            } catch (error) {
              fs.copyFileSync(cutPath, outputPath)
              polishNotes = [
                `Caption burn skipped: ${
                  error instanceof Error
                    ? error.message.slice(0, 120)
                    : 'ffmpeg error'
                }`,
              ]
              exportCaptionsPath = captionsPath
            }
          } else {
            fs.copyFileSync(cutPath, outputPath)
            polishNotes = [
              'Talking-head fallback kept the punch cuts; captions were unavailable',
            ]
          }
          polishDuration = result.outputDurationSeconds
        } else {
          const finalized = await finalizeExport({
            projectId,
            cutPath,
            outputPath,
            options: {
              ...options,
              aspectRatio: result.aspectRatio,
              // Jump-cut already framed the speaker. Extra 9:16 punch-in chops heads.
              cropPreset: 'none',
              keyframing: false,
            },
            title: naming.title,
            captionLine: result.transcript?.slice(0, 90),
            existingCaptionsPath: result.captionsPath,
            segmentSpeedApplied: result.segmentSpeedApplied,
            durationSeconds: result.outputDurationSeconds,
            ignoreTimelineZoom: hasZoomKeyframes(options.timelineJson),
          })
          polishNotes = finalized.notes
          polishDuration = finalized.durationSeconds
          exportCaptionsPath = finalized.captionsPath
        }

        const outDur = await probeDuration(outputPath).catch(() => 0)
        if (!outDur || outDur < 0.4) {
          fs.copyFileSync(cutPath, outputPath)
          polishNotes.push(
            'Polish output unreadable — delivered edit cut instead',
          )
          polishDuration = result.outputDurationSeconds
        }
      } catch (polishError) {
        fs.copyFileSync(cutPath, outputPath)
        polishNotes = [
          `Polish failed — delivered edit cut: ${
            polishError instanceof Error
              ? polishError.message.slice(0, 140)
              : 'unknown'
          }`,
        ]
        polishDuration = result.outputDurationSeconds
      }

      unlinkQuiet(cutPath)
      unlinkQuiet(result.captionsPath)
      unlinkQuiet(exportCaptionsPath)
      unlinkQuiet(source.joinedPath)

      const allNotes = [...result.notes, ...polishNotes]
      const polish = { notes: polishNotes, durationSeconds: polishDuration }

      const deliveryUrl = await publishOutputUrl(
        outputPath,
        projectId,
        outputUrl,
        allNotes,
      )

      job.speechResult = {
        provider: result.provider,
        transcript: result.transcript,
        words: result.words,
        silenceRanges: result.silenceRanges,
      }
      job.namingResult = naming
      job.renderResult = {
        provider: 'ffmpeg+clipai-polish',
        outputUrl: deliveryUrl,
        status: 'done',
        message: allNotes.join(' | '),
      }
      await job.save()

      project.analysis = {
        speech: job.speechResult,
        notes: allNotes,
        removedSeconds: result.removedSeconds,
        removedMistakes: result.removedMistakes,
        suggestedMistakes: result.suggestedMistakes,
        outputDurationSeconds: polish.durationSeconds,
      }
      project.editPlan = {
        cuts: result.cuts,
        captions: options.captions,
        aspectRatio: options.aspectRatio,
        keepAudio: options.keepAudio,
        notes: allNotes,
      }
      project.generatedTitle = naming.title
      project.title = naming.title
      project.outputFilename = filenameFromTitle(naming.title)
      if (result.durationSeconds > 0) {
        project.durationSeconds = result.durationSeconds
      }

      if (!project.creditCharged) {
        await userService.useEditCredit(project.userId.toString())
        project.creditCharged = true
      }

      project.outputUrl = deliveryUrl
      project.status = 'Completed'
      project.progressPercent = 100
      project.progressNote = 'Done'
      project.errorMessage = ''
      await project.save()

      job.status = 'Completed'
      job.finishedAt = new Date()
      job.steps.push({
        status: 'Completed',
        at: new Date(),
        note: `Talking-head via ${result.provider} + polish`,
      })
      await job.save()
      return
    }

    // ——— ASMR / unboxing: real free FFmpeg sound-peak pipeline ———
    if (project.mode === 'asmr') {
      await setStatus(
        projectId,
        jobId,
        'Analyzing',
        'Finding product sounds / quiet waits',
      )

      const upload = await UploadModel.findById(project.uploadId)
      if (upload?.storagePath && upload.s3Key) {
        await ensureLocalFile(upload.storagePath, upload.s3Key).catch(() => null)
      }
      if (!upload?.storagePath || !fs.existsSync(upload.storagePath)) {
        throw new Error(
          'Source video is not on this server. Upload the file again from this site.',
        )
      }

      const options = normalizeOptions(
        project.options as unknown as ProjectOptionsDto,
      )
      const outputName = `${project._id.toString()}.mp4`
      const outputPath = path.resolve(
        process.cwd(),
        env.UPLOAD_DIR,
        'outputs',
        outputName,
      )
      const cutPath = makeTempSibling(outputPath, 'cut')
      const outputUrl = `${env.PUBLIC_API_URL}/uploads/outputs/${outputName}`
      const source = await resolveInputPath(project, upload, outputPath)

      await setStatus(
        projectId,
        jobId,
        'Preparing edit',
        source.joinedPath
          ? 'Joining clips, then keeping sound & reveal moments'
          : 'Keeping sound & reveal moments',
      )
      await setStatus(
        projectId,
        jobId,
        'Rendering',
        'Cutting empty waits with FFmpeg',
      )

      const writeProgress = createProgressWriter(projectId)
      const result = await processAsmrUnboxing({
        inputPath: source.inputPath,
        outputPath: cutPath,
        outputUrl,
        originalFilename: project.originalFilename,
        silenceSensitivity: options.silenceSensitivity,
        pacing: options.pacing,
        keepAudio: options.keepAudio,
        speedRamp: options.speedRamp,
        durationSeconds: source.durationSeconds,
        timelineJson: options.timelineJson,
        randomPool: options.randomPool,
        motion: clipMotionFromTimeline(options.timelineJson, options),
        onProgress: writeProgress,
      })

      await setStatus(
        projectId,
        jobId,
        'Rendering',
        options.captions
          ? 'Adding captions to the export'
          : 'Applying ClipAI studio polish',
      )

      const naming = await generateProjectName({
        originalFilename: project.originalFilename,
        mode: project.mode,
        summary: result.summary,
      })

      let polishNotes: string[] = []
      let polishDuration = result.outputDurationSeconds
      let exportCaptionsPath: string | undefined

      try {
        const finalized = await finalizeExport({
          projectId,
          cutPath,
          outputPath,
          options,
          title: naming.title,
          captionLine: result.summary?.slice(0, 90),
          segmentSpeedApplied: result.segmentSpeedApplied,
          durationSeconds: result.outputDurationSeconds,
          ignoreTimelineZoom: hasZoomKeyframes(options.timelineJson),
        })
        polishNotes = finalized.notes
        polishDuration = finalized.durationSeconds
        exportCaptionsPath = finalized.captionsPath

        const outDur = await probeDuration(outputPath).catch(() => 0)
        if (!outDur || outDur < 0.4) {
          fs.copyFileSync(cutPath, outputPath)
          polishNotes.push(
            'Polish output unreadable — delivered ASMR cut instead',
          )
          polishDuration = result.outputDurationSeconds
        }
      } catch (polishError) {
        fs.copyFileSync(cutPath, outputPath)
        polishNotes = [
          `Polish failed — delivered ASMR cut: ${
            polishError instanceof Error
              ? polishError.message.slice(0, 140)
              : 'unknown'
          }`,
        ]
        polishDuration = result.outputDurationSeconds
      }

      unlinkQuiet(cutPath)
      unlinkQuiet(exportCaptionsPath)
      unlinkQuiet(source.joinedPath)

      const allNotes = [...result.notes, ...polishNotes]
      const polish = { notes: polishNotes, durationSeconds: polishDuration }

      const deliveryUrl = await publishOutputUrl(
        outputPath,
        projectId,
        outputUrl,
        allNotes,
      )

      job.understandingResult = {
        provider: result.provider,
        summary: result.summary,
        category: result.category,
        moments: result.cuts.map((c, i) => ({
          start: c.start,
          end: c.end,
          label: `ASMR moment ${i + 1}`,
          score: 1,
        })),
      }
      job.namingResult = naming
      job.renderResult = {
        provider: 'ffmpeg+clipai-polish',
        outputUrl: deliveryUrl,
        status: 'done',
        message: allNotes.join(' | '),
      }
      await job.save()

      project.analysis = {
        understanding: job.understandingResult,
        notes: allNotes,
        removedSeconds: result.removedSeconds,
        outputDurationSeconds: polish.durationSeconds,
      }
      project.editPlan = {
        cuts: result.cuts,
        captions: options.captions,
        aspectRatio: options.aspectRatio,
        keepAudio: options.keepAudio,
        notes: allNotes,
      }
      project.generatedTitle = naming.title
      project.title = naming.title
      project.outputFilename = filenameFromTitle(naming.title)
      if (result.durationSeconds > 0) {
        project.durationSeconds = result.durationSeconds
      }

      if (!project.creditCharged) {
        await userService.useEditCredit(project.userId.toString())
        project.creditCharged = true
      }

      project.outputUrl = deliveryUrl
      project.status = 'Completed'
      project.progressPercent = 100
      project.progressNote = 'Done'
      project.errorMessage = ''
      await project.save()

      job.status = 'Completed'
      job.finishedAt = new Date()
      job.steps.push({
        status: 'Completed',
        at: new Date(),
        note: `ASMR via ${result.provider} + polish`,
      })
      await job.save()
      return
    }

    // ——— Rapid-cut: energy peaks + FFmpeg jump-cut (same export stack) ———
    if (project.mode === 'rapid-cut') {
      await setStatus(
        projectId,
        jobId,
        'Analyzing',
        'Finding energetic peaks',
      )

      const upload = await UploadModel.findById(project.uploadId)
      if (upload?.storagePath && upload.s3Key) {
        await ensureLocalFile(upload.storagePath, upload.s3Key).catch(() => null)
      }
      if (!upload?.storagePath || !fs.existsSync(upload.storagePath)) {
        throw new Error(
          'Source video is not on this server. Upload the file again from this site.',
        )
      }

      const options = normalizeOptions(
        project.options as unknown as ProjectOptionsDto,
      )
      const outputName = `${project._id.toString()}.mp4`
      const outputPath = path.resolve(
        process.cwd(),
        env.UPLOAD_DIR,
        'outputs',
        outputName,
      )
      const cutPath = makeTempSibling(outputPath, 'cut')
      const outputUrl = `${env.PUBLIC_API_URL}/uploads/outputs/${outputName}`
      const source = await resolveInputPath(project, upload, outputPath)

      await setStatus(
        projectId,
        jobId,
        'Preparing edit',
        source.joinedPath
          ? 'Joining clips, then keeping high-energy moments'
          : 'Keeping high-energy moments',
      )
      await setStatus(
        projectId,
        jobId,
        'Rendering',
        'Cutting slow sections with FFmpeg',
      )

      const writeProgress = createProgressWriter(projectId)
      const result = await processRapidCut({
        inputPath: source.inputPath,
        outputPath: cutPath,
        outputUrl,
        originalFilename: project.originalFilename,
        silenceSensitivity: options.silenceSensitivity,
        pacing: options.pacing,
        keepAudio: options.keepAudio,
        speedRamp: options.speedRamp,
        durationSeconds: source.durationSeconds,
        motion: clipMotionFromTimeline(options.timelineJson, options),
        timelineJson: options.timelineJson,
        randomPool: options.randomPool,
        aspectRatio: options.aspectRatio,
        removeMistakes: Boolean(options.removeMistakes),
        removeMistakesStrength: options.removeMistakesStrength,
        restoreMistakes: project.restoreMistakes ?? [],
        manualEdits: project.manualEdits ?? undefined,
        onProgress: writeProgress,
      })

      await setStatus(
        projectId,
        jobId,
        'Rendering',
        options.captions
          ? 'Adding captions to the export'
          : 'Applying ClipAI studio polish',
      )

      const naming = await generateProjectName({
        originalFilename: project.originalFilename,
        mode: project.mode,
        summary: result.summary,
      })

      let polishNotes: string[] = []
      let polishDuration = result.outputDurationSeconds
      let exportCaptionsPath: string | undefined

      try {
        const finalized = await finalizeExport({
          projectId,
          cutPath,
          outputPath,
          options,
          title: naming.title,
          captionLine: result.summary?.slice(0, 90),
          existingCaptionsPath: result.captionsPath,
          segmentSpeedApplied: result.segmentSpeedApplied,
          durationSeconds: result.outputDurationSeconds,
          ignoreTimelineZoom: hasZoomKeyframes(options.timelineJson),
        })
        polishNotes = finalized.notes
        polishDuration = finalized.durationSeconds
        exportCaptionsPath = finalized.captionsPath

        const outDur = await probeDuration(outputPath).catch(() => 0)
        if (!outDur || outDur < 0.4) {
          fs.copyFileSync(cutPath, outputPath)
          polishNotes.push(
            'Polish output unreadable — delivered rapid-cut instead',
          )
          polishDuration = result.outputDurationSeconds
        }
      } catch (polishError) {
        fs.copyFileSync(cutPath, outputPath)
        polishNotes = [
          `Polish failed — delivered rapid-cut: ${
            polishError instanceof Error
              ? polishError.message.slice(0, 140)
              : 'unknown'
          }`,
        ]
        polishDuration = result.outputDurationSeconds
      }

      unlinkQuiet(cutPath)
      unlinkQuiet(result.captionsPath)
      unlinkQuiet(exportCaptionsPath)
      unlinkQuiet(source.joinedPath)

      const allNotes = [...result.notes, ...polishNotes]
      const polish = { notes: polishNotes, durationSeconds: polishDuration }

      const deliveryUrl = await publishOutputUrl(
        outputPath,
        projectId,
        outputUrl,
        allNotes,
      )

      job.understandingResult = {
        provider: result.provider,
        summary: result.summary,
        category: result.category,
        moments: result.cuts.map((c, i) => ({
          start: c.start,
          end: c.end,
          label: `Rapid-cut moment ${i + 1}`,
          score: 1,
        })),
      }
      job.namingResult = naming
      job.renderResult = {
        provider: 'ffmpeg+clipai-polish',
        outputUrl: deliveryUrl,
        status: 'done',
        message: allNotes.join(' | '),
      }
      await job.save()

      project.analysis = {
        understanding: job.understandingResult,
        notes: allNotes,
        removedSeconds: result.removedSeconds,
        removedMistakes: result.removedMistakes,
        suggestedMistakes: result.suggestedMistakes,
        outputDurationSeconds: polish.durationSeconds,
      }
      project.editPlan = {
        cuts: result.cuts,
        captions: options.captions,
        aspectRatio: options.aspectRatio,
        keepAudio: options.keepAudio,
        notes: allNotes,
      }
      project.generatedTitle = naming.title
      project.title = naming.title
      project.outputFilename = filenameFromTitle(naming.title)
      if (result.durationSeconds > 0) {
        project.durationSeconds = result.durationSeconds
      }

      if (!project.creditCharged) {
        await userService.useEditCredit(project.userId.toString())
        project.creditCharged = true
      }

      project.outputUrl = deliveryUrl
      project.status = 'Completed'
      project.progressPercent = 100
      project.progressNote = 'Done'
      project.errorMessage = ''
      await project.save()

      job.status = 'Completed'
      job.finishedAt = new Date()
      job.steps.push({
        status: 'Completed',
        at: new Date(),
        note: `Rapid-cut via ${result.provider} + polish`,
      })
      await job.save()
      return
    }

    // ——— Rapid-cut (and others): existing AI / mock path ———
    await setStatus(projectId, jobId, 'Analyzing', 'Running AI analysis')

    const speech = await analyzeSpeech({
      sourceUrl: project.sourceUrl,
      durationSeconds: project.durationSeconds,
    })
    const understanding = await analyzeVideoUnderstanding({
      mode: project.mode,
      originalFilename: project.originalFilename,
      durationSeconds: project.durationSeconds,
      transcript: speech.transcript,
    })

    const naming = await generateProjectName({
      originalFilename: project.originalFilename,
      mode: project.mode,
      transcript: speech.transcript,
      summary: understanding.summary,
    })

    job.speechResult = speech
    job.understandingResult = understanding
    job.namingResult = naming
    await job.save()

    await setStatus(projectId, jobId, 'Preparing edit', 'Building edit plan')
    const editPlan = buildEditPlan({
      mode: project.mode,
      options: project.options as unknown as ProjectOptionsDto,
      durationSeconds: project.durationSeconds,
      speech,
      understanding,
    })

    project.analysis = { speech, understanding }
    project.editPlan = editPlan
    project.generatedTitle = naming.title
    project.title = naming.title
    project.outputFilename = filenameFromTitle(naming.title)
    await project.save()

    await setStatus(projectId, jobId, 'Rendering', 'Rendering output MP4')
    const render = await renderEditedVideo({
      sourceUrl: project.sourceUrl,
      outputFilename: project.outputFilename,
      editPlan,
    })
    job.renderResult = render
    await job.save()

    if (render.status !== 'done') {
      throw new Error(render.message || 'Render failed')
    }

    if (!project.creditCharged) {
      await userService.useEditCredit(project.userId.toString())
      project.creditCharged = true
    }

    project.outputUrl = render.outputUrl
    project.status = 'Completed'
    project.progressPercent = 100
    project.progressNote = 'Done'
    project.errorMessage = ''
    await project.save()

    job.status = 'Completed'
    job.finishedAt = new Date()
    job.steps.push({
      status: 'Completed',
      at: new Date(),
      note: `Render via ${render.provider}`,
    })
    await job.save()
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Processing failed.'
    console.error('[job]', projectId, message)

    // Refund credit reserved at queue time — failed jobs never keep the token.
    try {
      const failed = await ProjectModel.findById(projectId)
      if (failed?.creditCharged) {
        const { userService } = await import('../user/user.service')
        await userService.refundEditCredit(failed.userId.toString())
        failed.creditCharged = false
        failed.status = 'Failed'
        failed.errorMessage = message
        await failed.save()
      } else {
        await ProjectModel.updateOne(
          { _id: projectId },
          { $set: { status: 'Failed', errorMessage: message } },
        )
      }
    } catch (refundError) {
      console.error('[job] credit refund failed', projectId, refundError)
      await ProjectModel.updateOne(
        { _id: projectId },
        { $set: { status: 'Failed', errorMessage: message } },
      )
    }

    await JobModel.updateOne(
      { _id: jobId },
      {
        $set: {
          status: 'Failed',
          errorMessage: message,
          finishedAt: new Date(),
        },
        $push: {
          steps: { status: 'Failed', at: new Date(), note: message },
        },
      },
    )
  }
}

function delay(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}
