import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { WindowsDesktopProvider } from '../src/windows-provider.js'
import { createHyperCuaServer } from '../src/server.js'
import { DesktopTaskLease } from '../src/desktop-task-lease.js'

describe.skipIf(process.env.HYPERCUA_RUN_WINDOWS_INTERACTIVE_TESTS !== '1')('Windows desktop integration', () => {
  let fixture: ChildProcess | undefined
  let provider: WindowsDesktopProvider | undefined
  let server: ReturnType<typeof createHyperCuaServer> | undefined
  let client: Client | undefined
  let taskId: string

  afterEach(async () => {
    await client?.close()
    await server?.close()
    await provider?.close()
    if (fixture !== undefined && fixture.exitCode === null) {
      const exit = new Promise<void>(resolve => fixture?.once('exit', () => resolve()))
      fixture.kill()
      await exit
    }
  })

  it('reads a fixture window, returns an image and invokes its default action', async () => {
    const fixturePath = fileURLToPath(new URL('../.artifacts/windows/fixture/publish/HyperCUA.Windows.Fixture.exe', import.meta.url))
    fixture = spawn(fixturePath, [], { windowsHide: false, stdio: 'ignore' })
    provider = new WindowsDesktopProvider()
    server = createHyperCuaServer(provider, new DesktopTaskLease(join(tmpdir(), `hypercua-e2e-${process.pid}-${Date.now()}`)))
    client = new Client({ name: 'hypercua-windows-fixture', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

    const task = await client.callTool({ name: 'cua_begin_task', arguments: {} })
    taskId = JSON.parse(task.content[0]?.text ?? '{}').taskId as string

    const deadline = Date.now() + 10_000
    let app: { appId: string; name: string } | undefined
    while (Date.now() < deadline) {
      const listed = await client.callTool({ name: 'cua_list_apps', arguments: { taskId } })
      const apps = JSON.parse(listed.content[0]?.text ?? '{"apps":[]}').apps as { appId: string; name: string }[]
      app = apps.find(candidate => candidate.name === 'HyperCUA.Windows.Fixture')
      if (app !== undefined) break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    expect(app).toBeDefined()
    if (app === undefined) throw new Error('The Windows UI Automation fixture did not appear in application discovery.')

    const approval = await client.callTool({ name: 'cua_grant_desktop_access', arguments: { taskId } })
    expect(approval.isError).toBeFalsy()

    const listedWindows = await client.callTool({ name: 'cua_list_windows', arguments: { taskId, appId: app.appId } })
    const windows = JSON.parse(listedWindows.content[0]?.text ?? '{"windows":[]}').windows as { windowId: string; x: number; y: number }[]
    const window = windows[0]
    expect(window).toBeDefined()
    if (window === undefined) throw new Error('The fixture window was not discovered.')

    const activated = await client.callTool({ name: 'cua_activate_app', arguments: { taskId, appId: app.appId, windowId: window.windowId } })
    expect(activated.isError).toBeFalsy()
    const activation = JSON.parse(activated.content.find(content => content.type === 'text')?.text ?? '{}') as { dispatched: boolean; message?: string }

    const treeResult = await client.callTool({
      name: 'cua_get_accessibility_tree',
      arguments: { taskId, appId: app.appId, windowId: window.windowId, maxElements: 100, maxDepth: 10 },
    })
    if (treeResult.isError) throw new Error(treeResult.content.find(content => content.type === 'text')?.text ?? 'Accessibility tree read failed.')
    const tree = JSON.parse(treeResult.content[0]?.text ?? '{}') as {
      snapshotId: string
      elements: { elementId: string; name?: string; value?: string | null; bounds?: { x: number; y: number; width: number; height: number } | null; children?: unknown[] }[]
    }
    const flatten = (elements: typeof tree.elements): typeof tree.elements => elements.flatMap(element => [element, ...flatten((element.children ?? []) as typeof tree.elements)])
    const button = flatten(tree.elements).find(element => element.name === 'Press me')
    expect(button).toBeDefined()
    expect(tree.snapshotId).toBeTruthy()
    if (button === undefined) throw new Error('The fixture button was missing from the accessibility tree.')

    const screenshot = await client.callTool({
      name: 'cua_get_screenshot',
      arguments: { taskId, appId: app.appId, windowId: window.windowId, maxLongEdge: 1024, maxBytes: 1_048_576 },
    })
    expect(screenshot.content.some(content => content.type === 'image' && content.mimeType === 'image/png')).toBe(true)

    const action = await client.callTool({
      name: 'cua_invoke',
      arguments: { taskId, appId: app.appId, windowId: window.windowId, snapshotId: tree.snapshotId, elementId: button.elementId },
    })
    expect(action.isError).toBeFalsy()

    const afterAction = await client.callTool({
      name: 'cua_get_accessibility_tree',
      arguments: { taskId, appId: app.appId, windowId: window.windowId, maxElements: 100, maxDepth: 10 },
    })
    const refreshed = JSON.parse(afterAction.content[0]?.text ?? '{}') as typeof tree
    expect(flatten(refreshed.elements).some(element => element.name === 'Invoked')).toBe(true)

    const input = flatten(refreshed.elements).find(element => element.name === 'Input' && element.bounds != null)
    expect(input?.bounds).toBeDefined()
    if (input?.bounds == null) throw new Error('The fixture input did not expose screen coordinates.')

    const setValue = await client.callTool({
      name: 'cua_set_value',
      arguments: {
        appId: app.appId,
        taskId,
        windowId: window.windowId,
        snapshotId: refreshed.snapshotId,
        elementId: input.elementId,
        value: 'HyperCUA value pattern',
      },
    })
    expect(setValue.isError).toBeFalsy()
    const afterSetValue = await client.callTool({
      name: 'cua_get_accessibility_tree',
      arguments: { taskId, appId: app.appId, windowId: window.windowId, maxElements: 100, maxDepth: 10 },
    })
    const valueTree = JSON.parse(afterSetValue.content[0]?.text ?? '{}') as typeof tree
    expect(flatten(valueTree.elements).some(element => element.name === 'Input' && element.value === 'HyperCUA value pattern')).toBe(true)

    if (!activation.dispatched) {
      expect(activation.message).toBeTruthy()
      return
    }

    const freshScreenshot = await client.callTool({
      name: 'cua_get_screenshot',
      arguments: { taskId, appId: app.appId, windowId: window.windowId, maxLongEdge: 1024, maxBytes: 1_048_576 },
    })
    expect(freshScreenshot.isError).toBeFalsy()
    const screenshotMetadata = JSON.parse(freshScreenshot.content.find(content => content.type === 'text')?.text ?? '{}') as { snapshotId: string }

    const clicked = await client.callTool({
      name: 'cua_click',
      arguments: {
        appId: app.appId,
        taskId,
        windowId: window.windowId,
        snapshotId: screenshotMetadata.snapshotId,
        x: Math.round(input.bounds.x - window.x + input.bounds.width / 2),
        y: Math.round(input.bounds.y - window.y + input.bounds.height / 2),
      },
    })
    if (clicked.isError) throw new Error(clicked.content.find(content => content.type === 'text')?.text ?? 'Click failed.')

    const typed = await client.callTool({ name: 'cua_type_text', arguments: { taskId, appId: app.appId, windowId: window.windowId, text: 'HyperCUA input' } })
    if (typed.isError) throw new Error(typed.content.find(content => content.type === 'text')?.text ?? 'Text input failed.')

    const afterInput = await client.callTool({
      name: 'cua_get_accessibility_tree',
      arguments: { taskId, appId: app.appId, windowId: window.windowId, maxElements: 100, maxDepth: 10 },
    })
    const typedTree = JSON.parse(afterInput.content[0]?.text ?? '{}') as typeof tree
    const inputAfter = flatten(typedTree.elements).find(element => element.name === 'Input')
    expect(inputAfter?.value).toBe('HyperCUA input')

    const ended = await client.callTool({ name: 'cua_end_task', arguments: { taskId } })
    expect(ended.isError).toBeFalsy()
  }, 30_000)
})
