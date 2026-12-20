import { describe, expect, it } from 'vitest'
import { backgrounds, noteColors, noteStyle } from './appearance'

function luminance(hex: string) {
  const channels = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255)
    .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
  return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722
}

function contrast(a: string, b: string) {
  const high = Math.max(luminance(a), luminance(b))
  const low = Math.min(luminance(a), luminance(b))
  return (high + 0.05) / (low + 0.05)
}

describe('note appearance', () => {
  it('has 24 named non-neutral colors and original optional backgrounds', () => {
    expect(noteColors).toHaveLength(25)
    expect(new Set(noteColors.map((color) => color.id)).size).toBe(25)
    expect(backgrounds.map((background) => background.id)).toEqual([
      null, 'leaves', 'cooking', 'groceries', 'travel', 'music', 'books', 'celebration', 'waves', 'rings', 'aurora', 'dots', 'grid', 'diagonal'
    ])
  })

  it.each(noteColors.flatMap((color) => [
    { id: color.id, theme: 'light' as const, background: color.light },
    { id: color.id, theme: 'dark' as const, background: color.dark }
  ]))('passes text contrast for $id in $theme', ({ background, theme }) => {
    const style = noteStyle('neutral', null, theme)
    const text = style['--note-text' as keyof typeof style]
    const muted = style['--note-muted' as keyof typeof style]
    expect(contrast(background, String(text))).toBeGreaterThanOrEqual(4.5)
    expect(contrast(background, String(muted))).toBeGreaterThanOrEqual(4.5)
  })
})
