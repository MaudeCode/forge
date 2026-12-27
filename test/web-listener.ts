// Forge needs the origin before it creates its HTTP server. Hand that server the
// bound listener, keeping ownership of the address even during a CLI cold start.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Server } from 'node:http';
import { createServer } from 'node:net';
import { mock } from 'node:test';

export async function webListener() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  assert(address && typeof address === 'object');
  return { listener, port: address.port, url: `http://127.0.0.1:${address.port}` };
}

if (import.meta.main) {
  const { listener, port, url } = await webListener();
  process.env.FORGE_WEB_PORT = String(port);
  process.env.FORGE_PUBLIC_ORIGIN = url;
  // The CLI owns its server. Substitute only the bind, after checking the endpoint it requested.
  mock.method(Server.prototype, 'listen', function (this: Server, requested: number, host: string, ready: () => void) {
    assert.equal(requested, port);
    assert.equal(host, '127.0.0.1');
    return this.listen(listener, ready);
  }, { times: 1 });
  await import('../src/main.ts');
}
