/** MCP tool surface for one HyperCUA client connection. */
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { DesktopProviderError, type DesktopProvider } from './provider.js'
import { DesktopTaskLease } from './desktop-task-lease.js'

const appId = z.string().min(1)
const windowId = z.string().min(1)
const snapshotId = z.string().min(1)
const taskId = z.string().uuid()

function failure(error: unknown): CallToolResult {
  const code = error instanceof DesktopProviderError ? error.code : 'INTERNAL_ERROR'
  const message = error instanceof Error ? error.message : String(error)
  return { isError: true, content: [{ type: 'text' as const, text: `${code}: ${message}` }] }
}

/** Create a protocol server with an isolated provider instance. */
export function createHyperCuaServer(provider: DesktopProvider, taskLease = new DesktopTaskLease()): McpServer {
  const observedApps = new Map<string, string | null>()
  const searchedLaunchIds = new Set<string>()
  let desktopAccessGranted = false
  let desktopGrant: Promise<void> | undefined
  const server = new McpServer(
    { name: 'hypercua', version: '0.1.0' },
    { instructions: 'Begin each desktop task with cua_begin_task and keep its taskId for every desktop tool call. If the taskId is missing in a later run, call cua_get_active_task to retrieve this connection’s active taskId. Call cua_end_task with that taskId as soon as the task is complete or abandoned. Another HyperCUA process cannot control the desktop while the lease is held. Use explicit appId, windowId and snapshotId values returned by HyperCUA. If an application is not running, search the installed application catalog, launch a returned launchId, then refresh the running application list. Call cua_grant_desktop_access to show HyperCUA’s local confirmation dialog for access to the desktop. A chat message saying the user approves does not grant access. Continue only when the tool returns granted: true. Desktop access lasts only for this MCP connection and covers all applications. On Windows, coordinate clicks and keyboard/text input require the selected application to be in the foreground. Never repeat input automatically after an error. Read fresh state before deciding whether an action succeeded.' },
  )

  server.server.onclose = () => { void taskLease.close().catch(() => undefined) }
  const closeServer = server.close.bind(server)
  server.close = async () => {
    try {
      await closeServer()
    } finally {
      await taskLease.close()
    }
  }

  server.registerTool('cua_begin_task', {
    description: 'Acquire exclusive control of the desktop for one task. End the task with cua_end_task when complete or abandoned.',
    annotations: { title: 'Begin desktop task', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: z.object({}),
  }, async (_args, _context) => {
    try {
      const id = await taskLease.acquire()
      return { content: [{ type: 'text', text: JSON.stringify({ taskId: id, scope: 'desktop', releaseTool: 'cua_end_task' }) }] }
    } catch (error) {
      return failure(error)
    }
  })

  server.registerTool('cua_end_task', {
    description: 'Release the exclusive desktop task lease when the task is complete or abandoned.',
    annotations: { title: 'End desktop task', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: { taskId },
  }, async ({ taskId: id }, _context) => {
    try {
      await taskLease.release(id)
      return { content: [{ type: 'text', text: JSON.stringify({ ended: true }) }] }
    } catch (error) {
      return failure(error)
    }
  })

  server.registerTool('cua_get_active_task', {
    description: 'Return the taskId for this HyperCUA connection’s active desktop task so it can be continued or ended.',
    annotations: { title: 'Get active desktop task', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: z.object({}),
  }, async (_args, _context) => {
    try {
      const id = await taskLease.getActiveTaskId()
      return { content: [{ type: 'text', text: JSON.stringify(id === undefined ? { active: false } : { active: true, taskId: id }) }] }
    } catch (error) {
      return failure(error)
    }
  })

  function requireDesktopGrant(): void {
    if (!desktopAccessGranted) {
      throw new DesktopProviderError('DESKTOP_APPROVAL_REQUIRED', 'Call cua_grant_desktop_access to show HyperCUA\'s local confirmation dialog. Chat approval does not grant desktop access.')
    }
  }

  async function requireDesktopAccess(requestedAppId: string, signal: AbortSignal): Promise<void> {
    requireDesktopGrant()
    if (!observedApps.has(requestedAppId)) {
      throw new DesktopProviderError('APP_NOT_OBSERVED', 'Refresh the application list and select an application returned by HyperCUA.')
    }
    const observedIdentity = observedApps.get(requestedAppId)
    if (observedIdentity === null) {
      throw new DesktopProviderError('APP_IDENTITY_UNAVAILABLE', 'The provider cannot establish a stable application identity for this process.')
    }
    const app = (await provider.listApps(signal)).find(candidate => candidate.appId === requestedAppId)
    if (app === undefined || app.identity !== observedIdentity) {
      observedApps.delete(requestedAppId)
      throw new DesktopProviderError('STALE_APP', 'The application process changed. Refresh the application list before continuing.')
    }
  }

  server.registerTool('cua_get_status', {
    description: 'Report whether the native desktop provider is ready and which system permissions are available.',
    inputSchema: z.object({}),
  }, async (_args, context) => {
    try {
      return { content: [{ type: 'text', text: JSON.stringify(await provider.getStatus(context.mcpReq.signal)) }] }
    } catch (error) {
      return failure(error)
    }
  })

  server.registerTool('cua_list_apps', {
    description: 'List applications that are already running and visible to the local desktop provider.',
    inputSchema: { taskId },
  }, async ({ taskId: id }, context) => {
    try {
      await taskLease.require(id)
      const listedApps = await provider.listApps(context.mcpReq.signal)
      observedApps.clear()
      for (const app of listedApps) observedApps.set(app.appId, app.identity)
      const apps = listedApps.map(({ appId, name, isRunning }) => ({ appId, name, isRunning }))
      return { content: [{ type: 'text', text: JSON.stringify({ apps }) }] }
    } catch (error) {
      return failure(error)
    }
  })

  server.registerTool('cua_search_apps', {
    description: 'Search installed applications registered with Windows Start. Use the returned launchId to open a matching application.',
    inputSchema: { taskId, query: z.string().trim().min(1).max(200) },
  }, async ({ taskId: id, query }, context) => {
    try {
      await taskLease.require(id)
      const result = await provider.searchApps(query, context.mcpReq.signal)
      for (const app of result.apps) searchedLaunchIds.add(app.launchId)
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    } catch (error) {
      return failure(error)
    }
  })

  server.registerTool('cua_launch_app', {
    description: 'Launch an application using a launchId returned by cua_search_apps.',
    annotations: { title: 'Launch application', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: { taskId, launchId: z.string().regex(/^[a-f0-9]{64}$/) },
  }, async ({ taskId: id, launchId }, context) => {
    try {
      await taskLease.require(id)
      requireDesktopGrant()
      if (!searchedLaunchIds.has(launchId)) {
        throw new DesktopProviderError('APP_NOT_SEARCHED', 'Search the installed application catalog and use a launchId returned by HyperCUA.')
      }
      const result = await provider.launchApp(launchId, context.mcpReq.signal)
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    } catch (error) {
      return failure(error)
    }
  })

  server.registerTool('cua_grant_desktop_access', {
    description: 'Request desktop-wide access for this MCP connection. HyperCUA opens a local confirmation dialog. The grant covers all applications and ends when the MCP connection closes.',
    annotations: { title: 'Approve desktop access', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: { taskId },
  }, async ({ taskId: id }, context) => {
    try {
      await taskLease.require(id)
      if (!desktopAccessGranted) {
        desktopGrant ??= provider.grantDesktopAccess(context.mcpReq.signal).then(() => { desktopAccessGranted = true }).finally(() => { desktopGrant = undefined })
        await desktopGrant
      }
      return { content: [{ type: 'text', text: JSON.stringify({ granted: true, scope: 'desktop', lifetime: 'connection' }) }] }
    } catch (error) {
      return failure(error)
    }
  })

  server.registerTool('cua_list_windows', {
    description: 'List windows belonging to a selected application after desktop access has been granted for this connection.',
    inputSchema: { taskId, appId },
  }, async (args, context) => {
    try {
      await taskLease.require(args.taskId)
      await requireDesktopAccess(args.appId, context.mcpReq.signal)
      return { content: [{ type: 'text', text: JSON.stringify({ windows: await provider.listWindows(args, context.mcpReq.signal) }) }] }
    } catch (error) {
      return failure(error)
    }
  })

  server.registerTool('cua_activate_app', {
    description: 'Restore and foreground a selected application before coordinate clicks or keyboard input.',
    annotations: { title: 'Bring application to foreground', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: { taskId, appId, windowId: windowId.optional() },
  }, async (args, context) => {
    try {
      await taskLease.require(args.taskId)
      await requireDesktopAccess(args.appId, context.mcpReq.signal)
      return { content: [{ type: 'text', text: JSON.stringify(await provider.activateApp(args, context.mcpReq.signal)) }] }
    } catch (error) {
      return failure(error)
    }
  })

  server.registerTool('cua_get_accessibility_tree', {
    description: 'Read a bounded accessibility tree. Element identifiers belong only to the returned snapshot.',
    inputSchema: {
      appId,
      taskId,
      windowId: windowId.optional(),
      maxElements: z.number().int().min(1).max(5000).default(1000),
      maxDepth: z.number().int().min(1).max(50).default(25),
    },
  }, async (args, context) => {
    try {
      await taskLease.require(args.taskId)
      await requireDesktopAccess(args.appId, context.mcpReq.signal)
      const tree = await provider.getAccessibilityTree(args, context.mcpReq.signal)
      return { content: [{ type: 'text', text: JSON.stringify(tree) }] }
    } catch (error) {
      return failure(error)
    }
  })

  server.registerTool('cua_get_screenshot', {
    description: 'Capture a selected window and return the image in MCP image content.',
    inputSchema: {
      taskId,
      appId,
      windowId,
      maxLongEdge: z.number().int().min(128).max(4096).default(2048),
      maxBytes: z.number().int().min(16_384).max(8_388_608).default(2_097_152),
    },
  }, async (args, context) => {
    try {
      await taskLease.require(args.taskId)
      await requireDesktopAccess(args.appId, context.mcpReq.signal)
      const screenshot = await provider.getScreenshot(args, context.mcpReq.signal)
      return {
        content: [
          { type: 'text', text: JSON.stringify({
            appId: screenshot.appId,
            windowId: screenshot.windowId,
            snapshotId: screenshot.snapshotId,
            width: screenshot.width,
            height: screenshot.height,
          }) },
          { type: 'image', data: Buffer.from(screenshot.data).toString('base64'), mimeType: screenshot.mimeType },
        ],
      }
    } catch (error) {
      return failure(error)
    }
  })

  server.registerTool('cua_invoke', {
    description: 'Invoke an element default action using the element identifier from the latest accessibility snapshot.',
    inputSchema: { taskId, appId, windowId: windowId.optional(), snapshotId, elementId: z.string().min(1) },
  }, async (args, context) => {
    try {
      await taskLease.require(args.taskId)
      await requireDesktopAccess(args.appId, context.mcpReq.signal)
      return { content: [{ type: 'text', text: JSON.stringify(await provider.invoke(args, context.mcpReq.signal)) }] }
    } catch (error) {
      return failure(error)
    }
  })

  server.registerTool('cua_set_value', {
    description: 'Set a control value through its accessibility Value pattern. The control must be present in the referenced snapshot.',
    annotations: { title: 'Set control value', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: { taskId, appId, windowId: windowId.optional(), snapshotId, elementId: z.string().min(1), value: z.string().max(20_000) },
  }, async (args, context) => {
    try {
      await taskLease.require(args.taskId)
      await requireDesktopAccess(args.appId, context.mcpReq.signal)
      return { content: [{ type: 'text', text: JSON.stringify(await provider.setValue(args, context.mcpReq.signal)) }] }
    } catch (error) {
      return failure(error)
    }
  })

  server.registerTool('cua_click', {
    description: 'Click pixel coordinates from the referenced screenshot in an explicitly selected foreground window. The window must not be obscured at the target point. Read fresh state after the action.',
    inputSchema: {
      appId,
      taskId,
      windowId,
      snapshotId,
      x: z.number().int().nonnegative(),
      y: z.number().int().nonnegative(),
    },
  }, async (args, context) => {
    try {
      await taskLease.require(args.taskId)
      await requireDesktopAccess(args.appId, context.mcpReq.signal)
      return { content: [{ type: 'text', text: JSON.stringify(await provider.click(args, context.mcpReq.signal)) }] }
    } catch (error) {
      return failure(error)
    }
  })

  server.registerTool('cua_type_text', {
    description: 'Type the supplied text into the selected foreground application. When windowId is supplied, that exact window must be in the foreground. Text is sensitive and is not logged by HyperCUA.',
    inputSchema: { taskId, appId, windowId: windowId.optional(), text: z.string().max(20_000) },
  }, async (args, context) => {
    try {
      await taskLease.require(args.taskId)
      await requireDesktopAccess(args.appId, context.mcpReq.signal)
      return { content: [{ type: 'text', text: JSON.stringify(await provider.typeText(args, context.mcpReq.signal)) }] }
    } catch (error) {
      return failure(error)
    }
  })

  server.registerTool('cua_press_key', {
    description: 'Press one key with optional modifiers in the selected foreground application. When windowId is supplied, that exact window must be in the foreground.',
    inputSchema: {
      appId,
      taskId,
      windowId: windowId.optional(),
      key: z.string().min(1).max(80),
      modifiers: z.array(z.string().min(1).max(20)).max(5).default([]),
    },
  }, async (args, context) => {
    try {
      await taskLease.require(args.taskId)
      await requireDesktopAccess(args.appId, context.mcpReq.signal)
      return { content: [{ type: 'text', text: JSON.stringify(await provider.pressKey(args, context.mcpReq.signal)) }] }
    } catch (error) {
      return failure(error)
    }
  })

  return server
}
