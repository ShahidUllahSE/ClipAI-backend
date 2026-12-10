import type { CaptionCue, TimedWord } from '../../integrations/timed-edit'

/** Subtitle line limits (close to common broadcast / platform guidance). */
const MAX_WORDS = 8
const MAX_CHARS = 42
const MAX_SECONDS = 5
const BREAK_GAP_SECONDS = 0.7
const MIN_SECONDS = 0.5

function clean(text: string) {
  return text.replace(/\s+/g, ' ').trim()
}

function round(n: number) {
  return Number(n.toFixed(2))
}

/**
 * Group word timestamps into readable subtitle lines.
 * Breaks on sentence ends, long pauses, and length limits.
 */
export function cuesFromWords(words: TimedWord[]): CaptionCue[] {
  const cues: CaptionCue[] = []
  let current: TimedWord[] = []

  const flush = () => {
    if (!current.length) return
    const text = clean(current.map((w) => w.word).join(' '))
    if (text) {
      cues.push({ start: current[0].start, end: current[current.length - 1].end, text })
    }
    current = []
  }

  for (const raw of words) {
    const word = clean(raw.word)
    if (!word || !Number.isFinite(raw.start) || !Number.isFinite(raw.end)) continue
    const w = { word, start: raw.start, end: Math.max(raw.end, raw.start) }

    if (current.length) {
      const prev = current[current.length - 1]
      const text = clean([...current.map((x) => x.word), w.word].join(' '))
      const tooLong =
        current.length >= MAX_WORDS ||
        text.length > MAX_CHARS ||
        w.end - current[0].start > MAX_SECONDS
      const paused = w.start - prev.end > BREAK_GAP_SECONDS
      const sentenceEnd = /[.!?…]$/.test(prev.word) && current.length >= 2
      if (tooLong || paused || sentenceEnd) flush()
    }
    current.push(w)
  }
  flush()
  return tidyCues(cues)
}

/** Sorts, enforces a minimum on-screen time, and removes overlaps. */
export function tidyCues(input: CaptionCue[]): CaptionCue[] {
  const cues = input
    .map((c) => ({ start: Math.max(0, c.start), end: c.end, text: clean(c.text) }))
    .filter((c) => c.text && Number.isFinite(c.start) && Number.isFinite(c.end))
    .sort((a, b) => a.start - b.start)

  for (let i = 0; i < cues.length; i += 1) {
    const next = cues[i + 1]
    let end = Math.max(cues[i].end, cues[i].start + MIN_SECONDS)
    if (next && end > next.start) end = Math.max(cues[i].start + 0.1, next.start)
    cues[i].start = round(cues[i].start)
    cues[i].end = round(end)
  }
  return cues
}

function stamp(seconds: number, sep: ',' | '.') {
  const ms = Math.max(0, Math.round(seconds * 1000))
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  const rest = ms % 1000
  const pad = (n: number, l = 2) => String(n).padStart(l, '0')
  return `${pad(h)}:${pad(m)}:${pad(s)}${sep}${pad(rest, 3)}`
}

export function toSrt(cues: CaptionCue[]) {
  return cues
    .map((c, i) => `${i + 1}\n${stamp(c.start, ',')} --> ${stamp(c.end, ',')}\n${c.text}\n`)
    .join('\n')
}

export function toVtt(cues: CaptionCue[]) {
  const body = cues
    .map((c) => `${stamp(c.start, '.')} --> ${stamp(c.end, '.')}\n${c.text}\n`)
    .join('\n')
  return `WEBVTT\n\n${body}`
}

/** Plain transcript; starts a new paragraph after long pauses. */
export function toTxt(cues: CaptionCue[], transcript?: string) {
  if (!cues.length) return clean(transcript ?? '')
  const paragraphs: string[] = []
  let para: string[] = []
  cues.forEach((c, i) => {
    para.push(c.text)
    const next = cues[i + 1]
    if (!next || next.start - c.end > 2) {
      paragraphs.push(para.join(' '))
      para = []
    }
  })
  return paragraphs.join('\n\n')
}

export const SUBTITLE_FORMATS = {
  srt: { mime: 'application/x-subrip; charset=utf-8', render: (c: CaptionCue[]) => toSrt(c) },
  vtt: { mime: 'text/vtt; charset=utf-8', render: (c: CaptionCue[]) => toVtt(c) },
  txt: {
    mime: 'text/plain; charset=utf-8',
    render: (c: CaptionCue[], transcript?: string) => toTxt(c, transcript),
  },
} as const

export type SubtitleFormat = keyof typeof SUBTITLE_FORMATS
