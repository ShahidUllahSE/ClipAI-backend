import { execFile } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import { HTTP_STATUS } from '../../constants/http'
import { FFMPEG, probeDisplaySize, probeDuration } from '../../integrations/ffmpeg'
import { AppError } from '../../utils/AppError'
import { buildAss } from './caption.ass'
import type { CaptionCueInput, CaptionLook } from './caption.schema'

const execFileAsync = promisify(execFile)

/** Static caption fonts built by scripts/build-caption-fonts.py. */
const FONT_DIR = path.resolve(process.cwd(), 'assets', 'caption-fonts')
const RENDER_TIMEOUT_MS = 30 * 60 * 1000

export interface RenderedCaptions {
  outputPath: string
  workDir: string
}

/**
 * Burn the captions into a new MP4 with FFmpeg (libass). The work runs in a
 * temp folder with the fonts copied in, and the subtitle filter uses relative
 * paths so Windows drive letters never need escaping.
 *
 * The caller owns `workDir` and must remove it after the file is sent.
 */
export async function renderCaptionedVideo(input: {
  inputPath: string
  cues: CaptionCueInput[]
  look: CaptionLook
  karaoke: boolean
}): Promise<RenderedCaptions> {
  if (!fs.existsSync(FONT_DIR)) {
    throw new AppError(
      'Caption fonts are missing on the server. Run scripts/build-caption-fonts.py.',
      HTTP_STATUS.SERVICE_UNAVAILABLE,
    )
  }

  const [{ w, h }, durationSeconds] = await Promise.all([
    probeDisplaySize(input.inputPath),
    probeDuration(input.inputPath),
  ])

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipai-render-'))
  fs.cpSync(FONT_DIR, path.join(workDir, 'fonts'), {
    recursive: true,
    filter: (src) => !src.includes('.source'),
  })

  const ass = buildAss({
    cues: input.cues,
    look: input.look,
    karaoke: input.karaoke,
    width: w,
    height: h,
    durationSeconds,
  })
  fs.writeFileSync(path.join(workDir, 'captions.ass'), ass, 'utf8')

  const args = [
    '-hide_banner',
    '-y',
    '-i',
    input.inputPath,
    '-vf',
    'subtitles=captions.ass:fontsdir=fonts',
    '-map',
    '0:v:0',
    '-map',
    '0:a?',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '160k',
    '-movflags',
    '+faststart',
    'captioned.mp4',
  ]

  try {
    await execFileAsync(FFMPEG, args, {
      cwd: workDir,
      timeout: RENDER_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
    })
  } catch (error) {
    fs.rmSync(workDir, { recursive: true, force: true })
    const stderr = (error as { stderr?: string }).stderr ?? ''
    console.error('[captions] render failed:', stderr.split('\n').slice(-8).join('\n'))
    throw new AppError('Could not render the captioned video. Try again.', HTTP_STATUS.BAD_GATEWAY)
  }

  return { outputPath: path.join(workDir, 'captioned.mp4'), workDir }
}
