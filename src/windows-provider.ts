/** Windows desktop provider over an independent JSONL native helper. */
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import {
  DesktopProviderError,
  type AccessibilityRequest,
  type AccessibilityTree,
  type ClickRequest,
  type DesktopActionResult,
  type DesktopApp,
  type DesktopProvider,
  type DesktopScreenshot,
  type DesktopStatus,
  type ElementActionRequest,
  type ElementValueRequest,
  type KeyInputRequest,
  type ScreenshotRequest,
  type TextInputRequest,
  type WindowListRequest,
  type DesktopWindow,
} from './provider.js'

const NativeReady = z.object({ type: z.literal('ready'), protocol: z.literal(1) }).strict()
const NativeReply = z.union([
  z.object({ id: z.string(), result: z.unknown() }).strict(),
  z.object({ id: z.string(), error: z.object({ code: z.string().min(1), message: z.string() }).strict() }).strict(),
])
const NativeApp = z.object({ appId: z.string().min(1), name: z.string(), identity: z.string().nullable(), isRunning: z.boolean() }).strict()
const NativeAppSearchResult = z.object({
  apps: z.array(z.object({ launchId: z.string().regex(/^[a-f0-9]{64}$/), name: z.string().min(1) }).strict()),
  truncated: z.boolean(),
}).strict()
const NativeWindow = z.object({ windowId: z.string().min(1), title: z.string(), x: z.number(), y: z.number(), width: z.number().nonnegative(), height: z.number().nonnegative() }).strict()
const NativeStatus = z.object({ ready: z.boolean(), accessibility: z.enum(['granted', 'denied', 'unknown']), interactiveDesktop: z.boolean() }).strict()
const NativeTree = z.object({ appId: z.string(), windowId: z.string().optional(), snapshotId: z.string(), truncated: z.boolean(), elements: z.array(z.object({
  elementId: z.string(), role: z.string(), name: z.string().optional(), value: z.string().nullable().optional(), enabled: z.boolean().optional(),
  actions: z.array(z.string()), bounds: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).nullable().optional(),
  children: z.array(z.any()).optional(),
})) }).strict()
const NativeScreenshot = z.object({ appId: z.string(), windowId: z.string(), snapshotId: z.string().optional(), mimeType: z.literal('image/png'), data: z.string(), width: z.number().int().positive(), height: z.number().int().positive() }).strict()
const NativeActionResult = z.object({ dispatched: z.boolean(), message: z.string().optional() }).strict()

const MAX_NATIVE_LINE_BYTES = 16 * 1024 * 1024
const NATIVE_REQUEST_TIMEOUT_MS = 30_000
const NATIVE_ACCESS_PROMPT_TIMEOUT_MS = 5 * 60_000
export const packagedWindowsHelperPath = fileURLToPath(new URL('../dist/windows-x64/HyperCUA.Windows.exe', import.meta.url))
const MISSING_HELPER_GUIDANCE = 'Reinstall hypercua-mcp, or run npm run build:windows in a source checkout.'

/** Native process wrapper that validates every JSONL reply before exposing it to MCP. */
export class WindowsDesktopProvider implements DesktopProvider {
  private helper: ChildProcessWithoutNullStreams | undefined
  private lines: Interface | undefined
  private startup: Promise<void> | undefined
  private closing = false
  private stderrTail = ''
  private readonly pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>()
  private readonly waitingLines: string[] = []
  private readonly lineWaiters: Array<{ resolve(value: string): void; reject(error: Error): void }> = []

  constructor(private readonly helperPath = process.env.HYPERCUA_WINDOWS_HELPER
    ?? packagedWindowsHelperPath) {}

  async getStatus(signal?: AbortSignal): Promise<DesktopStatus> {
    if (!existsSync(this.helperPath)) {
      return { platform: 'win32', ready: false, permissions: { accessibility: 'unknown' }, detail: `Windows helper not found at ${this.helperPath}. ${MISSING_HELPER_GUIDANCE}` }
    }
    try {
      const native = NativeStatus.parse(await this.request('getStatus', {}, signal))
      return {
        platform: 'win32',
        ready: native.ready,
        permissions: { accessibility: native.accessibility },
        ...native.interactiveDesktop ? {} : { detail: 'The MCP process is not attached to an interactive Windows desktop.' },
      }
    } catch (error) {
      if (signal?.aborted) throw error
      return { platform: 'win32', ready: false, permissions: { accessibility: 'unknown' }, detail: error instanceof Error ? error.message : String(error) }
    }
  }

  async listApps(signal?: AbortSignal): Promise<readonly DesktopApp[]> {
    return z.array(NativeApp).parse(await this.request('listApps', {}, signal))
  }

  async searchApps(query: string, signal?: AbortSignal): Promise<{ apps: readonly { launchId: string; name: string }[]; truncated: boolean }> {
    return NativeAppSearchResult.parse(await this.request('searchApps', { query }, signal))
  }

  async launchApp(launchId: string, signal?: AbortSignal): Promise<DesktopActionResult> {
    return NativeActionResult.parse(await this.request('launchApp', { launchId }, signal))
  }

  async grantDesktopAccess(signal?: AbortSignal): Promise<void> {
    z.object({ granted: z.literal(true) }).strict()
      .parse(await this.request('grantDesktopAccess', {}, signal))
  }

  async listWindows(request: WindowListRequest, signal?: AbortSignal): Promise<readonly DesktopWindow[]> {
    return z.array(NativeWindow).parse(await this.request('listWindows', request, signal))
  }

  async activateApp(request: WindowListRequest, signal?: AbortSignal): Promise<DesktopActionResult> {
    return NativeActionResult.parse(await this.request('activateApp', request, signal))
  }

  async getAccessibilityTree(request: AccessibilityRequest, signal?: AbortSignal): Promise<AccessibilityTree> {
    return NativeTree.parse(await this.request('getAccessibilityTree', request, signal))
  }

  async getScreenshot(request: ScreenshotRequest, signal?: AbortSignal): Promise<DesktopScreenshot> {
    const screenshot = NativeScreenshot.parse(await this.request('getScreenshot', request, signal))
    const data = Buffer.from(screenshot.data, 'base64')
    if (data.toString('base64') !== screenshot.data || data.byteLength > request.maxBytes) {
      throw new DesktopProviderError('INVALID_NATIVE_IMAGE', 'The Windows helper returned invalid or oversized screenshot data.')
    }
    return { ...screenshot, data }
  }

  async invoke(request: ElementActionRequest, signal?: AbortSignal): Promise<DesktopActionResult> {
    return NativeActionResult.parse(await this.request('invoke', request, signal))
  }

  async setValue(request: ElementValueRequest, signal?: AbortSignal): Promise<DesktopActionResult> {
    return NativeActionResult.parse(await this.request('setValue', request, signal))
  }

  async click(request: ClickRequest, signal?: AbortSignal): Promise<DesktopActionResult> {
    return NativeActionResult.parse(await this.request('click', request, signal))
  }

  async typeText(request: TextInputRequest, signal?: AbortSignal): Promise<DesktopActionResult> {
    return NativeActionResult.parse(await this.request('typeText', request, signal))
  }

  async pressKey(request: KeyInputRequest, signal?: AbortSignal): Promise<DesktopActionResult> {
    return NativeActionResult.parse(await this.request('pressKey', request, signal))
  }

  async close(): Promise<void> {
    if (this.closing) return
    const helper = this.helper
    if (helper === undefined) { this.closing = true; return }
    this.closing = true
    helper.stdin.end()
    await Promise.race([
      new Promise<void>(resolve => helper.once('exit', () => resolve())),
      new Promise<void>(resolve => setTimeout(resolve, 2_000)),
    ])
    if (helper.exitCode === null && helper.signalCode === null) helper.kill()
    this.lines?.close()
    for (const pending of this.pending.values()) pending.reject(new DesktopProviderError('NATIVE_CLOSED', 'The Windows helper has closed.'))
    this.pending.clear()
  }

  private async request(method: string, params: object, signal?: AbortSignal): Promise<unknown> {
    if (this.closing) throw new DesktopProviderError('NATIVE_CLOSED', 'The Windows helper is shutting down.')
    signal?.throwIfAborted()
    await this.start(signal)
    const helper = this.helper
    if (helper === undefined) throw new DesktopProviderError('NATIVE_CLOSED', 'The Windows helper did not start.')
    const id = randomUUID()
    const frame = `${JSON.stringify({ id, method, params })}\n`
    if (Buffer.byteLength(frame) > 1_048_576) throw new DesktopProviderError('REQUEST_TOO_LARGE', 'The native request exceeds one MiB.')
    const outcome = new Promise<unknown>((resolve, reject) => this.pending.set(id, { resolve, reject }))
    helper.stdin.write(frame, error => {
      if (error !== null && error !== undefined) {
        const pending = this.pending.get(id)
        this.pending.delete(id)
        pending?.reject(new DesktopProviderError('NATIVE_IO', error.message))
      }
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    let abortListener: (() => void) | undefined
    try {
      return await Promise.race([
        outcome,
        new Promise<never>((_resolve, reject) => {
          const timeoutMs = method === 'grantDesktopAccess' ? NATIVE_ACCESS_PROMPT_TIMEOUT_MS : NATIVE_REQUEST_TIMEOUT_MS
          timer = setTimeout(() => reject(new DesktopProviderError('NATIVE_TIMEOUT', `${method} exceeded ${timeoutMs}ms.`)), timeoutMs)
        }),
        ...(signal === undefined ? [] : [new Promise<never>((_resolve, reject) => {
          abortListener = () => {
            const error = new DesktopProviderError('NATIVE_CANCELLED', `${method} was cancelled. The operation may have partially affected the desktop. The native connection was closed.`)
            this.abortConnection(error)
            reject(error)
          }
          signal.addEventListener('abort', abortListener, { once: true })
          if (signal.aborted) abortListener()
        })]),
      ])
    } catch (error) {
      if (error instanceof DesktopProviderError && error.code === 'NATIVE_TIMEOUT') {
        this.abortConnection(error)
      }
      throw error
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (abortListener !== undefined) signal?.removeEventListener('abort', abortListener)
      this.pending.delete(id)
    }
  }

  private async start(signal?: AbortSignal): Promise<void> {
    if (this.startup !== undefined) return this.startup
    signal?.throwIfAborted()
    if (process.platform !== 'win32') throw new DesktopProviderError('UNSUPPORTED_PLATFORM', 'The Windows provider can only run on Windows.')
    if (!existsSync(this.helperPath)) throw new DesktopProviderError('NATIVE_HELPER_MISSING', `Windows helper not found at ${this.helperPath}. ${MISSING_HELPER_GUIDANCE}`)

    const startup = new Promise<void>((resolve, reject) => {
      const helper = spawn(this.helperPath, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      this.helper = helper
      helper.stderr.on('data', (chunk: Buffer) => {
        this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-8_192)
      })
      helper.once('error', error => reject(new DesktopProviderError('NATIVE_STARTUP', error.message)))
      helper.once('exit', (code, signal) => {
        const error = new DesktopProviderError('NATIVE_EXITED', `Windows helper exited (${code ?? signal ?? 'unknown'}). ${this.stderrTail.trim()}`)
        for (const pending of this.pending.values()) pending.reject(error)
        this.pending.clear()
        this.rejectLineWaiters(error)
      })

      const lines = createInterface({ input: helper.stdout, crlfDelay: Infinity })
      this.lines = lines
      lines.on('line', line => {
        if (Buffer.byteLength(line) > MAX_NATIVE_LINE_BYTES) {
          const error = new DesktopProviderError('NATIVE_RESPONSE_TOO_LARGE', 'The Windows helper response exceeded 16 MiB.')
          void this.close()
          this.rejectLineWaiters(error)
          return
        }
        this.consumeLine(line)
      })
      lines.once('close', () => this.rejectLineWaiters(new DesktopProviderError('NATIVE_EOF', 'The Windows helper closed stdout.')))
      const timer = setTimeout(() => reject(new DesktopProviderError('NATIVE_STARTUP_TIMEOUT', 'Windows helper did not become ready within five seconds.')), 5_000)
      void this.nextLine().then((line) => {
        clearTimeout(timer)
        const parsed = NativeReady.safeParse(JSON.parse(line))
        if (!parsed.success) throw new DesktopProviderError('NATIVE_PROTOCOL', 'The Windows helper sent an invalid readiness message.')
        resolve()
      }).catch((error: unknown) => {
        clearTimeout(timer)
        reject(error)
      })
    })
    let trackedStartup: Promise<void>
    trackedStartup = startup.catch(error => {
      if (this.startup === trackedStartup) {
        this.startup = undefined
        const helper = this.helper
        this.helper = undefined
        this.lines?.close()
        this.lines = undefined
        this.waitingLines.length = 0
        this.rejectLineWaiters(error instanceof Error ? error : new Error(String(error)))
        if (helper !== undefined && helper.exitCode === null && helper.signalCode === null) helper.kill()
      }
      throw error
    })
    this.startup = trackedStartup
    if (signal === undefined) return this.startup
    let abortListener: (() => void) | undefined
    try {
      await Promise.race([
        this.startup,
        new Promise<never>((_resolve, reject) => {
          abortListener = () => {
            const error = new DesktopProviderError('NATIVE_CANCELLED', 'Windows helper startup was cancelled.')
            this.abortConnection(error)
            reject(error)
          }
          signal.addEventListener('abort', abortListener, { once: true })
          if (signal.aborted) abortListener()
        }),
      ])
    } finally {
      if (abortListener !== undefined) signal.removeEventListener('abort', abortListener)
    }
  }

  private abortConnection(error: Error): void {
    this.closing = true
    const helper = this.helper
    this.helper = undefined
    this.lines?.close()
    this.lines = undefined
    if (helper !== undefined && helper.exitCode === null && helper.signalCode === null) helper.kill()
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
    this.rejectLineWaiters(error)
  }

  private consumeLine(line: string): void {
    let message: unknown
    try { message = JSON.parse(line) }
    catch { this.rejectLineWaiters(new DesktopProviderError('NATIVE_PROTOCOL', 'The Windows helper sent invalid JSON.')); return }
    const ready = NativeReady.safeParse(message)
    if (ready.success) {
      const waiter = this.lineWaiters.shift()
      if (waiter !== undefined) waiter.resolve(line)
      else this.waitingLines.push(line)
      return
    }
    const reply = NativeReply.safeParse(message)
    if (!reply.success) {
      this.rejectLineWaiters(new DesktopProviderError('NATIVE_PROTOCOL', 'The Windows helper sent an invalid response frame.'))
      return
    }
    const pending = this.pending.get(reply.data.id)
    if (pending === undefined) return
    if ('error' in reply.data) {
      const detail = reply.data.error.code === 'NATIVE_ERROR' && this.stderrTail.trim() ? ` ${this.stderrTail.trim()}` : ''
      pending.reject(new DesktopProviderError(reply.data.error.code, `${reply.data.error.message}${detail}`))
    }
    else pending.resolve(reply.data.result)
  }

  private nextLine(): Promise<string> {
    const existing = this.waitingLines.shift()
    if (existing !== undefined) return Promise.resolve(existing)
    return new Promise((resolve, reject) => this.lineWaiters.push({ resolve, reject }))
  }

  private rejectLineWaiters(error: Error): void {
    for (const waiter of this.lineWaiters.splice(0)) waiter.reject(error)
  }
}
