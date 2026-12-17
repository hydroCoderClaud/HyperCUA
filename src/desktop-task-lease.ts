/** Cross-process exclusive lease for one desktop task. */
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { DesktopProviderError } from './provider.js'

const HEARTBEAT_INTERVAL_MS = 10_000
const STALE_AFTER_MS = 60_000

interface LeaseRecord {
  readonly taskId: string
  readonly processId: number
  readonly processIdentity: string
}

const execFileAsync = promisify(execFile)

/** Coordinates task ownership between HyperCUA processes for the current user. */
export class DesktopTaskLease {
  private readonly lockPath: string
  private taskId: string | undefined
  private processIdentity: string | undefined
  private heartbeat: ReturnType<typeof setInterval> | undefined
  private closing: Promise<void> | undefined

  constructor(lockPath = defaultLockPath()) {
    this.lockPath = lockPath
  }

  async acquire(): Promise<string> {
    if (this.taskId !== undefined) {
      throw new DesktopProviderError('DESKTOP_TASK_ACTIVE', 'This HyperCUA connection already owns a desktop task.')
    }

    await mkdir(dirname(this.lockPath), { recursive: true })
    const taskId = randomUUID()
    const processIdentity = await getProcessIdentity(process.pid)
    if (processIdentity === undefined) {
      throw new DesktopProviderError('DESKTOP_PROCESS_IDENTITY_UNAVAILABLE', 'Could not identify the HyperCUA process for the desktop task lease.')
    }
    try {
      await mkdir(this.lockPath)
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw lockFailure(error)
      await this.removeStaleLease()
      try {
        await mkdir(this.lockPath)
      } catch (retryError) {
        if (errorCode(retryError) === 'EEXIST') {
          throw new DesktopProviderError('DESKTOP_BUSY', 'Another HyperCUA task currently owns this desktop. Try again after it ends.')
        }
        throw lockFailure(retryError)
      }
    }
    try {
      await writeFile(this.recordPath(), JSON.stringify({ taskId, processId: process.pid, processIdentity } satisfies LeaseRecord), { flag: 'wx' })
    } catch (error) {
      await rm(this.lockPath, { recursive: true, force: true })
      throw lockFailure(error)
    }

    this.taskId = taskId
    this.processIdentity = processIdentity
    this.heartbeat = setInterval(() => { void this.touch() }, HEARTBEAT_INTERVAL_MS)
    this.heartbeat.unref()
    return taskId
  }

  async require(taskId: string): Promise<void> {
    if (this.taskId !== taskId) {
      throw new DesktopProviderError('DESKTOP_TASK_REQUIRED', 'Begin a desktop task and use its taskId for this operation.')
    }
    const record = await this.readRecord()
    if (record?.taskId !== taskId || record.processId !== process.pid || record.processIdentity !== this.processIdentity) {
      this.stopHeartbeat()
      this.taskId = undefined
      this.processIdentity = undefined
      throw new DesktopProviderError('DESKTOP_TASK_EXPIRED', 'This desktop task lease is no longer active. Begin a new task.')
    }
    await this.touch()
  }

  async getActiveTaskId(): Promise<string | undefined> {
    const taskId = this.taskId
    if (taskId === undefined) return undefined
    const record = await this.readRecord()
    if (record?.taskId !== taskId || record.processId !== process.pid || record.processIdentity !== this.processIdentity) {
      this.stopHeartbeat()
      this.taskId = undefined
      this.processIdentity = undefined
      return undefined
    }
    await this.touch()
    return taskId
  }

  async release(taskId: string): Promise<void> {
    await this.require(taskId)
    this.stopHeartbeat()
    this.taskId = undefined
    this.processIdentity = undefined
    await rm(this.lockPath, { recursive: true, force: true })
  }

  async close(): Promise<void> {
    if (this.closing !== undefined) return this.closing
    this.stopHeartbeat()
    const taskId = this.taskId
    this.taskId = undefined
    const processIdentity = this.processIdentity
    this.processIdentity = undefined
    if (taskId === undefined) return
    this.closing = (async () => {
      const record = await this.readRecord()
      if (record?.taskId === taskId && record.processId === process.pid && record.processIdentity === processIdentity) {
        await rm(this.lockPath, { recursive: true, force: true })
      }
    })()
    try { await this.closing }
    finally { this.closing = undefined }
  }

  private recordPath(): string {
    return join(this.lockPath, 'owner.json')
  }

  private async readRecord(): Promise<LeaseRecord | undefined> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.recordPath(), 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return undefined
      const record = parsed as Partial<LeaseRecord>
      return typeof record.taskId === 'string' && typeof record.processId === 'number'
        && typeof record.processIdentity === 'string'
        ? { taskId: record.taskId, processId: record.processId, processIdentity: record.processIdentity }
        : undefined
    } catch {
      return undefined
    }
  }

  private async removeStaleLease(): Promise<void> {
    const record = await this.readRecord()
    if (record !== undefined && isProcessRunning(record.processId)) {
      const currentIdentity = await getProcessIdentity(record.processId)
      if (currentIdentity === undefined || currentIdentity === record.processIdentity) return
    }

    let modifiedAt: number
    try {
      modifiedAt = (await stat(this.recordPath())).mtimeMs
    } catch {
      try { modifiedAt = (await stat(this.lockPath)).mtimeMs }
      catch { return }
    }
    if (Date.now() - modifiedAt < STALE_AFTER_MS) return

    const stalePath = `${this.lockPath}.stale-${randomUUID()}`
    try {
      await rename(this.lockPath, stalePath)
      await rm(stalePath, { recursive: true, force: true })
    } catch {
      // Another process may have reclaimed the stale lease first.
    }
  }

  private async touch(): Promise<void> {
    try {
      const now = new Date()
      await utimes(this.recordPath(), now, now)
    } catch {
      // require() reports a lost lease before the next desktop operation.
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat)
    this.heartbeat = undefined
  }
}

function isProcessRunning(processId: number): boolean {
  try {
    process.kill(processId, 0)
    return true
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code !== 'ESRCH'
  }
}

async function getProcessIdentity(processId: number): Promise<string | undefined> {
  try {
    if (process.platform === 'win32') {
      const command = `(Get-Process -Id ${processId} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 5_000 })
      return `windows:${stdout.trim()}`
    }
    if (process.platform === 'linux') {
      const [statContents, bootId] = await Promise.all([
        readFile(`/proc/${processId}/stat`, 'utf8'),
        readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      ])
      const fields = statContents.slice(statContents.lastIndexOf(')') + 2).trim().split(/\s+/)
      const startTicks = fields[19]
      return startTicks === undefined ? undefined : `linux:${bootId.trim()}:${startTicks}`
    }
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(processId)], { timeout: 5_000 })
      const startedAt = Date.parse(stdout.trim())
      return Number.isNaN(startedAt) ? undefined : `darwin:${startedAt}`
    }
  } catch {
    return undefined
  }
  return undefined
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
}

function lockFailure(error: unknown): DesktopProviderError {
  const message = error instanceof Error ? error.message : String(error)
  return new DesktopProviderError('DESKTOP_LOCK_FAILED', `Could not acquire the desktop task lease: ${message}`)
}

function defaultLockPath(): string {
  const userDataPath = process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share')
  return join(userDataPath, 'HyperCUA', 'desktop-task')
}
