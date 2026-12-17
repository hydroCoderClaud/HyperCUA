# HyperCUA

HyperCUA is an independent local MCP server for observing and operating desktop applications. It is a standalone MCP host capability and has no dependency on HyperAgent or DeepSeek Harness.

The first implementation target is a local stdio MCP server with a platform provider interface. Windows x64 is available, followed by macOS. The Windows helper searches Start menu applications, launches selected results, enumerates running applications and windows, reads UI Automation trees, captures screenshots and supports basic input through the MCP tools.

## npm installation

The published `hypercua-mcp@0.1.0` package targets Windows x64 with Node.js 22 or newer and npm. It includes a self-contained Windows helper, so users can run it without installing .NET or building from source. The compressed package is about 73 MB. On first launch, `npx` downloads it into the local npm cache. Later launches reuse that cached package. Run the MCP client in the interactive Windows desktop session you want to control.

Configure your stdio MCP client to launch it with:

```json
{
  "command": "npx",
  "args": ["-y", "hypercua-mcp@0.1.0"]
}
```

## Packaging

Run `npm ci` on Windows with the .NET 10 SDK installed, then run `npm pack`. The `prepack` script builds the Node.js server and the self-contained Windows helper. The package includes the compiled server, helper, runtime notices, README and license. Run `npm publish --access public` to publish a new version to the npm registry. Bump `version` in `package.json` before publishing an update.

## Development

Requirements are Node.js 22 or newer and npm. Building the Windows native helper also requires the .NET 10 SDK and Windows Desktop targeting pack.

```powershell
npm install
npm run typecheck
npm test
npm run build:windows
npm run build
```

`npm run test:windows:integration` builds the helper and verifies application discovery. The full desktop fixture opens a native desktop-approval dialog and then exercises accessibility, screenshot and input tools. Run it interactively and approve only the named HyperCUA test fixture:

```powershell
$env:HYPERCUA_RUN_WINDOWS_INTERACTIVE_TESTS = '1'
npm run test:windows:integration
Remove-Item Env:HYPERCUA_RUN_WINDOWS_INTERACTIVE_TESTS
```

The MCP process owns stdout for protocol messages. Diagnostic output belongs on stderr.

After building, point any stdio MCP client at `node` with the absolute path to `dist/main.js` as its argument. For example, a generic MCP server entry is:

```json
{
  "command": "node",
  "args": ["C:/path/to/HyperCUA/dist/main.js"]
}
```

Start each desktop operation sequence with `cua_begin_task`. Pass its returned `taskId` to every desktop tool, then call `cua_end_task` when the task is complete or abandoned. If a later run on the same HyperCUA connection has lost the ID, use `cua_get_active_task` to recover it. This tool returns `{"active":false}` when this connection has no active task. It cannot retrieve a task owned by another connection. Independent HyperCUA processes for the current user share one desktop lease, so a second task receives `DESKTOP_BUSY` until the current lease ends. Normal connection shutdown releases the lease. After a process crash, another process can reclaim it once the owner has exited and its heartbeat record has been stale for 60 seconds.

```json
[
  { "name": "cua_begin_task", "arguments": {} },
  { "name": "cua_list_apps", "arguments": { "taskId": "<returned-task-id>" } },
  { "name": "cua_end_task", "arguments": { "taskId": "<returned-task-id>" } }
]
```

Use `cua_get_active_task` only to recover a task ID that was lost between runs on the same connection.

## Current status

- Standalone MCP stdio transport and tool catalog: implemented with 17 tools, including explicit exclusive desktop task leases.
- Windows helper and provider: Start menu app search and launch, running app/window discovery, accessibility, screenshots, desktop authorization, best-effort app activation, coordinate click, text input and key input are implemented. Windows can refuse an app's request to take foreground. In that case HyperCUA asks the client to have the user activate it.
- macOS provider: not implemented.
- Desktop authorization: granted once per MCP connection after local confirmation. See [the development plan](docs/DEVELOPMENT_PLAN.md).
- Image-result compatibility and helper reuse: pending platform validation.
