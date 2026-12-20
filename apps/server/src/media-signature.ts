export function validSignature(kind: string, mediaType: string, content: Buffer) {
  if (mediaType === 'image/png') return content.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  if (mediaType === 'image/jpeg') return content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff
  if (mediaType === 'image/webp') return content.subarray(0, 4).toString() === 'RIFF' && content.subarray(8, 12).toString() === 'WEBP'
  if (['audio/webm', 'video/webm'].includes(mediaType)) return content[0] === 0x1a && content[1] === 0x45 && content[2] === 0xdf && content[3] === 0xa3
  if (mediaType === 'audio/ogg') return content.subarray(0, 4).toString() === 'OggS'
  if (['audio/mp4', 'video/mp4'].includes(mediaType)) return content.subarray(4, 8).toString() === 'ftyp'
  return kind === 'drawing' && mediaType === 'image/png'
}
