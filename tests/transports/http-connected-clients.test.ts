/**
 * HTTPTransport.connectedClientCount tracks open SSE streams, which the
 * browser host's idle-timeout treats as "a client is still attached".
 */

import * as http from 'http';
import { HTTPTransport } from '../../src/transports/http';

function openSse(port: number): Promise<http.ClientRequest> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/mcp', headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': 'bridge-1' } },
      (res) => {
        res.once('data', () => resolve(req)); // first keepalive frame
      },
    );
    req.on('error', reject);
  });
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('HTTPTransport connectedClientCount', () => {
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  test('counts an open SSE stream and drops it when the client goes away', async () => {
    const transport = new HTTPTransport(0, '127.0.0.1', undefined, { allowUnauthenticatedHttp: true });
    transport.onMessage(async () => null);
    transport.start();
    const port = await transport.listening();
    try {
      expect(transport.connectedClientCount).toBe(0);
      const req = await openSse(port);
      expect(transport.connectedClientCount).toBe(1);
      req.destroy();
      await waitFor(() => transport.connectedClientCount === 0);
    } finally {
      await transport.close();
    }
  });
});
