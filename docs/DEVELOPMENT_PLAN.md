# HyperCUA Development Plan

## Goal

Provide an independent local stdio MCP server that lets an MCP client observe and operate applications on the same desktop. HyperCUA owns the MCP protocol, connection state, desktop authorization, operation validation, screenshots, cancellation and native helper lifecycle. It does not depend on HyperAgent or DeepSeek Harness.

The host remains responsible for selecting the server and deciding which MCP tools to expose. MCP compatibility alone does not provide desktop access. HyperCUA must supply a platform provider and obtain the operating-system permissions required for observation and input.

## Architecture

```text
MCP client
    │ stdio MCP
    ▼
HyperCUA server
    ├── MCP tool schemas and result projection
    ├── per-connection desktop grant and application/window/snapshot state
    ├── installed application search and launch targets
    ├── authorization and operation validation
    ├── cancellation and per-operation input cleanup
    └── platform provider
             │
       ┌─────┴─────┐
       ▼           ▼
  Windows helper  macOS helper

HyperCUA processes for the current user ── shared desktop task lease
```

Each connection owns its native connection, desktop grant, application and window handles, latest accessibility snapshots, screenshot coordinate mappings and held inputs. Handles and snapshots expire with their owning connection. A stale snapshot, closed window, helper disconnect or unconfirmed cleanup returns a structured error. HyperCUA never automatically replays input after a failure.

## Initial tool surface

Tools use explicit opaque application, window and observation identifiers. They do not rely on implicit foreground-window selection.

- `cua_get_status` reports platform, helper readiness and operating-system permissions.
- `cua_begin_task` acquires exclusive desktop control and returns the `taskId` required by desktop tools.
- `cua_end_task` releases that task's desktop lease when the task is complete or abandoned.
- `cua_get_active_task` returns the current connection's active `taskId` when a later Run needs to continue or end it. It returns `{ "active": false }` when this connection has no active task and cannot read another connection's task.
- `cua_list_apps` discovers applications that are already running and visible.
- `cua_search_apps` searches applications registered in the Windows Start menu catalog.
- `cua_launch_app` launches an application selected from a search result.
- `cua_grant_desktop_access` requests one desktop-wide authorization for the current MCP connection.
- `cua_list_windows` enumerates windows owned by a selected application after desktop access is granted.
- `cua_activate_app` restores and requests foreground ownership for a selected application after desktop access is granted.
- `cua_get_accessibility_tree` returns a bounded tree with snapshot and element identifiers.
- `cua_get_screenshot` returns MCP image content with pixel dimensions and the associated window and snapshot.
- `cua_invoke` calls an element's default accessibility action.
- `cua_set_value` sets values through a control's accessibility Value pattern.
- `cua_click`, `cua_type_text` and `cua_press_key` perform common single operations.

Every desktop tool except status and task start/end/get-active requires the active `taskId`. HyperCUA processes for the current user share one exclusive desktop lease. The lease ends explicitly through `cua_end_task` or on normal connection shutdown. A crashed process's lease can be reclaimed after the owner process exits and its heartbeat record has been stale for 60 seconds. The owner refreshes that record every 10 seconds. The first slice exposes single operations and does not evaluate arbitrary programs. Multi-step planning remains with the MCP client. Coordinate input, drag, scroll, text selection, tree diffs and persistent desktop grants are later additions. App search uses the Windows Start menu catalog and launch accepts only an identifier returned by a previous search result, never a model-supplied command or path.

## Authorization

Keep server trust, host tool-call approval, task ownership and desktop authorization separate. Desktop consent lasts only for one MCP connection and covers all applications. A task lease grants exclusive control while a task is active. A denial never replays the rejected action. Persistent grants require an explicit revocation surface.

Windows desktop consent is confirmed by a native HyperCUA helper dialog before the connection grant is created. The dialog states that access covers all applications, defaults to denial, and returns an explicit denial result. Its text follows the Windows UI culture for English, Simplified Chinese and Traditional Chinese, with English fallback. The MCP client cannot grant access by sending a model-generated approval token. macOS must provide an equivalent enforced approval surface. MCP elicitation can be evaluated for host-integrated clients, but it does not replace the local provider's authorization check unless the server verifies the human response before granting access.

## Native providers

Windows desktop support is the first target. macOS support follows after validating the operation protocol and lifecycle against the Windows implementation. The provider interface must cover application discovery, accessibility observations, screenshots, pointer and keyboard input, permission status, cancellation and input cleanup for each operation.

DeepSeek Harness CUA protocol and helper implementations may be used as references. Before adapting code, verify its applicable license notices, helper launch assumptions, signing requirements and package contents. HyperCUA must not require a DSH profile, Cordis service, DSH Agent, Session or PTC runtime. If a helper only launches through the DSH provider, extract or replace the needed host-side process and transport layer.

## Screenshot transport

Screenshots return MCP image content, never local file paths. Bound dimensions and encoded byte size. Verify that target MCP clients and their model adapters preserve image blocks returned by tools. If an adapter drops the image, HyperCUA or the host integration must add an explicit supported image projection.

Do not log screenshot bytes, full accessibility trees, typed or pasted text, or credentials. Keep stdout reserved for MCP protocol messages and write diagnostics to stderr.

## Milestones

### M0 — independent MCP scaffold (implemented)

- Create a standalone Node.js MCP package and stdio entry point.
- Define the platform-provider interface and initial static tool catalog.
- Verify initialize, tools/list, structured tool errors, clean stdout and process shutdown.

The scaffold has a standalone `hypercua-mcp` package, provider interface, fifteen advertised tools and a working stdio process. The Windows provider was added during M1.

### M1 — Windows local provider

- Implement installed-app search and launch, desktop consent, running-app discovery, window listing, bounded accessibility trees and screenshots.
- Add default accessibility action, click, text input and key input with per-operation key release.
- Cover cancellation, stale snapshots, app/window exit, helper crash and uncertain input cleanup.

Implementation is in progress. The independent .NET helper and Node.js provider search the Windows Start menu application catalog, launch selected results, enumerate running applications and windows, read bounded accessibility trees, capture screenshots, activate applications and perform single input operations. Desktop access is granted once per MCP connection through `cua_grant_desktop_access`, covering all applications until that connection closes. The native helper displays a desktop-wide approval dialog and records the grant only after an affirmative button response. MCP cancellation terminates the helper and invalidates that connection because an interrupted input may already have reached the desktop. A real Windows fixture verifies application/window discovery, UI Automation tree reads, image results, the default accessibility action and UIA value setting. The fixture also attempts activation and exercises coordinate click and text input when Windows grants foreground ownership. Remaining work includes an interactive app-search and launch check, more cancellation and stale-window coverage and further helper cleanup hardening before treating M1 as complete.

### M2 — macOS local provider

- Add Accessibility and Screen Recording permission status and user guidance.
- Match the Windows-facing MCP tool contract where the platform supports the operation.
- Validate signed helper preparation, distribution and updates.

### M3 — authorization and client compatibility

- Verify elicitation negotiation and cancellation with target MCP clients.
- Decide whether to add host-mediated per-Run consent or a managed application allowlist.
- Verify screenshot result handling across selected clients and models.

## Validation before platform implementation

1. Confirm MCP image tool results reach a model's next request in the intended clients.
2. Confirm server-initiated elicitation support and cancellation behavior.
3. Confirm the selected native helper can start, operate and clean up without DSH provider services.
4. Confirm the local MCP process runs in the same interactive user desktop session it is expected to control.
5. Review platform helper licenses, signing, packaging and update requirements.

## Acceptance

Reject unauthorized connections and stale application identifiers. Bound observation traversal, screenshots, request sizes and operation deadlines. On cancellation, process exit, helper failure and MCP disconnect, release owned inputs where possible. If cleanup cannot be confirmed, invalidate the connection and require a fresh observation before further input.

Tests cover approval denial, stale snapshots, window close and resize, screenshot limits, cancellation, helper crash, disconnect, cleanup failure, repeated calls and shutdown. Verify protocol-only stdout, diagnostics on stderr and absence of sensitive content from logs.
