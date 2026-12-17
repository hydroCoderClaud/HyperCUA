import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'
import { DesktopProviderError, UnavailableDesktopProvider, type AccessibilityRequest, type AccessibilityTree, type DesktopApp } from '../src/provider.js'
import { createHyperCuaServer } from '../src/server.js'
import { DesktopTaskLease } from '../src/desktop-task-lease.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

class DesktopAccessProvider extends UnavailableDesktopProvider {
  identity = 'windows:exe:c:/test/editor.exe|start:1'
  treeReads = 0
  approveAccess = false
  grants = 0
  launchedApps: string[] = []

  override async listApps(): Promise<readonly DesktopApp[]> {
    return [
      { appId: '42', name: 'Editor', identity: this.identity, isRunning: true },
      { appId: '84', name: 'Browser', identity: 'windows:exe:c:/test/browser.exe|start:3', isRunning: true },
    ]
  }

  override async grantDesktopAccess(): Promise<void> {
    this.grants++
    if (!this.approveAccess) throw new DesktopProviderError('DESKTOP_ACCESS_DENIED', 'The user denied local desktop access.')
  }

  override async searchApps(query: string) {
    return {
      apps: query.toLowerCase().includes('editor') ? [{ launchId: 'a'.repeat(64), name: 'Editor' }] : [],
      truncated: false,
    }
  }

  override async launchApp(launchId: string) {
    this.launchedApps.push(launchId)
    return { dispatched: true, message: 'Started Editor.' }
  }

  override async getAccessibilityTree(request: AccessibilityRequest): Promise<AccessibilityTree> {
    this.treeReads++
    return { appId: request.appId, snapshotId: 'snapshot-1', truncated: false, elements: [] }
  }
}

describe('HyperCUA MCP server', () => {
  it('lists the desktop tool catalog through an MCP connection', async () => {
    const leaseDirectory = await mkdtemp(join(tmpdir(), 'hypercua-server-test-'))
    const lease = new DesktopTaskLease(join(leaseDirectory, 'lease'))
    const server = createHyperCuaServer(new UnavailableDesktopProvider(), lease)
    const client = new Client({ name: 'hypercua-test-client', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    try {
      const tools = await client.listTools()
      expect(tools.tools.map(tool => tool.name)).toEqual([
        'cua_begin_task',
        'cua_end_task',
        'cua_get_active_task',
        'cua_get_status',
        'cua_list_apps',
        'cua_search_apps',
        'cua_launch_app',
        'cua_grant_desktop_access',
        'cua_list_windows',
        'cua_activate_app',
        'cua_get_accessibility_tree',
        'cua_get_screenshot',
        'cua_invoke',
        'cua_set_value',
        'cua_click',
        'cua_type_text',
        'cua_press_key',
      ])

      const status = await client.callTool({ name: 'cua_get_status', arguments: {} })
      expect(status.content).toEqual([{
        type: 'text',
        text: JSON.stringify({ platform: process.platform, ready: false, permissions: {}, detail: `No native provider is available for ${process.platform}.` }),
      }])

      const task = await client.callTool({ name: 'cua_begin_task', arguments: {} })
      const taskId = JSON.parse(task.content[0]?.text ?? '{}').taskId as string
      const apps = await client.callTool({ name: 'cua_list_apps', arguments: { taskId } })
      expect(apps.isError).toBe(true)
      expect(apps.content).toEqual([{
        type: 'text',
        text: `PROVIDER_UNAVAILABLE: No native provider is available for ${process.platform}.`,
      }])
    } finally {
      await client.close()
      await server.close()
      const nextLease = new DesktopTaskLease(join(leaseDirectory, 'lease'))
      const nextTaskId = await nextLease.acquire()
      await nextLease.release(nextTaskId)
      await rm(leaseDirectory, { recursive: true, force: true })
    }
  })

  it('requires local desktop approval, permits multiple apps and rejects stale process ids', async () => {
    const provider = new DesktopAccessProvider()
    const leaseDirectory = await mkdtemp(join(tmpdir(), 'hypercua-server-test-'))
    const server = createHyperCuaServer(provider, new DesktopTaskLease(join(leaseDirectory, 'lease')))
    const client = new Client({ name: 'hypercua-approval-test-client', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    try {
      const task = await client.callTool({ name: 'cua_begin_task', arguments: {} })
      const taskId = JSON.parse(task.content[0]?.text ?? '{}').taskId as string
      const activeTask = await client.callTool({ name: 'cua_get_active_task', arguments: {} })
      expect(JSON.parse(activeTask.content[0]?.text ?? '{}')).toEqual({ active: true, taskId })
      const denied = await client.callTool({
        name: 'cua_get_accessibility_tree',
        arguments: { taskId, appId: '42' },
      })
      expect(denied.isError).toBe(true)
      expect(denied.content).toEqual([{
        type: 'text',
        text: 'DESKTOP_APPROVAL_REQUIRED: Call cua_grant_desktop_access to show HyperCUA\'s local confirmation dialog. Chat approval does not grant desktop access.',
      }])
      expect(provider.treeReads).toBe(0)

      const search = await client.callTool({ name: 'cua_search_apps', arguments: { taskId, query: 'Editor' } })
      expect(search.content).toEqual([{
        type: 'text',
        text: JSON.stringify({ apps: [{ launchId: 'a'.repeat(64), name: 'Editor' }], truncated: false }),
      }])
      const launchBeforeGrant = await client.callTool({ name: 'cua_launch_app', arguments: { taskId, launchId: 'a'.repeat(64) } })
      expect(launchBeforeGrant.content).toEqual([{
        type: 'text',
        text: 'DESKTOP_APPROVAL_REQUIRED: Call cua_grant_desktop_access to show HyperCUA\'s local confirmation dialog. Chat approval does not grant desktop access.',
      }])
      expect(provider.launchedApps).toEqual([])

      await client.callTool({ name: 'cua_list_apps', arguments: { taskId } })
      const deniedGrant = await client.callTool({ name: 'cua_grant_desktop_access', arguments: { taskId } })
      expect(deniedGrant.isError).toBe(true)
      expect(deniedGrant.content).toEqual([{
        type: 'text',
        text: 'DESKTOP_ACCESS_DENIED: The user denied local desktop access.',
      }])
      expect(provider.treeReads).toBe(0)

      provider.approveAccess = true
      const grant = await client.callTool({ name: 'cua_grant_desktop_access', arguments: { taskId } })
      expect(grant.content).toEqual([{
        type: 'text',
        text: JSON.stringify({ granted: true, scope: 'desktop', lifetime: 'connection' }),
      }])

      const tree = await client.callTool({ name: 'cua_get_accessibility_tree', arguments: { taskId, appId: '42' } })
      expect(tree.isError).toBeFalsy()
      expect(provider.treeReads).toBe(1)

      const secondApp = await client.callTool({ name: 'cua_get_accessibility_tree', arguments: { taskId, appId: '84' } })
      expect(secondApp.isError).toBeFalsy()
      expect(provider.treeReads).toBe(2)
      expect(provider.grants).toBe(2)

      const unsearchedLaunch = await client.callTool({ name: 'cua_launch_app', arguments: { taskId, launchId: 'b'.repeat(64) } })
      expect(unsearchedLaunch.content).toEqual([{
        type: 'text',
        text: 'APP_NOT_SEARCHED: Search the installed application catalog and use a launchId returned by HyperCUA.',
      }])
      expect(provider.launchedApps).toEqual([])

      const launched = await client.callTool({ name: 'cua_launch_app', arguments: { taskId, launchId: 'a'.repeat(64) } })
      expect(launched.content).toEqual([{ type: 'text', text: JSON.stringify({ dispatched: true, message: 'Started Editor.' }) }])
      expect(provider.launchedApps).toEqual(['a'.repeat(64)])

      provider.identity = 'windows:exe:c:/test/editor.exe|start:2'
      const stale = await client.callTool({ name: 'cua_get_accessibility_tree', arguments: { taskId, appId: '42' } })
      expect(stale.isError).toBe(true)
      expect(stale.content).toEqual([{
        type: 'text',
        text: 'STALE_APP: The application process changed. Refresh the application list before continuing.',
      }])
      expect(provider.treeReads).toBe(2)

      await client.callTool({ name: 'cua_list_apps', arguments: { taskId } })
      const refreshed = await client.callTool({ name: 'cua_get_accessibility_tree', arguments: { taskId, appId: '42' } })
      expect(refreshed.isError).toBeFalsy()
      expect(provider.treeReads).toBe(3)
      expect(provider.grants).toBe(2)
      const ended = await client.callTool({ name: 'cua_end_task', arguments: { taskId } })
      expect(ended.isError).toBeFalsy()
    } finally {
      await client.close()
      await server.close()
      await rm(leaseDirectory, { recursive: true, force: true })
    }
  })
})
