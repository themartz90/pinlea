import type { CSSProperties } from 'react'

export type ThemeName = 'light' | 'dark'
export type NoteColor = {
  id: string
  name: string
  light: string
  dark: string
}

export const noteColors: NoteColor[] = [
  { id: 'neutral', name: 'Neutral', light: '#ffffff', dark: '#27282c' },
  { id: 'fern', name: 'Forest Mint', light: '#cdf4e4', dark: '#1b6b56' },
  { id: 'mint', name: 'Mint', light: '#ccf5d8', dark: '#1e663f' },
  { id: 'teal', name: 'Teal', light: '#bef2eb', dark: '#176660' },
  { id: 'cyan', name: 'Cyan', light: '#c2f0fa', dark: '#175e73' },
  { id: 'sky', name: 'Sky', light: '#cce7ff', dark: '#1d5385' },
  { id: 'ocean', name: 'Ocean', light: '#cddbff', dark: '#294885' },
  { id: 'indigo', name: 'Indigo', light: '#d9dbff', dark: '#3e428a' },
  { id: 'violet', name: 'Violet', light: '#e6d6ff', dark: '#583b87' },
  { id: 'purple', name: 'Purple', light: '#f3d1ff', dark: '#6d3182' },
  { id: 'plum', name: 'Plum', light: '#fdd0ec', dark: '#7d2d62' },
  { id: 'pink', name: 'Pink', light: '#ffd1e3', dark: '#852e52' },
  { id: 'rose', name: 'Rose', light: '#ffd0d6', dark: '#88303b' },
  { id: 'coral', name: 'Coral', light: '#ffcfc4', dark: '#8c312b' },
  { id: 'peach', name: 'Peach', light: '#ffdbb8', dark: '#87481c' },
  { id: 'apricot', name: 'Apricot', light: '#ffe8ad', dark: '#7c5514' },
  { id: 'amber', name: 'Amber', light: '#fff0a3', dark: '#6f5810' },
  { id: 'lemon', name: 'Lemon', light: '#fbf8ad', dark: '#5e5f14' },
  { id: 'lime', name: 'Lime', light: '#e2f7a8', dark: '#3e621c' },
  { id: 'moss', name: 'Moss', light: '#e6f0c6', dark: '#445c2a' },
  { id: 'sandstone', name: 'Sandstone', light: '#f5eadc', dark: '#5c4d3c' },
  { id: 'clay', name: 'Clay', light: '#f4d9cc', dark: '#734434' },
  { id: 'cocoa', name: 'Cocoa', light: '#e8dcd2', dark: '#57473c' },
  { id: 'slate', name: 'Slate', light: '#e3ebe8', dark: '#3c524b' },
  { id: 'steel', name: 'Steel', light: '#dce8f0', dark: '#354f5e' }
]

export const backgrounds = [
  { id: null, name: 'No background' },
  { id: 'leaves', name: 'Botanical leaves' },
  { id: 'cooking', name: 'Cooking' },
  { id: 'groceries', name: 'Groceries' },
  { id: 'travel', name: 'Travel' },
  { id: 'music', name: 'Music' },
  { id: 'books', name: 'Reading' },
  { id: 'celebration', name: 'Celebration' },
  { id: 'waves', name: 'Soft waves' },
  { id: 'rings', name: 'Corner rings' },
  { id: 'aurora', name: 'Aurora glow' },
  { id: 'dots', name: 'Subtle dots' },
  { id: 'grid', name: 'Fine grid' },
  { id: 'diagonal', name: 'Diagonal lines' }
] as const

export function colorById(id: string) {
  return noteColors.find((color) => color.id === id) ?? noteColors[0]!
}

export function noteStyle(color: string, background: string | null, theme: ThemeName): CSSProperties {
  return {
    '--note-bg': colorById(color)[theme],
    '--note-text': theme === 'light' ? '#292b2f' : '#f4f4f5',
    '--note-muted': theme === 'light' ? '#4e5156' : '#e5e7eb'
  } as CSSProperties
}
