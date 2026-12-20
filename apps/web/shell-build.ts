import { createHash } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Plugin, ResolvedConfig } from 'vite'

export function shellBuild(): Plugin {
  let config: ResolvedConfig
  return { name: 'openkeep-shell', apply: 'build', configResolved: (value) => { config = value },
    async writeBundle() {
      const root = resolve(config.root, config.build.outDir)
      const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
      const files: Array<{ url: string; sha256: string }> = []
      async function walk(relative = '') {
        for (const item of await readdir(join(root, relative), { withFileTypes: true })) {
          const name = relative ? `${relative}/${item.name}` : item.name
          if (item.isDirectory()) await walk(name)
          else if (name !== 'sw.js' && !name.endsWith('.map')) files.push({ url: name === 'index.html' ? '/' : `/${name}`, sha256: hash(await readFile(join(root, name))) })
        }
      }
      await walk(); files.sort((left, right) => left.url.localeCompare(right.url))
      const worker = await readFile(resolve(config.root, 'public/sw.js'), 'utf8')
      const shell = { id: hash(JSON.stringify(files) + worker), files }
      await writeFile(join(root, 'sw.js'), worker.replace('__OPENKEEP_SHELL__', JSON.stringify(shell)))
    }
  }
}
