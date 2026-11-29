# `--browser`: work in the browser you name

`openchrome serve --browser <spec>` makes OpenChrome work in one explicitly
named browser instead of guessing. The common case is your own everyday Chrome:

```bash
openchrome serve --browser user
```

| Spec | Meaning |
| --- | --- |
| `user` | Your everyday Google Chrome (the platform default user-data dir). |
| `user:beta`, `user:dev`, `user:canary` | Same, for another Chrome channel. |
| `<path>` | A Chrome user-data dir (`~/...` and relative paths are expanded). |
| `port:<n>` | A Chrome you already started with `--remote-debugging-port=<n>` (plain attach mode). |

`OPENCHROME_BROWSER=<spec>` mirrors the flag.

## What happens when a session starts

For `user` and user-data-dir targets, a `--browser` MCP session is a thin
bridge. It never attaches to Chrome itself:

1. **Make the browser reachable.** If Chrome is not running, OpenChrome starts
   it (`open -a "Google Chrome"` on macOS, the Chrome binary elsewhere). It
   then waits for `<userDataDir>/DevToolsActivePort`, the file Chrome writes
   when remote debugging is allowed.
2. **Find or start the browser host.** One shared `openchrome serve --browser
   <spec> --browser-host` process per browser owns the single CDP connection.
   It is started detached on first use, listens on an ephemeral loopback port,
   and advertises itself through the same discovery metadata the auto-elect
   broker uses (keyed by user-data dir, so Chrome restarts do not change the
   key). A second session finds the running host and shares it.
3. **Forward.** Every MCP request of the session is proxied to the host. If the
   host goes away (Chrome quit, Chrome restarted on a new DevTools port, host
   idle-exit), the bridge resolves a new host on the next request and replays
   the session's `initialize`, so the MCP host sees one uninterrupted session.

Only the host connects to Chrome, so Chrome's "Allow remote debugging?" dialog
appears **once per browser**, on the first browser action, not once per
Claude/Codex session. OpenChrome brings Chrome to the front while it waits (up
to 60 s; `OPENCHROME_CONSENT_ACTIVATE_CHROME=0` disables the activation).

### When the browser is not available

The session still answers `initialize` and `tools/list`. The tool list contains
a single `openchrome_connect_browser` tool whose description carries the exact
reason and fix. Other requests fail with JSON-RPC error `-32000` and
`data.remediation`. Calling the connect tool retries; once the browser is
reachable the bridge emits `notifications/tools/list_changed` and the full
OpenChrome tool set is back.

Typical reasons:

| Message | Fix |
| --- | --- |
| Chrome is running but remote debugging is not allowed | Open `chrome://inspect/#remote-debugging` in that Chrome, turn on **Allow remote debugging for this browser**, quit and reopen Chrome. OpenChrome opens that page for you when Chrome was not running. |
| Chrome is running but did not expose a DevTools endpoint | Quit and reopen Chrome (the toggle only takes effect on restart). |
| The browser host did not start | Check `~/.openchrome/logs/browser-host-port-0-<dir-slug>.log`. |

## Which profile gets the tab

Your Chrome usually has several profiles, each in its own window. In an
attached browser:

- A plain `tabs_create` opens in **the profile window you used last**, which is
  Chrome's own routing for a new tab.
- `tabs_create` with `profileDirectory` (or any profile-aware tool) opens in
  that profile's window. OpenChrome asks Chrome's process singleton to open a
  marker tab in that profile the first time, then remembers the profile's
  browser context and creates later tabs directly in it.
- `--profile-directory <dir>` on the serve command pins the default: every
  unqualified tab of that server opens in that profile.

Because profiles live in the browser the host is attached to, no second CDP
connection (and no second consent dialog) is needed for them.

Tabs the user opened are visible to the host (`OPENCHROME_USER_TABS=1` is the
default for `--browser`). Set `OPENCHROME_USER_TABS=0` in the host's
environment to limit sessions to the tabs OpenChrome created.

## Host security

The host listens on loopback only and always requires a bearer token. With
no `--auth-token` / `OPENCHROME_AUTH_TOKEN`, it generates one and stores it
owner-only (mode 0600) as `~/.openchrome/brokers/<key>.token`; sessions read
it from there, so nothing has to be shared between MCP hosts by hand. A
configured token is stored the same way and is handed to the host through
its environment, never on its command line. The host log under
`~/.openchrome/logs/` is created owner-only as well. Only
`--allow-unauthenticated-http` (or `OPENCHROME_ALLOW_UNAUTHENTICATED_HTTP=1`)
disables the check.

## Host lifetime

The host exits on its own when:

- Chrome is gone for ~30 s after a disconnect, or came back on a different
  DevTools port (sessions reconnect to a fresh host);
- no session has talked to it for 15 min and no client is attached
  (`--idle-timeout` / `OPENCHROME_IDLE_TIMEOUT_MS` override). A bridge keeps
  an SSE stream open for as long as its MCP session lives, so an idle Claude
  session that is still open keeps its host alive.

`oc_get_connection_info host=openchrome` reports `mode: "browser-host"`, the
browser spec, user-data dir, DevTools port and the default profile.

## MCP host configuration

```json
{
  "mcpServers": {
    "openchrome-user": {
      "command": "openchrome",
      "args": ["serve", "--browser", "user"]
    }
  }
}
```

Several hosts (Claude Code, Codex, Cursor, ...) can register the same entry;
they all share the one browser host. `--browser` cannot be combined with
`--auto-launch`, `--auto-connect`, `--broker` or `--connect-broker`.

## Why remote debugging must be on (and what the alternatives are)

Every OpenChrome tool is a Chrome DevTools Protocol (CDP) command. Chrome only
accepts CDP from a process that reaches its DevTools endpoint, and the only two
ways a running Chrome exposes that endpoint are `--remote-debugging-port` /
`--remote-debugging-pipe` at launch, or the **Allow remote debugging for this
browser** toggle at `chrome://inspect/#remote-debugging` (Chrome 144+), which
makes Chrome write `DevToolsActivePort` and, on every new connection, show its
"Allow remote debugging?" dialog. There is no policy, flag or file that turns
the endpoint on from outside a running Chrome, and OpenChrome does not try to
work around the toggle: it is the user's consent.

What exists without that toggle:

| Route | What it gives | Why it is not a replacement |
| --- | --- | --- |
| AppleScript / UI scripting (`osascript`) | Open URLs, read a tab's title/URL, run `do JavaScript` in a tab (only after "Allow JavaScript from Apple Events" is enabled). | No DOM snapshots, network, screenshots, input events or dialogs; macOS only; `do JavaScript` is itself a consent toggle. Not a CDP substitute. |
| A Chrome extension that uses `chrome.debugger` | Full CDP for tabs, from inside Chrome, with no DevToolsActivePort and no "Allow remote debugging?" dialog; a native-messaging or WebSocket relay could carry OpenChrome's commands to it. | Chrome shows a persistent "is debugging this browser" bar; the extension must be installed and granted; browser-level CDP (profiles, contexts, target creation across profiles) is limited to what `chrome.debugger` exposes. This is the only viable "no remote debugging" design and is a separate transport, not planned in this change. |
| Accessibility APIs / screen automation | Click and type like a user. | No page semantics, slow, fragile. |

So for now `--browser user` asks for the toggle once (and opens the settings
page for you when it is off), then shares the single consented connection
across every session so the dialog is seen once per browser.

## How this differs from `--auto-connect`

[`--auto-connect`](auto-connect.md) attaches the serve process itself to a
Chrome that must already be running with remote debugging on; discovery
failures are fatal at startup, every session opens its own CDP connection, and a
Chrome restart on another port needs a server restart. `--browser` starts
Chrome when needed, shares one connection across sessions, survives host and
Chrome restarts, and turns failures into actionable tool responses.
