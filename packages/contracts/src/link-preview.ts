const URL_PATTERN = /https?:\/\/[^\s<>"']+/gi

function trimTrailingPunctuation(raw: string): string {
  let candidate = raw
  while (candidate.length > 0) {
    const last = candidate[candidate.length - 1]!
    if (/[.,;:!?'"`>}\]]/.test(last)) {
      candidate = candidate.slice(0, -1)
      continue
    }
    if (last === ')') {
      const opens = (candidate.match(/\(/g) ?? []).length
      const closes = (candidate.match(/\)/g) ?? []).length
      if (closes > opens) {
        candidate = candidate.slice(0, -1)
        continue
      }
    }
    break
  }
  return candidate
}

/** Extract the first previewable HTTP(S) URL written in a note's plain text. */
export function singlePreviewUrl(text: string, keepFragment = false): string | null {
  for (const match of text.matchAll(URL_PATTERN)) {
    const value = trimTrailingPunctuation(match[0])
    if (!value || value.length > 2048) continue
    try {
      const url = new URL(value)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue
      if (url.username || url.password || url.port || !url.hostname) continue
      if (!keepFragment) url.hash = ''
      return url.href
    } catch { continue }
  }
  return null
}
