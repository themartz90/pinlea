import { createRequire } from 'node:module'
import { randomBytes } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { createConnection } from 'node:net'
import { existsSync, readFileSync, rmSync, watchFile } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const state = join(process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'OpenKeep', 'dev-board')
const cluster = join(state, 'postgres')
const stopRequest = join(state, 'stop.request')
const pidFile = join(state, 'local-dev.pid')
const stopTimeoutMs = 15_000
const origin = 'http://127.0.0.1:4317'
const apiOrigin = 'http://127.0.0.1:4318'
const dbRequire = createRequire(join(root, 'packages/db/package.json'))
const webRequire = createRequire(join(root, 'apps/web/package.json'))

async function localSecret(name) {
  const path = join(state, name)
  try { await writeFile(path, randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 }) }
  catch (error) { if (error.code !== 'EEXIST') throw error }
  return (await readFile(path, 'utf8')).trim()
}

async function postgresTools() {
  const packageRequire = createRequire(dbRequire.resolve('embedded-postgres'))
  const platform = process.platform === 'win32' ? 'windows' : process.platform
  return import(pathToFileURL(packageRequire.resolve(`@embedded-postgres/${platform}-${process.arch}`)))
}

async function ownClusterRunning(binaries) {
  if (!existsSync(join(cluster, 'PG_VERSION'))) return false
  const result = spawnSync(binaries.pg_ctl, ['-D', cluster, 'status'], { windowsHide: true })
  if (result.status === 3) return false
  if (result.status !== 0) throw new Error('Could not check the local PostgreSQL cluster in ' + cluster)
  const fields = (await readFile(join(cluster, 'postmaster.pid'), 'utf8')).split(/\r?\n/)
  if (resolve(fields[1]) !== resolve(cluster) || fields[3] !== '4319' || fields[5] !== '127.0.0.1') {
    throw new Error('The PostgreSQL process in ' + cluster + ' has unexpected settings.')
  }
  return true
}

function isPortListening(port, host) {
  return new Promise((done) => {
    const socket = createConnection(port, host)
    socket.once('connect', () => { socket.destroy(); done(true) })
    socket.once('error', () => done(false))
  })
}

async function readPid() {
  try {
    const pid = Number((await readFile(pidFile, 'utf8')).trim())
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function removeOwnPidFile() {
  try {
    if (existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() === String(process.pid)) {
      rmSync(pidFile, { force: true })
    }
  } catch {}
}

function stopCluster(binaries) {
  execFileSync(binaries.pg_ctl, ['-D', cluster, '-m', 'fast', '-w', 'stop'], { windowsHide: true, stdio: 'inherit' })
}

async function start() {
  const startedAt = Date.now()
  await mkdir(state, { recursive: true, mode: 0o700 })
  const binaries = await postgresTools()
  const password = await localSecret('db-password')
  Object.assign(process.env, {
    NODE_ENV: 'development', HOST: '127.0.0.1', PORT: '4318',
    PINLEA_BASE_URL: origin, PINLEA_WEB_ROOT: '', PINLEA_COOKIE_SECURE: 'false',
    PINLEA_MEDIA_ROOT: join(state, 'media'), PINLEA_TOKEN_SECRET: await localSecret('token-secret'),
    DATABASE_URL: `postgresql://postgres:${password}@127.0.0.1:4319/postgres`
  })
  const { createServer } = await import(pathToFileURL(webRequire.resolve('vite')))
  const webRoot = join(root, 'apps/web')
  const web = await createServer({ root: webRoot, cacheDir: join(state, 'vite-cache'), configFile: join(webRoot, 'vite.config.ts'),
    server: { host: '127.0.0.1', port: 4317, strictPort: true, proxy: { '/api': apiOrigin } } })
  // Reserve the preview port before touching its persistent cluster.
  await web.listen()
  await writeFile(pidFile, `${process.pid}\n`, { mode: 0o600 })
  try {
    if (!existsSync(join(cluster, 'PG_VERSION'))) {
      execFileSync(binaries.initdb, ['-D', cluster, '-U', 'postgres', '-A', 'scram-sha-256',
        '--pwfile', join(state, 'db-password'), '--encoding=UTF8', '--locale=C'], { windowsHide: true })
    }
    if (!(await ownClusterRunning(binaries))) {
      execFileSync(binaries.pg_ctl, ['-D', cluster, '-l', join(state, 'postgres.log'), '-o', '-h 127.0.0.1 -p 4319', '-w', 'start'], { windowsHide: true, stdio: 'inherit' })
    }
    process.once('exit', () => {
      try { stopCluster(binaries) }
      catch { console.error('PostgreSQL could not confirm shutdown. See ' + join(state, 'postgres.log')) }
      finally { removeOwnPidFile() }
    })
    await import(pathToFileURL(dbRequire.resolve('tsx')))
    await import(pathToFileURL(join(root, 'apps/server/src/index.ts')))
    let stopping = false
    const checkStop = (current) => {
      if (!stopping && current?.isFile() && current.mtimeMs >= startedAt) {
        stopping = true
        void web.close().finally(() => process.emit('SIGTERM'))
      }
    }
    watchFile(stopRequest, { interval: 500 }, checkStop)
    checkStop(await stat(stopRequest).catch(error => { if (error.code !== 'ENOENT') throw error }))
    console.log(`Pinlea is ready at ${origin}. Local data: ${state}`)
  } catch (error) {
    removeOwnPidFile()
    await web.close()
    throw error
  }
}

async function stop() {
  if (!existsSync(state)) {
    console.log('Pinlea local dev is not running.')
    return
  }
  const pid = await readPid()
  const pidAlive = pid !== null && isPidAlive(pid)
  if (pid !== null && !pidAlive) rmSync(pidFile, { force: true })
  const listening = await isPortListening(4317, '127.0.0.1')
  if (pidAlive || listening) {
    await writeFile(stopRequest, '')
    console.log(pidAlive ? `Stopping Pinlea local dev (PID ${pid})...` : 'Stopping Pinlea local dev...')
    const deadline = Date.now() + stopTimeoutMs
    while (Date.now() < deadline) {
      const stopped = pidAlive
        ? !isPidAlive(pid)
        : !(await isPortListening(4317, '127.0.0.1'))
      if (stopped) {
        if (pidAlive) rmSync(pidFile, { force: true })
        break
      }
      await new Promise((done) => setTimeout(done, 200))
    }
    const stillRunning = pidAlive
      ? isPidAlive(pid)
      : await isPortListening(4317, '127.0.0.1')
    if (stillRunning) {
      console.error(`Timed out after ${stopTimeoutMs / 1000}s waiting for Pinlea local dev${pidAlive ? ` (PID ${pid})` : ''} to exit.`)
      process.exitCode = 1
      return
    }
    const binaries = await postgresTools()
    if (await ownClusterRunning(binaries)) stopCluster(binaries)
    console.log('OpenKeep local dev stopped.')
    return
  }
  const binaries = await postgresTools()
  if (await ownClusterRunning(binaries)) {
    stopCluster(binaries)
    console.log('OpenKeep local dev stopped.')
    return
  }
  console.log('OpenKeep local dev is not running.')
}

if (process.argv.includes('--stop')) {
  await stop()
} else {
  await start()
}
