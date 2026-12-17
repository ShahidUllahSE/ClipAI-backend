import type { CaptionCueInput, CaptionLook, CaptionPresetId } from './caption.schema'

/**
 * Builds an ASS subtitle file that matches the frontend's caption looks.
 * Font sizes are measured against the video width (like the preview's cqw
 * units), so a caption looks the same size in the preview and the export.
 */

type PresetSpec = {
  /** Font size as a percentage of the video width (before the size scale). */
  widthPct: number
  /** Font family name registered in assets/caption-fonts (see build-caption-fonts.py). */
  font: string
  uppercase: boolean
  /** Solid box behind the text (accent colour is the box). */
  box: boolean
  /** Outline thickness as a fraction of the font size (box padding for box looks). */
  outline: number
  shadow: number
}

const PRESET_SPECS: Record<CaptionPresetId, PresetSpec> = {
  bold: { widthPct: 7, font: 'CA Bebas', uppercase: true, box: true, outline: 0.16, shadow: 0 },
  editorial: { widthPct: 4.8, font: 'CA Fraunces Italic', uppercase: false, box: true, outline: 0.22, shadow: 0 },
  clean: { widthPct: 4.2, font: 'CA DM Sans', uppercase: false, box: true, outline: 0.3, shadow: 0 },
  neon: { widthPct: 5, font: 'CA Space Grotesk', uppercase: true, box: false, outline: 0.09, shadow: 0 },
  typewriter: { widthPct: 4, font: 'CA Space Mono', uppercase: false, box: true, outline: 0.2, shadow: 0 },
  comic: { widthPct: 6.4, font: 'CA Caveat', uppercase: false, box: false, outline: 0.09, shadow: 2 },
  outline: { widthPct: 7.4, font: 'CA Anton', uppercase: true, box: false, outline: 0.06, shadow: 3 },
  sunset: { widthPct: 5.6, font: 'CA Montserrat Italic', uppercase: true, box: false, outline: 0.05, shadow: 0 },
}

const SIZE_SCALE = { sm: 0.8, md: 1, lg: 1.25 } as const
const POSITION_ALIGN = { top: 8, middle: 5, bottom: 2 } as const

/** '#rrggbb' → ASS '&HAABBGGRR&' colour (alpha 00 = opaque). */
export function assColour(hex: string, alpha = 0): string {
  const r = hex.slice(1, 3)
  const g = hex.slice(3, 5)
  const b = hex.slice(5, 7)
  const a = alpha.toString(16).padStart(2, '0')
  return `&H${a}${b}${g}${r}&`.toUpperCase()
}

/** Dark ink on light colours, white on dark ones, so box text stays readable. */
export function inkOn(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255
  return luminance > 0.6 ? '#10202b' : '#ffffff'
}

function assTime(seconds: number): string {
  const cs = Math.max(0, Math.round(seconds * 100))
  const h = Math.floor(cs / 360000)
  const m = Math.floor((cs % 360000) / 6000)
  const s = Math.floor((cs % 6000) / 100)
  const c = cs % 100
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`
}

/** Strip characters that would break ASS override tags, keep line breaks. */
function escapeText(text: string): string {
  return text.replace(/[{}\\]/g, '').replace(/\r?\n/g, '\\N').trim()
}

function displayWord(text: string, uppercase: boolean): string {
  const clean = escapeText(text)
  return uppercase ? clean.toUpperCase() : clean
}

export function buildAss(input: {
  cues: CaptionCueInput[]
  look: CaptionLook
  karaoke: boolean
  width: number
  height: number
  durationSeconds: number
}): string {
  const { look, width, height } = input
  const spec = PRESET_SPECS[look.preset]
  const fontSize = Math.round((spec.widthPct * SIZE_SCALE[look.size] * width) / 100)
  const outline = Math.max(0, Math.round(fontSize * spec.outline))

  // Text colour: box looks pick ink from the box colour; text looks use the accent.
  const base = spec.box ? inkOn(look.accent) : look.accent
  const sung = look.highlight

  let outlineColour: string
  if (spec.box) outlineColour = assColour(look.accent)
  else if (look.preset === 'neon') outlineColour = assColour(look.accent, 0x70)
  else if (look.preset === 'sunset') outlineColour = assColour(look.highlight)
  else outlineColour = assColour('#10202b')

  const backColour = look.preset === 'clean' ? assColour('#000000', 0x60) : assColour('#000000', 0x80)
  const marginV = look.position === 'top' ? Math.round(height * 0.07) : Math.round(height * 0.09)
  const marginSide = Math.round(width * 0.07)
  const align = POSITION_ALIGN[look.position]

  const style = [
    'Caption',
    spec.font,
    fontSize,
    // With karaoke, Primary is the sung colour and Secondary the base colour.
    assColour(input.karaoke ? sung : base),
    assColour(base),
    outlineColour,
    backColour,
    0,
    0,
    0,
    0,
    100,
    100,
    0,
    0,
    spec.box ? 3 : 1,
    outline,
    spec.shadow,
    align,
    marginSide,
    marginSide,
    marginV,
    1,
  ].join(',')

  const events = input.cues
    .filter((cue) => cue.text.trim() && cue.end > cue.start)
    .map((cue) => {
      const start = Math.max(0, cue.start)
      const end = Math.min(Math.max(cue.end, start + 0.2), input.durationSeconds || cue.end)
      const usable = cue.words?.filter((w) => w.end > w.start && w.word.trim()) ?? []

      let text: string
      if (input.karaoke && usable.length) {
        text = usable
          .map((w) => {
            const cs = Math.max(1, Math.round((w.end - w.start) * 100))
            return `{\\k${cs}}${displayWord(w.word, spec.uppercase)}`
          })
          .join(' ')
      } else {
        text = displayWord(cue.text, spec.uppercase)
      }

      return `Dialogue: 0,${assTime(start)},${assTime(end)},Caption,,0,0,0,,{\\fad(120,120)}${text}`
    })

  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: ${style}`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    '',
  ].join('\n')
}
