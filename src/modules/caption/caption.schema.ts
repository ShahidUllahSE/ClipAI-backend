import { z } from 'zod'
import { HTTP_STATUS } from '../../constants/http'
import { AppError } from '../../utils/AppError'

/** Caption looks shared by the live preview (frontend) and burned-in export. */
export const CAPTION_PRESET_IDS = [
  'bold',
  'editorial',
  'clean',
  'neon',
  'typewriter',
  'comic',
  'outline',
  'sunset',
] as const

export type CaptionPresetId = (typeof CAPTION_PRESET_IDS)[number]

export const CAPTION_POSITIONS = ['top', 'middle', 'bottom'] as const
export const CAPTION_SIZES = ['sm', 'md', 'lg'] as const

/** Default colours per look: accent is the main/box colour, highlight is the karaoke sweep. */
export const PRESET_COLOURS: Record<CaptionPresetId, { accent: string; highlight: string }> = {
  bold: { accent: '#ffd23f', highlight: '#ff7a3d' },
  editorial: { accent: '#fff8ec', highlight: '#b4400f' },
  clean: { accent: '#10202b', highlight: '#ffd23f' },
  neon: { accent: '#9ff5ee', highlight: '#ffffff' },
  typewriter: { accent: '#10202b', highlight: '#ffd23f' },
  comic: { accent: '#ffffff', highlight: '#ffd23f' },
  outline: { accent: '#ffffff', highlight: '#ffd23f' },
  sunset: { accent: '#ff7a3d', highlight: '#ffd27a' },
}

export const CAPTION_LANGUAGES = [
  'Spanish',
  'French',
  'German',
  'Portuguese',
  'Italian',
  'Dutch',
  'Russian',
  'Turkish',
  'Indonesian',
  'Arabic',
  'Hindi',
  'Urdu',
  'Japanese',
  'Korean',
  'Chinese (Simplified)',
] as const

const hexColour = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Colour must be a hex value like #ffd23f')

export const captionLookSchema = z.object({
  preset: z.enum(CAPTION_PRESET_IDS),
  position: z.enum(CAPTION_POSITIONS),
  size: z.enum(CAPTION_SIZES),
  accent: hexColour,
  highlight: hexColour,
})

export type CaptionLook = z.infer<typeof captionLookSchema>

const wordSchema = z.object({
  word: z.string().max(40),
  start: z.number().min(0),
  end: z.number().min(0),
})

export const captionCueSchema = z.object({
  start: z.number().min(0),
  end: z.number().min(0),
  text: z.string().trim().max(240),
  words: z.array(wordSchema).max(80).optional(),
})

export type CaptionCueInput = z.infer<typeof captionCueSchema>

export const renderPayloadSchema = z.object({
  cues: z.array(captionCueSchema).min(1).max(1500),
  look: captionLookSchema,
  karaoke: z.boolean().default(false),
})

export const translatePayloadSchema = z.object({
  cues: z.array(captionCueSchema).min(1).max(1500),
  language: z.enum(CAPTION_LANGUAGES),
})

export const stylePayloadSchema = z.object({
  name: z.string().trim().min(1).max(60),
  look: captionLookSchema,
})

/** Parse a request body or throw a 400 with the first readable problem. */
export function parseOrThrow<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  const issue = result.error.issues[0]
  const where = issue?.path.length ? `${issue.path.join('.')}: ` : ''
  throw new AppError(`${where}${issue?.message ?? 'Invalid request.'}`, HTTP_STATUS.BAD_REQUEST)
}
