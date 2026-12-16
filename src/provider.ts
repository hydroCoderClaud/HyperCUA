/** Platform-neutral desktop operations implemented by a native provider. */
export interface DesktopProvider {
  /** Identify the native platform and report helper readiness. */
  getStatus(signal?: AbortSignal): Promise<DesktopStatus>
  /** List applications visible to this platform provider. */
  listApps(signal?: AbortSignal): Promise<readonly DesktopApp[]>
  /** Search applications registered in the platform application catalog. */
  searchApps(query: string, signal?: AbortSignal): Promise<DesktopAppSearchResult>
  /** Launch an application selected from a prior search result. */
  launchApp(launchId: string, signal?: AbortSignal): Promise<DesktopActionResult>
  /** Ask the platform user to approve desktop access for this connection. */
  grantDesktopAccess(signal?: AbortSignal): Promise<void>
  /** List visible windows owned by an application. */
  listWindows(request: WindowListRequest, signal?: AbortSignal): Promise<readonly DesktopWindow[]>
  /** Bring a selected application to the foreground. */
  activateApp(request: WindowListRequest, signal?: AbortSignal): Promise<DesktopActionResult>
  /** Read a bounded accessibility tree for an application or window. */
  getAccessibilityTree(request: AccessibilityRequest, signal?: AbortSignal): Promise<AccessibilityTree>
  /** Capture the selected window. */
  getScreenshot(request: ScreenshotRequest, signal?: AbortSignal): Promise<DesktopScreenshot>
  /** Invoke an element's default accessibility action. */
  invoke(request: ElementActionRequest, signal?: AbortSignal): Promise<DesktopActionResult>
  /** Set a value through the element's native accessibility pattern. */
  setValue(request: ElementValueRequest, signal?: AbortSignal): Promise<DesktopActionResult>
  /** Click a pixel coordinate in the selected window. */
  click(request: ClickRequest, signal?: AbortSignal): Promise<DesktopActionResult>
  /** Type text into the selected application's focused control. */
  typeText(request: TextInputRequest, signal?: AbortSignal): Promise<DesktopActionResult>
  /** Press a key with optional modifiers. */
  pressKey(request: KeyInputRequest, signal?: AbortSignal): Promise<DesktopActionResult>
  /** Release all input held by this connection. */
  releaseInputs(signal?: AbortSignal): Promise<void>
  /** Close native resources owned by this connection. */
  close(): Promise<void>
}

export interface DesktopStatus {
  readonly platform: NodeJS.Platform
  readonly ready: boolean
  readonly permissions: Readonly<Record<string, 'granted' | 'denied' | 'unknown'>>
  readonly detail?: string
}

export interface DesktopApp {
  readonly appId: string
  readonly name: string
  readonly identity: string | null
  readonly isRunning: boolean
}

export interface DesktopAppSearchResult {
  readonly apps: readonly DesktopAppLaunchCandidate[]
  readonly truncated: boolean
}

export interface DesktopAppLaunchCandidate {
  readonly launchId: string
  readonly name: string
}

export interface DesktopWindow {
  readonly windowId: string
  readonly title: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface WindowListRequest {
  readonly appId: string
  readonly windowId?: string
}

export interface AccessibilityRequest {
  readonly appId: string
  readonly windowId?: string
  readonly maxElements: number
  readonly maxDepth: number
}

export interface AccessibilityElement {
  readonly elementId: string
  readonly role: string
  readonly name?: string
  readonly value?: string | null
  readonly enabled?: boolean
  readonly actions: readonly string[]
  readonly bounds?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null
  readonly children?: readonly AccessibilityElement[]
}

export interface AccessibilityTree {
  readonly appId: string
  readonly windowId?: string
  readonly snapshotId: string
  readonly truncated: boolean
  readonly elements: readonly AccessibilityElement[]
}

export interface ScreenshotRequest {
  readonly appId: string
  readonly windowId: string
  readonly maxLongEdge: number
  readonly maxBytes: number
}

export interface DesktopScreenshot {
  readonly appId: string
  readonly windowId: string
  readonly snapshotId?: string
  readonly mimeType: 'image/png' | 'image/jpeg'
  readonly data: Uint8Array
  readonly width: number
  readonly height: number
}

export interface ElementActionRequest {
  readonly appId: string
  readonly windowId?: string
  readonly snapshotId: string
  readonly elementId: string
}

export interface ElementValueRequest extends ElementActionRequest {
  readonly value: string
}

export interface ClickRequest {
  readonly appId: string
  readonly windowId: string
  readonly snapshotId?: string
  readonly x: number
  readonly y: number
}

export interface TextInputRequest {
  readonly appId: string
  readonly windowId?: string
  readonly text: string
}

export interface KeyInputRequest {
  readonly appId: string
  readonly windowId?: string
  readonly key: string
  readonly modifiers: readonly string[]
}

export interface DesktopActionResult {
  readonly dispatched: boolean
  readonly message?: string
}

/** Stable provider error returned to MCP clients as a tool error. */
export class DesktopProviderError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'DesktopProviderError'
  }
}

/** Provider placeholder used until an operating-system backend is implemented. */
export class UnavailableDesktopProvider implements DesktopProvider {
  async getStatus(): Promise<DesktopStatus> {
    return {
      platform: process.platform,
      ready: false,
      permissions: {},
      detail: `No native provider is available for ${process.platform}.`,
    }
  }

  private unavailable(): never {
    throw new DesktopProviderError('PROVIDER_UNAVAILABLE', `No native provider is available for ${process.platform}.`)
  }

  async listApps(): Promise<readonly DesktopApp[]> { return this.unavailable() }
  async searchApps(): Promise<DesktopAppSearchResult> { return this.unavailable() }
  async launchApp(): Promise<DesktopActionResult> { return this.unavailable() }
  async grantDesktopAccess(): Promise<void> { return this.unavailable() }
  async listWindows(_request: WindowListRequest): Promise<readonly DesktopWindow[]> { return this.unavailable() }
  async activateApp(_request: WindowListRequest): Promise<DesktopActionResult> { return this.unavailable() }
  async getAccessibilityTree(_request: AccessibilityRequest): Promise<AccessibilityTree> { return this.unavailable() }
  async getScreenshot(_request: ScreenshotRequest): Promise<DesktopScreenshot> { return this.unavailable() }
  async invoke(_request: ElementActionRequest): Promise<DesktopActionResult> { return this.unavailable() }
  async setValue(_request: ElementValueRequest): Promise<DesktopActionResult> { return this.unavailable() }
  async click(_request: ClickRequest): Promise<DesktopActionResult> { return this.unavailable() }
  async typeText(_request: TextInputRequest): Promise<DesktopActionResult> { return this.unavailable() }
  async pressKey(_request: KeyInputRequest): Promise<DesktopActionResult> { return this.unavailable() }
  async releaseInputs(): Promise<void> { return this.unavailable() }
  async close(): Promise<void> {}
}
