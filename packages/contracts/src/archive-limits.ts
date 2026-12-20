export const archiveLimits = {
  notes: 2000,
  entries: 12001,
  mediaBytes: 250 * 1024 * 1024,
  metadataBytes: 80 * 1024 * 1024,
  entryBytes: 96 * 1024 * 1024,
  expandedBytes: 320 * 1024 * 1024,
  compressedBytes: 384 * 1024 * 1024
} as const
