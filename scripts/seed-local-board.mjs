import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

// A sample workspace for trying the UI on the dedicated local development server.
const origin = 'http://127.0.0.1:4317'
const state = join(process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'OpenKeep', 'dev-board')
const loginFile = join(state, 'demo-login.json')
const completed = join(state, 'sample-created')
if (existsSync(completed)) {
  console.log('The sample workspace already exists. Its login is in ' + loginFile)
  process.exit(0)
}

let cookie
async function request(path, method = 'GET', body, key, mediaType) {
  const headers = { origin }
  if (cookie) headers.cookie = cookie
  if (key) headers['idempotency-key'] = 'openkeep-local-demo-' + key
  if (body) headers['content-type'] = mediaType || 'application/json'
  const result = await fetch(origin + '/api/v1' + path, { method, headers, body: body && (mediaType ? body : JSON.stringify(body)) })
  if (!result.ok) throw new Error(method + ' ' + path + ' returned ' + result.status + ' ' + (await result.json()).code)
  if (result.headers.has('set-cookie')) cookie = result.headers.get('set-cookie').split(';')[0]
  return result.json()
}

const { required } = await request('/auth/setup')
if (!existsSync(loginFile)) {
  if (!required) throw new Error('This instance already has an owner. Its notes have been left alone.')
  await writeFile(loginFile, JSON.stringify({ username: 'demo', password: randomBytes(18).toString('base64url') }, null, 2), { mode: 0o600, flag: 'wx' })
}
const credentials = JSON.parse(await readFile(loginFile, 'utf8'))
await request(required ? '/auth/setup' : '/auth/login', 'POST', required ? { ...credentials, displayName: 'Demo' } : credentials)
const labels = {}
for (const name of ['Everyday', 'Ideas', 'Travel', 'Studio']) {
  const label = await request('/labels', 'POST', { name }, 'label-' + name)
  labels[name] = label.id
}
const photo = await readFile(new URL('fixtures/moraine-lake.webp', import.meta.url))
const { uploadId } = await request('/uploads', 'POST', { filename: 'moraine-lake.webp', kind: 'image', mediaType: 'image/webp', size: photo.length }, 'lake')
await request('/uploads/' + uploadId + '/content', 'PUT', photo, undefined, 'image/webp')
await request('/uploads/' + uploadId + '/complete', 'POST', undefined, 'lake-complete')

const samples = [
  { title: 'Saturday market', items: ['Sourdough', 'Oyster mushrooms', 'Flat-leaf parsley', 'Lemons', 'Coffee beans'], checked: [3], color: 'amber', label: 'Everyday', pinned: true },
  { title: 'Moraine Lake', body: 'Come back early for the still water. Pack the wide lens and a second battery.', image: true, label: 'Travel', pinned: true },
  { title: 'For the next print', body: 'Try two inks on uncoated stock.\n\n**Prussian blue** for the shadows, a warm ochre for the sunlit edges.', color: 'sky', label: 'Studio', pinned: true },
  { title: 'Sunday, slowly', body: 'Open the windows. Put a record on. Make enough pancakes for whoever shows up.', color: 'peach', label: 'Everyday' },
  { title: 'Na neděli', items: ['Projít se podél řeky', 'Vrátit knihu do knihovny', 'Zavolat babičce'], color: 'mint', label: 'Everyday' },
  { title: 'Things to draw', body: 'The little greenhouse at the end of the lane.\n\nA moka pot in three views.\n\nThe shadow a fern throws across a wall.', color: 'violet', label: 'Ideas' },
  { title: 'Packing list', items: ['Notebook & pencil', 'Offline map', 'Water bottle', 'Rain shell', 'Headphones'], checked: [1, 4], label: 'Travel' },
  { title: 'Lemon dressing', body: '3 tbsp olive oil\n1 tbsp lemon juice\n1 tsp Dijon\n\nShake in a jam jar. Add a little honey if the lemons are sharp.', color: 'lemon', label: 'Everyday' },
  { title: 'A line to keep', body: 'Somewhere between the first sketch and the third, the shape starts to make sense.', color: 'pink', label: 'Studio' },
  { title: 'Books for the train', items: ['Invisible Cities', 'A Field Guide to Getting Lost', 'The Living Mountain'], color: 'teal', label: 'Ideas' }
]
for (const [index, note] of samples.entries()) {
  const input = { title: note.title, color: note.color || 'neutral', labelIds: [labels[note.label]], pinned: Boolean(note.pinned), attachmentIds: note.image ? [uploadId] : [] }
  if (note.items) {
    input.type = 'checklist'
    input.checklist = note.items.map((text, i) => ({ id: 'item-' + i, text, checked: Boolean(note.checked?.includes(i)), parentId: null }))
  } else {
    input.type = 'text'
    input.content = { format: 'markdown', value: note.body }
  }
  await request('/notes', 'POST', input, 'note-' + index)
}
await writeFile(completed, new Date().toISOString())
console.log('Sample board is ready. Its local login is in ' + loginFile)
