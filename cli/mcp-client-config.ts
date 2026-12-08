export type SupportedMCPClient = 'claude' | 'codex' | 'opencode' | 'grok';
export type SetupScope = 'user' | 'project';

export type TopologyPreset = 'auto-elect' | 'single-owner' | 'broker-owner' | 'broker-client' | 'isolated' | 'ci-headless' | 'dev-profile';

export const HOST_CONFIG_MIGRATION_NOTE = 'Package updates do not rewrite existing MCP host registrations; rerun setup or edit host config, then restart the host to activate topology changes.';

export interface ServeArgOptions {
  autoLaunch?: boolean;
  dashboard?: boolean;
  port?: string | number;
  userDataDir?: string;
  profileDirectory?: string;
  launchMode?: string;
  topology?: TopologyPreset;
  autoElect?: boolean;
  broker?: boolean;
  connectBroker?: boolean;
  minimal?: boolean;
}

export interface MCPServerConfig {
  command: string;
  args: string[];
}

export interface MCPConfigDocument {
  mcpServers?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface OpenCodeLocalMCPServerConfig {
  type: 'local';
  command: string[];
  enabled?: boolean;
}

export interface OpenCodeConfigDocument {
  mcp?: Record<string, unknown>;
  [key: string]: unknown;
}

const SUPPORTED_CLIENTS: SupportedMCPClient[] = ['claude', 'codex', 'opencode', 'grok'];

export function getSupportedMCPClients(): SupportedMCPClient[] {
  return [...SUPPORTED_CLIENTS];
}

export function isSupportedMCPClient(value: string): value is SupportedMCPClient {
  return SUPPORTED_CLIENTS.includes(value as SupportedMCPClient);
}

export function getClientLabel(client: SupportedMCPClient): string {
  switch (client) {
    case 'claude':
      return 'Claude Code';
    case 'codex':
      return 'Codex CLI';
    case 'opencode':
      return 'OpenCode';
    case 'grok':
      return 'Grok Build';
  }
}

export function getServeArgs(options: ServeArgOptions = {}): string[] {
  const resolved = resolveTopologyOptions(options);
  const serveArgs = ['serve'];

  if (resolved.autoLaunch !== false) {
    serveArgs.push('--auto-launch');
  }

  if (resolved.autoElect === true) serveArgs.push('--auto-elect');
  if (resolved.minimal !== false) serveArgs.push('--minimal');
  if (resolved.autoElect === false) serveArgs.push('--no-auto-elect');
  if (resolved.broker) serveArgs.push('--broker');
  if (resolved.connectBroker) serveArgs.push('--connect-broker');

  if (resolved.port !== undefined) {
    serveArgs.push('--port', String(resolved.port));
  }

  if (resolved.userDataDir) {
    serveArgs.push('--user-data-dir', resolved.userDataDir);
  }

  if (resolved.profileDirectory) {
    serveArgs.push('--profile-directory', resolved.profileDirectory);
  }

  if (resolved.launchMode) {
    serveArgs.push('--launch-mode', resolved.launchMode);
  }

  if (resolved.dashboard) {
    serveArgs.push('--dashboard');
  }

  return serveArgs;
}

export function resolveTopologyOptions(options: ServeArgOptions = {}): ServeArgOptions {
  const next: ServeArgOptions = { ...options };
  switch (options.topology) {
    case 'broker-owner':
      next.autoLaunch = true;
      next.broker = true;
      break;
    case 'broker-client':
      next.autoLaunch = false;
      next.connectBroker = true;
      break;
    case 'single-owner':
      next.autoLaunch ??= true;
      next.autoElect ??= false;
      break;
    case 'auto-elect':
    case undefined:
      next.autoLaunch ??= true;
      if (next.autoLaunch !== false) next.autoElect ??= true;
      break;
    case 'isolated':
      next.port ??= 9223;
      next.userDataDir ??= '~/.openchrome/profiles/isolated';
      next.launchMode ??= 'isolated';
      break;
    case 'ci-headless':
      next.port ??= 9224;
      next.userDataDir ??= '~/.openchrome/profiles/ci';
      next.launchMode ??= 'isolated';
      break;
    case 'dev-profile':
      next.port ??= 9225;
      next.userDataDir ??= '~/.openchrome/profiles/dev';
      break;
  }
  return next;
}

export function getTopologyWarning(options: ServeArgOptions = {}): string | null {
  if (options.topology !== 'single-owner') return null;
  return `Topology note: --topology single-owner generates the legacy direct-owner config. Do not install the same direct config in multiple MCP clients at once; prefer the default auto-elect topology, choose --topology isolated, explicit --port + --user-data-dir, or the broker topology for shared profiles. ${HOST_CONFIG_MIGRATION_NOTE}`;
}

export function getCodexServerConfig(options: ServeArgOptions = {}): MCPServerConfig {
  return {
    command: 'openchrome',
    args: getServeArgs(options),
  };
}

export function getCodexSetupCommand(options: ServeArgOptions = {}): string[] {
  return ['mcp', 'add', 'openchrome', '--', 'openchrome', ...getServeArgs(options)];
}

export function formatCodexMCPServerConfigSnippet(serverName: string, serverConfig: MCPServerConfig): string {
  const quotedArgs = serverConfig.args.map((arg) => JSON.stringify(arg)).join(', ');
  return [
    `[mcp_servers.${serverName}]`,
    `command = ${JSON.stringify(serverConfig.command)}`,
    `args = [${quotedArgs}]`,
  ].join('\n');
}

export function getGrokServerConfig(options: ServeArgOptions = {}): MCPServerConfig {
  return {
    command: 'openchrome',
    args: getServeArgs(options),
  };
}

/**
 * Arguments for `grok mcp add`. Grok Build's CLI takes the server command after
 * `--` and writes a `[mcp_servers.<name>]` block to ~/.grok/config.toml (user
 * scope, default) or ./.grok/config.toml (`--scope project`).
 */
export function getGrokSetupCommand(scope: SetupScope = 'user', options: ServeArgOptions = {}): string[] {
  const args = ['mcp', 'add'];
  if (scope === 'project') args.push('--scope', 'project');
  return [...args, 'openchrome', '--', 'openchrome', ...getServeArgs(options)];
}

/**
 * `grok mcp remove` searches both scopes and refuses (exit 1) when a name exists
 * in both, so always pin the scope we are about to re-register.
 */
export function getGrokRemoveCommand(scope: SetupScope = 'user'): string[] {
  return ['mcp', 'remove', '--scope', scope, 'openchrome'];
}

/** Grok Build uses the same `[mcp_servers.<name>]` TOML shape as Codex CLI. */
export function formatGrokMCPServerConfigSnippet(serverName: string, serverConfig: MCPServerConfig): string {
  return formatCodexMCPServerConfigSnippet(serverName, serverConfig);
}

export function getClaudeManualServerConfig(options: ServeArgOptions = {}): MCPServerConfig {
  return {
    command: 'openchrome',
    args: getServeArgs(options),
  };
}

export function getOpenCodeServerConfig(options: ServeArgOptions = {}): OpenCodeLocalMCPServerConfig {
  return {
    type: 'local',
    command: ['openchrome', ...getServeArgs(options)],
  };
}

export function getClaudeSetupCommand(scope: SetupScope, options: ServeArgOptions = {}): string[] {
  return [
    'mcp',
    'add',
    'openchrome',
    '-s',
    scope,
    '--',
    'openchrome',
    ...getServeArgs(options),
  ];
}

export function upsertMCPServerConfig(
  document: MCPConfigDocument,
  serverName: string,
  serverConfig: MCPServerConfig
): MCPConfigDocument {
  const nextDocument: MCPConfigDocument = { ...document };
  const nextServers =
    document.mcpServers && typeof document.mcpServers === 'object' && !Array.isArray(document.mcpServers)
      ? { ...document.mcpServers }
      : {};

  nextServers[serverName] = serverConfig as unknown as Record<string, unknown>;
  nextDocument.mcpServers = nextServers;
  return nextDocument;
}

export function formatMCPServerConfigSnippet(
  serverName: string,
  serverConfig: MCPServerConfig
): string {
  return JSON.stringify(
    {
      mcpServers: {
        [serverName]: serverConfig,
      },
    },
    null,
    2
  );
}

export function upsertOpenCodeMCPServerConfig(
  document: OpenCodeConfigDocument,
  serverName: string,
  serverConfig: OpenCodeLocalMCPServerConfig
): OpenCodeConfigDocument {
  const nextDocument: OpenCodeConfigDocument = { ...document };
  const nextServers =
    document.mcp && typeof document.mcp === 'object' && !Array.isArray(document.mcp) ? { ...document.mcp } : {};

  nextServers[serverName] = serverConfig as unknown as Record<string, unknown>;
  nextDocument.mcp = nextServers;
  return nextDocument;
}

export function formatOpenCodeMCPServerConfigSnippet(
  serverName: string,
  serverConfig: OpenCodeLocalMCPServerConfig
): string {
  return JSON.stringify(
    {
      $schema: 'https://opencode.ai/config.json',
      mcp: {
        [serverName]: serverConfig,
      },
    },
    null,
    2
  );
}
