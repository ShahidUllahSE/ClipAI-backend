import { env } from '../../config'
import { HTTP_STATUS } from '../../constants/http'
import { extractJsonObject, geminiGenerateText } from '../../integrations/gemini'
import { AppError } from '../../utils/AppError'
import type { CaptionCueInput, CAPTION_LANGUAGES } from './caption.schema'

const BATCH_SIZE = 60

/**
 * Translate caption lines with Gemini. Timings stay exactly as they were:
 * each batch must come back with the same number of lines, in order.
 * Word timings are dropped, so translated lines do not use karaoke.
 */
export async function translateCues(
  cues: CaptionCueInput[],
  language: (typeof CAPTION_LANGUAGES)[number],
): Promise<{ start: number; end: number; text: string }[]> {
  if (!env.GEMINI_API_KEY) {
    throw new AppError(
      'Translation needs GEMINI_API_KEY to be set on the server.',
      HTTP_STATUS.BAD_REQUEST,
    )
  }

  const translated: { start: number; end: number; text: string }[] = []

  for (let i = 0; i < cues.length; i += BATCH_SIZE) {
    const batch = cues.slice(i, i + BATCH_SIZE)
    const lines = batch.map((cue) => cue.text)

    const prompt = [
      `Translate these subtitle lines into ${language}.`,
      'Each item is one caption shown on screen, so keep it natural and short.',
      `Return exactly ${lines.length} lines, in the same order, as JSON: {"lines": ["..."]}.`,
      'Do not add commentary.',
      '',
      'Lines:',
      JSON.stringify(lines),
    ].join('\n')

    let parsed: { lines?: unknown }
    try {
      parsed = extractJsonObject<{ lines?: unknown }>(await geminiGenerateText(prompt))
    } catch (error) {
      throw new AppError(
        error instanceof Error ? error.message : 'Translation failed. Try again.',
        HTTP_STATUS.BAD_GATEWAY,
      )
    }

    const output = Array.isArray(parsed.lines) ? parsed.lines.map((line) => String(line)) : []
    if (output.length !== lines.length) {
      throw new AppError(
        'Translation returned a different number of lines. Try again.',
        HTTP_STATUS.BAD_GATEWAY,
      )
    }

    batch.forEach((cue, index) => {
      translated.push({
        start: cue.start,
        end: cue.end,
        text: output[index].replace(/\s+/g, ' ').trim() || cue.text,
      })
    })
  }

  return translated
}
