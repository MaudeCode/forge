// Holds a fake child process where a test needs it: the child requests `url` and waits there until `release()`.
import type { TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { waitFor } from '../src/read-context.ts';

export async function childGate(t: TestContext) {
  const entered = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
  const server = createServer((_, res) => { entered.resolve(); void released.promise.then(() => res.end()); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    entered: () => waitFor(entered.promise, AbortSignal.timeout(30_000)).catch(cause => { throw new Error('The fake child process never started', { cause }); }),
    release: () => released.resolve(),
  };
}
