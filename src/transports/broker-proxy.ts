import * as readline from 'readline';
import type { BrokerMetadata } from '../broker/discovery';
import { readBrokerMetadata } from '../broker/discovery';
import { MCPErrorCodes, MCPResponse } from '../types/mcp';
import { isPidAlive } from '../chrome/controller-lock';
import { getVersion } from '../core/version';

/**
 * Exit code a re-electing client uses when it detects its broker owner has died.
 * The MCP host respawns the stdio server, which re-runs the controller-lock
 * election (#1480 S2/S3) and — with the old owner gone — typically wins and
 * becomes the new owner, removing the single-point-of-failure (#1480 S4).
 */
export const BROKER_REELECT_EXIT_CODE = 75;

const MCP_SESSION_ID_HEADER = 'Mcp-Session-Id';
export const BROKER_CLIENT_ID_HEADER = 'X-OpenChrome-Broker-Client-Id';
const PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';
const BASE64_SENTINEL_PREFIX = '=?base64?';
const BASE64_SENTINEL_SUFFIX = '?=';

/** Server-defined JSON-RPC error code for "the browser behind this bridge is unavailable". */
export const BROKER_UNAVAILABLE_ERROR_CODE = -32000;

/**
 * The tool a bridge exposes while its broker cannot be reached. Calling it
 * retries the connection; its description carries the remediation.
 */
export const BRIDGE_CONNECT_TOOL_NAME = 'openchrome_connect_browser';

/** Methods whose Streamable HTTP request must carry an `Mcp-Name` header. */
const MCP_NAME_SOURCE: Readonly<Record<string, 'name' | 'uri'>> = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
};

/**
 * The protocol version a 2026-07-28-style request names in its per-request
 * envelope, or undefined for legacy (initialize-based) traffic.
 */
function modernProtocolVersion(message: Record<string, unknown>): string | undefined {
  const params = message.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return undefined;
  const meta = (params as Record<string, unknown>)._meta;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
  const version = (meta as Record<string, unknown>)[PROTOCOL_VERSION_META_KEY];
  return typeof version === 'string' ? version : undefined;
}

/**
 * Encode a header value per the Streamable HTTP value rules: plain visible
 * ASCII passes through; anything else (or a value that already looks like
 * the sentinel) is sent as `=?base64?{utf8-base64}?=`.
 */
export function encodeMcpHeaderValue(value: string): string {
  const needsBase64 = value.length === 0
    || (value.startsWith(BASE64_SENTINEL_PREFIX) && value.endsWith(BASE64_SENTINEL_SUFFIX))
    || value !== value.trim()
    // eslint-disable-next-line no-control-regex
    || /[^\x09\x20-\x7e]/.test(value);
  return needsBase64
    ? `${BASE64_SENTINEL_PREFIX}${Buffer.from(value, 'utf8').toString('base64')}${BASE64_SENTINEL_SUFFIX}`
    : value;
}

/** Routing headers a modern request needs; they mirror the JSON-RPC body. */
export function modernRequestHeaders(message: Record<string, unknown>): Record<string, string> | undefined {
  const version = modernProtocolVersion(message);
  if (!version || typeof message.method !== 'string') return undefined;
  const headers: Record<string, string> = {
    'MCP-Protocol-Version': version,
    'Mcp-Method': encodeMcpHeaderValue(message.method),
  };
  const nameField = MCP_NAME_SOURCE[message.method];
  const params = message.params as Record<string, unknown>;
  if (nameField && typeof params[nameField] === 'string') {
    headers['Mcp-Name'] = encodeMcpHeaderValue(params[nameField] as string);
  }
  return headers;
}

/** What the host is told when the broker cannot be resolved. */
export interface BrokerResolveFailure {
  message: string;
  errorCode?: string;
  remediation?: string[];
}

export function describeResolveFailureDefault(err: unknown): BrokerResolveFailure {
  const message = err instanceof Error ? err.message : String(err);
  const errorCode = (err as { errorCode?: unknown } | null)?.errorCode;
  const remediation = (err as { remediation?: unknown } | null)?.remediation;
  return {
    message,
    ...(typeof errorCode === 'string' && { errorCode }),
    ...(Array.isArray(remediation) && { remediation: remediation.filter((s): s is string => typeof s === 'string') }),
  };
}

export interface BrokerProxyOptions {
  authToken?: string;
  /** Stable client identity propagated to the broker for diagnostics/audit. */
  clientId?: string;
  /** Optional tenant id forwarded to the broker HTTP transport. */
  tenantId?: string;
  /** Override fetch implementation (tests). */
  fetchImpl?: typeof fetch;
  /** Override stdout writer (tests). */
  write?: (chunk: string) => void;
  /**
   * #1480 S4: when the broker owner dies, re-elect instead of returning errors
   * forever. Off by default (manual `--connect-broker` daemons keep the prior
   * behavior); the auto-elect client path (S3) turns it on. When on, a confirmed
   * broker loss calls `onBrokerLost`.
   */
  reElectOnBrokerLoss?: boolean;
  /** Action on confirmed broker loss. Defaults to `process.exit(75)`. */
  onBrokerLost?: () => void;
  /** Override broker-metadata reader (tests). */
  readBrokerMetadataImpl?: (port: number, userDataDir: string) => BrokerMetadata | null;
  /** Override process liveness check (tests). */
  isPidAliveImpl?: (pid: number) => boolean;
  /**
   * Open the legacy session's GET event stream once initialize assigns an
   * Mcp-Session-Id, so a legacy host behind the broker receives progress,
   * list-changed notifications and server->client requests. Default true.
   */
  legacyEventStream?: boolean;
  /**
   * Find or start the broker on demand. With a resolver the bridge may start
   * without a broker, binds to one on the first request, and re-binds to a
   * replacement when the current one disappears — replaying the host's
   * `initialize` so the host's MCP session carries on uninterrupted. While no
   * broker can be resolved the bridge answers the host locally: `initialize`
   * succeeds, `tools/list` offers one connect/retry tool, and every other
   * request gets a JSON-RPC error carrying the resolver's remediation.
   */
  brokerResolver?: () => Promise<BrokerMetadata & { authToken?: string }>;
  /** Turn a resolver failure into the message/data the host sees. */
  describeResolveFailure?: (err: unknown) => BrokerResolveFailure;
  /** Observe (re)binding to a broker (logging/tests). */
  onBrokerBound?: (broker: BrokerMetadata, previous: BrokerMetadata | null) => void;
  /** Override process exit (tests). */
  exit?: (code: number) => void;
}

interface LegacyRequest {
  method: string;
  params?: unknown;
}

export class BrokerProxyStdioBridge {
  private broker: BrokerMetadata | null;
  private readonly authToken?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly clientId: string;
  private readonly tenantId?: string;
  private readonly writeOut: (chunk: string) => void;
  private readonly reElectOnBrokerLoss: boolean;
  private readonly onBrokerLost: () => void;
  private readonly readBrokerMetadataImpl: (port: number, userDataDir: string) => BrokerMetadata | null;
  private readonly isPidAliveImpl: (pid: number) => boolean;
  private readonly brokerResolver?: () => Promise<BrokerMetadata & { authToken?: string }>;
  /** Token the current broker handed over through the resolver; wins over the static one. */
  private brokerAuthToken?: string;
  private readonly describeResolveFailure: (err: unknown) => BrokerResolveFailure;
  private readonly onBrokerBound?: (broker: BrokerMetadata, previous: BrokerMetadata | null) => void;
  private readonly exit: (code: number) => void;
  private brokerLostHandled = false;
  /** Set when the bound broker is known to be gone; the next request re-resolves. */
  private brokerLost = false;
  private resolving: Promise<BrokerMetadata> | null = null;
  private mcpSessionId?: string;
  /** The host's own initialize request, replayed to every replacement broker. */
  private hostInitialize: LegacyRequest | null = null;
  /** Whether the host saw a locally-served tool list that a real broker must replace. */
  private degradedToolsServed = false;
  private replaySequence = 0;
  /**
   * Modern requests in flight, keyed by JSON-RPC id. Modern Streamable HTTP
   * cancels a request by closing its response stream, so a host's
   * notifications/cancelled aborts the matching fetch instead of being posted.
   */
  private readonly modernInFlight = new Map<string, AbortController>();
  private readonly legacyEventStreamEnabled: boolean;
  private legacyStreamSessionId?: string;
  private legacyStreamController?: AbortController;

  constructor(broker: BrokerMetadata | null, authTokenOrOptions?: string | BrokerProxyOptions) {
    const options: BrokerProxyOptions = typeof authTokenOrOptions === 'string'
      ? { authToken: authTokenOrOptions }
      : authTokenOrOptions ?? {};
    if (!broker && !options.brokerResolver) {
      throw new Error('BrokerProxyStdioBridge needs a broker or a brokerResolver');
    }
    this.broker = broker;
    this.authToken = options.authToken;
    this.clientId = options.clientId ?? process.env.OPENCHROME_BROKER_CLIENT_ID ?? `stdio-proxy-${process.pid}`;
    this.tenantId = options.tenantId ?? process.env.OPENCHROME_TENANT_ID;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.writeOut = options.write ?? ((chunk) => { process.stdout.write(chunk); });
    this.reElectOnBrokerLoss = options.reElectOnBrokerLoss ?? false;
    this.onBrokerLost = options.onBrokerLost ?? (() => process.exit(BROKER_REELECT_EXIT_CODE));
    this.readBrokerMetadataImpl = options.readBrokerMetadataImpl ?? readBrokerMetadata;
    this.isPidAliveImpl = options.isPidAliveImpl ?? isPidAlive;
    this.legacyEventStreamEnabled = options.legacyEventStream ?? true;
    this.brokerResolver = options.brokerResolver;
    this.describeResolveFailure = options.describeResolveFailure ?? describeResolveFailureDefault;
    this.onBrokerBound = options.onBrokerBound;
    this.exit = options.exit ?? ((code) => process.exit(code));
  }

  /** The broker this bridge currently forwards to, if any. Exposed for tests. */
  currentBroker(): BrokerMetadata | null {
    return this.broker;
  }

  /**
   * Resolve the broker ahead of the first request. Shares the in-flight
   * resolution with any request that arrives meanwhile, so a warm-up never
   * starts a second host. Failures are reported, not thrown: the first real
   * request surfaces them with remediation.
   */
  async warmUp(onError?: (err: unknown) => void): Promise<void> {
    try {
      await this.ensureBroker();
    } catch (err) {
      onError?.(err);
    }
  }

  /** Stop the legacy event stream (tests and shutdown). */
  close(): void {
    this.legacyStreamController?.abort();
    this.legacyStreamController = undefined;
    this.legacyStreamSessionId = undefined;
  }

  private brokerHeaders(): Record<string, string> {
    const headers: Record<string, string> = { [BROKER_CLIENT_ID_HEADER]: this.clientId };
    if (this.tenantId) headers['X-Tenant-Id'] = this.tenantId;
    const token = this.brokerAuthToken ?? this.authToken;
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  /**
   * Legacy Streamable HTTP delivers server-originated messages for a session
   * on its GET stream. Keep one open per session and relay it to stdout.
   */
  private ensureLegacyEventStream(broker: BrokerMetadata, sessionId: string): void {
    if (!this.legacyEventStreamEnabled || this.legacyStreamSessionId === sessionId) return;
    this.legacyStreamController?.abort();
    const controller = new AbortController();
    this.legacyStreamController = controller;
    this.legacyStreamSessionId = sessionId;
    const disarm = (reason: string): void => {
      console.error(`[openchrome] broker event stream for session ${sessionId} stopped: ${reason}`);
      // Let the next POST that carries this session re-arm the stream.
      if (this.legacyStreamController === controller) {
        this.legacyStreamController = undefined;
        this.legacyStreamSessionId = undefined;
      }
    };
    void (async () => {
      let failures = 0;
      while (!controller.signal.aborted) {
        try {
          const response = await this.fetchImpl(broker.endpoint, {
            method: 'GET',
            headers: { ...this.brokerHeaders(), Accept: 'text/event-stream', [MCP_SESSION_ID_HEADER]: sessionId },
            signal: controller.signal,
          });
          const stream = (response as { body?: ReadableStream<Uint8Array> | null }).body;
          if (!response.ok || !stream || typeof stream.getReader !== 'function') {
            disarm(`HTTP ${response.status}`);
            return;
          }
          failures = 0;
          await this.relayEventStream(stream);
        } catch (error) {
          if (controller.signal.aborted) return;
          if (failures === 0) {
            console.error(`[openchrome] broker event stream for session ${sessionId} failed; reconnecting: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (controller.signal.aborted) return;
        failures++;
        // Capped exponential backoff; the stream lives as long as the session.
        await new Promise(resolve => setTimeout(resolve, Math.min(10_000, 250 * 2 ** Math.min(failures, 6))));
      }
    })();
  }

  start(): void {
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      void this.forwardLine(line);
    });
    rl.on('close', () => { void this.shutdown(); });

    // #1480 S4: idle clients should re-elect promptly when the owner dies, not
    // only on the next request. Poll the broker discovery file periodically;
    // unref so this timer never keeps the process alive on its own.
    if (this.reElectOnBrokerLoss || this.brokerResolver) {
      const timer = setInterval(() => {
        if (this.broker && !this.brokerLost && this.isBrokerGone()) this.handleBrokerLost();
      }, 5000);
      timer.unref?.();
    }
  }

  /**
   * The host closed stdin: end the broker session this bridge held so the
   * broker can close the tabs it opened right away instead of after the
   * session TTL, then exit.
   */
  async shutdown(): Promise<void> {
    this.close();
    const broker = this.broker;
    const sessionId = this.mcpSessionId;
    if (broker && sessionId && !this.brokerLost) {
      try {
        await this.fetchImpl(broker.endpoint, {
          method: 'DELETE',
          headers: { ...this.brokerHeaders(), [MCP_SESSION_ID_HEADER]: sessionId },
          signal: AbortSignal.timeout(1500),
        });
      } catch {
        // Best effort; the broker's session TTL is the fallback.
      }
    }
    this.exit(0);
  }

  /**
   * Has the broker owner this client attached to gone away? True when the
   * discovery file is absent or now describes a different owner (pid/endpoint),
   * i.e. a clean owner exit or a replacement. Exposed for tests.
   */
  isBrokerGone(): boolean {
    if (!this.broker) return true;
    const latest = this.readBrokerMetadataImpl(this.broker.port, this.broker.userDataDir);
    return this.isDifferentBrokerOwner(latest);
  }

  private isDifferentBrokerOwner(latest: BrokerMetadata | null): boolean {
    return !this.broker || !latest || latest.endpoint !== this.broker.endpoint || latest.pid !== this.broker.pid;
  }

  private shouldReElectAfterForwardingFailure(): boolean {
    if (!this.broker) return true;
    const latest = this.readBrokerMetadataImpl(this.broker.port, this.broker.userDataDir);
    if (this.isDifferentBrokerOwner(latest)) return true;

    // The discovery file can be left behind by a hard crash/SIGKILL. In that
    // case the metadata still names the original owner, but the forwarding
    // request just failed and the owner PID is no longer alive, so this client
    // should re-elect instead of returning transient errors forever.
    return !this.isPidAliveImpl(this.broker.pid);
  }

  private handleBrokerLost(): void {
    if (this.brokerResolver) {
      // Re-bind lazily: the next request resolves (and may start) a new broker.
      if (!this.brokerLost) {
        console.error('[openchrome] browser host is gone; the next request will reconnect.');
      }
      this.markBrokerLost();
      return;
    }
    if (this.brokerLostHandled) return;
    this.brokerLostHandled = true;
    console.error('[openchrome] auto-elect: broker owner is gone; re-electing (host will respawn this session).');
    this.onBrokerLost();
  }

  private markBrokerLost(): void {
    this.brokerLost = true;
    this.mcpSessionId = undefined;
    this.close();
  }

  private bindBroker(broker: BrokerMetadata & { authToken?: string }): void {
    const previous = this.broker;
    const same = previous && previous.endpoint === broker.endpoint && previous.pid === broker.pid && !this.brokerLost;
    this.broker = broker;
    this.brokerAuthToken = broker.authToken;
    this.brokerLost = false;
    if (!same) {
      this.mcpSessionId = undefined;
      this.close();
      this.onBrokerBound?.(broker, previous);
    }
  }

  /** Resolve the broker to forward to, (re)starting it through the resolver when needed. */
  private async ensureBroker(): Promise<BrokerMetadata> {
    if (this.broker && !this.brokerLost) return this.broker;
    if (!this.brokerResolver) {
      throw new Error('broker is gone');
    }
    if (!this.resolving) {
      this.resolving = this.brokerResolver()
        .then((broker) => { this.bindBroker(broker); return broker; })
        .finally(() => { this.resolving = null; });
    }
    return this.resolving;
  }

  /**
   * A replacement broker knows nothing about the host's session: replay the
   * host's `initialize` (and `notifications/initialized`) so it assigns a new
   * Mcp-Session-Id, then tell the host its tool list may have changed.
   */
  private async replayInitialize(broker: BrokerMetadata): Promise<void> {
    if (!this.hostInitialize || this.mcpSessionId) return;
    const id = `openchrome-bridge-init-${++this.replaySequence}`;
    const response = await this.fetchImpl(broker.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...this.brokerHeaders() },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params: this.hostInitialize.params }),
    });
    if (!response.ok) {
      throw new Error(`broker rejected replayed initialize: HTTP ${response.status}`);
    }
    // Drain the body so keep-alive sockets are reusable.
    await response.text().catch(() => '');
    const sessionHeader = readHeader(response.headers, MCP_SESSION_ID_HEADER);
    if (sessionHeader) {
      this.mcpSessionId = sessionHeader;
      this.ensureLegacyEventStream(broker, sessionHeader);
    }
    await this.fetchImpl(broker.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...this.brokerHeaders(),
        ...(this.mcpSessionId ? { [MCP_SESSION_ID_HEADER]: this.mcpSessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }).then((r) => r.text().catch(() => ''), () => undefined);
    this.notifyToolsChanged();
  }

  private notifyToolsChanged(): void {
    this.degradedToolsServed = false;
    this.writeOut(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\n');
  }

  /** Exposed for tests. */
  async forwardLine(line: string): Promise<void> {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch (err) {
      this.writeResponse({ jsonrpc: '2.0', id: 0, error: { code: MCPErrorCodes.PARSE_ERROR, message: err instanceof Error ? err.message : 'Parse error' } });
      return;
    }

    const cancelled = this.cancelModernRequest(parsed);
    if (cancelled) return;

    // The connect/retry tool belongs to this bridge, not to any broker.
    if (parsed.method === 'tools/call' && (parsed.params as { name?: unknown } | undefined)?.name === BRIDGE_CONNECT_TOOL_NAME) {
      await this.handleConnectTool(parsed);
      return;
    }

    const modernHeaders = modernRequestHeaders(parsed);
    if (!modernHeaders && parsed.method === 'initialize') {
      this.hostInitialize = { method: 'initialize', params: parsed.params };
    }

    const inFlightKey = modernHeaders && parsed.id !== undefined && parsed.id !== null
      ? JSON.stringify(parsed.id)
      : undefined;
    const controller = inFlightKey ? new AbortController() : undefined;
    if (inFlightKey && controller) this.modernInFlight.set(inFlightKey, controller);

    try {
      // Two passes at most: the first forwarding failure against a broker that
      // turns out to be gone re-resolves and retries once.
      for (let pass = 0; pass < 2; pass++) {
        // Keep the bound-broker path synchronous up to the fetch so a host
        // cancellation that arrives right after the request sees an in-flight
        // stream to abort (modern Streamable HTTP cancels by closing it).
        let broker: BrokerMetadata;
        if (this.broker && !this.brokerLost) {
          broker = this.broker;
        } else {
          try {
            broker = await this.ensureBroker();
          } catch (err) {
            await this.answerWithoutBroker(parsed, err);
            return;
          }
        }

        if (!modernHeaders && parsed.method !== 'initialize' && !this.mcpSessionId && this.hostInitialize) {
          try {
            await this.replayInitialize(broker);
          } catch (err) {
            if (pass === 0 && this.brokerResolver && this.shouldReElectAfterForwardingFailure()) {
              this.markBrokerLost();
              continue;
            }
            await this.answerWithoutBroker(parsed, err);
            return;
          }
        }

        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          // Streamable HTTP advertises both JSON and SSE; the server picks the
          // response framing. The proxy unwraps SSE below so stdio clients keep
          // receiving plain JSON-RPC lines.
          Accept: 'application/json, text/event-stream',
          ...this.brokerHeaders(),
        };
        if (modernHeaders) {
          // 2026-07-28 has no protocol session: never pin one to modern traffic.
          Object.assign(headers, modernHeaders);
        } else if (this.mcpSessionId) {
          headers[MCP_SESSION_ID_HEADER] = this.mcpSessionId;
        }

        // The host may have cancelled while the broker was being resolved.
        if (controller?.signal.aborted) return;

        let response: Response;
        try {
          response = await this.fetchImpl(broker.endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(parsed),
            ...(controller ? { signal: controller.signal } : {}),
          });
        } catch (err) {
          if (controller?.signal.aborted) return; // cancelled by the host
          // #1480 S4: a forwarding failure can be a transient hiccup or the owner
          // dying. Distinguish via the discovery file: if the broker is gone,
          // re-elect instead of returning errors forever. Otherwise surface the
          // transient error as before.
          if ((this.reElectOnBrokerLoss || this.brokerResolver) && this.shouldReElectAfterForwardingFailure()) {
            if (this.brokerResolver && pass === 0) {
              this.markBrokerLost();
              continue;
            }
            this.handleBrokerLost();
            return;
          }
          this.writeResponse({
            jsonrpc: '2.0',
            id: extractId(parsed),
            error: { code: MCPErrorCodes.INTERNAL_ERROR, message: `Broker forwarding failed: ${err instanceof Error ? err.message : String(err)}` },
          });
          return;
        }

        if (!modernHeaders) {
          const sessionHeader = readHeader(response.headers, MCP_SESSION_ID_HEADER);
          if (sessionHeader) {
            this.mcpSessionId = sessionHeader;
            this.ensureLegacyEventStream(broker, sessionHeader);
          }
          if (parsed.method === 'initialize' && this.degradedToolsServed) {
            // The host once saw the local connect tool; now that a broker
            // answered its initialize, the real list is one refresh away.
            this.notifyToolsChanged();
          }
        }

        if (!response.ok) {
          const text = await response.text();
          // A broker that lost (or never had) our session: start a fresh one
          // on the next pass instead of surfacing "Session not found" forever.
          if (response.status === 404 && !modernHeaders && this.mcpSessionId && pass === 0 && this.hostInitialize) {
            this.mcpSessionId = undefined;
            this.close();
            continue;
          }
          this.writeResponse({
            jsonrpc: '2.0',
            id: extractId(parsed),
            error: { code: MCPErrorCodes.INTERNAL_ERROR, message: `Broker HTTP ${response.status}: ${text}` },
          });
          return;
        }

        // 202 Accepted: notification consumed by the server, no JSON-RPC reply.
        if (response.status === 202) return;

        const contentType = readHeader(response.headers, 'Content-Type') ?? readHeader(response.headers, 'content-type') ?? '';
        const stream = (response as { body?: ReadableStream<Uint8Array> | null }).body;
        if (contentType.includes('text/event-stream') && stream && typeof stream.getReader === 'function') {
          // Relay each event as it arrives: progress for long tool calls and
          // long-lived subscriptions/listen streams must not wait for the end.
          await this.relayEventStream(stream);
          return;
        }

        const rawBody = await response.text();
        if (!rawBody) return;

        const payloads = unwrapBody(rawBody, response.headers);
        for (const payload of payloads) {
          this.writeOut(payload.trimEnd() + '\n');
        }
        return;
      }
    } finally {
      if (inFlightKey) this.modernInFlight.delete(inFlightKey);
    }
  }

  /**
   * No broker can be reached. Keep the host's session alive and useful:
   * `initialize` succeeds, `tools/list` offers a connect/retry tool whose
   * description carries the remediation, and other requests fail with a
   * structured error instead of a dead server.
   */
  private async answerWithoutBroker(parsed: Record<string, unknown>, err: unknown): Promise<void> {
    const failure = this.describeResolveFailure(err);
    const id = extractId(parsed);
    const isNotification = parsed.id === undefined;
    const method = typeof parsed.method === 'string' ? parsed.method : '';

    if (isNotification) return;

    if (method === 'initialize') {
      const requested = (parsed.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      this.writeResponse({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: typeof requested === 'string' ? requested : '2024-11-05',
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'openchrome', version: getVersion() },
        },
      });
      return;
    }
    if (method === 'ping') {
      this.writeResponse({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      this.degradedToolsServed = true;
      this.writeResponse({
        jsonrpc: '2.0',
        id,
        result: {
          tools: [{
            name: BRIDGE_CONNECT_TOOL_NAME,
            description:
              `The browser OpenChrome should work in is not reachable: ${failure.message} ` +
              (failure.remediation?.length ? `Fix: ${failure.remediation.join(' ')} ` : '') +
              'Call this tool to retry; once connected the full OpenChrome tool list replaces it.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          }],
        },
      });
      return;
    }
    if (method === 'resources/list' || method === 'resources/templates/list' || method === 'prompts/list') {
      const key = method === 'prompts/list' ? 'prompts' : method === 'resources/list' ? 'resources' : 'resourceTemplates';
      this.writeResponse({ jsonrpc: '2.0', id, result: { [key]: [] } });
      return;
    }
    this.writeResponse({
      jsonrpc: '2.0',
      id,
      error: {
        code: BROKER_UNAVAILABLE_ERROR_CODE,
        message: `Browser unavailable: ${failure.message}`,
        data: {
          ...(failure.errorCode && { errorCode: failure.errorCode }),
          ...(failure.remediation && { remediation: failure.remediation }),
          retryTool: BRIDGE_CONNECT_TOOL_NAME,
        },
      },
    });
  }

  /**
   * `openchrome_connect_browser`: (re)connect to the browser host now. On
   * success the host's session is replayed onto the broker (when needed) and
   * the host is told the tool list changed; on failure the tool result carries
   * the remediation steps.
   */
  private async handleConnectTool(parsed: Record<string, unknown>): Promise<void> {
    const id = extractId(parsed);
    try {
      const broker = await this.ensureBroker();
      if (this.hostInitialize && !this.mcpSessionId) await this.replayInitialize(broker);
      else this.notifyToolsChanged();
      this.writeResponse({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: `Connected to the browser host at ${broker.endpoint}. The tool list has been refreshed; call tools/list and continue.` }] },
      });
    } catch (retryErr) {
      const failure = this.describeResolveFailure(retryErr);
      const steps = failure.remediation?.map((s, i) => `${i + 1}. ${s}`).join('\n') ?? '';
      this.writeResponse({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: steps ? `${failure.message}\n${steps}` : failure.message }] },
      });
    }
  }

  /**
   * A host's notifications/cancelled for an in-flight modern request aborts
   * that request's HTTP stream (the modern cancellation signal) and is not
   * forwarded. Returns true when it handled the message.
   */
  private cancelModernRequest(message: Record<string, unknown>): boolean {
    if (message.method !== 'notifications/cancelled' || message.id !== undefined) return false;
    const requestId = (message.params as { requestId?: unknown } | undefined)?.requestId;
    if (typeof requestId !== 'string' && typeof requestId !== 'number') return false;
    const controller = this.modernInFlight.get(JSON.stringify(requestId));
    if (!controller) return false;
    controller.abort();
    return true;
  }

  private async relayEventStream(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const flushEvents = (): void => {
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        for (const payload of unwrapBody(frame, { 'content-type': 'text/event-stream' })) {
          this.writeOut(payload.trimEnd() + '\n');
        }
      }
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      flushEvents();
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      buffer += '\n\n';
      flushEvents();
    }
  }

  private writeResponse(response: MCPResponse): void {
    this.writeOut(JSON.stringify(response) + '\n');
  }
}

function readHeader(headers: Headers | Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? undefined;
  const map = headers as Record<string, string>;
  return map[name] ?? map[name.toLowerCase()];
}

function extractId(parsed: Record<string, unknown>): string | number | null {
  const id = parsed.id;
  return (typeof id === 'string' || typeof id === 'number' || id === null) ? id : 0;
}

function unwrapBody(rawBody: string, headers: Headers | Record<string, string> | undefined): string[] {
  const contentType = readHeader(headers, 'Content-Type') ?? readHeader(headers, 'content-type') ?? '';
  if (!contentType.includes('text/event-stream')) return rawBody ? [rawBody] : [];

  // Streamable HTTP framing: one or more `event:`/`data:` pairs separated by
  // blank lines. Each `data:` payload is a complete JSON-RPC response, so
  // emit them as separate lines instead of concatenating (which would
  // produce invalid JSON for batched responses).
  const dataLines: string[] = [];
  for (const line of rawBody.split(/\r?\n/)) {
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^\s/, ''));
  }
  return dataLines;
}
