import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'

export function createCliInput() {
  if (!process.stdin.isTTY) {
    let buffered: Promise<string> | undefined
    let consumed = 0
    const nextLine = async (prompt: string) => {
      process.stdout.write(prompt)
      buffered ??= new Promise((resolve, reject) => {
        let input = ''
        process.stdin.setEncoding('utf8')
        process.stdin.on('data', (chunk) => { input += chunk })
        process.stdin.on('end', () => resolve(input))
        process.stdin.on('error', reject)
      })
      const lines = (await buffered).split(/\r?\n/)
      return lines[consumed++] ?? ''
    }
    return { question: nextLine, password: nextLine, close: () => {} }
  }
  let muted = false
  const output = new Writable({
    write(chunk, _encoding, callback) {
      if (!muted) process.stdout.write(chunk)
      callback()
    }
  })
  const reader = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY ?? false })
  return {
    question: (prompt: string) => reader.question(prompt),
    password: async (prompt: string) => {
      muted = true
      process.stdout.write(prompt)
      const value = await reader.question('')
      muted = false
      process.stdout.write('\n')
      return value
    },
    close: () => reader.close()
  }
}
