export const RETYPE_LIMIT = 48
export const RETYPE_TEXT_LIMIT = 400
export const RETYPE_SIZE_LIMIT = 4096
export const RETYPE_MODELS = { openai: 'gpt-6-sol', gemini: 'gemini-2.5-flash' } as const
export const RETYPE_MODEL_ID = /^[a-z0-9][a-z0-9_.-]{0,127}$/i
export const RETYPE_ASSET_ID = /^[a-z0-9_.:-]{1,128}$/i
export const RETYPE_COLOR = /^#[0-9a-f]{6}$/i
export const RETYPE_FONTS = ['sans', 'serif', 'mono', 'kai'] as const

export type RetypeFont = (typeof RETYPE_FONTS)[number]
export type RetypeBox = { x: number; y: number; w: number; h: number }
export type RetypeText = {
  id: string
  original: string
  text: string
  box: RetypeBox // Fixed erase area in normalized source coordinates.
  x: number
  y: number // Top-left of replacement in normalized source coordinates.
  font: RetypeFont
  size: number // Original image pixels, not viewport pixels.
  color: string
  edited?: true // Recognition alone never alters the rendered image.
}
export type RetypeEdit = { source: string; texts: RetypeText[] }

export const cleanRetypeText = (value: string) =>
  value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

export function parseRetypeBox(value: unknown): RetypeBox | null {
  if (!record(value)) return null
  const { x, y, w, h } = value
  if (
    !inRange(x, 0, 1) ||
    !inRange(y, 0, 1) ||
    !inRange(w, 0.000001, 1) ||
    !inRange(h, 0.000001, 1) ||
    x + w > 1 + 1e-9 ||
    y + h > 1 + 1e-9
  ) {
    return null
  }
  return { x, y, w, h }
}

function content(value: unknown): value is string {
  return typeof value === 'string' && value.length <= RETYPE_TEXT_LIMIT && cleanRetypeText(value) === value
}

function validText(value: unknown): RetypeText | null {
  if (!record(value)) return null
  const { id, original, text, x, y, font, size, color, edited } = value
  const box = parseRetypeBox(value.box)
  if (
    !box ||
    typeof id !== 'string' ||
    !RETYPE_ASSET_ID.test(id) ||
    !content(original) ||
    !content(text) ||
    !inRange(x, 0, 1) ||
    !inRange(y, 0, 1) ||
    !RETYPE_FONTS.some((option) => option === font) ||
    !inRange(size, 1, RETYPE_SIZE_LIMIT) ||
    typeof color !== 'string' ||
    !RETYPE_COLOR.test(color) ||
    (edited !== undefined && edited !== true)
  ) {
    return null
  }
  return { id, original, text, box, x, y, font: font as RetypeFont, size, color, ...(edited && { edited }) }
}

/** Canonicalize untrusted board data; callers must independently verify source ownership. */
export function parseRetypeEdit(value: unknown): RetypeEdit | null {
  if (!record(value)) return null
  const { source, texts } = value
  if (
    typeof source !== 'string' ||
    !RETYPE_ASSET_ID.test(source) ||
    !Array.isArray(texts) ||
    texts.length > RETYPE_LIMIT
  ) {
    return null
  }
  const parsed: RetypeText[] = []
  const ids = new Set<string>()
  for (const entry of texts) {
    const text = validText(entry)
    if (!text || ids.has(text.id)) return null
    parsed.push(text)
    ids.add(text.id)
  }
  return { source, texts: parsed }
}
