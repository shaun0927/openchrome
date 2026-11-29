/**
 * HTTPTransport on port 0: the OS picks a port and listening() reports it.
 */

import { HTTPTransport } from '../../src/transports/http';

describe('HTTPTransport ephemeral port', () => {
  test('listening() resolves with the bound port and /health answers there', async () => {
    const transport = new HTTPTransport(0, '127.0.0.1', undefined, { allowUnauthenticatedHttp: true });
    transport.onMessage(async () => null);
    transport.start();
    const port = await transport.listening();
    try {
      expect(port).toBeGreaterThan(0);
      expect(transport.getPort()).toBe(port);
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ status: 'ok', transport: 'http' });
    } finally {
      await transport.close();
    }
  });

  test('listening() rejects before start()', async () => {
    const transport = new HTTPTransport(0, '127.0.0.1', undefined, { allowUnauthenticatedHttp: true });
    await expect(transport.listening()).rejects.toThrow(/start\(\)/);
  });
});
