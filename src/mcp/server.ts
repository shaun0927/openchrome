/**
 * MCP Server - Implements MCP protocol with pluggable transports (stdio, HTTP)
 */

import { randomUUID } from 'crypto';
import * as path from 'path';
import { createRuntimeContract, validateRuntimeRequest } from './runtime-contract';
import {
  WorkspaceHandleRegistry,
  isWorkspaceHandle,
  type WorkspaceErrorCode,
} from './workspace-handles';
import { runToolAttempt, ToolAttemptError, currentAttemptSignal, drainAttemptCommands, runWithCommandScope } from '../core/deadline/tool-attempt';
import { BrowserOperations, BrowserAdmissionError, operationTargets } from '../core/browser-operations';
import {
  MCPRequest,
  MCPResponse,
  MCPResult,
  MCPError,
  MCPToolDefinition,
  ToolCapability,
  ToolHandler,
  ToolContext,
  ToolProgress,
  ToolRegistry,
  MCPErrorCodes,
} from '../types/mcp';
import { TOOL_ANNOTATIONS } from '../types/tool-annotations';
import { MCPTransport, createTransport } from '../transports/index';
import { SessionManager, getSessionManager } from '../session/manager';
import { Dashboard, getDashboard, ActivityTracker, getActivityTracker, OperationController } from '../dashboard/index.js';
import { usageGuideResource, getUsageGuideContent, MCPResourceDefinition } from '../resources/usage-guide';
import {
  skillGraphResourceTemplate,
  SKILL_GRAPH_RESOURCE_PREFIX,
  parseDomainFromUri,
  readSkillGraphResource,
} from '../resources/skill-graph';
import { HintEngine } from '../hints';
import { buildAutomationInsight, formatAutomationFallback, shouldInjectAutomationFallback } from '../hints/result-guidance';
import { getTaskDriftLedger } from '../core/task-ledger';
import { validateToolSchema } from './schema-validator';
import { formatAge } from '../utils/format-age';
import { formatError } from '../utils/format-error';
import { getCDPConnectionPool } from '../cdp/connection-pool';
import { getCDPClient, ConnectionEvent } from '../cdp/client';
import { getChromeLauncher } from '../chrome/launcher';
import { getChromePool } from '../chrome/pool';
import { ToolManifest, ToolEntry, ToolCategory } from '../types/tool-manifest';
import { DEFAULT_TOOL_EXECUTION_TIMEOUT_MS, DEFAULT_SESSION_INIT_TIMEOUT_MS, DEFAULT_SESSION_INIT_TIMEOUT_AUTO_LAUNCH_MS, DEFAULT_SESSION_INIT_TIMEOUT_CONSENT_MS, DEFAULT_RECONNECT_TIMEOUT_MS, DEFAULT_OPERATION_GATE_TIMEOUT_MS, DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS, DEFAULT_RATE_LIMIT_RPM } from '../config/defaults';
import { getPinnedAttachUserDataDir } from '../chrome/auto-connect-state';
import { createBudget, isLegacyBudgetMode } from '../core/deadline/budget';
import { SessionInitBudgetExhausted } from '../cdp/errors';
import { getGlobalEventLoopMonitor } from '../watchdog/event-loop-monitor';
import { getIdleState } from '../core/activity/idle-state';
import { SessionRateLimiter } from './rate-limiter';
import { getGlobalConfig } from '../config/global';
import { getToolTier, ToolTier } from '../config/tool-tiers';
import { getMetricsCollector, withTenantLabel } from '../core/metrics/collector';
import { logAuditEntry } from '../security/audit-logger';
import {
  assertFilePathAllowedByMcpRoots,
  assertUrlAllowedByMcpRoots,
  getSessionMcpRoots,
  parseMcpRoots,
  setSessionMcpRoots,
  type ParsedMcpRoots,
} from '../security/mcp-roots';
import { isMcpInputRequiredError } from '../errors/mcp-input-required';
import { isClientDisconnect } from '../errors/abort';
import { setLogSender, type LogLevel, logLevelSetErrorOrNull } from '../utils/log';
import { isAllowed, requiredScope } from '../auth/scope-policy';
import type { Principal } from '../auth/api-key-types';
import { getVersion } from '../core/version';
import { isTimeoutError } from '../errors/timeout';
import { OpenChromeConnectionError } from '../errors/connection';
import { getTaskJournal } from '../journal/task-journal';
import { getDashboardState } from '../dashboard/state';
import { getActionRecorder } from '../recording/action-recorder';
import { extractTaskId, getTaskStore, recordTaskToolCall } from '../core/task-ledger';
import {
  substituteSecrets,
  redactSecrets,
  redactSecretString,
  MissingSecretError,
  getSecretStore,
} from '../core/secrets';
import { isCodegenEnabled, recordCodegenStep } from '../core/codegen';
import { currentRequestContext, runWithRequestContext, generateRequestId } from '../core/observability/request-id';
import type { McpServerMetadata, TransportMessageContext } from '../transports';
import { RecoveryTrajectoryLedger, scoreFromToolResult, summarizeResult, type RecoveryResultStatus } from '../recovery';
import { redactPredicateSource } from '../core/trace/redactor';
import { getLifecycleBus, type LifecycleEvent, type Unsubscribe } from '../core/lifecycle';
import {
  LIVE_RESOURCE_TEMPLATES,
  ResourceRpcError,
  assertLiveResourceAccess,
  liveResourceDefinitions,
  readLiveResource,
  sessionStateUri,
  sessionTabsUri,
  journalUri,
  recordingUri,
  parseLiveResourceUri,
} from '../resources/live-state';
import { LOCAL_SUBSCRIPTION_KEY, ResourceSubscriptionManager } from '../resources/subscriptions';
import {
  buildInvalidJsonRpcRequestResponse,
  extractPrincipalAndScrub,
  isInitializedNotification,
  isJsonRpcNotification,
  isServerToClientResponseMessage,
} from './request-ingress';
export { estimateOutputTokensFromChars, extractCacheStatus } from './output-observability';
import { estimateOutputTokensFromChars, extractCacheStatus } from './output-observability';
import { isRunHarnessEnabled } from '../run-harness/flags';
import { extractRunId, getRunStore } from '../run-harness/store';
import { shouldInitializeBrowserSession } from './session-init-policy';
import { getAssertEvidenceStore } from '../core/contracts/assert-evidence-store';
import { DEFAULT_TENANT_ID } from '../tenant/types';
import { isTenantScopedPrincipal, resolveEffectiveTenantId } from '../auth/tenant-principal';

const MCP_TRANSPORT_SESSION_PREFIX = 'mcp-';

/**
 * Process-wide tools that never act on a browser session's state, so modern
 * schemas do not offer them a workspace argument.
 */
const WORKSPACE_INDEPENDENT_TOOLS = new Set([
  'oc_workspace',
  'expand_tools',
  'oc_stop',
  'oc_reap_orphans',
  'oc_profile_status',
  'oc_connection_health',
  'oc_doctor_report',
  'oc_get_connection_info',
  'list_profiles',
  'oc_normalize_action',
  'oc_policy',
  'oc_copy_to_clipboard',
  'oc_open_host_settings',
  'oc_totp_generate',
]);
const DEFAULT_DRAIN_DEADLINE_MS = 10_000;

/** How long a replaced process lets running tool calls finish. */
export function parseDrainDeadlineMs(raw = process.env.OPENCHROME_DRAIN_TIMEOUT_MS): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_DRAIN_DEADLINE_MS;
}
/** Roots scope of the single local (stdio) client, which has no MCP session id. */
const LOCAL_ROOTS_SCOPE = 'stdio';

function implicitBrowserSessionId(mcpSessionId: string | undefined): string | undefined {
  return mcpSessionId ? `${MCP_TRANSPORT_SESSION_PREFIX}${mcpSessionId}` : undefined;
}

function redactToolArgsForTelemetry(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
  if (toolName === 'wait_for' && args.type === 'function' && typeof args.value === 'string') {
    return { ...args, value: redactPredicateSource(args.value) };
  }
  if (toolName !== 'act' || !('variables' in args)) {
    return args;
  }
  return { ...args, variables: '[redacted]' };
}

function extractNetworkRootCandidateUrls(toolName: string, args: Record<string, unknown>): string[] {
  const out: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === 'string' && value.length > 0) out.push(value);
  };
  switch (toolName) {
    case 'navigate':
    case 'tabs_create':
    case 'crawl':
      push(args.url);
      break;
    case 'crawl_sitemap':
      push(args.url);
      push(args.sitemap_url);
      break;
    case 'request_intercept': {
      const rules = Array.isArray(args.rules) ? args.rules : [];
      for (const rule of rules) {
        if (!rule || typeof rule !== 'object') continue;
        const pattern = (rule as { pattern?: unknown }).pattern;
        if (typeof pattern === 'string' && /^https:\/\//i.test(pattern)) push(pattern);
      }
      break;
    }
    default:
      break;
  }
  return out;
}

function extractFileRootCandidatePaths(toolName: string, args: Record<string, unknown>): string[] {
  const out: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === 'string' && value.length > 0) out.push(value);
  };
  switch (toolName) {
    case 'page_pdf':
    case 'page_screenshot':
      push(args.path);
      break;
    default:
      break;
  }
  return out;
}


/** Recording tools excluded from session recording to prevent infinite loops */
const SKIP_RECORDING_TOOLS = new Set([
  'oc_recording_start',
  'oc_recording_stop',
  'oc_recording_list',
  'oc_recording_status',
  'oc_recording_export',
]);

/**
 * Summarize an MCPResult for journal recording, stripping injected hint text.
 *
 * The MCP server injects proactive hint text into both `_hint` and
 * `content[]`. This function returns only the "real" content text (the first
 * non-hint item), so the journal entry accurately reflects what the tool
 * actually returned rather than the augmented hint.
 */
export function summarizeMcpResultForJournal(result: MCPResult): string | undefined {
  const content = result.content;
  if (!Array.isArray(content)) return undefined;
  const injectedHint = typeof (result as Record<string, unknown>)._hint === 'string'
    ? String((result as Record<string, unknown>)._hint).trim()
    : undefined;

  const textItems = content
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text!.trim());

  if (textItems.length === 0) return undefined;

  // If a hint was injected, skip any content item whose trimmed text matches it.
  const filtered = injectedHint
    ? textItems.filter((t) => t !== injectedHint)
    : textItems;

  return filtered[0] ?? textItems[0];
}

function stringifyResultPayload(result: MCPResult): string {
  try {
    return JSON.stringify(result);
  } catch {
    return Array.isArray(result.content)
      ? result.content.map((c) => c.text ?? c.data ?? '').join('')
      : '';
  }
}

/**
 * Detect if an error is a Chrome/CDP connection error that may be recoverable
 * by reconnecting to the browser.
 */
export function isConnectionError(error: unknown): boolean {
  if (error instanceof OpenChromeConnectionError) return true;
  const message = formatError(error);
  const patterns = [
    'not connected to chrome',
    'call connect() first',
    'connection closed',
    'protocol error',
    'target closed',
    'session closed',
    'websocket is not open',
    'websocket connection closed',
    'browser has disconnected',
    'browser disconnected',
    'execution context was destroyed',
    'cannot find context with specified id',
    'inspected target navigated or closed',
    'cdpsession connection closed',
    'puppeteer.connect() timed out',
    'session initialization timed out',
  ];
  const lowerMessage = message.toLowerCase();
  return patterns.some(pattern => lowerMessage.includes(pattern));
}

const RUN_HARNESS_LONG_TASK_TOOLS = new Set([
  'execute_plan',
  'crawl',
  'crawl_sitemap',
  'batch_paginate',
  'batch_execute',
]);

/** Tools that may legitimately block the event loop longer than the normal fatal threshold. */
const HEAVY_TOOLS = new Set(['computer', 'read_page', 'query_dom', 'cookies', 'javascript_tool']);

// State-stable tools called at high frequency — skip session/profile decorators
// to save ~50 tokens per call. These tools either don't mutate session/page
// state, or any mutation is implicit in the user's next call (so resumability
// metadata isn't load-bearing here). javascript_tool is intentionally excluded:
// it executes arbitrary JS and can mutate state in ways the agent needs the
// session/profile context to recover from.
const STATE_STABLE_HIGH_FREQ_TOOLS = new Set([
  'read_page',
  'query_dom',
  'find',
  'inspect',
  'wait_for',
  'page_content',
  'tabs_context',
  'oc_progress_status',
]);

/**
 * Clients known to support notifications/tools/list_changed.
 * Progressive disclosure (tiered tools) is only enabled for these clients.
 * Unknown clients get all tools exposed immediately.
 */
const PROGRESSIVE_DISCLOSURE_CLIENTS = new Set([
  'claude-code',
  'claude',
  'cursor',
  'vscode',
  'windsurf',
  'cline',
  'zed',
  'continue',
  'opencode',
]);

const RECONNECTION_GUIDANCE =
  '\n\nThe browser connection was lost. Use tabs_context to inspect live targets. ' +
  'A mutating operation may already have executed; verify its outcome before retrying.';

/**
 * Secrets substitution whitelist (#834).
 *
 * Single chokepoint for `${SECRET:NAME}` → real-value substitution. Each
 * entry below describes a tool argument path that legitimately needs the
 * raw secret value (typing it into the page, setting it as a cookie, etc.).
 * Every other argument is passed through unchanged so secrets never leak
 * into ad-hoc fields a tool might log or echo.
 *
 * Adding a site is intentionally hand-rolled (not config-driven): a new
 * whitelist entry must be justified against the P3 contract in review.
 */
function applySecretWhitelist(
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  // Short-circuit when --secrets is unset and no secrets are loaded. The
  // substituter still has to scan strings for unknown `${SECRET:NAME}`
  // tokens (MISSING_SECRET semantics survive even without a loaded store),
  // so we always at least probe.
  const store = getSecretStore();
  const out: Record<string, unknown> = { ...args };
  switch (toolName) {
    case 'form_input': {
      if (typeof out.value === 'string') {
        out.value = substituteSecrets(out.value as string, store);
      }
      break;
    }
    case 'fill_form': {
      const fields = out.fields;
      if (Array.isArray(fields)) {
        out.fields = fields.map((f) => {
          if (f && typeof f === 'object' && typeof (f as Record<string, unknown>).value === 'string') {
            return {
              ...(f as Record<string, unknown>),
              value: substituteSecrets((f as Record<string, unknown>).value as string, store),
            };
          }
          return f;
        });
      }
      break;
    }
    case 'interact': {
      if (out.action === 'type' && typeof out.text === 'string') {
        out.text = substituteSecrets(out.text as string, store);
      }
      break;
    }
    case 'javascript_tool': {
      if (typeof out.expression === 'string') {
        out.expression = substituteSecrets(out.expression as string, store);
      }
      break;
    }
    case 'cookies': {
      // `cookies` is a multi-action tool; only the `set` action's value
      // payload is whitelisted.
      const action = out.action;
      if (action === 'set') {
        // Single cookie shape: { name, value, ... } at the top level.
        if (typeof out.value === 'string') {
          out.value = substituteSecrets(out.value as string, store);
        }
        // Batched cookies: { cookies: [{ name, value, ... }] }.
        const list = out.cookies;
        if (Array.isArray(list)) {
          out.cookies = list.map((c) => {
            if (c && typeof c === 'object' && typeof (c as Record<string, unknown>).value === 'string') {
              return {
                ...(c as Record<string, unknown>),
                value: substituteSecrets((c as Record<string, unknown>).value as string, store),
              };
            }
            return c;
          });
        }
      }
      break;
    }
    case 'http_auth': {
      if (typeof out.password === 'string') {
        out.password = substituteSecrets(out.password as string, store);
      }
      break;
    }
    default:
      // Non-whitelisted tool: pass through unchanged. Secrets present in
      // those arguments would never reach the page anyway, but we also do
      // NOT scan them — that would surprise agents passing literal
      // `${SECRET:...}` strings into unrelated fields.
      break;
  }
  return out;
}

export interface MCPServerOptions {
  dashboard?: boolean;
  dashboardRefreshInterval?: number;
  initialToolTier?: ToolTier;
  /**
   * Registration-only mode for manifest introspection. Skips session wiring,
   * resources, runtime telemetry, journals, and other persistent state.
   */
  manifestOnly?: boolean;
  /**
   * Capability filter derived from --tools-only / --disable-tools CLI flags.
   * When set, only tools whose `capability` is in this set are exposed.
   * When undefined, all capabilities are exposed (default, P2-compliant).
   */
  capabilityFilter?: Set<ToolCapability>;
}


const TASK_ENVELOPE_BROWSER_TOOLS = new Set([
  'navigate',
  'read_page',
  'find',
  'interact',
  'act',
  'fill_form',
  'form_input',
  'computer',
  'page_screenshot',
  'tabs_context',
  'tabs_list',
  'tabs_get',
  'inspect',
  'vision_find',
  'oc_assert',
]);

function taskEnvelopeIdForTool(toolName: string, args: Record<string, unknown>): string | undefined {
  if (!TASK_ENVELOPE_BROWSER_TOOLS.has(toolName)) return undefined;
  return extractTaskId(args);
}

export class MCPServer {
  private readonly runtimeContract = createRuntimeContract();
  /** Server-minted browser workspace handles for stateless requests. */
  private readonly workspaces = new WorkspaceHandleRegistry(this.runtimeContract.runtimeId, {
    // A person may hold a tab for longer than the idle window; keep the
    // agent's way back into that workspace while they do.
    isProtected: record => this.browserOperations.hasHandoff(record.browserSessionId),
  });
  private workspaceSweepTimer: ReturnType<typeof setInterval> | null = null;

  getRuntimeContract(): ReturnType<typeof createRuntimeContract> {
    return this.runtimeContract;
  }

  private tools: Map<string, ToolRegistry> = new Map();
  private resources: Map<string, MCPResourceDefinition> = new Map();
  private resourceSubscriptions = new ResourceSubscriptionManager();
  private liveResourceLifecycleUnsubscribe: Unsubscribe | null = null;
  private manifestVersion: number = 1;
  private sessionManager: SessionManager;
  private transport: MCPTransport | null = null;
  private readonly attachedTransports: MCPTransport[] = [];
  /** The single local client (stdio), when this process serves one. */
  private localTransport: MCPTransport | null = null;
  /** Transports that address clients by MCP session (HTTP). */
  private readonly sessionTransports: MCPTransport[] = [];
  private dashboard: Dashboard | null = null;
  private activityTracker: ActivityTracker | null = null;
  private operationController: OperationController | null = null;
  private hintEngine: HintEngine | null = null;
  private recoveryLedger: RecoveryTrajectoryLedger | null = null;
  private options: MCPServerOptions;
  private profileWarningShown = false;
  private readonly defaultDisclosure = { tier: 1 as ToolTier, listChanged: true, detected: false };
  /**
   * Shared by HTTP requests that carry no Mcp-Session-Id. They cannot receive
   * tools/list_changed, so they start from the configured tier (or all tools)
   * and never touch the local stdio client's disclosure state.
   */
  private sessionlessHttpDisclosure: { tier: ToolTier; listChanged: boolean; detected: boolean } | null = null;
  private readonly disclosureBySession = new Map<string, { tier: ToolTier; listChanged: boolean; detected: boolean }>();
  private disclosureState(): { tier: ToolTier; listChanged: boolean; detected: boolean } {
    const context = currentRequestContext();
    const id = context?.mcpSessionId;
    // The modern protocol has no session in which hidden tool-list history can
    // live: tools/list MUST NOT vary per connection. Expose the complete
    // capability- and authorization-filtered registry on every request.
    if (context?.protocolEra === 'modern') {
      return { tier: 3, listChanged: false, detected: true };
    }
    // An HTTP request without a transport session has no channel for
    // tools/list_changed and must not mutate the local client's disclosure.
    if (!id && context?.channel === 'http') {
      this.sessionlessHttpDisclosure ??= { tier: this.options?.initialToolTier ?? 3, listChanged: false, detected: true };
      return this.sessionlessHttpDisclosure;
    }
    if (!id) return this.defaultDisclosure;
    let state = this.disclosureBySession.get(id);
    if (!state) {
      state = { tier: this.options?.initialToolTier ?? 1, listChanged: true, detected: false };
      this.disclosureBySession.set(id, state);
    }
    return state;
  }
  private get exposedTier(): ToolTier { return this.disclosureState().tier; }
  private set exposedTier(value: ToolTier) { this.disclosureState().tier = value; }
  private get clientSupportsListChanged(): boolean { return this.disclosureState().listChanged; }
  private set clientSupportsListChanged(value: boolean) { this.disclosureState().listChanged = value; }
  /** Active capability filter. undefined = no filter (all capabilities exposed). */
  private capabilityFilter: Set<ToolCapability> | undefined;
  private get clientDetected(): boolean { return this.disclosureState().detected; }
  private set clientDetected(value: boolean) { this.disclosureState().detected = value; }
  private heartbeatIdleTimer: NodeJS.Timeout | null = null;
  private stopPromise: Promise<void> | null = null;
  private rateLimiter: SessionRateLimiter | null = null;
  /**
   * Per-session tenant binding for authenticated principals and explicit
   * transport/header tenants. The first validated caller claims the session;
   * later tools/call requests from a different tenant are rejected. The same
   * binding supplies the evidence owner when SessionManager emits a default
   * tenant during TTL or shutdown cleanup. Disabled/legacy calls without an
   * explicit request tenant and stdio calls remain unbound for compatibility.
   */
  private sessionTenants: Map<string, string> = new Map();
  /**
   * Timer that periodically reclaims idle rate-limit buckets. Required because
   * tenant-keyed buckets (used in api-key mode) are shared across sessions, so
   * the per-session DELETE /mcp cleanup hook cannot be used to evict them —
   * without this sweep, the bucket map would grow unbounded with each new
   * tenant seen over process lifetime.
   */
  private rateLimiterSweepTimer: NodeJS.Timeout | null = null;

  /**
   * Pending server→client request resolvers, keyed by JSON-RPC id string
   * (#960). Populated by `requestFromClient`; drained by the response fork
   * at the top of `handleMessage` and by `rejectAllPendingS2cRequests` on
   * connection close.
   */
  private pendingClientRequests: Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      signal?: AbortSignal;
      signalListener?: () => void;
      mcpSessionId?: string;
    }
  > = new Map();
  /** Monotonic counter — prefixed `oc-s2c-` cannot collide with client ids. */
  private nextS2cRequestId = 1;
  /**
   * Capabilities the client declared in `initialize` (#960). Downstream
   * features (roots #880, sampling #876, elicitation #877) check this cache
   * before issuing a server→client request and fall back when absent.
   */
  private clientCapabilities: { roots?: object; sampling?: object; elicitation?: object } = {};
  private clientCapabilitiesBySession: Map<string, { roots?: object; sampling?: object; elicitation?: object }> = new Map();

  constructor(sessionManager?: SessionManager, options: MCPServerOptions = {}) {
    this.sessionManager = sessionManager || (
      options.manifestOnly ? {} as SessionManager : getSessionManager()
    );
    this.options = options;

    if (options.initialToolTier) {
      this.exposedTier = options.initialToolTier;
    }

    if (options.capabilityFilter) {
      this.capabilityFilter = options.capabilityFilter;
    }

    if (options.manifestOnly) {
      return;
    }

    // Release the tenant binding as soon as the underlying session is
    // destroyed (tool-triggered cascade, cleanup-on-shutdown, etc.) rather
    // than waiting for the periodic sweep. This is the authoritative signal
    // — sessionTenants is always keyed by the same sessionId space that
    // sessionManager uses, unlike the transport's Mcp-Session-Id.
    if (typeof this.sessionManager.addEventListener === 'function') {
      this.sessionManager.addEventListener((event) => {
        if (event.targetId && (event.type === 'session:target-removed' || event.type === 'session:target-closed')) {
          this.browserOperations.removeTarget(event.targetId);
        }
        if (event.type === 'session:deleted') {
          const boundTenantId = this.sessionTenants.get(event.sessionId);
          this.sessionTenants.delete(event.sessionId);
          getTaskDriftLedger().cleanupSession(event.sessionId);
          const ownerTenantId = boundTenantId ?? event.tenantId;
          if (ownerTenantId) {
            this.evictAssertEvidenceBestEffort(
              event.sessionId,
              ownerTenantId,
              'session lifecycle deletion',
            );
          }
        } else if ((event.type === 'session:target-closed' || event.type === 'session:target-removed') && event.sessionId && event.targetId) {
          getTaskDriftLedger().cleanupTab(event.sessionId, event.targetId);
        }
      });
    }

    // Register built-in resources
    this.registerResource(usageGuideResource);
    this.registerResource(skillGraphResourceTemplate);

    this.wireLiveResourceUpdateEmitters();

    // Initialize dashboard if enabled
    if (options.dashboard) {
      this.initDashboard();
    }

    // Always-on activity tracking (uses singleton, shared with dashboard if enabled)
    if (!this.activityTracker) {
      this.activityTracker = getActivityTracker();
    }
    this.activityTracker.enableFileLogging(
      path.join(process.cwd(), '.openchrome', 'timeline')
    );

    // Initialize hint engine with logging and adaptive learning
    const hintsDir = path.join(process.cwd(), '.openchrome', 'hints');
    this.hintEngine = new HintEngine(this.activityTracker);
    this.hintEngine.enableLogging(hintsDir);
    this.hintEngine.enableLearning(hintsDir);
    this.hintEngine.enableRecoveryFeedback(path.join(process.cwd(), '.openchrome', 'recovery-feedback'));

    // Initialize passive recovery trajectory ledger (#1017). Default-on with the
    // existing .openchrome harness logs; set OPENCHROME_RECOVERY_LEDGER=0 to disable.
    if (process.env.OPENCHROME_RECOVERY_LEDGER !== '0') {
      this.recoveryLedger = new RecoveryTrajectoryLedger({
        dirPath: path.join(process.cwd(), '.openchrome', 'recovery'),
      });
    }

    // Initialize task journal
    getTaskJournal().init().catch((err: unknown) => {
      console.error('[MCPServer] Task journal init failed:', err);
    });

    // Initialize rate limiter if configured (0 = disabled)
    const rateLimitRpm = parseInt(process.env.OPENCHROME_RATE_LIMIT_RPM || '', 10) || DEFAULT_RATE_LIMIT_RPM;
    if (rateLimitRpm > 0) {
      this.rateLimiter = new SessionRateLimiter(rateLimitRpm);
      console.error(`[MCPServer] Rate limiter: ${rateLimitRpm} requests/min per session`);
    }

    // Wire the structured-logging sender (#870). After this point, calls to
    // `log.info / log.warning / log.error / log.debug` from anywhere in the
    // codebase will emit `notifications/message` to connected clients (at or
    // above the active level) AND mirror error-level events to stderr.
    setLogSender((level: LogLevel, logger: string, data: Record<string, unknown>) => {
      // SDK-served requests log through the request context; the SDK applies
      // the request's own log level (modern) or logging/setLevel (legacy).
      const sdkLogger = currentRequestContext()?.logClient;
      if (sdkLogger) {
        void sdkLogger(level, logger, data).catch((error) => {
          console.error('[MCPServer] request-scoped log notification failed:', error);
        });
        return;
      }
      this.sendNotification('notifications/message', { level, logger, data });
    });
  }

  /**
   * Register a resource
   */
  registerResource(resource: MCPResourceDefinition): void {
    this.resources.set(resource.uri, resource);
  }

  /**
   * Initialize the dashboard
   */
  private initDashboard(): void {
    this.dashboard = getDashboard({
      enabled: true,
      refreshInterval: this.options.dashboardRefreshInterval || 100,
    });
    this.dashboard.setSessionManager(this.sessionManager);
    this.activityTracker = this.dashboard.getActivityTracker();
    this.operationController = this.dashboard.getOperationController();

    // Handle quit event
    this.dashboard.on('quit', () => {
      console.error('[MCPServer] Dashboard quit requested');
      this.stop().then(() => {
        process.exit(0);
      }).catch((err) => {
        console.error('[MCPServer] Shutdown error:', err);
        process.exit(1);
      });
    });

    // Handle delete session event
    this.dashboard.on('delete-session', async (sessionId: string) => {
      try {
        await this.sessionManager.deleteSession(sessionId);
        console.error(`[MCPServer] Session ${sessionId} deleted via dashboard`);
      } catch (error) {
        console.error(`[MCPServer] Failed to delete session: ${error}`);
      }
    });
  }

  /**
   * Register a tool
   */
  registerTool(
    name: string,
    handler: ToolHandler,
    definition: MCPToolDefinition,
    options?: { timeoutRecoverable?: boolean }
  ): void {
    validateToolSchema(name, definition.inputSchema);
    // Compile-time enforcement: MCPToolDefinition makes `annotations`
    // required, so reaching this point guarantees the field is present.
    // (No runtime guard here — the test suite registers synthetic dummy
    // tools with dynamic names that don't appear in TOOL_ANNOTATIONS, and
    // those legitimately bring their own inline annotations.)
    const guarded: ToolHandler = async (sessionId, args, context) => runWithCommandScope(async () => {
      if (context?.signal?.aborted || currentAttemptSignal()?.aborted) throw new ToolAttemptError('TOOL_CANCELLED', 'not_started');
      if (name === 'oc_browser_control') return handler(sessionId, args, context);
      const customPredicate = name === 'wait_for' && args.type === 'function';
      const broadScope = customPredicate || ['javascript_tool', 'batch_execute', 'execute_plan', 'cookies', 'storage', 'worker', 'oc_stop'].includes(name);
      const finish = this.browserOperations.begin(sessionId, broadScope ? [] : operationTargets(args), name, customPredicate || definition.annotations?.readOnlyHint !== true);
      try {
        const result = await handler(sessionId, args, context);
        await drainAttemptCommands();
        finish(!result.isError);
        return result;
      } catch (error) {
        await drainAttemptCommands();
        finish(false);
        throw error;
      }
    });
    this.tools.set(name, { name, handler: guarded, definition, ...options });
    this.manifestVersion++;
  }

  readonly browserOperations = new BrowserOperations();
  private readonly toolCancellations = new Map<string, AbortController>();
  /** Set once the process is being replaced: no new tool calls start. */
  private draining = false;
  private drainPromise: Promise<{ completed: number; cancelled: number }> | null = null;

  /**
   * Prepare this process for replacement. New tool calls are refused as not
   * started (safe to retry against the next process); calls already running
   * get until the deadline to finish and are then cancelled, which reports
   * their outcome as unknown so clients re-observe instead of replaying.
   */
  drain(options: { deadlineMs?: number } = {}): Promise<{ completed: number; cancelled: number }> {
    // Every shutdown path may call this; the first call decides the deadline.
    this.drainPromise ??= this.drainInFlight(options);
    return this.drainPromise;
  }

  private async drainInFlight(options: { deadlineMs?: number }): Promise<{ completed: number; cancelled: number }> {
    this.draining = true;
    const deadlineMs = options.deadlineMs ?? parseDrainDeadlineMs();
    const inFlight = this.toolCancellations.size;
    const settle = async (limitMs: number): Promise<boolean> => {
      const until = Date.now() + limitMs;
      while (this.toolCancellations.size > 0 && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return this.toolCancellations.size === 0;
    };
    if (await settle(deadlineMs)) return { completed: inFlight, cancelled: 0 };
    const cancelled = this.toolCancellations.size;
    for (const controller of this.toolCancellations.values()) {
      controller.abort(new ToolAttemptError('TOOL_CANCELLED', 'unknown'));
    }
    // Short budgets (SIGHUP) get a proportionally short grace for the
    // cancelled calls to report back.
    await settle(Math.min(2_000, Math.max(250, Math.floor(deadlineMs / 4))));
    console.error(`[MCPServer] drain: ${inFlight - cancelled} call(s) completed, ${cancelled} cancelled at the ${deadlineMs}ms deadline`);
    return { completed: inFlight - cancelled, cancelled };
  }

  get isDraining(): boolean {
    return this.draining;
  }

  private drainingResult(): MCPResult {
    return {
      content: [{
        type: 'text',
        text: 'SERVER_DRAINING: this OpenChrome process is being replaced and did not start the call. Reconnect, rediscover the server (a new runtimeId), open a new workspace, and retry.',
      }],
      structuredContent: {
        execution: 'not_started',
        code: 'SERVER_DRAINING',
        retryAllowed: true,
        runtimeId: this.runtimeContract.runtimeId,
      },
      isError: true,
    };
  }

  /**
   * Key under which an in-flight request can be cancelled by
   * notifications/cancelled: its MCP session, or the local stdio client.
   * HTTP requests without a session (all 2026-07-28 traffic and sessionless
   * legacy calls) are cancelled only by closing their own HTTP exchange, so
   * they get a unique key that no other client's JSON-RPC id can collide
   * with or cancel.
   */
  private cancellationKey(id: unknown, context?: TransportMessageContext): string {
    const current = currentRequestContext();
    const mcpSessionId = context?.mcpSessionId ?? current?.mcpSessionId;
    if (!mcpSessionId && (context?.channel ?? current?.channel) === 'http') {
      return JSON.stringify(['http', randomUUID(), id]);
    }
    return JSON.stringify([mcpSessionId ?? 'stdio', id]);
  }

  /**
   * Expand tool exposure to include a higher tier.
   * Sends tools/list_changed notification so clients re-fetch the tool list.
   */
  public expandToolTier(tier: ToolTier): void {
    if (tier > this.exposedTier) {
      this.exposedTier = tier;
      // Only notify clients that support listChanged — unknown clients already have all tools
      if (this.clientSupportsListChanged) {
        this.sendNotification('notifications/tools/list_changed');
      }
    }
  }

  /**
   * Send a JSON-RPC notification (no id, no response expected)
   */
  private sendNotification(method: string, params?: Record<string, unknown>): void {
    const notification = {
      jsonrpc: '2.0' as const,
      method,
      ...(params ? { params } : {}),
    };
    this.deliverToRequester(notification as unknown as MCPResponse);
  }

  /**
   * Deliver a server-originated message to the client that issued the active
   * request. HTTP requests without an MCP session have no stream, and
   * messages outside any request belong only to the local stdio client; in
   * neither case may a message fall back to another client's channel.
   */
  private deliverToRequester(message: MCPResponse): boolean {
    const context = currentRequestContext();
    if (context?.mcpSessionId) return this.deliverToSession(context.mcpSessionId, message);
    if (context?.channel === 'http') return false;
    return this.deliverLocal(message);
  }

  private deliverToSession(mcpSessionId: string, message: MCPResponse): boolean {
    let delivered = false;
    for (const transport of this.sessionTransports) {
      if (transport.sendToSession?.(mcpSessionId, message)) delivered = true;
    }
    return delivered;
  }

  private deliverLocal(message: MCPResponse): boolean {
    if (!this.localTransport) return false;
    this.localTransport.send(message);
    return true;
  }

  /** Content-free change events are the only messages sent to every client. */
  private broadcast(message: MCPResponse): void {
    this.localTransport?.send(message);
    for (const transport of this.sessionTransports) transport.send(message);
  }

  /** Routes resource events through the same per-client delivery rules. */
  private readonly resourceEventTransport = {
    send: (message: MCPResponse): void => this.broadcast(message),
    sendToSession: (sessionKey: string, message: MCPResponse): boolean => (
      sessionKey === LOCAL_SUBSCRIPTION_KEY
        ? this.deliverLocal(message)
        : this.deliverToSession(sessionKey, message)
    ),
  } as unknown as MCPTransport;

  /**
   * Server→client request/response primitive (#960).
   *
   * Allocates a unique request id (prefixed `oc-s2c-` so it cannot collide
   * with client-allocated ids), serializes the request via the existing
   * `sendResponse` path, and registers a one-shot resolver. The transport
   * delivers the JSON-RPC envelope; the response is matched back to the
   * resolver in `handleMessage` (response fork) before the regular
   * client-request validation runs.
   *
   * Failure modes (rejection):
   *   - `timeoutMs` elapses → `Error('s2c_timeout:<method>')`.
   *   - `signal` fires → `Error('s2c_aborted')`.
   *   - Connection closes (`close()` / transport teardown) →
   *     `Error('s2c_aborted:connection_closed')`.
   *   - Client returns a JSON-RPC `error` → `Error(error.message)`.
   *
   * Concurrent in-flight requests are independent — no head-of-line blocking.
   */
  protected async requestFromClient<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    const context = currentRequestContext();
    const mcpSessionId = context?.mcpSessionId;
    if (!mcpSessionId && context?.channel === 'http') {
      // Without an MCP session there is no stream to carry the request, and
      // broadcasting it would let another client read and answer it.
      return Promise.reject(new Error(`s2c_unavailable:no_session:${method}`));
    }
    const id = `oc-s2c-${this.nextS2cRequestId++}`;
    const timeoutMs = options?.timeoutMs ?? 30_000;
    return new Promise<T>((resolve, reject) => {
      const cleanup = (): void => {
        const entry = this.pendingClientRequests.get(id);
        if (!entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.signal && entry.signalListener) {
          entry.signal.removeEventListener('abort', entry.signalListener);
        }
        this.pendingClientRequests.delete(id);
      };

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`s2c_timeout:${method}`));
      }, timeoutMs);

      let signalListener: (() => void) | undefined;
      if (options?.signal) {
        if (options.signal.aborted) {
          clearTimeout(timer);
          reject(new Error('s2c_aborted'));
          return;
        }
        signalListener = (): void => {
          cleanup();
          reject(new Error('s2c_aborted'));
        };
        options.signal.addEventListener('abort', signalListener, { once: true });
      }

      this.pendingClientRequests.set(id, {
        resolve: (value: unknown) => {
          cleanup();
          resolve(value as T);
        },
        reject: (err: Error) => {
          cleanup();
          reject(err);
        },
        timer,
        signal: options?.signal,
        signalListener,
        mcpSessionId,
      });

      const request = {
        jsonrpc: '2.0' as const,
        id,
        method,
        ...(params ? { params } : {}),
      };
      try {
        if (!this.deliverToRequester(request as unknown as MCPResponse)) {
          cleanup();
          reject(new Error(mcpSessionId ? 's2c_aborted:connection_closed' : `s2c_unavailable:no_client:${method}`));
          return;
        }
      } catch (sendErr) {
        cleanup();
        reject(sendErr instanceof Error ? sendErr : new Error(String(sendErr)));
      }
    });
  }

  private getCurrentClientCapabilities(): { roots?: object; sampling?: object; elicitation?: object } {
    const context = currentRequestContext();
    const requestCapabilities = context?.clientCapabilities;
    if (requestCapabilities) {
      return {
        ...(requestCapabilities.roots !== undefined ? { roots: requestCapabilities.roots } : {}),
        ...(requestCapabilities.sampling !== undefined ? { sampling: requestCapabilities.sampling } : {}),
        ...(requestCapabilities.elicitation !== undefined ? { elicitation: requestCapabilities.elicitation } : {}),
      };
    }
    if (context?.mcpSessionId) {
      return this.clientCapabilitiesBySession.get(context.mcpSessionId) ?? {};
    }
    // The process-wide cache belongs to the local stdio client only.
    if (context?.channel === 'http') return {};
    return this.clientCapabilities;
  }

  /**
   * The client-request bridge for the active request: the SDK boundary
   * supplies one per request (legacy server->client request or modern MRTR);
   * the sessionful legacy HTTP path uses the server's own primitive.
   */
  private getCurrentRequestClient(): NonNullable<ToolContext['requestClient']> {
    const context = currentRequestContext();
    if (context?.backgroundTask) {
      return async (method: string) => {
        throw new Error(`s2c_unavailable:background_task:${method}`);
      };
    }
    return context?.createRequestClient?.()
      ?? context?.requestClient
      ?? this.requestFromClient.bind(this);
  }

  /**
   * Reject every pending server→client request. Called when the transport
   * tears down (HTTP DELETE / stdio EOF) so callers don't hang forever.
   */
  private rejectAllPendingS2cRequests(reason: string): void {
    for (const [id, entry] of this.pendingClientRequests) {
      // Use entry.reject which also clears the timer / signal listener.
      try {
        entry.reject(new Error(reason));
      } catch {
        // best-effort
      }
      this.pendingClientRequests.delete(id);
    }
  }

  private rejectPendingS2cRequestsForSession(sessionId: string, reason: string): void {
    for (const [id, entry] of this.pendingClientRequests) {
      if (entry.mcpSessionId !== sessionId) continue;
      try {
        entry.reject(new Error(reason));
      } catch {
        // best-effort
      }
      this.pendingClientRequests.delete(id);
    }
  }

  /**
   * Build a coalescing progress-reporter for a single tools/call invocation.
   *
   * Returns `undefined` when the client did not supply `_meta.progressToken`,
   * giving downstream tools a cheap no-op semantic (`ctx.reportProgress?.(...)`).
   *
   * Coalescing window: 100 ms per progressToken. Updates within the window
   * are dropped except for the most recent one, which is delivered when the
   * window expires. The final update (highest progress) is always
   * delivered when `flush()` is called at the end of the tool call.
   *
   * Notification emission is best-effort — exceptions in the transport
   * layer are swallowed so a wedged SSE socket cannot break the parent
   * tool call. Monotonic non-decreasing `progress` is enforced (out-of-order
   * updates with lower progress are ignored).
   */
  private createProgressReporter(
    progressToken: string | number | null | undefined,
  ): { reporter?: (update: ToolProgress) => void; flush: () => void } {
    if (progressToken === undefined || progressToken === null) {
      return { reporter: undefined, flush: () => undefined };
    }
    const COALESCE_MS = 100;
    let lastEmittedAt = 0;
    let pending: ToolProgress | null = null;
    let pendingTimer: ReturnType<typeof setTimeout> | null = null;
    let highestProgress = -Infinity;
    let closed = false;

    const send = (update: ToolProgress): void => {
      if (closed) return;
      try {
        const params = {
          progressToken,
          progress: update.progress,
          ...(update.total !== undefined ? { total: update.total } : {}),
          ...(update.message !== undefined ? { message: update.message } : {}),
        };
        const sdkNotifier = currentRequestContext()?.notifyClient;
        if (sdkNotifier) {
          void sdkNotifier('notifications/progress', params).catch((error) => {
            console.error('[MCPServer] request-scoped progress notification failed:', error);
          });
        } else {
          this.sendNotification('notifications/progress', params);
        }
        lastEmittedAt = Date.now();
      } catch (err) {
        // Best-effort: a wedged transport must not break the parent tool call.
        console.error('[MCPServer] progress notification emit failed:', err);
      }
    };

    const reporter = (update: ToolProgress): void => {
      if (closed) return;
      // Enforce monotonic non-decreasing `progress`.
      if (update.progress < highestProgress) return;
      highestProgress = update.progress;
      const now = Date.now();
      const elapsed = now - lastEmittedAt;
      if (elapsed >= COALESCE_MS) {
        // Emit immediately and clear any pending coalesced update.
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          pendingTimer = null;
          pending = null;
        }
        send(update);
      } else {
        // Buffer; schedule a single trailing emission.
        pending = update;
        if (!pendingTimer) {
          pendingTimer = setTimeout(() => {
            pendingTimer = null;
            if (!closed && pending) {
              const p = pending;
              pending = null;
              send(p);
            }
          }, COALESCE_MS - elapsed);
        }
      }
    };

    const flush = (): void => {
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      if (pending) {
        const p = pending;
        pending = null;
        send(p);
      }
      closed = true;
    };

    return { reporter, flush };
  }

  /** Transition from heavy back to active after a tool call, then idle later. */
  private settleHeartbeatAfterToolCall(): void {
    try {
      const cdpClient = getCDPClient();
      cdpClient.setHeartbeatMode?.('active');
    } catch {
      // CDP client may not be initialized
    }

    if (this.heartbeatIdleTimer) {
      clearTimeout(this.heartbeatIdleTimer);
    }
    this.heartbeatIdleTimer = setTimeout(() => {
      try {
        const cdpClient = getCDPClient();
        cdpClient.setHeartbeatMode?.('idle');
      } catch {
        // CDP client may be disconnected
      }
      this.heartbeatIdleTimer = null;
    }, DEFAULT_HEARTBEAT_IDLE_TIMEOUT_MS);
    this.heartbeatIdleTimer.unref?.();
  }

  /**
   * Wire rate-limiter session cleanup into the given transport so that
   * bucket memory is freed immediately when a client sends DELETE /mcp.
   *
   * Note: this only reclaims session-keyed buckets (legacy / disabled auth
   * modes and stdio callers). Tenant-keyed buckets used in api-key mode
   * are shared across sessions, so they cannot be evicted on a per-session
   * DELETE — those rely on the periodic `rateLimiterSweepTimer` scheduled
   * in start().
   */
  wireRateLimiterCleanup(transport: MCPTransport): void {
    const cleanupConnectionState = (sessionId: string): void => {
      this.rejectPendingS2cRequestsForSession(sessionId, 's2c_aborted:connection_closed');
      this.clientCapabilitiesBySession.delete(sessionId);
      this.disclosureBySession.delete(sessionId);
      this.resourceSubscriptions.cleanupSession(sessionId);
    };

    if (transport.onSessionDelete) {
      transport.onSessionDelete(
        (mcpSessionId: string, tenantId?: string) => {
          const browserSessionId = implicitBrowserSessionId(mcpSessionId)!;
          if (this.rateLimiter) {
            this.rateLimiter.removeSession(mcpSessionId);
            this.rateLimiter.removeSession(browserSessionId);
          }
          const ownerTenantId = tenantId ?? this.sessionTenants.get(browserSessionId);
          if (ownerTenantId) {
            this.evictAssertEvidenceBestEffort(
              browserSessionId,
              ownerTenantId,
              'HTTP transport deletion',
            );
          }
          const heldForHuman = this.browserOperations.hasHandoff(browserSessionId);
          if (!heldForHuman) this.sessionTenants.delete(browserSessionId);
          if (!heldForHuman && typeof this.sessionManager.deleteSession === 'function') {
            void this.sessionManager.deleteSession(browserSessionId).catch((error) => {
              console.error(`[MCPServer] Failed to delete implicit browser session ${browserSessionId}: ${formatError(error)}`);
            });
          }
          cleanupConnectionState(mcpSessionId);
        },
      );
    }

    const hasCloseHook = typeof (transport as unknown as { onSessionClose?: unknown }).onSessionClose === 'function';
    if (hasCloseHook) {
      (transport as unknown as { onSessionClose: (cb: (id: string) => void) => void }).onSessionClose(cleanupConnectionState);
    }
  }

  private evictAssertEvidenceBestEffort(
    sessionId: string,
    tenantId: string,
    trigger: string,
  ): void {
    try {
      getAssertEvidenceStore().evictSession(sessionId, tenantId);
    } catch (error) {
      console.error(
        `[MCPServer] Failed to evict assertion evidence during ${trigger} `
        + `for session ${sessionId}: ${formatError(error)}`,
      );
    }
  }

  /**
   * Remove `sessionTenants` entries whose underlying session no longer
   * exists in sessionManager. Called on the same interval as the
   * rate-limiter sweep so stale bindings don't accumulate when a tenant
   * abandons a session without calling `sessions/delete` explicitly.
   */
  private sweepSessionTenants(): number {
    if (this.sessionTenants.size === 0) return 0;
    let live: Set<string>;
    try {
      live = new Set(this.sessionManager.getAllSessionInfos().map((s) => s.id));
    } catch {
      return 0;
    }
    let removed = 0;
    for (const id of this.sessionTenants.keys()) {
      if (!live.has(id)) {
        this.sessionTenants.delete(id);
        removed++;
      }
    }
    return removed;
  }

  /**
   * Handle a raw parsed message: validate the JSON-RPC 2.0 envelope, log
   * notifications, and route requests through handleRequest().
   * This is the single source of truth for protocol-level validation used by
   * all transports (stdio and HTTP in dual mode).
   */
  async handleMessage(
    parsed: Record<string, unknown>,
    signal?: AbortSignal,
    transportContext?: TransportMessageContext,
  ): Promise<MCPResponse | null> {
    // Record activity — every inbound MCP request flows through this method
    // (stdio and HTTP transports both route here; see start()). By wiring at
    // the single dispatch point we guarantee acceptance criterion 8 (issue
    // #649) without having to touch every registerTool() call site.
    getIdleState().notifyActive();

    // #960 — Server→client response fork. If this message has an id and
    // (result | error) but no method, it is a response to a request the server
    // sent earlier via `requestFromClient`. Route it to the pending resolver
    // and short-circuit BEFORE the regular client-request validation (which
    // would otherwise reject the response as "missing method field").
    if (isServerToClientResponseMessage(parsed)) {
      const idKey = String(parsed.id);
      const entry = this.pendingClientRequests.get(idKey);
      if (entry) {
        const responderSession = transportContext?.mcpSessionId;
        const fromOwner = entry.mcpSessionId
          ? responderSession === entry.mcpSessionId
          : !responderSession && transportContext?.channel !== 'http';
        if (!fromOwner) {
          console.error(`[MCPServer] dropping client response for id=${idKey} from non-owner session`);
          return null;
        }
        if ('error' in parsed) {
          const err = parsed.error as { message?: string; code?: number };
          entry.reject(new Error(err?.message ?? `s2c_error_code:${err?.code ?? 'unknown'}`));
        } else {
          entry.resolve(parsed.result);
        }
      } else {
        // Stray response (e.g. client echoed a stale id) — log and drop.
        console.error(`[MCPServer] dropping stray client response for id=${idKey}`);
      }
      return null;
    }

    // Validate JSON-RPC 2.0 envelope
    const invalidRequest = buildInvalidJsonRpcRequestResponse(parsed);
    if (invalidRequest) return invalidRequest;

    // Read the transport-injected principal via the non-forgeable Symbol key
    // (see PRINCIPAL_SYM in src/middleware/auth.ts). JSON.parse cannot produce
    // symbol-keyed properties, so anything under PRINCIPAL_SYM was placed here
    // by the transport after authenticating the request — clients cannot
    // spoof a principal by including `"__principal": {...}` in their JSON body.
    const principal = extractPrincipalAndScrub(parsed as Record<PropertyKey, unknown>);

    // Notifications have no `id` field — must NOT receive a response per JSON-RPC 2.0 spec
    if (isJsonRpcNotification(parsed)) {
      const method = parsed.method as string;
      if (method === 'notifications/cancelled') {
        const id = (parsed.params as { requestId?: unknown } | undefined)?.requestId;
        if (typeof id === 'string' || typeof id === 'number') {
          this.toolCancellations.get(this.cancellationKey(id, transportContext))?.abort(new ToolAttemptError('TOOL_CANCELLED', 'unknown'));
        }
        return null;
      }
      if (isInitializedNotification(method)) {
        console.error(`[MCPServer] Received notification: ${method}`);
        const rootsScope = this.rootsScopeId(transportContext);
        if (rootsScope) {
          void this.refreshSessionRoots(rootsScope).catch((err) => {
            console.error(`[MCPServer] initial roots/list refresh failed for session ${rootsScope}: ${formatError(err)}`);
          });
        }
      } else if (method === 'notifications/roots/list_changed' || method === 'roots/list_changed') {
        const rootsScope = this.rootsScopeId(transportContext);
        if (rootsScope) {
          void this.refreshSessionRoots(rootsScope).catch((err) => {
            console.error(`[MCPServer] roots/list refresh failed for session ${rootsScope}: ${formatError(err)}`);
          });
        }
      }
      // All notifications are silently ignored (no response sent)
      return null;
    }

    const request = parsed as unknown as MCPRequest;

    try {
      return await this.handleRequest(request, principal, signal, transportContext);
    } catch (error) {
      if (isMcpInputRequiredError(error)) throw error;
      return {
        jsonrpc: '2.0' as const,
        id: request.id,
        error: {
          code: MCPErrorCodes.INTERNAL_ERROR,
          message: error instanceof Error ? error.message : 'Internal error',
        },
      };
    }
  }

  /**
   * Start the MCP server with the given transport.
   * If no transport is provided, defaults to stdio (backward compatible).
   */
  start(transport?: MCPTransport): void {
    if (transport) {
      this.transport = transport;
    } else {
      this.transport = createTransport('stdio');
    }
    this.registerDeliveryTransport(this.transport);
    this.transport.setServerMetadata?.(this.serverMetadata());

    // Wire rate-limiter session cleanup into the transport
    this.wireRateLimiterCleanup(this.transport);

    // Schedule periodic sweep of idle rate-limit buckets. Per-session cleanup
    // (via DELETE /mcp) cannot reclaim tenant-keyed buckets (shared across
    // sessions in api-key mode), and also does not run for stdio callers, so
    // without this sweep the bucket map would grow without bound. Defaults
    // (sweep every 5 min, evict buckets idle > 15 min) are overridable via
    // env for operators with unusual tenant cardinality.
    if (this.rateLimiter) {
      const sweepIntervalMs =
        parseInt(process.env.OPENCHROME_RATE_LIMIT_SWEEP_INTERVAL_MS || '', 10) || 5 * 60_000;
      const maxIdleMs =
        parseInt(process.env.OPENCHROME_RATE_LIMIT_IDLE_MS || '', 10) || 15 * 60_000;
      this.rateLimiterSweepTimer = setInterval(() => {
        try {
          const removed = this.rateLimiter!.sweep(maxIdleMs);
          if (removed > 0) {
            console.error(`[MCPServer] Rate-limiter sweep: reclaimed ${removed} idle bucket(s)`);
          }
        } catch (err) {
          console.error('[MCPServer] Rate-limiter sweep failed:', err);
        }
        // Piggyback: reclaim tenant-session bindings whose session no
        // longer exists. Cheap (a single set-diff) and closes the gap
        // that the transport onSessionDelete hook cannot cover — tool
        // sessionIds are a separate namespace from the transport's
        // Mcp-Session-Id UUIDs.
        try {
          const released = this.sweepSessionTenants();
          if (released > 0) {
            console.error(`[MCPServer] Tenant-binding sweep: released ${released} stale binding(s)`);
          }
        } catch (err) {
          console.error('[MCPServer] Tenant-binding sweep failed:', err);
        }
      }, sweepIntervalMs);
      this.rateLimiterSweepTimer.unref();
    }

    console.error('[MCPServer] Starting server...');

    if (!this.workspaceSweepTimer) {
      this.workspaceSweepTimer = setInterval(() => this.sweepExpiredWorkspaces(), 60_000);
      this.workspaceSweepTimer.unref();
    }

    // Start dashboard if enabled
    if (this.dashboard) {
      const started = this.dashboard.start();
      if (started) {
        console.error('[MCPServer] Dashboard started');
      } else {
        console.error('[MCPServer] Dashboard could not start (non-TTY environment)');
      }
    }

    // Wire the transport message handler to MCPServer protocol logic
    this.transport.onMessage(async (parsed: Record<string, unknown>, signal?: AbortSignal, context?: TransportMessageContext) =>
      this.handleMessage(parsed, signal, context),
    );

    this.transport.start();

    console.error('[MCPServer] Ready, waiting for requests...');
  }

  /**
   * Serve an additional session-addressed transport (the HTTP leg of a dual
   * stdio+HTTP owner) through the same dispatch and delivery rules as the
   * primary transport. The server owns and closes it on stop().
   */
  attachTransport(transport: MCPTransport): void {
    if (typeof transport.sendToSession !== 'function') {
      throw new Error('attachTransport requires a session-addressed transport');
    }
    this.registerDeliveryTransport(transport);
    transport.setServerMetadata?.(this.serverMetadata());
    this.attachedTransports.push(transport);
    transport.onMessage(async (parsed: Record<string, unknown>, signal?: AbortSignal, context?: TransportMessageContext) =>
      this.handleMessage(parsed, signal, context),
    );
    this.wireRateLimiterCleanup(transport);
    transport.start();
  }

  private serverMetadata(): McpServerMetadata {
    return { experimental: { 'io.openchrome/runtime': this.runtimeContract } };
  }

  private registerDeliveryTransport(transport: MCPTransport): void {
    if (typeof transport.sendToSession === 'function') {
      if (!this.sessionTransports.includes(transport)) this.sessionTransports.push(transport);
    } else {
      this.localTransport = transport;
    }
  }

  /**
   * Handle incoming MCP request
   */
  async handleRequest(
    request: MCPRequest,
    principal?: Principal,
    signal?: AbortSignal,
    transportContext?: TransportMessageContext,
  ): Promise<MCPResponse> {
    const current = currentRequestContext();
    if (
      (transportContext?.mcpSessionId && current?.mcpSessionId !== transportContext.mcpSessionId)
      || (transportContext?.channel && current?.channel !== transportContext.channel)
    ) {
      return runWithRequestContext({
        ...current, requestId: current?.requestId ?? generateRequestId(),
        ...(transportContext.mcpSessionId ? { mcpSessionId: transportContext.mcpSessionId } : {}),
        ...(transportContext.channel ? { channel: transportContext.channel } : {}),
      }, () => this.handleRequest(request, principal, signal, transportContext));
    }
    const { id, method, params } = request;

    const contractError = validateRuntimeRequest(params?._meta, this.runtimeContract);
    if (contractError) {
      return this.errorResponse(id, contractError.code, contractError.message, contractError.data);
    }

    try {
      let result: MCPResult;

      switch (method) {
        case 'initialize':
          result = await this.handleInitialize(params);
          break;

        case 'ping':
          // Legacy liveness check (the SDK answers it on stdio); removed in 2026-07-28.
          result = {};
          break;

        case 'tools/list':
          result = await this.handleToolsList(params, transportContext, principal);
          break;

        case 'tools/call': {
          if (this.draining) {
            result = this.drainingResult();
            break;
          }
          const key = this.cancellationKey(id, transportContext);
          if (this.toolCancellations.has(key)) return this.errorResponse(id, MCPErrorCodes.INVALID_REQUEST, 'Duplicate active request id');
          const controller = new AbortController();
          const abort = (): void => controller.abort(signal?.reason);
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
          this.toolCancellations.set(key, controller);
          try {
            result = await this.handleToolsCall(params, id, principal, controller.signal, transportContext);
          } finally {
            signal?.removeEventListener('abort', abort);
            this.toolCancellations.delete(key);
          }
          break;
        }

        case 'resources/list':
          result = await this.handleResourcesList();
          break;

        case 'resources/templates/list':
          result = await this.handleResourcesTemplatesList();
          break;

        case 'resources/read':
          result = await this.handleResourcesRead(params);
          break;

        case 'resources/subscribe':
          result = await this.handleResourcesSubscribe(params);
          break;

        case 'resources/unsubscribe':
          result = await this.handleResourcesUnsubscribe(params);
          break;

        case 'sessions/list':
          result = await this.handleSessionsList(principal);
          break;

        case 'sessions/create':
          result = await this.handleSessionsCreate(params, principal);
          break;

        case 'sessions/delete':
          result = await this.handleSessionsDelete(params, principal);
          break;

        case 'logging/setLevel':
          // #870 — accept the client's level threshold for notifications/message.
          // Process-wide today; per-session level is a follow-up (acceptable for
          // stdio's one-client-per-process model).
          {
            const level = (params as { level?: unknown } | undefined)?.level;
            const err = logLevelSetErrorOrNull(level);
            if (err) {
              return this.errorResponse(id, err.code, err.message);
            }
            result = {};
          }
          break;

        default:
          return this.errorResponse(id, MCPErrorCodes.METHOD_NOT_FOUND, `Unknown method: ${method}`);
      }

      return {
        jsonrpc: '2.0',
        id,
        result,
      };
    } catch (error) {
      if (isMcpInputRequiredError(error)) throw error;
      if (error instanceof ResourceRpcError) {
        return this.errorResponse(id, error.code, error.message, error.data);
      }
      const message = formatError(error);
      return this.errorResponse(id, MCPErrorCodes.INTERNAL_ERROR, message);
    }
  }


  /**
   * Scope that legacy roots are cached under: the MCP session for HTTP, the
   * local stdio client otherwise. Sessionless HTTP requests have no channel
   * to answer roots/list and no scope. Modern requests never use this cache.
   */
  private rootsScopeId(transportContext?: TransportMessageContext): string | undefined {
    const context = currentRequestContext();
    const mcpSessionId = transportContext?.mcpSessionId ?? context?.mcpSessionId;
    if (mcpSessionId) return mcpSessionId;
    if ((transportContext?.channel ?? context?.channel) === 'http') return undefined;
    return LOCAL_ROOTS_SCOPE;
  }

  private async listCurrentClientRoots(): Promise<unknown | undefined> {
    const caps = this.getCurrentClientCapabilities();
    if (!caps.roots) return undefined;
    return await this.getCurrentRequestClient()<unknown>('roots/list', undefined, { timeoutMs: 250 });
  }

  private async refreshSessionRoots(rootsScope: string): Promise<void> {
    const roots = await this.listCurrentClientRoots();
    if (roots === undefined) return;
    setSessionMcpRoots(rootsScope, roots);
  }

  /**
   * Modern requests have no session to cache roots in. Tools with a URL or
   * file-output candidate ask for roots as part of the same request (an MRTR
   * round when the client declared the roots capability) and enforce them
   * before any browser side effect.
   */
  private async modernRootsForTool(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<ParsedMcpRoots | undefined> {
    const hasEgressCandidate =
      extractNetworkRootCandidateUrls(toolName, args).length > 0
      || extractFileRootCandidatePaths(toolName, args).length > 0;
    if (!hasEgressCandidate) return undefined;
    const roots = await this.listCurrentClientRoots();
    return roots === undefined ? undefined : parseMcpRoots(roots);
  }

  private enforceNetworkRootsForTool(
    rootsScope: string,
    roots: ParsedMcpRoots | undefined,
    toolName: string,
    args: Record<string, unknown>,
  ): MCPResult | null {
    const urls = extractNetworkRootCandidateUrls(toolName, args);
    if (urls.length === 0) return null;
    try {
      for (const url of urls) {
        assertUrlAllowedByMcpRoots(roots, url, rootsScope);
      }
      return null;
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }

  private enforceFileRootsForTool(
    rootsScope: string,
    roots: ParsedMcpRoots | undefined,
    toolName: string,
    args: Record<string, unknown>,
  ): MCPResult | null {
    const paths = extractFileRootCandidatePaths(toolName, args);
    if (paths.length === 0) return null;
    try {
      for (const filePath of paths) {
        assertFilePathAllowedByMcpRoots(roots, filePath, rootsScope);
      }
      return null;
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatError(error) }],
        isError: true,
      };
    }
  }

  /**
   * Handle initialize request
   */
  private async handleInitialize(params?: Record<string, unknown>): Promise<MCPResult> {
    // #960 — capture client capabilities for downstream consumers (roots,
    // sampling, elicitation). Downstream issues check
    // `this.clientCapabilities.<feature>` before issuing the server→client
    // request and fall back to a heuristic / error path when absent.
    const caps = params?.capabilities as { roots?: object; sampling?: object; elicitation?: object } | undefined;
    if (caps && typeof caps === 'object') {
      const captured = {
        ...(caps.roots !== undefined ? { roots: caps.roots } : {}),
        ...(caps.sampling !== undefined ? { sampling: caps.sampling } : {}),
        ...(caps.elicitation !== undefined ? { elicitation: caps.elicitation } : {}),
      };
      const context = currentRequestContext();
      if (context?.mcpSessionId) {
        this.clientCapabilitiesBySession.set(context.mcpSessionId, captured);
      } else if (context?.channel !== 'http') {
        this.clientCapabilities = captured;
      }
    }

    // Detect client identity for progressive disclosure decisions
    const clientInfo = params?.clientInfo as { name?: string; version?: string } | undefined;
    const clientCapabilities = params?.capabilities as { tools?: { listChanged?: boolean }; notifications?: { tools?: { listChanged?: boolean } } } | undefined;
    this.configureDisclosureForClient(clientInfo, clientCapabilities);

    return {
      protocolVersion: '2024-11-05',
      capabilities: {
        experimental: { 'io.openchrome/runtime': this.runtimeContract },
        tools: { listChanged: this.clientSupportsListChanged },
        resources: { listChanged: true, subscribe: true },
        // #870 — advertise structured-logging support. Empty object per MCP
        // spec means "supported, no sub-capabilities yet". Clients drive the
        // level via `logging/setLevel`; events flow as
        // `notifications/message`.
        logging: {},
        // #880 — OpenChrome can react to client roots/list_changed and treats
        // roots as additive narrowing only. Empty object follows MCP capability
        // convention: support exists without extra sub-capabilities.
        roots: {},
      },
      serverInfo: {
        name: 'openchrome',
        version: getVersion(),
      },
    };
  }

  /**
   * Decide progressive disclosure once per client from its identity and
   * tools.listChanged support. Legacy HTTP calls this from initialize; SDK
   * served legacy clients (stdio) from tools/list, where the SDK exposes the
   * negotiated client info on the request context.
   */
  private configureDisclosureForClient(
    clientInfo?: { name?: string; version?: string },
    clientCapabilities?: { tools?: { listChanged?: boolean }; notifications?: { tools?: { listChanged?: boolean } } },
  ): void {
    // Idempotency: only detect client once (reconnects preserve state)
    if (this.clientDetected) return;
    this.clientDetected = true;

    const rawName = clientInfo?.name ?? '';
    const nameLower = rawName.toLowerCase();
    const supportsToolListChanged = clientCapabilities?.tools?.listChanged === true
      || clientCapabilities?.notifications?.tools?.listChanged === true;

    if (this.options.initialToolTier) {
      console.error(`[openchrome] Tool tier override: initialToolTier=${this.options.initialToolTier}, skipping client detection`);
      return;
    }
    const isKnownClient = rawName !== '' && Array.from(PROGRESSIVE_DISCLOSURE_CLIENTS).some(known =>
      nameLower.includes(known)
    );
    if (!isKnownClient && !supportsToolListChanged) {
      // Unknown or absent client: expose all tools immediately (no progressive disclosure)
      this.exposedTier = 3;
      this.clientSupportsListChanged = false;
      console.error(`[openchrome] Client "${rawName || '(no clientInfo)'}" — progressive disclosure disabled, exposing all tools`);
      return;
    }
    // Known/capable client: keep progressive disclosure enabled.
    const source = supportsToolListChanged && !isKnownClient ? 'capability' : 'known-client';
    console.error(`[openchrome] Client "${rawName || '(no clientInfo)'}" supports tool list changes (${source}) — progressive disclosure enabled`);
  }

  /**
   * On the modern era every session-scoped tool takes the `workspace`
   * handle, so lanes, workflows, workers, journals and tabs created in a
   * workspace are found again on follow-up calls. Browser tools (including
   * argument-dependent ones such as worker and crawl_status) require it.
   */
  private withWorkspaceArgument(tool: MCPToolDefinition): MCPToolDefinition {
    if (WORKSPACE_INDEPENDENT_TOOLS.has(tool.name)) return tool;
    const required = shouldInitializeBrowserSession(tool.name, {}) || tool.name === 'worker';
    const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
    return {
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...(schema.properties ?? {}),
          workspace: {
            type: 'string',
            description: required
              ? 'Workspace handle from oc_workspace (action "open"). Required.'
              : 'Workspace handle from oc_workspace; pass the one the lane/workflow/worker/task belongs to.',
          },
        },
        ...(required ? { required: [...new Set([...(schema.required ?? []), 'workspace'])] } : {}),
      },
    };
  }

  private workspaceTenant(effectiveTenantId: string | undefined): string {
    return effectiveTenantId ?? currentRequestContext()?.tenantId ?? DEFAULT_TENANT_ID;
  }

  /**
   * Map a tool call to the browser session it addresses.
   * - An explicit workspace handle (the `workspace` argument, or a handle in
   *   `sessionId`) is honoured on every era and checked for tenant, expiry
   *   and runtime generation.
   * - Legacy requests without a handle keep their existing session rules.
   * - Modern requests without a handle may only run browser-free tools, or
   *   name a tab that belongs to one of the caller's workspaces.
   */
  private resolveWorkspaceSession(
    toolName: string,
    args: Record<string, unknown>,
    workspaceArg: unknown,
    effectiveTenantId: string | undefined,
  ): { sessionId: string } | { error: { code: WorkspaceErrorCode; message: string } } | undefined {
    const tenantId = this.workspaceTenant(effectiveTenantId);
    const handle = typeof workspaceArg === 'string'
      ? workspaceArg
      : isWorkspaceHandle(args.sessionId) ? args.sessionId : undefined;
    if (handle !== undefined) {
      const resolution = this.workspaces.resolve(handle, tenantId);
      return resolution.ok
        ? { sessionId: resolution.record.browserSessionId }
        : { error: { code: resolution.code, message: resolution.message } };
    }

    const context = currentRequestContext();
    if (context?.protocolEra !== 'modern') return undefined;

    const required = {
      error: {
        code: 'WORKSPACE_REQUIRED' as const,
        message: 'WORKSPACE_REQUIRED: on MCP 2026-07-28 browser tools need a workspace handle. Call oc_workspace with action "open" and pass the returned handle as `workspace`.',
      },
    };
    if (typeof args.sessionId === 'string') return required;
    // worker's browser use depends on its action, but every action addresses
    // workers that belong to one workspace, so it always needs the handle;
    // oc_task_start runs its `kind` tool in the background against the
    // session resolved here, so a browser kind needs one too.
    const backgroundBrowserTask = toolName === 'oc_task_start'
      && typeof args.kind === 'string'
      && shouldInitializeBrowserSession(args.kind, (args.args ?? {}) as Record<string, unknown>);
    if (!shouldInitializeBrowserSession(toolName, args) && toolName !== 'worker' && !backgroundBrowserTask) {
      // Browser-free bookkeeping only: the local stdio client keeps its
      // historical namespace; HTTP callers get a tenant-scoped one.
      return { sessionId: context.channel === 'http' ? `modern:${tenantId}` : 'default' };
    }
    if (typeof args.tabId === 'string') {
      const owner = typeof this.sessionManager.getTargetOwner === 'function'
        ? this.sessionManager.getTargetOwner(args.tabId)
        : undefined;
      const record = owner ? this.workspaces.findByBrowserSession(owner.sessionId) : undefined;
      if (record) {
        const resolution = this.workspaces.resolve(record.handle, tenantId);
        if (resolution.ok) return { sessionId: resolution.record.browserSessionId };
        if (resolution.code !== 'WORKSPACE_FORBIDDEN') {
          return { error: { code: resolution.code, message: resolution.message } };
        }
      }
    }
    return required;
  }

  /** oc_workspace: open, list or close caller-owned workspaces. */
  async handleWorkspaceTool(args: Record<string, unknown>, principal?: Principal): Promise<MCPResult> {
    const tenantId = this.workspaceTenant(resolveEffectiveTenantId(principal, currentRequestContext()?.tenantId));
    const action = typeof args.action === 'string' ? args.action : 'open';
    const reply = (payload: Record<string, unknown>, isError = false): MCPResult => ({
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
      ...(isError ? { isError: true } : {}),
    });

    if (action === 'open') {
      const record = this.workspaces.open(tenantId);
      this.sessionTenants.set(record.browserSessionId, tenantId);
      return reply({
        workspace: record.handle,
        idleTtlMs: record.idleTtlMs,
        runtimeId: this.runtimeContract.runtimeId,
        usage: 'Pass this value as `workspace` on every browser tool call.',
      });
    }
    if (action === 'list') {
      return reply({
        workspaces: this.workspaces.list(tenantId).map(record => ({
          workspace: record.handle,
          createdAt: new Date(record.createdAt).toISOString(),
          lastUsedAt: new Date(record.lastUsedAt).toISOString(),
          idleTtlMs: record.idleTtlMs,
        })),
      });
    }
    if (action === 'close') {
      // Closing disposes of a browser session: a write operation even though
      // opening and listing are available to read-only keys.
      if (principal && !this.hasScope(principal, 'write')) {
        return reply({ error: { code: 'FORBIDDEN', message: "oc_workspace action \"close\" requires scope 'write'" } }, true);
      }
      if (typeof args.workspace !== 'string') {
        return reply({ error: { code: 'WORKSPACE_REQUIRED', message: 'workspace is required for action "close"' } }, true);
      }
      const resolution = this.workspaces.resolve(args.workspace, tenantId);
      if (!resolution.ok) return reply({ error: { code: resolution.code, message: resolution.message } }, true);
      const { browserSessionId } = resolution.record;
      if (this.browserOperations.hasHandoff(browserSessionId)) {
        return reply({
          error: {
            code: 'HUMAN_CONTROL_PENDING',
            message: 'A person currently controls a tab in this workspace; resume or release it before closing.',
          },
        }, true);
      }
      this.workspaces.close(args.workspace, tenantId);
      await this.disposeWorkspaceSession(browserSessionId, 'close');
      return reply({ closed: args.workspace });
    }
    return reply({ error: { code: 'INVALID_ACTION', message: `Unknown action: ${action}` } }, true);
  }

  private async disposeWorkspaceSession(browserSessionId: string, reason: string): Promise<void> {
    this.sessionTenants.delete(browserSessionId);
    if (typeof this.sessionManager.getSession === 'function' && !this.sessionManager.getSession(browserSessionId)) return;
    if (typeof this.sessionManager.deleteSession !== 'function') return;
    try {
      await this.sessionManager.deleteSession(browserSessionId);
    } catch (error) {
      console.error(`[MCPServer] workspace session ${browserSessionId} ${reason} cleanup failed: ${formatError(error)}`);
    }
  }

  private sweepExpiredWorkspaces(): void {
    // The registry never returns workspaces a person is holding.
    for (const record of this.workspaces.sweepExpired()) {
      void this.disposeWorkspaceSession(record.browserSessionId, 'expiry');
    }
  }

  private isToolAllowedForPrincipal(toolName: string, principal?: Principal): boolean {
    return !principal || isAllowed(toolName, principal.scopes);
  }

  /**
   * Returns true if a tool with the given capability is allowed by the active filter.
   * When no filter is set, all tools are allowed (P2 default behaviour).
   */
  private isCapabilityAllowed(capability: ToolCapability | undefined): boolean {
    if (!this.capabilityFilter) return true;
    return this.capabilityFilter.has(capability ?? 'core');
  }

  /**
   * Return the tool definitions visible at the current configured tier,
   * limited to tools the authenticated principal may call.
   */
  getVisibleToolDefinitions(principal?: Principal): MCPToolDefinition[] {
    const tools: MCPToolDefinition[] = [];
    for (const registry of this.tools.values()) {
      const tier = getToolTier(registry.definition.name);
      if (
        tier <= this.exposedTier
        && this.isCapabilityAllowed(registry.definition.capability)
        && this.isToolAllowedForPrincipal(registry.definition.name, principal)
      ) {
        tools.push(registry.definition);
      }
    }

    if (
      this.exposedTier < 3
      && this.clientSupportsListChanged
      && this.isCapabilityAllowed('core')
      && this.isToolAllowedForPrincipal('expand_tools', principal)
    ) {
      const hiddenCount = Array.from(this.tools.values()).filter(
        r => getToolTier(r.definition.name) > this.exposedTier &&
          this.isCapabilityAllowed(r.definition.capability) &&
          this.isToolAllowedForPrincipal(r.definition.name, principal)
      ).length;
      if (hiddenCount > 0) {
        tools.push({
          name: 'expand_tools',
          description: `Show ${hiddenCount} additional specialist tools (network, emulation, PDF, orchestration, etc). Call with tier=2 for specialist tools, tier=3 for all tools including orchestration.`,
          inputSchema: {
            type: 'object',
            properties: {
              tier: {
                type: 'string',
                enum: Array.from({ length: 3 - this.exposedTier }, (_, i) => String(this.exposedTier + 1 + i)),
                description: 'Tool tier to expand to. 2=specialist, 3=all including orchestration',
              },
            },
            required: ['tier'],
          },
          annotations: TOOL_ANNOTATIONS.expand_tools,
        });
      }
    }

    return tools;
  }

  /**
   * Handle tools/list request
   */
  private async handleToolsList(
    params?: Record<string, unknown>,
    transportContext?: TransportMessageContext,
    principal?: Principal,
  ): Promise<MCPResult> {
    const requestContext = currentRequestContext();
    if (requestContext?.protocolEra === 'legacy' && requestContext.clientInfo !== undefined) {
      this.configureDisclosureForClient(requestContext.clientInfo, requestContext.clientCapabilities);
    }
    // Signal the hint engine that this session has consumed tool descriptions,
    // so rules whose guidance is already embedded in description "When to
    // use / When NOT to use" blocks can suppress themselves without affecting
    // other browser sessions that have not requested tools/list yet.
    const mcpSessionId = transportContext?.mcpSessionId ?? currentRequestContext()?.mcpSessionId;
    const sessionId = (params?.sessionId || implicitBrowserSessionId(mcpSessionId) || 'default') as string;
    if (this.hintEngine) {
      this.hintEngine.markToolsListServed(sessionId);
    }

    const tools = this.getVisibleToolDefinitions(principal);
    return {
      tools: requestContext?.protocolEra === 'modern'
        ? tools.map(tool => this.withWorkspaceArgument(tool))
        : tools,
    };
  }

  /**
   * Handle resources/list request
   */
  private async handleResourcesList(): Promise<MCPResult> {
    const resources: MCPResourceDefinition[] = [];
    for (const resource of this.resources.values()) {
      resources.push(resource);
    }
    // List only what the caller can read: stdio requests carry no tenant and
    // read as the default tenant, so they list that tenant's sessions.
    resources.push(...liveResourceDefinitions(this.sessionManager, currentRequestContext()?.tenantId ?? DEFAULT_TENANT_ID));
    return { resources };
  }

  /**
   * Handle resources/templates/list request
   */
  private async handleResourcesTemplatesList(): Promise<MCPResult> {
    return { resourceTemplates: LIVE_RESOURCE_TEMPLATES };
  }

  /**
   * Handle resources/read request
   */
  private async handleResourcesRead(params?: Record<string, unknown>): Promise<MCPResult> {
    if (!params) {
      throw new Error('Missing params for resources/read');
    }

    const uri = params.uri as string;
    if (!uri) {
      throw new Error('Missing resource uri');
    }

    // Skill-graph resources use a URI prefix with a variable domain segment.
    // Handle them before the exact-match lookup.
    if (uri.startsWith(SKILL_GRAPH_RESOURCE_PREFIX)) {
      const domain = parseDomainFromUri(uri);
      if (!domain) {
        throw new Error(`Invalid skill-graph resource URI: ${uri}`);
      }
      const content = readSkillGraphResource(domain);
      return {
        contents: [
          {
            uri,
            mimeType: skillGraphResourceTemplate.mimeType,
            text: content,
          },
        ],
      };
    }

    const live = await this.tryReadLiveResource(uri);
    if (live) {
      return {
        contents: [
          {
            uri,
            mimeType: live.mimeType,
            text: live.text,
          },
        ],
      };
    }

    const resource = this.resources.get(uri);
    if (!resource) {
      throw new ResourceRpcError(MCPErrorCodes.INVALID_PARAMS, `Unknown resource: ${uri}`, { uri });
    }

    // Get content based on resource type
    let content: string;
    if (uri === 'openchrome://usage-guide') {
      content = getUsageGuideContent();
    } else {
      throw new Error(`No content handler for resource: ${uri}`);
    }

    return {
      contents: [
        {
          uri: resource.uri,
          mimeType: resource.mimeType,
          text: content,
        },
      ],
    };
  }



  private async tryReadLiveResource(uri: string): Promise<{ mimeType: string; text: string } | null> {
    if (!uri.startsWith('oc://')) return null;
    try {
      return await readLiveResource(this.sessionManager, uri);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Unknown resource:')) {
        throw new ResourceRpcError(MCPErrorCodes.INVALID_PARAMS, error.message, { uri });
      }
      throw error;
    }
  }

  /**
   * Handle resources/subscribe request
   */
  private async handleResourcesSubscribe(params?: Record<string, unknown>): Promise<MCPResult> {
    const uri = this.requireResourceUri(params, 'resources/subscribe');
    assertLiveResourceAccess(this.sessionManager, uri);
    const context = currentRequestContext();
    if (!context?.mcpSessionId && context?.channel === 'http') {
      throw new ResourceRpcError(
        MCPErrorCodes.INVALID_REQUEST,
        'resources/subscribe over HTTP requires an Mcp-Session-Id from initialize',
      );
    }
    const result = this.resourceSubscriptions.subscribe(uri);
    return { ...result };
  }

  /**
   * Handle resources/unsubscribe request
   */
  private async handleResourcesUnsubscribe(params?: Record<string, unknown>): Promise<MCPResult> {
    const uri = this.requireResourceUri(params, 'resources/unsubscribe');
    const result = this.resourceSubscriptions.unsubscribe(uri);
    return { ...result };
  }

  private requireResourceUri(params: Record<string, unknown> | undefined, method: string): string {
    if (!params) {
      throw new Error(`Missing params for ${method}`);
    }
    const uri = params.uri;
    if (typeof uri !== 'string' || uri.length === 0) {
      throw new Error('Missing resource uri');
    }
    return uri;
  }

  private wireLiveResourceUpdateEmitters(): void {
    if (typeof this.sessionManager.addEventListener === 'function') {
      this.sessionManager.addEventListener((event) => {
        if (event.type === 'session:target-added' || event.type === 'session:target-removed' || event.type === 'session:target-closed') {
          this.emitResourceUpdated(sessionTabsUri(event.sessionId));
          this.emitResourceUpdated(sessionStateUri(event.sessionId));
        }
        if (event.type === 'session:created' || event.type === 'session:deleted') {
          const uri = sessionStateUri(event.sessionId);
          const tenantId = this.resourceNotificationTenant(uri);
          this.emitResourceUpdated(uri);
          this.emitResourcesListChanged(tenantId);
        }
      });
    }
    if (this.liveResourceLifecycleUnsubscribe) return;
    this.liveResourceLifecycleUnsubscribe = getLifecycleBus().on('*', (event: LifecycleEvent) => {
      if ('sessionId' in event) {
        if (event.kind.startsWith('target:') || event.kind.startsWith('worker:')) {
          this.emitResourceUpdated(sessionTabsUri(event.sessionId));
          this.emitResourceUpdated(sessionStateUri(event.sessionId));
        }
        if (event.kind.startsWith('session:')) {
          const uri = sessionStateUri(event.sessionId);
          const tenantId = this.resourceNotificationTenant(uri);
          this.emitResourceUpdated(uri);
          this.emitResourcesListChanged(tenantId);
        }
      }
    });
  }

  private deliveryTransports(): MCPTransport[] {
    return [...(this.localTransport ? [this.localTransport] : []), ...this.sessionTransports];
  }

  private emitResourceUpdated(uri: string): void {
    this.resourceSubscriptions.emitUpdated(uri, this.resourceEventTransport);
    const tenantId = this.resourceNotificationTenant(uri);
    for (const transport of this.deliveryTransports()) {
      transport.publishResourceUpdated?.(uri, tenantId);
    }
  }

  private emitResourcesListChanged(tenantId = currentRequestContext()?.tenantId): void {
    this.resourceSubscriptions.emitListChanged(this.resourceEventTransport);
    for (const transport of this.deliveryTransports()) {
      transport.publishResourcesChanged?.(tenantId);
    }
  }

  /**
   * Tenant that owns a live resource URI, so modern change streams stay
   * inside the tenant that opened them. Unresolved ownership yields
   * undefined and the HTTP transport then publishes nothing.
   */
  private resourceNotificationTenant(uri: string): string | undefined {
    const parsed = parseLiveResourceUri(uri);
    if (
      parsed?.id &&
      (parsed.kind === 'session-tabs' || parsed.kind === 'session-state' || parsed.kind === 'journal')
    ) {
      const session = typeof this.sessionManager.getSession === 'function'
        ? this.sessionManager.getSession(parsed.id)
        : undefined;
      return session?.tenantId
        ?? this.sessionTenants.get(parsed.id)
        ?? currentRequestContext()?.tenantId;
    }
    return currentRequestContext()?.tenantId;
  }

  /** Publish a tool registry change to legacy clients and modern subscriptions. */
  public emitListChanged(): void {
    this.broadcast({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' } as unknown as MCPResponse);
    for (const transport of this.deliveryTransports()) {
      transport.publishToolsChanged?.();
    }
  }

  /**
   * Handle tools/call request
   */
  private async handleToolsCall(
    params?: Record<string, unknown>,
    requestId?: number | string,
    principal?: Principal,
    signal?: AbortSignal,
    transportContext?: TransportMessageContext,
  ): Promise<MCPResult> {
    if (!params) {
      throw new Error('Missing params for tools/call');
    }

    const toolName = params.name as string;
    // `workspace` addresses browser state; it is consumed here and never
    // reaches tool handlers, except oc_workspace, which manages the handles.
    const rawToolArgs = (params.arguments || {}) as Record<string, unknown>;
    const managesWorkspaces = toolName === 'oc_workspace';
    const { workspace: workspaceArg, ...argsWithoutWorkspace } = rawToolArgs;
    const toolArgs = managesWorkspaces ? rawToolArgs : argsWithoutWorkspace;
    const telemetryToolArgs = redactToolArgsForTelemetry(toolName, toolArgs);
    const mcpSessionId = transportContext?.mcpSessionId ?? currentRequestContext()?.mcpSessionId;
    // HTTP/broker clients get one implicit browser session per MCP transport
    // session. Explicit logical session IDs remain an opt-in sharing surface;
    // stdio callers retain the historical "default" session.
    let sessionId = (
      toolArgs.sessionId
      || params.sessionId
      || implicitBrowserSessionId(mcpSessionId)
      || 'default'
    ) as string;
    const requestTenantId = transportContext?.tenantId ?? currentRequestContext()?.tenantId;
    const effectiveTenantId = resolveEffectiveTenantId(principal, requestTenantId);
    const shouldBindTenant = isTenantScopedPrincipal(principal) || requestTenantId !== undefined;

    if (!toolName) {
      throw new Error('Missing tool name');
    }

    // Stateless (2026-07-28) requests must name browser state explicitly with
    // a server-minted workspace handle; nothing is inferred from the
    // connection. Invalid, expired, foreign or stale handles are rejected
    // here, before any browser session is created or touched.
    const workspaceSession = this.resolveWorkspaceSession(
      toolName,
      toolArgs,
      managesWorkspaces ? undefined : workspaceArg,
      effectiveTenantId,
    );
    if (workspaceSession && 'error' in workspaceSession) {
      const deniedResult: MCPResult = {
        content: [{ type: 'text', text: workspaceSession.error.message }],
        structuredContent: { error: { code: workspaceSession.error.code, message: workspaceSession.error.message } },
        isError: true,
      };
      this.recordToolOutputObservability(toolName, deniedResult);
      return deniedResult;
    }
    if (workspaceSession) sessionId = workspaceSession.sessionId;

    // Session-tenant binding: reject if the session was already claimed by a
    // different authenticated or explicit transport/header tenant. The first caller to COMPLETE
    // an authorized + validated call wins — the claim itself is deferred
    // until after scope / tool / args checks pass, so a denied or invalid
    // request cannot lock a sessionId and block other tenants.
    // Disabled/legacy callers without an explicit request tenant and stdio
    // callers remain backward-compatible and unbound.
    if (shouldBindTenant && effectiveTenantId) {
      const managedTenantId = this.sessionManager.getSession?.(sessionId)?.tenantId;
      const claimedBy = this.sessionTenants.get(sessionId)
        ?? (
          managedTenantId === DEFAULT_TENANT_ID && !isTenantScopedPrincipal(principal)
            ? undefined
            : managedTenantId
        );
      if (claimedBy !== undefined && claimedBy !== effectiveTenantId) {
        console.error(
          `[MCPServer] tenant binding violation: session=${sessionId} claimedBy=${claimedBy} requestedBy=${effectiveTenantId} tool=${toolName}`,
        );
        if (principal) {
          try {
            logAuditEntry(toolName, sessionId, toolArgs, undefined, {
              keyId: principal.keyId,
              tenantId: effectiveTenantId,
              scopes: principal.scopes,
            });
          } catch {
            // best-effort
          }
        }
        const deniedResult: MCPResult = {
          content: [
            {
              type: 'text',
              text: `Forbidden: session '${sessionId}' is owned by another tenant.`,
            },
          ],
          isError: true,
        };
        this.recordToolOutputObservability(toolName, deniedResult);
        return deniedResult;
      }
    }

    // Scope gate: if a principal was provided by the transport, check it can
    // call this tool. Absent principal (e.g. stdio) is treated as full access
    // so there is no regression for non-HTTP users.
    if (principal && !isAllowed(toolName, principal.scopes)) {
      const needed = requiredScope(toolName);
      console.error(
        `[MCPServer] scope denied: tool=${toolName} tenant=${principal.tenantId} required=${needed} granted=${principal.scopes.join(',')}`,
      );
      try {
        logAuditEntry(
          toolName,
          sessionId,
          toolArgs,
          undefined,
          {
            keyId: principal.keyId,
            tenantId: principal.tenantId,
            scopes: principal.scopes,
          },
        );
      } catch {
        // best-effort
      }
      const forbiddenResult: MCPResult = {
        content: [
          {
            type: 'text',
            text: `Forbidden: tool '${toolName}' requires scope '${needed}'.`,
          },
        ],
        isError: true,
      };
      this.recordToolOutputObservability(toolName, forbiddenResult);
      return forbiddenResult;
    }

    // Handle the expand_tools meta-tool before normal tool lookup.
    // It is classified as a core tool, so capability filters that exclude
    // core must hide and reject it just like any other core tool.
    if (toolName === 'expand_tools') {
      if (!this.isCapabilityAllowed('core')) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ code: 'CAPABILITY_DISABLED', capability: 'core' }),
          }],
          isError: true,
        };
      }
      // If a specific tool name is requested (capability gate check), verify it is allowed
      const requestedTool = toolArgs?.name as string | undefined;
      if (requestedTool) {
        const registry = this.tools.get(requestedTool);
        if (registry && !this.isCapabilityAllowed(registry.definition.capability)) {
          const capability = registry.definition.capability ?? 'core';
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({ code: 'CAPABILITY_DISABLED', capability }),
            }],
            isError: true,
          };
        }
      }

      const oldTier = this.exposedTier;
      const tier = parseInt(String(toolArgs?.tier ?? '2'), 10) || 2;
      this.expandToolTier(Math.min(tier, 3) as ToolTier);

      // Collect newly-exposed tool definitions for clients that don't support list_changed
      // Only include capability-allowed tools
      const newTools = Array.from(this.tools.values())
        .filter(r => {
          const t = getToolTier(r.definition.name);
          return t <= this.exposedTier && t > oldTier &&
            this.isCapabilityAllowed(r.definition.capability);
        })
        .map(r => r.definition);

      const toolCount = Array.from(this.tools.values()).filter(
        r => getToolTier(r.definition.name) <= this.exposedTier &&
          this.isCapabilityAllowed(r.definition.capability)
      ).length;

      let text = `Tool tier expanded to ${this.exposedTier}. Now exposing ${toolCount} tools.`;
      if (newTools.length > 0) {
        text += `\n\nNewly available tools:\n${JSON.stringify(newTools, null, 2)}\n\nYou can now call these tools directly by name.`;
      }

      const expandResult: MCPResult = {
        content: [{ type: 'text', text }],
      };
      this.recordToolOutputObservability(toolName, expandResult);
      return expandResult;
    }

    // Capability gate check: reject calls to tools excluded by --tools-only / --disable-tools
    if (this.capabilityFilter) {
      const registry = this.tools.get(toolName);
      if (registry && !this.isCapabilityAllowed(registry.definition.capability)) {
        const capability = registry.definition.capability ?? 'core';
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ code: 'CAPABILITY_DISABLED', capability }),
          }],
          isError: true,
        };
      }
    }

    const tool = this.tools.get(toolName);
    if (!tool) {
      throw new Error(`Unknown tool: ${toolName}`);
    }

    // Validate required arguments before session init (avoids Chrome launch on bad input)
    const requiredFields = (tool.definition.inputSchema as { required?: string[] }).required;
    if (requiredFields && requiredFields.length > 0) {
      const missing = requiredFields.filter((field) => !(field in toolArgs) || toolArgs[field] === undefined || toolArgs[field] === null);
      if (missing.length > 0) {
        const missingArgsResult: MCPResult = {
          content: [{ type: 'text', text: `Error: Missing required argument(s): ${missing.join(', ')}` }],
          isError: true,
        };
        this.recordToolOutputObservability(toolName, missingArgsResult);
        return missingArgsResult;
      }
    }

    // ─── Secrets substitution (#834) ──────────────────────────────────────
    // Replace `${SECRET:NAME}` tokens with real values at the whitelisted
    // argument paths only. The handler receives the literal secret value
    // for typing/network use, but the response/trace/skill record layers
    // re-redact it on the way out so secrets never reach LLM-visible
    // artifacts. A missing secret raises MissingSecretError → structured
    // MCP error result.
    let substitutedArgs: Record<string, unknown>;
    try {
      substitutedArgs = applySecretWhitelist(toolName, toolArgs);
    } catch (err) {
      if (err instanceof MissingSecretError) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: 'MISSING_SECRET',
                code: 'MISSING_SECRET',
                name: err.secretName,
                message: `Secret "${err.secretName}" is referenced via \${SECRET:${err.secretName}} but was not loaded. Pass --secrets <path> at server startup.`,
              }),
            },
          ],
          isError: true,
        };
      }
      throw err;
    }

    // Rate limit check — reject before doing any work, including a modern
    // roots round trip, so unanswered input_required rounds are metered too.
    // Only switch to tenant-scoped keying in real api-key mode; disabled and
    // legacy modes synthesize a fixed principal ('anonymous' / 'legacy'), so
    // keying by their tenantId would collapse every HTTP session into one
    // bucket and let one noisy client throttle unrelated sessions. Fall back
    // to per-session keying for stdio callers (no principal) and for the
    // synthetic disabled/legacy principals.
    if (this.rateLimiter) {
      const rateLimitKey =
        principal && principal.mode === 'api-key'
          ? SessionRateLimiter.tenantKey(principal.tenantId)
          : sessionId;
      const rateResult = this.rateLimiter.check(rateLimitKey);
      if (!rateResult.allowed) {
        console.error(`[MCPServer] Rate limit exceeded for session ${sessionId}, retry after ${rateResult.retryAfterSec}s`);
        try { getMetricsCollector().inc('openchrome_rate_limit_rejections_total', withTenantLabel({ tool: toolName })); } catch { /* best-effort */ }
        const rateLimitResult: MCPResult = {
          content: [
            {
              type: 'text',
              text: `Rate limit exceeded. Too many requests from this session. Please retry after ${rateResult.retryAfterSec} second(s). Current limit: ${process.env.OPENCHROME_RATE_LIMIT_RPM || DEFAULT_RATE_LIMIT_RPM} requests/minute.`,
            },
          ],
          isError: true,
        };
        this.recordToolOutputObservability(toolName, rateLimitResult);
        return rateLimitResult;
      }
    }

    const legacyRootsScope = this.rootsScopeId(transportContext);
    const rootsScope = legacyRootsScope ?? sessionId;
    const roots = currentRequestContext()?.protocolEra === 'modern'
      ? await this.modernRootsForTool(toolName, substitutedArgs)
      : legacyRootsScope ? getSessionMcpRoots(legacyRootsScope) : undefined;

    const rootsDenial = this.enforceNetworkRootsForTool(
      rootsScope,
      roots,
      toolName,
      substitutedArgs,
    );
    if (rootsDenial) {
      this.recordToolOutputObservability(toolName, rootsDenial);
      return rootsDenial;
    }

    const fileRootsDenial = this.enforceFileRootsForTool(
      rootsScope,
      roots,
      toolName,
      substitutedArgs,
    );
    if (fileRootsDenial) {
      this.recordToolOutputObservability(toolName, fileRootsDenial);
      return fileRootsDenial;
    }

    // All static gates passed (scope, tool existence, required args). Only
    // now do we claim the session for the caller's tenant — a denied or
    // invalid call must NOT be able to lock a sessionId that would then
    // block other tenants. (Codex round-6 P1.)
    if (shouldBindTenant && effectiveTenantId && !this.sessionTenants.has(sessionId)) {
      this.sessionTenants.set(sessionId, effectiveTenantId);
    }

    // Auto-expand tier if a higher-tier tool is called directly
    // This handles the case where the AI learned about the tool from documentation
    const toolTier = getToolTier(toolName);
    if (toolTier > this.exposedTier) {
      this.expandToolTier(toolTier);
    }

    const requiresBrowserSession = shouldInitializeBrowserSession(toolName, substitutedArgs);
    if (requiresBrowserSession) {
      try {
        getCDPClient().markManagedBrowserDemand();
      } catch {
        // CDP client may not be initialized yet; session initialization below
        // still owns the actual connection attempt.
      }
    }

    // Reconnection wait — if Chrome is reconnecting, wait for it to complete
    // instead of rejecting immediately. This is server-level resilience, not orchestration.
    // Allow lifecycle tools that must work during disconnection (oc_stop, oc_session_resume, etc.)
    if (requiresBrowserSession) try {
      const cdpClient = getCDPClient();
      if (cdpClient.isReconnecting()) {
        console.error(`[MCPServer] Tool call "${toolName}" arrived during reconnection, waiting...`);
        try { getMetricsCollector().inc('openchrome_tool_calls_total', withTenantLabel({ tool: toolName, status: 'reconnecting_wait' })); } catch { /* best-effort */ }
        const reconnectResult = await new Promise<'reconnected' | 'failed' | 'timeout'>((resolve) => {
          const timeout = setTimeout(() => {
            cdpClient.removeConnectionListener(listener);
            resolve('timeout');
          }, DEFAULT_RECONNECT_TIMEOUT_MS);

          const listener = (event: ConnectionEvent) => {
            if (event.type === 'reconnected' || event.type === 'connected') {
              clearTimeout(timeout);
              cdpClient.removeConnectionListener(listener);
              resolve('reconnected');
            } else if (event.type === 'reconnect_failed' || event.type === 'disconnected') {
              clearTimeout(timeout);
              cdpClient.removeConnectionListener(listener);
              resolve('failed');
            }
          };
          cdpClient.addConnectionListener(listener);

          // Check again in case reconnection completed between the if-check and listener registration
          if (!cdpClient.isReconnecting()) {
            clearTimeout(timeout);
            cdpClient.removeConnectionListener(listener);
            resolve('reconnected');
          }
        });

        if (reconnectResult !== 'reconnected') {
          const reconnectResultPayload: MCPResult = {
            content: [
              {
                type: 'text',
                text: `Chrome reconnection ${reconnectResult === 'timeout' ? 'timed out' : 'failed'}. The server could not re-establish the connection. Try again or check if Chrome is running.`,
              },
            ],
            isError: true,
          };
          this.recordToolOutputObservability(toolName, reconnectResultPayload);
          return reconnectResultPayload;
        }
        console.error(`[MCPServer] Reconnection complete, proceeding with "${toolName}"`);
      }
    } catch {
      // CDPClient may not be initialized — proceed with normal flow
    }

    const taskEnvelopeId = taskEnvelopeIdForTool(toolName, toolArgs);

    // Start activity tracking
    const callId = this.activityTracker!.startCall(toolName, sessionId || 'default', telemetryToolArgs, requestId);
    getDashboardState().recordToolStart(sessionId || 'default', toolName, telemetryToolArgs, callId);
    const toolStartTime = Date.now();

    const runHarnessId = isRunHarnessEnabled() ? extractRunId(toolArgs) : undefined;
    if (runHarnessId && !toolName.startsWith('oc_run_')) {
      try {
        const runStore = getRunStore();
        const runTabId = typeof toolArgs.tabId === 'string' ? toolArgs.tabId : undefined;
        runStore.appendToolStarted({
          run_id: runHarnessId,
          session_id: sessionId,
          tab_id: runTabId,
          tool: toolName,
          args: toolArgs,
        });
        if (RUN_HARNESS_LONG_TASK_TOOLS.has(toolName)) {
          runStore.appendRunEvent({
            run_id: runHarnessId,
            session_id: sessionId,
            tab_id: runTabId,
            kind: 'progress',
            tool: toolName,
            message: 'long task started',
            metadata: { stage: 'started' },
          });
        }
      } catch {
        // best-effort run ledger; never alter tool behavior
      }
    }


    // Adaptive heartbeat: switch to heavy mode during tool execution
    try {
      const cdpClient = getCDPClient();
      if (cdpClient.setHeartbeatMode) {
        cdpClient.setHeartbeatMode('heavy');
      }
      if (this.heartbeatIdleTimer) {
        clearTimeout(this.heartbeatIdleTimer);
        this.heartbeatIdleTimer = null;
      }
    } catch {
      // CDP client may not be initialized yet
    }

    try {
      // Ensure session exists.
      // Use a longer timeout when autoLaunch is enabled because Chrome launch (up to 30s)
      // + puppeteer.connect (up to 15s) can exceed the default 30s session init timeout.
      if (sessionId && requiresBrowserSession) {
        const globalConfig = getGlobalConfig();
        // Attaching to the user's own Chrome waits for a human to click
        // "Allow"; give that connect a budget a person can meet.
        const awaitsConsent = getPinnedAttachUserDataDir(globalConfig.port) !== undefined;
        const sessionInitTimeout = awaitsConsent
          ? DEFAULT_SESSION_INIT_TIMEOUT_CONSENT_MS
          : globalConfig.autoLaunch
            ? DEFAULT_SESSION_INIT_TIMEOUT_AUTO_LAUNCH_MS
            : DEFAULT_SESSION_INIT_TIMEOUT_MS;

        // A-3: Time-based budget propagation. In legacy mode, fall back to the
        // old Promise.race-with-setTimeout pattern so ops can revert instantly
        // via OPENCHROME_SESSION_INIT_BUDGET_MODE=legacy.
        if (isLegacyBudgetMode()) {
          let sessionInitTid: ReturnType<typeof setTimeout>;
          await Promise.race([
            this.sessionManager.getOrCreateSession(sessionId).finally(() => clearTimeout(sessionInitTid)),
            new Promise<never>((_, reject) => {
              sessionInitTid = setTimeout(() => reject(new Error(`Session initialization timed out after ${sessionInitTimeout}ms`)), sessionInitTimeout);
            }),
          ]);
        } else {
          const budget = createBudget(sessionInitTimeout, 'session-init');
          let sessionInitTid: ReturnType<typeof setTimeout>;
          try {
            await Promise.race([
              this.sessionManager.getOrCreateSession(sessionId, budget).finally(() => clearTimeout(sessionInitTid)),
              // Outer safety net — budget-aware code should always win this race,
              // but add a small slack (+2s) in case an un-budgeted code path hangs.
              new Promise<never>((_, reject) => {
                sessionInitTid = setTimeout(
                  () => reject(new Error(`Session initialization timed out after ${sessionInitTimeout + 2000}ms (budget outer safety)`)),
                  sessionInitTimeout + 2000,
                );
              }),
            ]);
          } catch (err) {
            if (err instanceof SessionInitBudgetExhausted) {
              try {
                getMetricsCollector().inc(
                  'openchrome_session_init_budget_exhausted_total',
                  { stage: err.stage },
                );
              } catch { /* best-effort */ }
              console.error(
                `[MCPServer] Session init budget exhausted: stage=${err.stage} elapsed=${err.elapsedMs}ms total=${err.totalMs}ms`,
              );
            }
            throw err;
          }
        }
      }

      // Wait at gate if paused
      if (this.operationController) {
        let gateTid: ReturnType<typeof setTimeout>;
        let onGateAbort: (() => void) | undefined;
        try {
          await Promise.race([
            this.operationController.gate(callId).finally(() => clearTimeout(gateTid)),
            new Promise<never>((_, reject) => {
              gateTid = setTimeout(() => reject(new Error(`Operation gate timed out after ${DEFAULT_OPERATION_GATE_TIMEOUT_MS}ms`)), DEFAULT_OPERATION_GATE_TIMEOUT_MS);
            }),
            // A call paused at the dashboard gate has not started: cancelling
            // it (including drain) releases it immediately.
            new Promise<never>((_, reject) => {
              onGateAbort = () => reject(new ToolAttemptError('TOOL_CANCELLED', 'not_started'));
              if (signal?.aborted) onGateAbort();
              else signal?.addEventListener('abort', onGateAbort, { once: true });
            }),
          ]);
        } finally {
          clearTimeout(gateTid!);
          if (onGateAbort) signal?.removeEventListener('abort', onGateAbort);
        }
      }

      // Identify heavy tools that may block the event loop legitimately
      // (screenshot captures, full-page DOM reads, bulk cookie scans, arbitrary JS).
      const isHeavyTool = HEAVY_TOOLS.has(toolName);

      const eventLoopMonitor = getGlobalEventLoopMonitor();
      if (isHeavyTool && eventLoopMonitor) {
        eventLoopMonitor.beginHeavyOperation();
      }

      // MCP progress-notifications wiring (#869). When the client passed
      // `_meta.progressToken` on tools/call, build a per-call coalescing
      // reporter and thread it through every ToolContext invocation site
      // (initial, post-reconnect retry, swallowed-error retry). flushProgress
      // runs in the outer finally so a trailing coalesced update is always
      // delivered before tools/call returns.
      const progressToken = (
        params as { _meta?: { progressToken?: string | number | null } } | undefined
      )?._meta?.progressToken ?? undefined;
      const { reporter: reportProgress, flush: flushProgress } =
        this.createProgressReporter(progressToken);

      let result: MCPResult;
      const executionStartedAt = Date.now();
      const executionDeadline = executionStartedAt + DEFAULT_TOOL_EXECUTION_TIMEOUT_MS;
      const retrySafe = tool.definition.annotations?.readOnlyHint === true && !(toolName === 'wait_for' && substitutedArgs.type === 'function');
      try {
        const toolContext: ToolContext = {
          startTime: Date.now(),
          deadlineMs: DEFAULT_TOOL_EXECUTION_TIMEOUT_MS,
          signal,
          principal,
          clientCapabilities: this.getCurrentClientCapabilities(),
          requestClient: this.getCurrentRequestClient(),
          reportProgress,
        };
        result = await runToolAttempt(
          attemptSignal => tool.handler(sessionId, substitutedArgs, { ...toolContext, signal: attemptSignal }),
          executionDeadline, signal,
        );
      } catch (handlerError) {
        if (isConnectionError(handlerError) && retrySafe && !signal?.aborted && Date.now() < executionDeadline) {
          // Attempt internal reconnection before surfacing error to LLM
          console.error(`[MCPServer] Connection error during ${toolName}, attempting auto-reconnect...`);
          const cdpClient = getCDPClient();
          try {
            await runToolAttempt(async recoverySignal => {
              await cdpClient.forceReconnect();
              if (recoverySignal.aborted) throw recoverySignal.reason;
              await this.sessionManager.reconcileAfterReconnect();
            }, Math.min(executionDeadline, Date.now() + DEFAULT_RECONNECT_TIMEOUT_MS), signal);
            const retryToolContext: ToolContext = {
              startTime: Date.now(),
              deadlineMs: DEFAULT_TOOL_EXECUTION_TIMEOUT_MS,
              signal,
              principal,
              clientCapabilities: this.getCurrentClientCapabilities(),
              requestClient: this.getCurrentRequestClient(),
              reportProgress,
            };
            result = await runToolAttempt(
              attemptSignal => tool.handler(sessionId, substitutedArgs, { ...retryToolContext, startTime: executionStartedAt, signal: attemptSignal }),
              executionDeadline, signal,
            );
          } catch (retryError) {
            if (isMcpInputRequiredError(retryError)) throw retryError;
            if (retryError instanceof ToolAttemptError) throw retryError;
            throw handlerError; // Preserve the original connection failure otherwise
          }
        } else {
          throw handlerError;
        }
      } finally {
        // Always restore normal threshold after heavy tool completes (success or error)
        if (isHeavyTool && eventLoopMonitor) {
          eventLoopMonitor.endHeavyOperation();
        }
        // Deliver any trailing coalesced progress update (#869). Safe to call
        // when no progressToken was supplied — flush is a no-op then.
        flushProgress();
      }

      // Check if the handler returned a connection error as MCPResult instead of throwing.
      // Tools like tabs_create and navigate catch connection errors internally and return
      // isError results, bypassing the thrown-error retry at the catch block above.
      if (result.isError && result.content?.[0]?.type === 'text') {
        const errorText = (result.content[0] as { text: string }).text;
        // Pass the string directly: isConnectionError() runs the value through
        // formatError(), which only extracts `.message` from Error instances and
        // otherwise calls String(value). A plain `{ message: errorText }` object
        // therefore stringifies to "[object Object]" and matches no pattern — which
        // had silently made this whole swallowed-error retry path dead code. (L1)
        if (isConnectionError(errorText) && !retrySafe) {
          result = { ...result, structuredContent: { ...result.structuredContent, execution: 'unknown', retryAllowed: false } };
        }
        if (isConnectionError(errorText) && retrySafe && !signal?.aborted && Date.now() < executionDeadline) {
          console.error(`[MCPServer] Detected swallowed connection error in "${toolName}" result, attempting reconnect + retry`);
          try {
            const cdpClientRetry = getCDPClient();
            await runToolAttempt(async recoverySignal => {
              await cdpClientRetry.forceReconnect();
              if (recoverySignal.aborted) throw recoverySignal.reason;
              await this.sessionManager.reconcileAfterReconnect();
            }, Math.min(executionDeadline, Date.now() + DEFAULT_RECONNECT_TIMEOUT_MS), signal);
            // Retry the tool call once
            const swallowedRetryContext: ToolContext = {
              startTime: Date.now(),
              deadlineMs: DEFAULT_TOOL_EXECUTION_TIMEOUT_MS,
              signal,
              principal,
              clientCapabilities: this.getCurrentClientCapabilities(),
              requestClient: this.getCurrentRequestClient(),
              reportProgress,
            };
            // Race the retry against the tool-execution timeout, exactly like the
            // initial dispatch and the thrown-error retry. A bare `await` here can
            // hang the stdio path indefinitely (no outer request timeout exists in
            // stdio mode), violating the never-hang contract. (SSOT decision D5 / L1)
            result = await runToolAttempt(
              attemptSignal => tool.handler(sessionId, substitutedArgs, { ...swallowedRetryContext, startTime: executionStartedAt, signal: attemptSignal }),
              executionDeadline, signal,
            );
            console.error(`[MCPServer] Retry after swallowed connection error succeeded for "${toolName}"`);
          } catch (retryError) {
            if (isMcpInputRequiredError(retryError)) throw retryError;
            console.error(`[MCPServer] Retry after swallowed connection error failed for "${toolName}":`, retryError);
            if (retryError instanceof ToolAttemptError) throw retryError;
            // Keep original error result
          }
        }
      }

      // Audit log successful invocation — correlation/timing fields come from
      // the active RequestContext + explicit meta, while auth context is added
      // when this request was authenticated.
      logAuditEntry(toolName, sessionId, toolArgs, undefined, {
        keyId: principal?.keyId,
        tenantId: principal?.tenantId,
        scopes: principal?.scopes,
        status: 'success',
        durationMs: Date.now() - toolStartTime,
      });

      // End activity tracking (success)
      this.activityTracker!.endCall(callId, 'success');
      const replayEnvelope = isCodegenEnabled() ? recordCodegenStep(sessionId, toolName, toolArgs) : undefined;
      if (replayEnvelope) {
        (result as Record<string, unknown>).replay = replayEnvelope;
      }
      result = redactSecrets(result);
      this.recordRecoveryTrajectory(callId, toolName, sessionId, telemetryToolArgs, result.isError ? 'no_progress' : 'success', result);
      getDashboardState().recordToolEnd(callId, 'success');
      this.emitResourceUpdated('oc://dashboard/state');

      // Record Prometheus metrics
      try {
        const metrics = getMetricsCollector();
        const durationSec = (Date.now() - toolStartTime) / 1000;
        metrics.inc('openchrome_tool_calls_total', withTenantLabel({ tool: toolName, status: 'success' }));
        metrics.observe('openchrome_tool_duration_seconds', withTenantLabel({ tool: toolName }), durationSec);
      } catch {
        // Best-effort metrics
      }

      // Record to task journal
      try {
        const journal = getTaskJournal();
        const toolSucceeded = (result as MCPResult).isError !== true;
        const entry = journal.createEntry(toolName, sessionId, telemetryToolArgs, Date.now() - toolStartTime, toolSucceeded);
        journal.record(entry);
        this.emitResourceUpdated(journalUri(sessionId));
        this.emitResourceUpdated(journalUri(sessionId));
      } catch {
        // Best-effort journal recording
      }

      // Record to session recording (best-effort, skip recording tools themselves)
      try {
        const recorder = getActionRecorder();
        if (recorder.isRecording && !SKIP_RECORDING_TOOLS.has(toolName)) {
          const tabId = toolArgs['tabId'] as string | undefined;
          const summary = (result as Record<string, unknown>)?._summary as string | undefined;
          recorder.recordAction(toolName, telemetryToolArgs, Date.now() - toolStartTime, true, { tabId, summary }).then(() => {
            if (recorder.activeRecordingId) this.emitResourceUpdated(recordingUri(recorder.activeRecordingId));
          }).catch(() => {});
        }
      } catch {
        // Best-effort recording
      }

      this.settleHeartbeatAfterToolCall();

      const compressionConfig = getGlobalConfig().compression;
      const verbosity = compressionConfig?.verbosity ?? 'normal';

      if (callId) {
        const timing = this.activityTracker!.getCall(callId);
        if (timing?.duration !== undefined) {
          if (verbosity === 'verbose') {
            (result as Record<string, unknown>)._timing = {
              durationMs: timing.duration,
              startTime: timing.startTime,
              endTime: timing.endTime,
            };
          } else if (verbosity === 'normal') {
            (result as Record<string, unknown>)._timing = {
              durationMs: timing.duration,
            };
          }
          // compact: skip _timing entirely
        }
      }

      // Inject session context for AI agent continuity (#347 Phase 4)
      if (verbosity !== 'compact' && !['oc_checkpoint', 'oc_connection_health'].includes(toolName) && !STATE_STABLE_HIGH_FREQ_TOOLS.has(toolName)) {
        try {
          const cdpClient = getCDPClient();
          const metrics = cdpClient.getConnectionMetrics();
          const stats = this.sessionManager.getStats();
          (result as Record<string, unknown>)._sessionContext = {
            uptime: Math.round(process.uptime()),
            tabCount: stats.totalTargets,
            heartbeatMode: metrics.heartbeatMode,
            reconnectsSinceStart: metrics.reconnectCount,
            checkpointAvailable: true,
          };
        } catch {
          // Best-effort — don't fail tool calls for context injection
        }
      }

      // Inject profile state
      if (verbosity !== 'compact' && !STATE_STABLE_HIGH_FREQ_TOOLS.has(toolName)) {
        const profileInfo = this.buildProfileInfo();
        if (profileInfo) {
          (result as Record<string, unknown>)._profile = profileInfo.profile;
          if (profileInfo.warning) {
            const content = (result as Record<string, unknown>).content;
            if (Array.isArray(content)) {
              content.unshift({ type: 'text', text: profileInfo.warning });
            }
          }
        }
      }

      // Inject proactive hint into _hint, _hintMeta, and content[].
      // _hint / _hintMeta are non-standard fields that not all MCP clients
      // surface, so pushing into content[] guarantees the hint reaches the
      // user. Mirrors the error-path injection below for consistency.
      if (this.hintEngine) {
        const hintResult = this.hintEngine.getHint(toolName, result as Record<string, unknown>, false, sessionId, toolArgs, callId);
        const automation = buildAutomationInsight(toolName, result as Record<string, unknown>, false, hintResult ?? undefined);
        if (automation) {
          (result as Record<string, unknown>)._automation = automation;
        }
        if (hintResult) {
          const injectHint =
            verbosity !== 'compact' ||
            hintResult.severity === 'critical';
          if (injectHint) {
            (result as Record<string, unknown>)._hint = hintResult.hint;
            (result as Record<string, unknown>)._hintMeta = {
              severity: hintResult.severity,
              rule: hintResult.rule,
              fireCount: hintResult.fireCount,
              ...(hintResult.suggestion && { suggestion: hintResult.suggestion }),
              ...(hintResult.context && { context: hintResult.context }),
            };
            const content = (result as Record<string, unknown>).content;
            if (Array.isArray(content)) {
              content.push({ type: 'text', text: `\n${hintResult.hint}` });
            }
          }
        }
      }

      if (compressionConfig?.enabled && compressionConfig?.trackSavings && !(result as Record<string, unknown>)._compression) {
        (result as Record<string, unknown>)._compression = {
          level: compressionConfig.level ?? 'light',
          verbosity,
        };
      }

      await recordTaskToolCall(getTaskStore(), taskEnvelopeId, {
        ts: Date.now(),
        tool: toolName,
        sessionId,
        tenantId: principal?.tenantId,
        keyId: principal?.keyId,
        principalMode: principal?.mode,
        args: toolArgs,
        durationMs: Date.now() - toolStartTime,
        ok: result.isError !== true,
      });

      if (runHarnessId && !toolName.startsWith('oc_run_')) {
        try {
          const runStore = getRunStore();
          const runTabId = typeof toolArgs.tabId === 'string' ? toolArgs.tabId : undefined;
          const durationMs = Date.now() - toolStartTime;
          runStore.appendToolFinished({
            run_id: runHarnessId,
            session_id: sessionId,
            tab_id: runTabId,
            tool: toolName,
            args: toolArgs,
            ok: !result.isError,
            duration_ms: durationMs,
          });
          if (RUN_HARNESS_LONG_TASK_TOOLS.has(toolName)) {
            runStore.appendRunEvent({
              run_id: runHarnessId,
              session_id: sessionId,
              tab_id: runTabId,
              kind: 'partial_result',
              tool: toolName,
              ok: !result.isError,
              duration_ms: durationMs,
              message: result.isError ? 'long task returned an error result' : 'long task returned a synchronous final result',
              metadata: { stage: 'final_response' },
            });
          }
        } catch {
          // best-effort run ledger; never alter tool behavior
        }
      }


      // ─── Secrets redaction (#834) ─────────────────────────────────────
      // Last line of defense before the MCP envelope: replace any literal
      // secret value still present in the response (handler may have echoed
      // the substituted input, returned it inside a JSON blob, or surfaced
      // it via an error message) with `${SECRET:NAME}` placeholders. No-op
      // when --secrets was not passed.
      const finalResult = redactSecrets(result);
      this.recordToolOutputObservability(toolName, finalResult);
      return finalResult;
    } catch (error) {
      if (isMcpInputRequiredError(error)) {
        // One MRTR round is complete; the client retries with its input as a
        // new request. This is neither a tool success nor a tool failure.
        this.activityTracker!.endCall(callId, 'input_required');
        getDashboardState().recordToolEnd(callId, 'input_required');
        this.emitResourceUpdated('oc://dashboard/state');
        this.settleHeartbeatAfterToolCall();
        throw error;
      }
      const message = formatError(error);
      const redactedMessage = redactSecretString(message);
      const abortReason = isClientDisconnect(error) ? 'client_disconnect' : null;
      const aborted = abortReason !== null;

      // End activity tracking (error)
      this.activityTracker!.endCall(callId, aborted ? 'aborted' : 'error', message);
      this.recordRecoveryTrajectory(callId, toolName, sessionId, telemetryToolArgs, aborted ? 'aborted' : 'error', undefined, redactedMessage);
      getDashboardState().recordToolEnd(callId, aborted ? 'aborted' : 'error', message);
      this.emitResourceUpdated('oc://dashboard/state');

      // Audit log failed invocation — same correlation fields as success path.
      try {
        logAuditEntry(toolName, sessionId, toolArgs, undefined, {
          status: aborted ? 'aborted' : 'error',
          durationMs: Date.now() - toolStartTime,
          aborted,
          abortedAt: aborted ? new Date().toISOString() : undefined,
          abortReason: abortReason ?? undefined,
          errorMessage: message,
          billable: false,
        });
      } catch {
        // best-effort audit
      }

      // Record Prometheus metrics
      try {
        const metrics = getMetricsCollector();
        const durationSec = (Date.now() - toolStartTime) / 1000;
        metrics.inc('openchrome_tool_calls_total', withTenantLabel({ tool: toolName, status: aborted ? 'aborted' : 'error' }));
        if (aborted && abortReason) {
          metrics.inc('openchrome_tool_calls_aborted_total', withTenantLabel({ tool: toolName, reason: abortReason }));
        }
        metrics.observe('openchrome_tool_duration_seconds', withTenantLabel({ tool: toolName }), durationSec);
      } catch {
        // Best-effort metrics
      }

      // Record to task journal
      try {
        const journal = getTaskJournal();
        const entry = journal.createEntry(toolName, sessionId, toolArgs, Date.now() - toolStartTime, false);
        journal.record(entry);
      } catch {
        // Best-effort journal recording
      }

      // Record to session recording (best-effort, skip recording tools themselves)
      try {
        const recorder = getActionRecorder();
        if (recorder.isRecording && !SKIP_RECORDING_TOOLS.has(toolName)) {
          const tabId = toolArgs['tabId'] as string | undefined;
          const errMsg = message;
          recorder.recordAction(toolName, telemetryToolArgs, Date.now() - toolStartTime, false, { tabId, error: errMsg }).then(() => {
            if (recorder.activeRecordingId) this.emitResourceUpdated(recordingUri(recorder.activeRecordingId));
          }).catch(() => {});
        }
      } catch {
        // Best-effort recording
      }

      this.settleHeartbeatAfterToolCall();

      // Append reconnection guidance for connection errors
      const displayMessage = isConnectionError(error)
        ? message + RECONNECTION_GUIDANCE
        : message;

      // Timeout errors on tools with timeoutRecoverable=true return isError:false
      // so the LLM can continue with partial state (e.g., partially loaded DOM).
      // NOTE: navigate.ts now handles timeout coherence itself (checking readyState/elementCount
      // to decide success-with-warning vs genuine error). This fallback is kept for backward
      // compatibility with any other tools that set timeoutRecoverable=true.
      const errorIsError = error instanceof ToolAttemptError || !(isTimeoutError(error) && tool.timeoutRecoverable);

      const errResult: MCPResult = {
        content: [{ type: 'text', text: `Error: ${displayMessage}` }],
        isError: errorIsError,
        ...((error instanceof ToolAttemptError || error instanceof BrowserAdmissionError || isConnectionError(error)) && {
          structuredContent: { execution: error instanceof ToolAttemptError || error instanceof BrowserAdmissionError ? error.execution : 'unknown',
            code: error instanceof ToolAttemptError || error instanceof BrowserAdmissionError ? error.code : 'CONNECTION_LOST', retryAllowed: false },
        }),
      };

      if (callId) {
        const timing = this.activityTracker!.getCall(callId);
        if (timing?.duration !== undefined) {
          const verbosityErr = getGlobalConfig().compression?.verbosity ?? 'normal';
          if (verbosityErr === 'verbose') {
            (errResult as Record<string, unknown>)._timing = {
              durationMs: timing.duration,
              startTime: timing.startTime,
              endTime: timing.endTime,
            };
          } else if (verbosityErr === 'normal') {
            (errResult as Record<string, unknown>)._timing = {
              durationMs: timing.duration,
            };
          }
          // compact: skip _timing entirely
        }
      }

      // Inject profile state (no warning on error responses)
      const verbosityErr = getGlobalConfig().compression?.verbosity ?? 'normal';
      if (verbosityErr !== 'compact') {
        const profileInfoErr = this.buildProfileInfo();
        if (profileInfoErr) {
          (errResult as Record<string, unknown>)._profile = profileInfoErr.profile;
        }
      }

      // Inject proactive hint for errors into both _hint and content[]
      if (this.hintEngine) {
        const hintResult = this.hintEngine.getHint(toolName, errResult as Record<string, unknown>, true, sessionId, toolArgs, callId);
        const automation = buildAutomationInsight(toolName, errResult as Record<string, unknown>, true, hintResult ?? undefined);
        if (automation) {
          (errResult as Record<string, unknown>)._automation = automation;
        }
        if (hintResult) {
          (errResult as Record<string, unknown>)._hint = hintResult.hint;
          (errResult as Record<string, unknown>)._hintMeta = {
            severity: hintResult.severity,
            rule: hintResult.rule,
            fireCount: hintResult.fireCount,
            ...(hintResult.suggestion && { suggestion: hintResult.suggestion }),
            ...(hintResult.context && { context: hintResult.context }),
          };
          if (Array.isArray(errResult.content)) {
            errResult.content.push({ type: 'text', text: `\n${hintResult.hint}` });
          }
        }

        if (automation && shouldInjectAutomationFallback(automation, hintResult ?? undefined)) {
          if (Array.isArray(errResult.content)) {
            errResult.content.push({ type: 'text', text: `\n${formatAutomationFallback(automation)}` });
          }
        }
      }

      if (runHarnessId && !toolName.startsWith('oc_run_')) {
        try {
          const runStore = getRunStore();
          const runTabId = typeof toolArgs.tabId === 'string' ? toolArgs.tabId : undefined;
          const durationMs = Date.now() - toolStartTime;
          runStore.appendToolFinished({
            run_id: runHarnessId,
            session_id: sessionId,
            tab_id: runTabId,
            tool: toolName,
            args: toolArgs,
            ok: false,
            duration_ms: durationMs,
            message: displayMessage,
          });
          if (RUN_HARNESS_LONG_TASK_TOOLS.has(toolName)) {
            runStore.appendRunEvent({
              run_id: runHarnessId,
              session_id: sessionId,
              tab_id: runTabId,
              kind: 'warning',
              tool: toolName,
              ok: false,
              duration_ms: durationMs,
              message: displayMessage,
              metadata: { stage: 'failed_response' },
            });
          }
        } catch {
          // best-effort run ledger; never alter tool behavior
        }

      }

      await recordTaskToolCall(getTaskStore(), taskEnvelopeId, {
        ts: Date.now(),
        tool: toolName,
        sessionId,
        tenantId: principal?.tenantId,
        keyId: principal?.keyId,
        principalMode: principal?.mode,
        args: toolArgs,
        durationMs: Date.now() - toolStartTime,
        ok: !errorIsError,
      });

      // Secrets redaction (#834) — see success path. Error messages can
      // include the literal value (e.g. "type ... failed for value X").
      const finalErrResult = redactSecrets(errResult);
      this.recordToolOutputObservability(toolName, finalErrResult);
      return finalErrResult;
    }
  }


  private recordToolOutputObservability(toolName: string, result: MCPResult): void {
    try {
      const metrics = getMetricsCollector();
      const payload = stringifyResultPayload(result);
      const bytes = Buffer.byteLength(payload, 'utf8');
      metrics.observe('openchrome_tool_output_bytes', withTenantLabel({ tool: toolName }), bytes);
      metrics.observe('openchrome_tool_estimated_tokens', withTenantLabel({ tool: toolName }), estimateOutputTokensFromChars(payload.length));

      const compression = (result as Record<string, unknown>)._compression;
      if (compression && typeof compression === 'object') {
        const originalChars = (compression as Record<string, unknown>).originalChars;
        const compressedChars = (compression as Record<string, unknown>).compressedChars;
        const level = String((compression as Record<string, unknown>).level ?? 'unknown');
        if (typeof originalChars === 'number' && typeof compressedChars === 'number' && originalChars > compressedChars) {
          metrics.observe(
            'openchrome_tool_compression_saved_bytes',
            withTenantLabel({ tool: toolName, mode: level }),
            originalChars - compressedChars,
          );
        }
      }

      const cache = extractCacheStatus(result);
      if (cache) {
        metrics.inc('openchrome_cache_status_total', withTenantLabel({
          tool: toolName,
          status: cache.status,
          key_version: cache.keyVersion,
        }));
      }
    } catch {
      // Metrics are best-effort and must never affect tool responses.
    }
  }

  /**
   * Scope implication check (admin > write > read) without using a tool id.
   * Used by session-management methods that are not registered tools.
   */
  private hasScope(principal: Principal, needed: 'read' | 'write' | 'admin'): boolean {
    if (principal.scopes.includes('admin')) return true;
    if (needed === 'admin') return false;
    if (principal.scopes.includes('write')) return true;
    if (needed === 'write') return false;
    return principal.scopes.includes('read');
  }

  /**
   * Return an MCP "Forbidden" error result; also emits an audit entry so
   * the rejection is observable in the existing audit stream.
   */
  private forbiddenResult(
    method: string,
    sessionId: string,
    principal: Principal,
    text: string,
  ): MCPResult {
    try {
      logAuditEntry(method, sessionId, {}, undefined, {
        keyId: principal.keyId,
        tenantId: principal.tenantId,
        scopes: principal.scopes,
      });
    } catch {
      // best-effort
    }
    return {
      content: [{ type: 'text', text: `Forbidden: ${text}` }],
      isError: true,
    };
  }

  /**
   * Handle sessions/list request. In tenant-scoped auth modes the result is filtered to
   * sessions claimed by the caller's tenant (see sessionTenants); other auth
   * modes and stdio callers see all sessions (no regression).
   */
  private async handleSessionsList(principal?: Principal): Promise<MCPResult> {
    if (principal && !this.hasScope(principal, 'read')) {
      return this.forbiddenResult('sessions/list', 'n/a', principal, `scope 'read' required`);
    }
    const all = this.sessionManager.getAllSessionInfos();
    const visible = isTenantScopedPrincipal(principal)
      ? all.filter((s) => (this.sessionTenants.get(s.id) ?? s.tenantId) === principal.tenantId)
      : all;
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(visible, null, 2),
        },
      ],
    };
  }

  /**
   * Handle sessions/create request. Requires 'write' scope for authenticated
   * callers. In tenant-scoped auth modes, a requested sessionId that is already claimed
   * by a different tenant is rejected; on success the new session is bound
   * to the caller's tenantId in sessionTenants.
   */
  private async handleSessionsCreate(
    params?: Record<string, unknown>,
    principal?: Principal,
  ): Promise<MCPResult> {
    const sessionId = params?.sessionId as string | undefined;
    const name = params?.name as string | undefined;

    if (principal && !this.hasScope(principal, 'write')) {
      return this.forbiddenResult(
        'sessions/create',
        sessionId ?? 'n/a',
        principal,
        `scope 'write' required`,
      );
    }
    if (isTenantScopedPrincipal(principal) && sessionId) {
      const owner = this.sessionTenants.get(sessionId)
        ?? this.sessionManager.getSession?.(sessionId)?.tenantId;
      if (owner !== undefined && owner !== principal.tenantId) {
        return this.forbiddenResult(
          'sessions/create',
          sessionId,
          principal,
          `session '${sessionId}' is owned by another tenant`,
        );
      }
    }

    const session = await this.sessionManager.createSession({
      id: sessionId,
      name,
      ...(isTenantScopedPrincipal(principal) ? { tenantId: principal.tenantId } : {}),
    });

    if (isTenantScopedPrincipal(principal)) {
      this.sessionTenants.set(session.id, principal.tenantId);
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              sessionId: session.id,
              name: session.name,
              targetCount: session.targets.size,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  /**
   * Handle sessions/delete request. Requires 'write' scope and, in tenant-scoped
   * mode, matching tenant ownership of the session. On successful delete
   * the session-tenant binding is released so a later caller (possibly a
   * different tenant) can claim the same sessionId — this is the MCP-method
   * twin of the transport-level onSessionDelete hook wired in
   * wireRateLimiterCleanup(), closing the cleanup gap that otherwise
   * leaves stale bindings behind and produces spurious "owned by another
   * tenant" rejections after logical deletion.
   */
  private async handleSessionsDelete(
    params?: Record<string, unknown>,
    principal?: Principal,
  ): Promise<MCPResult> {
    const sessionId = params?.sessionId as string;
    if (!sessionId) {
      throw new Error('Missing sessionId');
    }

    if (principal && !this.hasScope(principal, 'write')) {
      return this.forbiddenResult(
        'sessions/delete',
        sessionId,
        principal,
        `scope 'write' required`,
      );
    }
    const managedSession = this.sessionManager.getSession?.(sessionId);
    const managedTenantId = managedSession?.tenantId;
    const boundTenantId = this.sessionTenants.get(sessionId);
    const requestTenantId = currentRequestContext()?.tenantId;
    const effectiveRequestTenantId = isTenantScopedPrincipal(principal)
      ? principal.tenantId
      : requestTenantId;
    const ownerTenantId = boundTenantId
      ?? (
        managedTenantId === DEFAULT_TENANT_ID && !isTenantScopedPrincipal(principal)
          ? undefined
          : managedTenantId
      );
    if (
      effectiveRequestTenantId !== undefined
      && ownerTenantId !== undefined
      && ownerTenantId !== effectiveRequestTenantId
    ) {
      const reason = `session '${sessionId}' is owned by another tenant`;
      if (principal) {
        return this.forbiddenResult('sessions/delete', sessionId, principal, reason);
      }
      return {
        content: [{ type: 'text', text: `Forbidden: ${reason}` }],
        isError: true,
      };
    }

    const tenantId = effectiveRequestTenantId
      ?? ownerTenantId
      ?? managedTenantId
      ?? DEFAULT_TENANT_ID;
    await this.sessionManager.deleteSession(sessionId);
    this.evictAssertEvidenceBestEffort(sessionId, tenantId, 'MCP sessions/delete');
    // Release the binding so sessionId (notably 'default') can be reclaimed
    // by a subsequent tenant after MCP-level deletion.
    this.sessionTenants.delete(sessionId);

    return {
      content: [
        {
          type: 'text',
          text: `Session ${sessionId} deleted`,
        },
      ],
    };
  }

  /**
   * Create an error response
   */
  private errorResponse(
    id: number | string,
    code: number,
    message: string,
    data?: unknown
  ): MCPResponse {
    const error: MCPError = { code, message };
    if (data !== undefined) {
      error.data = data;
    }
    return {
      jsonrpc: '2.0',
      id,
      error,
    };
  }

  /**
   * Get the session manager
   */
  getSessionManager(): SessionManager {
    return this.sessionManager;
  }

  /**
   * Get registered tool names
   */
  getToolNames(): string[] {
    return Array.from(this.tools.keys());
  }

  /**
   * Invoke a registered tool through the normal MCP tool-call pipeline for
   * internal background dispatchers. This preserves the same wrappers as a
   * client tools/call (secret substitution, scope/rate gates when present,
   * session setup, activity/journal/metrics, timeouts, and reconnect retry)
   * instead of calling the raw handler directly.
   */
  async invokeRegisteredToolForTask(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    principal?: Principal,
  ): Promise<MCPResult> {
    // Background work (oc_task_start) is tracked like a request so drain()
    // waits for it and cancels it at the deadline, and none starts while
    // the process is being replaced.
    if (this.draining) return this.drainingResult();
    const controller = new AbortController();
    const forward = (): void => controller.abort(signal?.reason);
    if (signal?.aborted) forward();
    else signal?.addEventListener('abort', forward, { once: true });
    const key = JSON.stringify(['task', randomUUID()]);
    this.toolCancellations.set(key, controller);
    // The starting call already resolved the browser session (and, on the
    // stateless era, its workspace). The request that started the task has
    // finished, so the nested call carries no protocol era and no bridge to
    // that client: client input is unavailable to background work.
    const current = currentRequestContext();
    const backgroundContext = {
      requestId: current?.requestId ?? generateRequestId(),
      ...(current?.tenantId ? { tenantId: current.tenantId } : {}),
      ...(current?.keyId ? { keyId: current.keyId } : {}),
      ...(current?.brokerClientId ? { brokerClientId: current.brokerClientId } : {}),
      ...(current?.channel ? { channel: current.channel } : {}),
      backgroundTask: true as const,
    };
    try {
      return await runWithRequestContext(backgroundContext, () => this.handleToolsCall(
        { name: toolName, arguments: { ...args, sessionId } },
        undefined,
        principal,
        controller.signal,
      ));
    } finally {
      signal?.removeEventListener('abort', forward);
      this.toolCancellations.delete(key);
    }
  }

  /**
   * Get a tool handler by name (for internal server-side plan execution).
   * Returns null if the tool is not registered.
   */

  private recordRecoveryTrajectory(
    callId: string,
    toolName: string,
    sessionId: string,
    toolArgs: Record<string, unknown>,
    resultStatus: RecoveryResultStatus,
    result?: MCPResult,
    error?: string,
  ): void {
    if (!this.recoveryLedger || !this.activityTracker) return;

    try {
      const recent = this.activityTracker.getRecentCalls(3, sessionId);
      const current = recent.find((call) => call.id === callId);
      const tabId = typeof toolArgs.tabId === 'string' ? toolArgs.tabId : undefined;
      const previousTrajectory = this.recoveryLedger.getLastNode(sessionId, tabId);
      const previousFailed =
        previousTrajectory?.resultStatus === 'error' ||
        previousTrajectory?.resultStatus === 'no_progress' ||
        previousTrajectory?.resultStatus === 'aborted';
      const recovered =
        resultStatus === 'success' &&
        previousTrajectory !== undefined &&
        previousFailed &&
        previousTrajectory.toolName !== toolName;
      const progressStatus =
        resultStatus === 'error' || resultStatus === 'no_progress' || current?.result === 'error'
          ? 'stuck'
          : 'unknown';
      const priorNoProgressCount =
        resultStatus === 'no_progress' &&
        previousTrajectory?.toolName === toolName &&
        previousTrajectory?.resultStatus === 'no_progress'
          ? 1
          : 0;
      const score = scoreFromToolResult({
        toolName,
        isError: resultStatus === 'error' || resultStatus === 'aborted' || result?.isError === true,
        resultText: summarizeResult(result),
        errorText: error,
        repeatedFailureCount: previousTrajectory?.resultStatus === 'error' ? 1 : 0,
        repeatedNoProgressCount: priorNoProgressCount,
        ...this.recoveryProgressEvidence(toolName, resultStatus, result),
      });

      this.recoveryLedger.record({
        sessionId,
        tabId,
        toolName,
        args: toolArgs,
        resultStatus: recovered ? 'recovered' : resultStatus,
        progressStatus,
        error,
        result,
        recoveryTool: recovered ? toolName : undefined,
        reward: score.score,
      });
    } catch {
      // Recovery telemetry is best-effort and must not affect tool behavior.
    }
  }

  private recoveryProgressEvidence(
    toolName: string,
    resultStatus: RecoveryResultStatus,
    result?: MCPResult,
  ): {
    urlChanged?: boolean;
    domChanged?: boolean;
    networkChanged?: boolean;
    dataItemsExtracted?: number;
    freshRefsDiscovered?: boolean;
    observationOnly?: boolean;
  } {
    if (resultStatus !== 'success' && resultStatus !== 'recovered') return {};
    const resultText = summarizeResult(result) ?? '';
    const hasRef = /\bref[_-]?[A-Za-z0-9]+|\[ref[^\]]+\]/.test(resultText);
    if (toolName === 'navigate' || toolName === 'tabs_create' || toolName === 'page_reload') {
      return { urlChanged: true, observationOnly: false };
    }
    if (toolName === 'act' || toolName === 'interact' || toolName === 'form_input' || toolName === 'fill_form') {
      return { domChanged: true, freshRefsDiscovered: hasRef, observationOnly: false };
    }
    if (toolName === 'extract_data') {
      return { dataItemsExtracted: this.countExtractedDataItems(result), observationOnly: false };
    }
    if (toolName === 'request_intercept' || toolName === 'network_capture_lite' || toolName === 'network_capture_full') {
      return { networkChanged: true, observationOnly: false };
    }
    return { freshRefsDiscovered: hasRef };
  }

  private countExtractedDataItems(result?: MCPResult): number {
    for (const item of result?.content ?? []) {
      if (typeof item.text !== 'string') continue;
      try {
        const parsed = JSON.parse(item.text) as {
          count?: unknown;
          fieldsFound?: unknown;
          items?: unknown;
          data?: unknown;
        };
        if (typeof parsed.count === 'number' && Number.isFinite(parsed.count)) return Math.max(0, parsed.count);
        if (Array.isArray(parsed.items)) return parsed.items.length;
        if (typeof parsed.fieldsFound === 'number' && Number.isFinite(parsed.fieldsFound)) return Math.max(0, parsed.fieldsFound);
        if (parsed.data && typeof parsed.data === 'object') {
          return Object.values(parsed.data as Record<string, unknown>).filter((value) => value !== null && value !== undefined && value !== '').length;
        }
      } catch {
        // Ignore non-JSON text payloads.
      }
    }
    return 0;
  }


  getToolHandler(toolName: string): ToolHandler | null {
    const registry = this.tools.get(toolName);
    return registry ? registry.handler : null;
  }

  /**
   * Get the full tool manifest with metadata
   */
  getToolManifest(): ToolManifest {
    const tools: ToolEntry[] = [];
    for (const registry of this.tools.values()) {
      tools.push({
        name: registry.definition.name,
        description: registry.definition.description,
        inputSchema: registry.definition.inputSchema,
        category: this.inferToolCategory(registry.definition.name),
      });
    }
    return {
      version: `${this.manifestVersion}`,
      generatedAt: Date.now(),
      tools,
      toolCount: tools.length,
    };
  }

  /**
   * Increment the manifest version (call when tools are dynamically added/removed)
   */
  incrementManifestVersion(): void {
    this.manifestVersion++;
  }

  /**
   * Infer the category of a tool from its name
   */
  private inferToolCategory(toolName: string): ToolCategory {
    if (['navigate', 'page_reload'].includes(toolName)) return 'navigation';
    if (['computer', 'form_input', 'drag_drop'].includes(toolName)) return 'interaction';
    if (['read_page', 'find', 'page_content', 'query_dom', 'oc_query'].includes(toolName)) return 'content';
    if (toolName === 'javascript_tool') return 'javascript';
    if (['network', 'cookies', 'storage', 'request_intercept', 'http_auth'].includes(toolName)) return 'network';
    if (['tabs_activate', 'tabs_context', 'tabs_create', 'tabs_close'].includes(toolName)) return 'tabs';
    if (['page_pdf', 'console_capture', 'performance_metrics', 'file_upload'].includes(toolName)) return 'media';
    if (['user_agent', 'geolocation', 'emulate_device'].includes(toolName)) return 'emulation';
    if (['workflow_init', 'workflow_status', 'workflow_collect', 'workflow_collect_partial', 'workflow_cleanup', 'execute_plan'].includes(toolName)) return 'orchestration';
    if (['worker', 'worker_update', 'worker_complete'].includes(toolName)) return 'worker';
    if (['fill_form', 'wait_for'].includes(toolName)) return 'composite';
    if (['batch_execute', 'lightweight_scroll'].includes(toolName)) return 'performance';
    if (toolName === 'memory') return 'content';
    if (toolName === 'oc_stop' || toolName === 'oc_profile_status') return 'lifecycle';
    return 'interaction';
  }

  /**
   * Build the _profile metadata object and optional one-time warning.
   * Returns null if profile state cannot be determined (e.g., launcher not initialized).
   */
  private buildProfileInfo(): {
    profile: Record<string, unknown>;
    warning: string | null;
  } | null {
    try {
      const launcher = getChromeLauncher(getGlobalConfig().port);
      const state = launcher.getProfileState();

      const profile: Record<string, unknown> = {
        type: state.type,
        extensions: state.extensionsAvailable,
      };

      if (state.cookieCopiedAt) {
        profile.cookieAge = formatAge(state.cookieCopiedAt);
      }

      let warning: string | null = null;
      if (!this.profileWarningShown && state.type !== 'real' && state.type !== 'explicit') {
        const parts: string[] = [];
        if (state.type === 'persistent') {
          parts.push('⚠️ Browser running with persistent OpenChrome profile (real Chrome profile is locked).');
          parts.push(`Available: synced cookies${state.cookieCopiedAt ? ` (${formatAge(state.cookieCopiedAt)})` : ''} — authentication may work`);
          parts.push('Not available: extensions, saved passwords, bookmarks');
          parts.push('Tip: If authentication fails, the cookie sync may be stale. Ask the user to close Chrome.');
        } else {
          parts.push('⚠️ Browser running with fresh temporary profile (no user data).');
          parts.push('Not available: cookies, extensions, saved passwords, localStorage, bookmarks');
          parts.push('Tip: The user will need to log in manually to any sites that require authentication.');
        }
        warning = parts.join('\n');
        this.profileWarningShown = true;
      }

      return { profile, warning };
    } catch {
      // Launcher may not be initialized yet
      return null;
    }
  }

  /**
   * Stop the server and clean up all Chrome resources
   */
  async stop(): Promise<void> {
    // Reentrancy guard: if stop() is already in progress, return the existing promise.
    // This prevents double-cleanup when SIGTERM and stdin-close fire simultaneously.
    if (this.stopPromise) {
      return this.stopPromise;
    }

    this.stopPromise = this._stopInternal();
    return this.stopPromise;
  }

  private async _stopInternal(): Promise<void> {
    this.disclosureBySession.clear();
    this.sessionlessHttpDisclosure = null;
    if (this.workspaceSweepTimer) {
      clearInterval(this.workspaceSweepTimer);
      this.workspaceSweepTimer = null;
    }
    this.workspaces.clear();
    this.clientCapabilitiesBySession.clear();
    // #960 — reject every in-flight server→client request before the
    // transport tears down so callers don't hang forever on Promises that
    // can never resolve.
    this.rejectAllPendingS2cRequests('s2c_aborted:connection_closed');

    if (this.liveResourceLifecycleUnsubscribe) {
      this.liveResourceLifecycleUnsubscribe();
      this.liveResourceLifecycleUnsubscribe = null;
    }

    // Stop dashboard
    if (this.dashboard) {
      this.dashboard.stop();
    }

    // Cancel the rate-limiter sweep timer (if running) so the process can
    // exit cleanly and tests don't leak timers across runs.
    if (this.rateLimiterSweepTimer) {
      clearInterval(this.rateLimiterSweepTimer);
      this.rateLimiterSweepTimer = null;
    }

    if (this.transport) {
      await this.transport.close();
      this.transport = null;
    }
    for (const attached of this.attachedTransports.splice(0)) {
      await attached.close().catch((error) => {
        console.error(`[MCPServer] attached transport close failed: ${formatError(error)}`);
      });
    }
    this.localTransport = null;
    this.sessionTransports.length = 0;

    // Scale timeout based on number of Chrome pool instances.
    // Each launcher.close() needs up to 5s for SIGTERM->SIGKILL escalation,
    // plus time for session/CDP cleanup before that.
    let poolInstanceCount = 0;
    try {
      const pool = getChromePool();
      poolInstanceCount = pool.getInstances().size;
    } catch { /* pool may not be initialized */ }

    // Base 5s for session/CDP cleanup + 6s per Chrome instance (5s kill + 1s buffer)
    const timeoutMs = Math.max(5000, 5000 + poolInstanceCount * 6000);

    let cleanupTimeout: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      this.cleanup(),
      new Promise<void>((resolve) => {
        cleanupTimeout = setTimeout(() => {
        console.error(`[MCPServer] Cleanup timed out after ${timeoutMs / 1000}s, forcing exit`);
        resolve();
        }, timeoutMs);
        cleanupTimeout.unref?.();
      }),
    ]);
    if (cleanupTimeout) {
      clearTimeout(cleanupTimeout);
    }
  }

  /**
   * Clean up all Chrome resources: sessions, connection pool, CDP, and Chrome process
   */
  private async cleanup(): Promise<void> {
    try {
      await this.sessionManager.cleanupAllSessions();
    } catch (e) {
      console.error('[MCPServer] Session cleanup error:', e);
    }

    try {
      const pool = getCDPConnectionPool();
      await pool.shutdown();
    } catch {
      // Pool may not have been initialized
    }

    try {
      const cdpClient = getCDPClient();
      if (cdpClient.isConnected()) {
        await cdpClient.disconnect();
      }
    } catch {
      // Client may not have been initialized
    }

    try {
      const launcher = getChromeLauncher();
      if (launcher.isConnected()) {
        await launcher.close();
        console.error('[MCPServer] Chrome process terminated');
      }
    } catch {
      // Launcher may not have been initialized
    }
  }

  /**
   * Check if dashboard is enabled
   */
  isDashboardEnabled(): boolean {
    return this.dashboard !== null && this.dashboard.running;
  }

  /**
   * Get the dashboard instance
   */
  getDashboard(): Dashboard | null {
    return this.dashboard;
  }
}

// Singleton instance
let mcpServerInstance: MCPServer | null = null;
let mcpServerOptions: MCPServerOptions = {};

export function setMCPServerOptions(options: Partial<MCPServerOptions>): void {
  // Replace (not merge) — keeps the pre-#829 reset semantics callers rely on:
  // `setMCPServerOptions({})` must clear previously set flags so that a fresh
  // singleton picks up defaults, not a stale partial mix.
  mcpServerOptions = { ...options };
}

export function getMCPServer(): MCPServer {
  if (!mcpServerInstance) {
    mcpServerInstance = new MCPServer(undefined, mcpServerOptions);
  }
  return mcpServerInstance;
}

/** Reset the MCP server singleton — for testing and programmatic server lifecycle only. */
export function _resetMCPServerForTesting(): void {
  mcpServerInstance = null;
  mcpServerOptions = {};
}
