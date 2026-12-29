import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server as TlsServer } from 'node:tls';
import supertest from 'supertest';

/**
 * R-33 — make every `request(app)` bind its throwaway server to 127.0.0.1
 * itself, the same address supertest then connects to.
 *
 * Stock supertest calls `app.listen(0)` with no host, which binds the
 * dual-stack wildcard `::`, and then sends the request to
 * `http://127.0.0.1:<port>`. On macOS (BSD socket semantics with
 * SO_REUSEADDR, which libuv always sets) the kernel will hand that wildcard
 * listener an ephemeral port that ANOTHER process already holds on
 * 127.0.0.1 specifically — and a connection to 127.0.0.1:<port> is then
 * routed to that more-specific listener, not to our app. Ephemeral ports are
 * allocated sequentially, so a full ~9-minute run wraps the range several
 * times and periodically lands on the long-lived loopback listeners of other
 * local processes (the Claude Code CLI, VS Code helpers, ...). Each time, one
 * request gets a foreign server's answer — a bare 404 ("Not Found",
 * text/plain or Express's HTML page), an ECONNRESET, or no answer at all
 * (5 s test timeout, whose still-running body then races the next test's
 * resetDb()). The test then fails far from the cause, in a different file on
 * every run, and never in isolation (a short run never wraps the range).
 *
 * Binding 127.0.0.1 explicitly makes the kernel's conflict check exact: it
 * can only ever pick a port no one else holds on that address, so the
 * request can only reach this test's own app. The bind is asynchronous for a
 * host argument, so the real URL is filled in once the server is listening,
 * before superagent actually sends anything. Product code is untouched; this
 * only changes how the test client reaches the in-process app.
 */

type TestInternals = {
  url: string;
  _server?: Server;
  __loopbackReady?: Promise<void>;
};
type EndCallback = (err: unknown, res?: unknown) => void;
type TestPrototype = {
  serverAddress(this: TestInternals, app: Server, path: string): string;
  end(this: TestInternals, fn?: EndCallback): unknown;
};

const proto = supertest.Test.prototype as unknown as TestPrototype;
const originalServerAddress = proto.serverAddress;
const originalEnd = proto.end;

proto.serverAddress = function serverAddress(app, path) {
  // Already-listening servers and TLS servers keep supertest's own behaviour.
  if (app.address() || app instanceof TlsServer) {
    return originalServerAddress.call(this, app, path);
  }
  const server = app.listen(0, '127.0.0.1');
  this._server = server;
  this.__loopbackReady = once(server, 'listening').then(() => {
    const { port } = server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}${path}`;
  });
  // Placeholder only: replaced above before end() lets the request go out.
  return `http://127.0.0.1${path}`;
};

proto.end = function end(fn) {
  const ready = this.__loopbackReady;
  if (!ready) return originalEnd.call(this, fn);
  this.__loopbackReady = undefined;
  ready.then(
    () => originalEnd.call(this, fn),
    (err: unknown) => {
      this._server?.close();
      fn?.(err);
    },
  );
  return this;
};
