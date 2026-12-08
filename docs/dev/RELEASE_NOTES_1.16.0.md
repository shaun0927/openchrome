# OpenChrome MCP 1.16.0

OpenChrome 1.16.0 adds Grok Build as a supported MCP host. There are no
runtime, protocol or tool changes from 1.15.0.

## New: Grok Build client

```bash
npm install -g openchrome-mcp
openchrome setup --client grok            # user scope: ~/.grok/config.toml
openchrome setup --client grok -s project # project scope: ./.grok/config.toml
grok mcp doctor openchrome
```

- `openchrome setup --client grok` registers OpenChrome through
  `grok mcp add openchrome -- openchrome serve ...`. Re-running it is
  idempotent: setup first runs `grok mcp remove --scope <scope> openchrome`,
  because `grok mcp remove` refuses when a name exists in both scopes.
- If the `grok` CLI is not installed, setup prints the
  `[mcp_servers.openchrome]` block to add by hand instead of failing silently.
- `openchrome config --client grok` prints the same TOML block.
- `openchrome update --client grok` refreshes the Grok Build registration
  after a package update.
- OpenChrome tools appear in Grok Build as `openchrome__<tool>`.

Command syntax follows the Grok Build MCP guide
(`xai-org/grok-build`, `docs/user-guide/07-mcp-servers.md`).

## Upgrading

No configuration changes are required for Claude Code, Codex CLI or
OpenCode. Requirements are unchanged from 1.15.0 (Node.js 20 or newer).

Pull request: [#1687](https://github.com/shaun0927/openchrome/pull/1687).
