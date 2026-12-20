export function searchTerms(text: string): string[] {
  return [...new Set(text.toLowerCase().match(/[\p{Alphabetic}\p{Decimal_Number}_]+/gu) ?? [])]
}

export type NoteQuery = {
  q?: string | undefined; labelId?: string | undefined; color?: string | undefined; type?: 'text' | 'checklist' | undefined
  state?: 'active' | 'archived' | 'trashed' | undefined; sort?: 'manual' | 'created' | 'modified' | undefined
  media?: 'any' | 'image' | 'audio' | 'drawing' | undefined; url?: boolean | undefined; reminder?: boolean | undefined
}
