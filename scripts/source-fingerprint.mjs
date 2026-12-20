import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

// Include tracked and untracked implementation files, following Git ignores.
// Documents are excluded so a verification record can quote this hash.
const roots = new Set(['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json', 'eslint.config.js', 'Dockerfile', '.dockerignore', 'compose.yaml', 'docker-entrypoint.sh'])
const paths = [...new Set(execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' }).split('\0'))]
  .filter((path) => roots.has(path) || /^(apps|packages|scripts)\//.test(path))
  .sort()
const files = paths.map((path) => ({ path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }))
const fingerprint = createHash('sha256').update(files.map((file) => `${file.sha256}  ${file.path}\n`).join('')).digest('hex')
console.log(JSON.stringify({ algorithm: 'sha256', fingerprint, fileCount: files.length, ...(process.argv.includes('--manifest') ? { files } : {}) }, null, 2))
