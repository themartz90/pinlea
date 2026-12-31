import { chromium, expect, type Page } from '@playwright/test'
import { ensureQuickCaptureExpanded, navigateTo, openPopover } from './ux1-helpers'
import { createServer, request as httpRequest } from 'node:http'
import { writeFile, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { cpus, totalmem, platform } from 'node:os'

const upstream = process.env.OPENKEEP_PERFORMANCE_URL ?? 'http://127.0.0.1:5183'
const transport = process.env.OPENKEEP_PERFORMANCE_TRANSPORT ?? 'loopback'
const output = resolve(process.env.OPENKEEP_PERFORMANCE_OUTPUT ?? 'data/r3-performance.json')
const iterations = Number(process.env.OPENKEEP_PERFORMANCE_SAMPLES ?? 25)
const browser = await chromium.launch()
const reports: unknown[] = []

function summary(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b)
  return { count: sorted.length, p50: sorted[Math.ceil(sorted.length * 0.5) - 1], p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1), samples }
}

async function proxy() {
  const server = createServer((incoming, outgoing) => {
    const target = new URL(incoming.url!, upstream)
    setTimeout(() => {
      const forwarding = httpRequest(target, { method: incoming.method, headers: { ...incoming.headers, host: target.host, ...(incoming.headers.origin ? { origin: new URL(upstream).origin } : {}) } }, (response) => {
        setTimeout(() => outgoing.writeHead(response.statusCode!, response.headers), 50)
        response.on('data', (chunk) => setTimeout(() => { if (!outgoing.destroyed) outgoing.write(chunk) }, 50))
        response.on('end', () => setTimeout(() => outgoing.end(), 50))
      })
      forwarding.on('error', () => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end() })
      outgoing.on('close', () => forwarding.destroy())
      incoming.pipe(forwarding)
    }, 50)
  })
  await new Promise<void>((ready) => server.listen(5185, '127.0.0.1', ready))
  return server
}

async function instrument(page: Page) {
  const instrumentation = () => {
    delete Object.getPrototypeOf(navigator).serviceWorker
    const record = { boardFrame: 0, input: [] as number[], drafts: [] as number[], commits: {} as Record<string, number>, visible: {} as Record<string, number>, target: '', inputs: {} as Record<string, number>, searchId: 0, searchExpectedHasResults: true, searchExpectedState: 'active', searchCurrent: null as null | { id: number; query: string; state: string; started: number; expectedHasResults: boolean }, searchFinishedById: {} as Record<number, number>, searchFrameScheduled: {} as Record<number, boolean> }
    Object.assign(window, { r3Metrics: record })
    const time = () => performance.timeOrigin + performance.now()
    // Record the frame in the browser. Playwright's visibility poll can return
    // several hundred milliseconds after the first usable card has appeared.
    const measureBoard = () => {
      const open = document.querySelector<HTMLButtonElement>('.note-card .note-open:not(:disabled)')
      if (open && !open.closest('[inert]') && open.checkVisibility()) {
        record.boardFrame = performance.now()
        return
      }
      requestAnimationFrame(measureBoard)
    }
    requestAnimationFrame(measureBoard)
    type ProbeNode = { text?: string; content?: ProbeNode[] }
    const probeText = (node: ProbeNode): string => node.text ?? node.content?.map(probeText).join('') ?? ''
    document.addEventListener('input', (event) => {
      const input = event.target as HTMLInputElement
      if (!['New note title', 'New note text', 'Search notes'].includes(input.getAttribute('aria-label') ?? '') && input.type !== 'search') return
      const started = time()
      if (input.type === 'search') {
        const id = ++record.searchId
        record.searchCurrent = { id, query: input.value, state: record.searchExpectedState, started, expectedHasResults: record.searchExpectedHasResults }
        return
      }
      const title = document.querySelector<HTMLInputElement>('[aria-label="New note title"]')?.value ?? ''
      const editor = document.querySelector<HTMLElement>('[aria-label="New note text"]')
      const body = editor instanceof HTMLTextAreaElement ? editor.value : editor?.textContent ?? ''
      record.inputs[JSON.stringify([title, body])] = started
      requestAnimationFrame(() => record.input.push(time() - started))
    }, true)
    for (const method of ['put', 'add'] as const) {
      const original = IDBObjectStore.prototype[method]
      IDBObjectStore.prototype[method] = function (...args) {
        const value = args[0] as { revision?: number; title?: string; automatic?: { kind?: string }
          values?: { title?: string; sourceMode?: boolean; sourceDraft?: string; richDocument?: { document: ProbeNode } } }
        if (this.name === 'notes' && value.revision === 0 && value.title?.startsWith('syncprobe')) {
          const title = value.title
          this.transaction.addEventListener('complete', () => { record.commits[title] ??= time() }, { once: true })
        }
        if (this.name === 'drafts' && value.automatic?.kind === 'capture' && value.values) {
          const draft = value.values
          const body = draft.sourceMode ? draft.sourceDraft : draft.richDocument && probeText(draft.richDocument.document)
          const started = record.inputs[JSON.stringify([draft.title ?? '', body])]
          if (started) this.transaction.addEventListener('complete', () => record.drafts.push(time() - started), { once: true })
        }
        return original.apply(this, args)
      }
    }
    const searchIsApplied = (current: NonNullable<typeof record.searchCurrent>) => {
      const board = document.querySelector('.board[data-search-query][data-search-state]')
      if (!board || board.getAttribute('data-search-query') !== current.query || board.getAttribute('data-search-state') !== current.state) return false
      const count = document.querySelectorAll('.note-card').length
      return current.expectedHasResults ? count > 0 : count === 0
    }
    new MutationObserver(() => {
      const current = record.searchCurrent
      if (!current || record.searchFinishedById[current.id] || record.searchFrameScheduled[current.id] || !searchIsApplied(current)) return
      const { id, query } = current
      record.searchFrameScheduled[id] = true
      requestAnimationFrame(() => {
        delete record.searchFrameScheduled[id]
        const latest = record.searchCurrent
        const input = document.querySelector<HTMLInputElement>('input[type="search"]')
        if (!latest || latest.id !== id || latest.query !== query || input?.value !== query || !searchIsApplied(latest)) return
        record.searchFinishedById[id] = time()
      })
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-search-query', 'data-search-state'] })
    document.addEventListener('DOMContentLoaded', () => {
      new MutationObserver(() => {
        const title = record.target
        if (!title || record.visible[title]) return
        if ([...document.querySelectorAll('.note-card .card-title')].some((heading) => heading.textContent === title)) {
          requestAnimationFrame(() => { record.visible[title] ??= time() })
        }
      }).observe(document.body, { subtree: true, childList: true, characterData: true })
    })
  }
  await page.addInitScript({ content: `globalThis.__name = (value) => value; (${instrumentation.toString()})();` })
}

async function setSearchExpectation(page: Page, state: 'active' | 'archived', hasResults: boolean) {
  await page.evaluate(({ state, hasResults }) => {
    const record = (window as unknown as { r3Metrics: { searchExpectedState: string; searchExpectedHasResults: boolean } }).r3Metrics
    record.searchExpectedState = state
    record.searchExpectedHasResults = hasResults
  }, { state, hasResults })
}

async function waitForBoardState(page: Page, state: 'active' | 'archived', query: string, hasResults: boolean) {
  await page.waitForFunction(({ state, query, hasResults }) => {
    const board = document.querySelector('.board[data-search-query][data-search-state]')
    if (!board || board.getAttribute('data-search-query') !== query || board.getAttribute('data-search-state') !== state) return false
    const count = document.querySelectorAll('.note-card').length
    return hasResults ? count > 0 : count === 0
  }, { state, query, hasResults })
  const result = await page.evaluate(() => ({ query: document.querySelector('.board')?.getAttribute('data-search-query'), state: document.querySelector('.board')?.getAttribute('data-search-state'), count: document.querySelectorAll('.note-card').length }))
  expect(result.query).toBe(query)
  expect(result.state).toBe(state)
  if (hasResults) expect(result.count).toBeGreaterThan(0)
  else expect(result.count).toBe(0)
}

async function waitForSearchFrame(page: Page, query: string, state: 'active' | 'archived', hasResults: boolean) {
  const id = await page.evaluate((query) => {
    const current = (window as unknown as { r3Metrics: { searchCurrent: null | { id: number; query: string; state: string } } }).r3Metrics.searchCurrent
    return current?.query === query ? current.id : 0
  }, query)
  expect(id).toBeGreaterThan(0)
  await page.waitForFunction((id) => Boolean((window as unknown as { r3Metrics: { searchFinishedById: Record<number, number> } }).r3Metrics.searchFinishedById[id]), id)
  const timing = await page.evaluate((id) => {
    const metrics = (window as unknown as { r3Metrics: { searchCurrent: null | { id: number; query: string; state: string; started: number; expectedHasResults: boolean }; searchFinishedById: Record<number, number> } }).r3Metrics
    const current = metrics.searchCurrent
    const board = document.querySelector('.board')
    return { id: current?.id, query: current?.query, state: current?.state, hasResults: current?.expectedHasResults, appliedQuery: board?.getAttribute('data-search-query'), appliedState: board?.getAttribute('data-search-state'), count: document.querySelectorAll('.note-card').length, elapsed: metrics.searchFinishedById[id]! - current!.started }
  }, id)
  expect(timing.id).toBe(id)
  expect(timing.query).toBe(query)
  expect(timing.state).toBe(state)
  expect(timing.appliedQuery).toBe(query)
  expect(timing.appliedState).toBe(state)
  if (hasResults) expect(timing.count).toBeGreaterThan(0)
  else expect(timing.count).toBe(0)
  expect(Number.isFinite(timing.elapsed)).toBe(true)
  expect(timing.elapsed).toBeGreaterThanOrEqual(0)
  return timing.elapsed
}

async function localSearchSample(page: Page, query: string, state: 'active' | 'archived', hasResults: boolean) {
  await page.getByRole('searchbox').fill('')
  await waitForBoardState(page, state, '', true)
  await setSearchExpectation(page, state, hasResults)
  await page.getByRole('searchbox').fill(query)
  return waitForSearchFrame(page, query, state, hasResults)
}

async function apiSearchSample(context: Awaited<ReturnType<typeof browser.newContext>>, query: string, state: 'active' | 'archived', expected: 'zero' | 'one' | 'many') {
  const started = performance.now()
  const response = await context.request.get(`/api/v1/search?q=${encodeURIComponent(query)}&state=${state}`)
  expect(response.ok()).toBe(true)
  const notes = (await response.json()).notes as unknown[]
  if (expected === 'zero') expect(notes).toHaveLength(0)
  else if (expected === 'one') expect(notes).toHaveLength(1)
  else expect(notes.length).toBeGreaterThan(1)
  return { elapsed: performance.now() - started, count: notes.length }
}

async function safeSyncSnapshot(page: Page, expectedTitle: string) {
  try {
    return await page.evaluate(async (expectedTitle) => {
      const info = (await indexedDB.databases()).find((entry) => entry.name?.startsWith('openkeep-account-'))
      if (!info?.name) return { databaseAvailable: false }
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(info.name!)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      const names = ['notes', 'remoteNotes', 'outbox', 'meta', 'conflicts', 'drafts'].filter((name) => db.objectStoreNames.contains(name))
      const rows = await Promise.all(names.map((name) => new Promise<unknown[]>((resolve, reject) => {
        const request = db.transaction(name, 'readonly').objectStore(name).getAll()
        request.onsuccess = () => resolve(request.result as unknown[])
        request.onerror = () => reject(request.error)
      })))
      db.close()
      const stores = Object.fromEntries(names.map((name, index) => [name, rows[index]!])) as Record<string, Array<Record<string, unknown>>>
      const note = (stores.notes ?? []).find((row) => row.title === expectedTitle)
      const remoteNote = (stores.remoteNotes ?? []).find((row) => row.title === expectedTitle)
      const meta = (stores.meta ?? []).find((row) => row.key === 'sync')
      const operations = (stores.outbox ?? []).filter((row) => row.noteId === note?.id || (row.payload as { title?: string } | undefined)?.title === expectedTitle)
      const pendingOperations: Record<string, number> = {}
      for (const operation of operations) {
        const key = `${String(operation.kind)}|${String(operation.status)}|${String(operation.epoch ?? 'none')}|${String(operation.baseRevision ?? 'none')}`
        pendingOperations[key] = (pendingOperations[key] ?? 0) + 1
      }
      return {
        databaseAvailable: true,
        localNotePresent: Boolean(note),
        remoteNotePresent: Boolean(remoteNote),
        localNoteRevision: note?.revision ?? null,
        localNoteEpoch: note?.localEpoch ?? null,
        pendingOperations,
        syncMeta: meta ? { cursor: meta.cursor ?? null, epoch: meta.epoch ?? null, initialized: meta.initialized ?? false } : null,
        conflictCount: (stores.conflicts ?? []).length,
        draftCount: (stores.drafts ?? []).length,
        board: { query: document.querySelector('.board')?.getAttribute('data-search-query') ?? null, state: document.querySelector('.board')?.getAttribute('data-search-state') ?? null, cardCount: document.querySelectorAll('.note-card').length }
      }
    }, expectedTitle)
  } catch (error) {
    return { databaseAvailable: false, inspectionError: error instanceof Error ? error.name : 'UnknownError' }
  }
}

async function safeCaptureFormState(page: Page, expectedTitle: string) {
  return page.evaluate((expectedTitle) => {
    const title = document.querySelector<HTMLInputElement>('[aria-label="New note title"]')?.value ?? ''
    const input = document.querySelector<HTMLElement>('[aria-label="New note text"]')
    const body = input instanceof HTMLTextAreaElement ? input.value : input?.textContent ?? ''
    return { titleMatchesExpected: title === expectedTitle, titleEmpty: title === '', bodyEmpty: body === '' }
  }, expectedTitle)
}

try {
for (const profile of ['native', 'wan100ms'] as const) {
  if (process.env.OPENKEEP_PERFORMANCE_PROFILE && process.env.OPENKEEP_PERFORMANCE_PROFILE !== profile) continue
  const delayed = profile === 'wan100ms' ? await proxy() : null
  const baseURL = delayed ? 'http://127.0.0.1:5185' : upstream
  const contexts = await Promise.all([browser.newContext({ baseURL, serviceWorkers: 'block' }), browser.newContext({ baseURL, serviceWorkers: 'block' })])
  const pages = await Promise.all(contexts.map(async (context) => {
    const login = await context.request.post('/api/v1/auth/login', { headers: { origin: baseURL }, data: { username: 'performance', password: 'synthetic-performance-password' } })
    expect(login.ok()).toBe(true)
    const page = await context.newPage()
    const failures: string[] = []
    const pageErrors: string[] = []
    page.on('response', (response) => { if (response.status() >= 400) failures.push(`${response.status()} ${new URL(response.url()).pathname}`) })
    page.on('pageerror', (error) => { failures.push(error.message); pageErrors.push(error.message) })
    Object.assign(page, { r3Failures: failures, r3PageErrors: pageErrors })
    await instrument(page)
    return page
  }))
  const [local, remote] = pages as [Page, Page]
  let expectedProbeTitle = ''
  let formAtSubmit: { titleMatchesExpected: boolean; titleEmpty: boolean; bodyEmpty: boolean } | null = null
  const probePosts: Array<{ submittedTitleMatchesExpected: boolean; status: number | null; errorCode: string | null }> = []
  const requestPosts = new WeakMap<object, { submittedTitleMatchesExpected: boolean; status: number | null; errorCode: string | null }>()
  const apiErrorCodes: Array<{ profile: 'local' | 'remote'; status: number; code: string | null }> = []
  local.on('request', (request) => {
    const url = new URL(request.url())
    if (request.method() !== 'POST' || url.pathname !== '/api/v1/notes') return
    let submittedTitleMatchesExpected = false
    try { submittedTitleMatchesExpected = JSON.parse(request.postData() ?? 'null')?.title === expectedProbeTitle } catch { /* retain only the comparison result */ }
    const metadata = { submittedTitleMatchesExpected, status: null as number | null, errorCode: null as string | null }
    probePosts.push(metadata)
    requestPosts.set(request, metadata)
  })
  local.on('response', async (response) => {
    const metadata = requestPosts.get(response.request())
    if (metadata) metadata.status = response.status()
    if (response.status() < 400) return
    let code: string | null = null
    try { const body = await response.json() as { code?: unknown }; if (typeof body.code === 'string') code = body.code } catch { /* don't retain response bodies */ }
    apiErrorCodes.push({ profile: 'local', status: response.status(), code })
    if (metadata) metadata.errorCode = code
  })
  remote.on('response', async (response) => {
    if (response.status() < 400) return
    let code: string | null = null
    try { const body = await response.json() as { code?: unknown }; if (typeof body.code === 'string') code = body.code } catch { /* don't retain response bodies */ }
    apiErrorCodes.push({ profile: 'remote', status: response.status(), code })
  })
  const captureVisibilityFailure = async (index: number, stage: string, error: unknown) => {
    let serverSearch: { status: number | null; matchingCount: number | null; errorCode: string | null }
    try {
      const response = await contexts[0]!.request.get(`/api/v1/search?q=${encodeURIComponent(expectedProbeTitle)}&state=active`)
      const body = await response.json() as { notes?: unknown[]; code?: unknown }
      serverSearch = { status: response.status(), matchingCount: Array.isArray(body.notes) ? body.notes.length : null, errorCode: typeof body.code === 'string' ? body.code : null }
    } catch (cause) { serverSearch = { status: null, matchingCount: null, errorCode: cause instanceof Error ? cause.name : 'UnknownError' } }
    const metadata = {
      phase: 'visibility-failure', profile, transport, sampleIndex: index, stage,
      probePost: probePosts.at(-1) ?? null,
      formAtSubmit,
      localForm: await safeCaptureFormState(local, expectedProbeTitle),
      localCommitStampPresent: await local.evaluate((title) => Boolean((window as unknown as { r3Metrics: { commits: Record<string, number> } }).r3Metrics.commits[title]), expectedProbeTitle),
      localDatabase: await safeSyncSnapshot(local, expectedProbeTitle),
      remoteDatabase: await safeSyncSnapshot(remote, expectedProbeTitle),
      serverSearch,
      apiErrorCodes,
      failure: { name: error instanceof Error ? error.name : 'UnknownError', visibilityTimeoutMs: 15_000 }
    }
    const path = resolve('data/r3-visibility-failure.json')
    await mkdir(resolve(path, '..'), { recursive: true })
    await writeFile(path, JSON.stringify(metadata, null, 2))
    console.log(JSON.stringify(metadata))
  }
  const cold: number[] = []
  for (const page of pages) {
    const start = performance.now()
    await page.goto('/', { waitUntil: 'domcontentloaded' })
    try { await page.locator('.note-card').first().waitFor({ state: 'visible', timeout: 120_000 }) }
    catch (error) {
      console.log(JSON.stringify({ phase: 'board-failure', profile, failures: (page as Page & { r3Failures: string[] }).r3Failures,
        alerts: await page.getByRole('alert').allTextContents(), headings: await page.getByRole('heading').allTextContents() }))
      throw error
    }
    cold.push(performance.now() - start)
    expect((page as Page & { r3PageErrors: string[] }).r3PageErrors).toEqual([])
    await expect(page.locator('.sync-status')).toHaveText('Synced', { timeout: 120_000 })
  }
  const warm: number[] = []
  const warmFrame: number[] = []
  for (let index = 0; index < iterations; index += 1) {
    const start = performance.now()
    await local.reload()
    await local.locator('.note-card').first().waitFor({ state: 'visible' })
    warm.push(performance.now() - start)
    const frame = await local.waitForFunction(() => (window as unknown as { r3Metrics: { boardFrame: number } }).r3Metrics.boardFrame)
    warmFrame.push(await frame.jsonValue())
  }
  await expect(local.locator('.sync-status')).toHaveText('Synced')
  console.log(JSON.stringify({ phase: 'board', profile, cold, warm: summary(warm), firstUsableCard: summary(warmFrame) }))
  const search: number[] = []
  const serverSearch: number[] = []
  const searchField = local.getByRole('searchbox')
  const searchQueries: Record<string, { kind: string; state: 'active' | 'archived'; expectedCount: string; local: number[]; http: number[]; resultCounts: number[] }> = {}
  const querySamples: Array<{ term: string; kind: string; state: 'active' | 'archived'; expected: 'zero' | 'one' | 'many'; expectedCount: string; local: number[]; http: number[]; resultCounts: number[] }> = []
  const addQuery = (term: string, kind: string, state: 'active' | 'archived', expected: 'zero' | 'one' | 'many') => {
    querySamples.push({ term, kind, state, expected, expectedCount: expected === 'zero' ? 'zero exact-word matches' : expected === 'one' ? 'one exact-word match' : 'multiple exact-word matches', local: [], http: [], resultCounts: [] })
  }
  for (let length = 1; length <= 'synthetic'.length; length += 1) {
    const term = 'synthetic'.slice(0, length)
    addQuery(term, 'incremental-typed-prefix', 'active', term === 'synthetic' ? 'many' : 'zero')
  }
  addQuery('čaj', 'common-czech-match', 'active', 'many')
  addQuery('synthetic notes', 'common-and-match', 'active', 'many')
  addQuery('needle00250', 'rare-exact', 'archived', 'one')
  addQuery('needle00750', 'rare-exact', 'archived', 'one')

  for (let sample = 0; sample < iterations; sample += 1) {
    await searchField.fill('')
    await waitForBoardState(local, 'active', '', true)
    for (const char of 'synthetic') {
      const target = await searchField.inputValue().then((value) => `${value}${char}`)
      const entry = querySamples.find((query) => query.kind === 'incremental-typed-prefix' && query.term === target)!
      await setSearchExpectation(local, entry.state, entry.expected !== 'zero')
      await searchField.pressSequentially(char)
      entry.local.push(await waitForSearchFrame(local, target, entry.state, entry.expected !== 'zero'))
      const result = await apiSearchSample(contexts[0]!, target, entry.state, entry.expected)
      entry.http.push(result.elapsed)
      entry.resultCounts.push(result.count)
    }
  }

  const measureIsolated = async (state: 'active' | 'archived') => {
    for (const query of querySamples.filter((entry) => entry.kind !== 'incremental-typed-prefix' && entry.state === state)) {
      const samples: number[] = []
      const httpSamples: number[] = []
      const resultCounts: number[] = []
      for (let index = 0; index < iterations; index += 1) {
        const duration = await localSearchSample(local, query.term, state, query.expected !== 'zero')
        samples.push(duration)
        if (query.kind === 'rare-exact') search.push(duration)
        const result = await apiSearchSample(contexts[0]!, query.term, state, query.expected)
        resultCounts.push(result.count)
        httpSamples.push(result.elapsed)
        if (query.kind === 'rare-exact') serverSearch.push(result.elapsed)
      }
      query.local.push(...samples)
      query.http.push(...httpSamples)
      query.resultCounts.push(...resultCounts)
    }
  }
  await measureIsolated('active')
  await searchField.fill('')
  await waitForBoardState(local, 'active', '', true)
  await navigateTo(local, 'Archive')
  await waitForBoardState(local, 'archived', '', true)
  await measureIsolated('archived')
  for (const query of querySamples) searchQueries[query.term] = { kind: query.kind, state: query.state, expectedCount: query.expectedCount, local: query.local, http: query.http, resultCounts: query.resultCounts }
  await searchField.fill('')
  await navigateTo(local, 'Notes')
  await waitForBoardState(local, 'active', '', true)
  await ensureQuickCaptureExpanded(local)
  await local.getByLabel('New note text').fill('Ordinary synthetic capture text with Czech: Čaj po práci. '.repeat(12))
  await local.getByLabel('New note title').pressSequentially('Draft typing benchmark 12345', { delay: 12 })
  await local.getByRole('button', { name: 'Close capture', exact: true }).click()
  const typing = await local.evaluate(() => {
    const value = (window as unknown as { r3Metrics: { input: number[]; drafts: number[] } }).r3Metrics
    return { input: value.input, drafts: value.drafts }
  })
  expect(typing.input.length).toBeGreaterThan(0)
  expect(typing.drafts.length).toBeGreaterThan(0)
  await expect(local.locator('.sync-status')).toHaveText('Synced')
  await local.getByRole('button', { name: 'Open latest note', exact: true }).click()
  await expect(local.getByLabel('Note title', { exact: true })).toHaveValue('Draft typing benchmark 12345')
  await openPopover(local, 'More note actions')
  local.once('dialog', (dialog) => dialog.accept())
  await local.getByRole('button', { name: 'Move to trash', exact: true }).click()
  await expect(local.getByRole('dialog')).toHaveCount(0)
  await expect(local.locator('.sync-status')).toHaveText('Synced')
  await ensureQuickCaptureExpanded(local)
  await expect(local.getByLabel('New note title')).toHaveValue('')
  await expect(local.getByLabel('New note text')).toHaveText('')
  await remote.getByRole('searchbox').fill('syncprobe')
  await remote.evaluate(() => {
    const record = (window as unknown as { r3Metrics: { target: string; visible: Record<string, number> } }).r3Metrics
    new MutationObserver(() => {
      const title = record.target
      if (title && !record.visible[title] && [...document.querySelectorAll('.note-card .card-title')].some((heading) => heading.textContent === title)) {
        requestAnimationFrame(() => { record.visible[title] ??= performance.timeOrigin + performance.now() })
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true })
  })
  const visibility: number[] = []
  for (let index = 0; index < iterations; index += 1) {
    const title = `syncprobe ${transport} ${profile} ${Date.now()} ${index}`
    expectedProbeTitle = title
    await remote.evaluate((title) => { (window as unknown as { r3Metrics: { target: string } }).r3Metrics.target = title }, title)
    await ensureQuickCaptureExpanded(local)
    await local.getByLabel('New note title').fill(title)
    await local.getByLabel('New note text').fill(`Synthetic visibility text ${index}`)
    formAtSubmit = await safeCaptureFormState(local, title)
    expect(formAtSubmit.titleMatchesExpected).toBe(true)
    expect(formAtSubmit.bodyEmpty).toBe(false)
    await local.getByRole('button', { name: 'Close capture', exact: true }).click()
    try {
      await expect(local.getByRole('button', { name: 'Take a note…', exact: true })).toBeVisible()
    } catch (error) {
      await captureVisibilityFailure(index, 'local-form-reset', error)
      throw error
    }
    try {
      await expect(remote.locator('.note-card .card-title').filter({ hasText: title })).toBeVisible({ timeout: 15_000 })
      await remote.waitForFunction((title) => Boolean((window as unknown as { r3Metrics: { visible: Record<string, number> } }).r3Metrics.visible[title]), title)
      const commit = await local.evaluate((title) => (window as unknown as { r3Metrics: { commits: Record<string, number> } }).r3Metrics.commits[title], title)
      const visible = await remote.evaluate((title) => (window as unknown as { r3Metrics: { visible: Record<string, number> } }).r3Metrics.visible[title], title)
      expect(commit).toBeGreaterThan(0)
      visibility.push(visible! - commit!)
    } catch (error) {
      await captureVisibilityFailure(index, 'second-client-visibility-or-timestamp', error)
      throw error
    }
  }
  const report = { profile, baseURL, transport, coldFirstBoard: cold, warmBoard: summary(warm), firstUsableCard: summary(warmFrame), inputToFrame: summary(typing.input), localDraftPersistence: summary(typing.drafts), localSearch: summary(search), searchHttp: summary(serverSearch), searchQueries: Object.fromEntries(Object.entries(searchQueries).map(([term, value]) => [term, { ...value, localSummary: summary(value.local), httpSummary: summary(value.http) }])), secondClientVisibility: summary(visibility), renderedCards: await local.locator('.note-card').count() }
  reports.push(report)
  console.log(JSON.stringify({ profile, transport, p95: { warmBoard: report.warmBoard.p95, firstUsableCard: report.firstUsableCard.p95, input: report.inputToFrame.p95, draft: report.localDraftPersistence.p95, search: report.localSearch.p95, searchHttp: report.searchHttp.p95, visibility: report.secondClientVisibility.p95 }, coldFirstBoard: cold }))
  await Promise.all(contexts.map((context) => context.close()))
  if (delayed) { delayed.closeAllConnections(); await new Promise<void>((done) => delayed.close(() => done())) }
}
} finally { await browser.close() }
await mkdir(resolve(output, '..'), { recursive: true })
await writeFile(output, JSON.stringify({ measuredAt: new Date().toISOString(), browser: 'Chromium', client: { platform: platform(), cpu: cpus()[0]?.model, logicalProcessors: cpus().length, memoryBytes: totalmem() }, iterations,
  method: { warmBoard: 'Playwright reload to first successful card visibility poll, with IndexedDB and HTTP cache retained and service workers blocked', firstUsableCard: 'navigation start to the first animation frame with a visible, enabled card button outside inert containers', input: 'capture input event to next animation frame, excluding search', localSearch: 'input event to the first browser animation frame where current search input, applied query and state markers, and expected zero/nonzero result count agree; frame timestamp is captured in-browser by a mutation observer; incremental active-board prefixes are typed one character at a time; isolated active common Czech (čaj), active common AND (synthetic notes), and archived rare exact probes reset to the applied empty query first; raw local and HTTP samples, state, and API result counts are recorded per query', localDraft: 'input event to matching IndexedDB draft transaction completion, including the local queue', visibility: 'creating IndexedDB transaction completion to second profile note card animation frame', wan: '50 ms before forwarding every HTTP request and 50 ms for every response chunk, including SSE; no bandwidth cap' }, reports }, null, 2))
