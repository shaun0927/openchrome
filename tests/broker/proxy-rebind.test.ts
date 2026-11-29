/**
 * BrokerProxyStdioBridge with a `brokerResolver` (the `--browser` session
 * path): lazy binding, degraded answers while the browser is unavailable,
 * and transparent re-binding to a replacement host.
 */

import {
  BRIDGE_CONNECT_TOOL_NAME,
  BROKER_UNAVAILABLE_ERROR_CODE,
  BrokerProxyStdioBridge,
} from '../../src/transports/broker-proxy';
import type { BrokerMetadata } from '../../src/broker/discovery';

const hostA: BrokerMetadata = {
  schemaVersion: 1, pid: 100, version: 't', startedAt: 'now', port: 0, userDataDir: '/tmp/ud', endpoint: 'http://127.0.0.1:51000/mcp',
};
const hostB: BrokerMetadata = { ...hostA, pid: 200, endpoint: 'http://127.0.0.1:52000/mcp' };

class UnavailableError extends Error {
  errorCode = 'remote_debugging_disabled';
  remediation = ['Open chrome://inspect/#remote-debugging and allow remote debugging.'];
}

interface Sent { url: string; method: string; headers: Record<string, string>; body?: Record<string, unknown> }

/** A fake broker that assigns session ids on initialize and records traffic. */
function fakeBrokerFetch(sessionPrefix: string, sent: Sent[], opts: { knownSessions?: Set<string> } = {}) {
  let counter = 0;
  const known = opts.knownSessions ?? new Set<string>();
  return jest.fn(async (url: string, init: RequestInit): Promise<Response> => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = init.body ? JSON.parse(init.body as string) as Record<string, unknown> : undefined;
    sent.push({ url, method: init.method ?? 'GET', headers, body });
    if (init.method === 'DELETE') return { ok: true, status: 200, headers: new Headers(), text: async () => '{}' } as unknown as Response;
    if (body?.method === 'initialize') {
      const id = `${sessionPrefix}-${++counter}`;
      known.add(id);
      return {
        ok: true, status: 200, headers: new Headers({ 'Mcp-Session-Id': id, 'Content-Type': 'application/json' }),
        text: async () => JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'broker' } } }),
      } as unknown as Response;
    }
    if (body && body.id === undefined) return { ok: true, status: 202, headers: new Headers(), text: async () => '' } as unknown as Response;
    const session = headers['Mcp-Session-Id'];
    if (!session || !known.has(session)) {
      return { ok: false, status: 404, headers: new Headers(), text: async () => 'Session not found' } as unknown as Response;
    }
    return {
      ok: true, status: 200, headers: new Headers({ 'Content-Type': 'application/json' }),
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: body!.id, result: { via: url, session } }),
    } as unknown as Response;
  });
}

function lines(output: string[]): Array<Record<string, unknown>> {
  return output.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('BrokerProxyStdioBridge with a brokerResolver', () => {
  test('requires a broker or a resolver', () => {
    expect(() => new BrokerProxyStdioBridge(null, {})).toThrow(/brokerResolver/);
  });

  test('binds lazily on the first request and forwards afterwards', async () => {
    const sent: Sent[] = [];
    const fetchImpl = fakeBrokerFetch('a', sent);
    const resolver = jest.fn(async () => hostA);
    const output: string[] = [];
    const bridge = new BrokerProxyStdioBridge(null, {
      brokerResolver: resolver, fetchImpl: fetchImpl as unknown as typeof fetch, legacyEventStream: false, write: (c) => { output.push(c); },
    });

    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }));
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));

    expect(resolver).toHaveBeenCalledTimes(1);
    expect(bridge.currentBroker()).toBe(hostA);
    expect(sent.map((s) => s.body?.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
    expect(sent[2].headers['Mcp-Session-Id']).toBe('a-1');
    const out = lines(output);
    expect(out[1]).toMatchObject({ id: 2, result: { session: 'a-1' } });
  });

  test('answers initialize/tools/list locally while the browser is unavailable, with remediation', async () => {
    const output: string[] = [];
    const fetchImpl = jest.fn();
    const bridge = new BrokerProxyStdioBridge(null, {
      brokerResolver: async () => { throw new UnavailableError('Chrome has remote debugging turned off'); },
      fetchImpl: fetchImpl as unknown as typeof fetch, legacyEventStream: false, write: (c) => { output.push(c); },
    });

    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }));
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'navigate', arguments: {} } }));
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }));

    expect(fetchImpl).not.toHaveBeenCalled();
    const out = lines(output);
    expect(out[0]).toMatchObject({ id: 1, result: { protocolVersion: '2025-03-26', serverInfo: { name: 'openchrome' } } });
    const tools = (out[1].result as { tools: Array<{ name: string; description: string }> }).tools;
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe(BRIDGE_CONNECT_TOOL_NAME);
    expect(tools[0].description).toContain('chrome://inspect/#remote-debugging');
    expect(out[2]).toMatchObject({
      id: 3,
      error: { code: BROKER_UNAVAILABLE_ERROR_CODE, data: { errorCode: 'remote_debugging_disabled', retryTool: BRIDGE_CONNECT_TOOL_NAME } },
    });
    expect((out[2].error as { message: string }).message).toContain('Chrome has remote debugging turned off');
    expect(out[3]).toMatchObject({ id: 4, result: {} });
  });

  test('the connect tool retries, replays initialize and announces the real tool list', async () => {
    const sent: Sent[] = [];
    const fetchImpl = fakeBrokerFetch('a', sent);
    let available = false;
    const output: string[] = [];
    const bridge = new BrokerProxyStdioBridge(null, {
      brokerResolver: async () => { if (!available) throw new UnavailableError('off'); return hostA; },
      fetchImpl: fetchImpl as unknown as typeof fetch, legacyEventStream: false, write: (c) => { output.push(c); },
    });

    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'host' } } }));
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: BRIDGE_CONNECT_TOOL_NAME, arguments: {} } }));
    let out = lines(output);
    expect(out[2]).toMatchObject({ id: 3, result: { isError: true } });

    available = true;
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: BRIDGE_CONNECT_TOOL_NAME, arguments: {} } }));
    out = lines(output);
    // Replayed initialize carried the host's own params and got a session.
    expect(sent[0].body).toMatchObject({ method: 'initialize', params: { clientInfo: { name: 'host' } } });
    expect(sent[1].body).toMatchObject({ method: 'notifications/initialized' });
    expect(out.some((m) => m.method === 'notifications/tools/list_changed')).toBe(true);
    expect(out[out.length - 1]).toMatchObject({ id: 4, result: { content: [{ type: 'text' }] } });

    // Subsequent requests ride the replayed session.
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list' }));
    expect(sent[sent.length - 1].headers['Mcp-Session-Id']).toBe('a-1');
  });

  test('re-binds to a replacement host and replays initialize when the first one dies', async () => {
    const sent: Sent[] = [];
    let current = hostA;
    const metadata = { [hostA.endpoint]: hostA, [hostB.endpoint]: hostB };
    let aliveHost: BrokerMetadata | null = hostA;
    const brokerFetch = fakeBrokerFetch('s', sent);
    const fetchImpl = jest.fn(async (url: string, init: RequestInit) => {
      if (url.startsWith(hostA.endpoint) && aliveHost !== hostA) throw new TypeError('fetch failed: ECONNREFUSED');
      return brokerFetch(url, init);
    });
    const bound: string[] = [];
    const output: string[] = [];
    const bridge = new BrokerProxyStdioBridge(null, {
      brokerResolver: async () => current,
      readBrokerMetadataImpl: () => aliveHost,
      isPidAliveImpl: (pid) => pid === aliveHost?.pid,
      onBrokerBound: (b, prev) => { bound.push(`${prev?.endpoint ?? 'none'}->${b.endpoint}`); },
      fetchImpl: fetchImpl as unknown as typeof fetch, legacyEventStream: false, write: (c) => { output.push(c); },
    });

    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }));
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    expect(sent[2]).toMatchObject({ url: hostA.endpoint, headers: { 'Mcp-Session-Id': 's-1' } });

    // Host A dies and host B takes over.
    aliveHost = hostB; current = metadata[hostB.endpoint];
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'navigate', arguments: { url: 'https://example.com' } } }));

    const toB = sent.filter((s) => s.url === hostB.endpoint).map((s) => s.body?.method);
    expect(toB).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
    const forwarded = sent[sent.length - 1];
    expect(forwarded.headers['Mcp-Session-Id']).toBe('s-2');
    expect(forwarded.body).toMatchObject({ id: 3, method: 'tools/call' });
    expect(bound).toEqual([`none->${hostA.endpoint}`, `${hostA.endpoint}->${hostB.endpoint}`]);
    const out = lines(output);
    expect(out.some((m) => m.method === 'notifications/tools/list_changed')).toBe(true);
    expect(out[out.length - 1]).toMatchObject({ id: 3, result: { session: 's-2' } });
  });

  test('uses the token the resolver hands over and switches it on rebind', async () => {
    const sent: Sent[] = [];
    let aliveHost: BrokerMetadata | null = hostA;
    const tokens: Record<string, string> = { [hostA.endpoint]: 'tok-a', [hostB.endpoint]: 'tok-b' };
    const brokerFetch = fakeBrokerFetch('t', sent);
    const fetchImpl = jest.fn(async (url: string, init: RequestInit) => {
      if (url.startsWith(hostA.endpoint) && aliveHost !== hostA) throw new TypeError('ECONNREFUSED');
      return brokerFetch(url, init);
    });
    const bridge = new BrokerProxyStdioBridge(null, {
      authToken: 'static-token',
      brokerResolver: async () => ({ ...aliveHost!, authToken: tokens[aliveHost!.endpoint] }),
      readBrokerMetadataImpl: () => aliveHost,
      isPidAliveImpl: (pid) => pid === aliveHost?.pid,
      fetchImpl: fetchImpl as unknown as typeof fetch, legacyEventStream: false, write: () => undefined,
    });
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
    expect(sent[0].headers.Authorization).toBe('Bearer tok-a');
    aliveHost = hostB;
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    const toB = sent.filter((s) => s.url === hostB.endpoint);
    expect(toB.length).toBeGreaterThan(0);
    expect(toB.every((s) => s.headers.Authorization === 'Bearer tok-b')).toBe(true);
  });

  test('a 404 for a stale session starts a fresh session on the same host', async () => {
    const sent: Sent[] = [];
    const known = new Set<string>();
    const fetchImpl = fakeBrokerFetch('k', sent, { knownSessions: known });
    const output: string[] = [];
    const bridge = new BrokerProxyStdioBridge(hostA, {
      brokerResolver: async () => hostA,
      fetchImpl: fetchImpl as unknown as typeof fetch, legacyEventStream: false, write: (c) => { output.push(c); },
    });
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
    known.clear(); // broker forgot us (e.g. session TTL)
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    const methods = sent.map((s) => s.body?.method);
    expect(methods).toEqual(['initialize', 'tools/list', 'initialize', 'notifications/initialized', 'tools/list']);
    expect(lines(output)[lines(output).length - 1]).toMatchObject({ id: 2, result: { session: 'k-2' } });
  });

  test('shutdown ends the broker session with DELETE before exiting', async () => {
    const sent: Sent[] = [];
    const fetchImpl = fakeBrokerFetch('d', sent);
    const exit = jest.fn();
    const bridge = new BrokerProxyStdioBridge(hostA, {
      fetchImpl: fetchImpl as unknown as typeof fetch, legacyEventStream: false, write: () => undefined, exit,
    });
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
    await bridge.shutdown();
    const del = sent.find((s) => s.method === 'DELETE');
    expect(del).toBeDefined();
    expect(del!.headers['Mcp-Session-Id']).toBe('d-1');
    expect(exit).toHaveBeenCalledWith(0);
  });

  test('without a resolver, a lost broker still falls back to re-election exit behavior', async () => {
    const onBrokerLost = jest.fn();
    const bridge = new BrokerProxyStdioBridge(hostA, {
      reElectOnBrokerLoss: true,
      onBrokerLost,
      readBrokerMetadataImpl: () => null,
      fetchImpl: (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch,
      legacyEventStream: false,
      write: () => undefined,
    });
    await bridge.forwardLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
    expect(onBrokerLost).toHaveBeenCalledTimes(1);
  });
});
