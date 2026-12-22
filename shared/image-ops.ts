export type Size = { w: number; h: number }
export type Tile = Size & { x: number; y: number; number: number }
export type Key = { kind: 'key'; color: string; tolerance: number; feather: number }
const positive = (n: number) => Number.isSafeInteger(n) && n > 0

export function grid({ w, h }: Size, rows: number, cols: number): Tile[] {
  const count = rows * cols
  if (!positive(rows) || !positive(cols) || count < 2 || count > 16 || rows > h || cols > w) return []
  // Adjacent tiles share the very same integer boundary, including the last row/column.
  return Array.from({ length: count }, (_, i) => {
    const col = i % cols,
      row = Math.floor(i / cols)
    const x = Math.floor((w * col) / cols),
      y = Math.floor((h * row) / rows)
    return {
      number: i + 1,
      x,
      y,
      w: Math.floor((w * (col + 1)) / cols) - x,
      h: Math.floor((h * (row + 1)) / rows) - y,
    }
  })
}

/** Colour distance is a percentage of the black-to-white RGB diagonal.
 * Feather fades the key out over the next band without making existing alpha more opaque. */
export function keyPixels(data: Uint8ClampedArray, { color, tolerance, feather }: Key) {
  const rgb = parseInt(color.slice(1), 16)
  const r = rgb >> 16,
    g = (rgb >> 8) & 255,
    b = rgb & 255
  const limit = (3 * 255 ** 2 * tolerance ** 2) / 10000
  const end = (3 * 255 ** 2 * (tolerance + feather) ** 2) / 10000
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue
    const d = (data[i] - r) ** 2 + (data[i + 1] - g) ** 2 + (data[i + 2] - b) ** 2
    if (d <= limit) data[i + 3] = 0
    else if (d < end) {
      const t = ((Math.sqrt(d / 3) * 100) / 255 - tolerance) / feather
      data[i + 3] *= t * t * (3 - 2 * t)
    }
  }
}
