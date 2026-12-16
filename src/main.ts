#!/usr/bin/env node
/** Standalone HyperCUA MCP stdio entry point. */
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { UnavailableDesktopProvider } from './provider.js'
import { createHyperCuaServer } from './server.js'
import { WindowsDesktopProvider } from './windows-provider.js'

const provider = process.platform === 'win32'
  ? new WindowsDesktopProvider()
  : new UnavailableDesktopProvider()
const server = createHyperCuaServer(provider)
const transport = new StdioServerTransport()

try {
  await server.connect(transport)
  const shutdown = async () => {
    await provider.releaseInputs().catch(() => undefined)
    await provider.close()
    await server.close()
  }
  process.once('SIGINT', () => { void shutdown().finally(() => process.exit(0)) })
  process.once('SIGTERM', () => { void shutdown().finally(() => process.exit(0)) })
  process.stdin.once('end', () => { void shutdown() })
} catch (error) {
  process.stderr.write(`HyperCUA MCP startup failed: ${error instanceof Error ? error.message : String(error)}\n`)
  await provider.close().catch(() => undefined)
  process.exitCode = 1
}
