import { existsSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { WindowsDesktopProvider } from '../src/windows-provider.js'

const helperPath = new URL('../.artifacts/windows/publish/HyperCUA.Windows.exe', import.meta.url)
const canRunNativeHelper = process.platform === 'win32' && existsSync(helperPath)

describe.skipIf(!canRunNativeHelper)('Windows native provider', () => {
  let provider: WindowsDesktopProvider | undefined

  afterEach(async () => {
    await provider?.close()
    provider = undefined
  })

  it('starts the helper and enumerates applications without changing desktop state', async () => {
    provider = new WindowsDesktopProvider()
    const status = await provider.getStatus()
    const apps = await provider.listApps()

    expect(status).toMatchObject({ platform: 'win32', ready: true })
    expect(Array.isArray(apps)).toBe(true)
    expect(apps.every(app => app.appId.length > 0 && app.name.length > 0 && app.isRunning)).toBe(true)
  })

  it('searches the Windows installed-app catalog without launching a result', async () => {
    provider = new WindowsDesktopProvider()
    const result = await provider.searchApps('e')

    expect(result).toMatchObject({ apps: expect.any(Array), truncated: expect.any(Boolean) })
    expect(result.apps.every(app => /^[a-f0-9]{64}$/.test(app.launchId) && app.name.length > 0)).toBe(true)
  })
})
