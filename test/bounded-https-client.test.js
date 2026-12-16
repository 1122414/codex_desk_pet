import test from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import https from "node:https";
import { EventEmitter } from "node:events";
import { fetchBoundedHttps, isPublicNetworkAddress } from "../src/server/bounded-https-client.js";

test("bounded HTTPS client rejects local, reserved, and documentation addresses", () => {
  for (const address of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.1.2",
    "100.64.0.1",
    "192.0.2.1",
    "198.51.100.1",
    "203.0.113.1",
    "::1",
    "fc00::1",
    "fe80::1",
    "2001:db8::1",
  ]) {
    assert.equal(isPublicNetworkAddress(address), false, address);
  }
  assert.equal(isPublicNetworkAddress("1.1.1.1"), true);
  assert.equal(isPublicNetworkAddress("2606:4700:4700::1111"), true);
});

test("cancellation during DNS discards a late answer without ever opening a connection", async (t) => {
  const lookup = Promise.withResolvers();
  const signal = new AbortController();
  t.mock.method(dns, "lookup", () => lookup.promise);
  const connections = t.mock.method(https, "request", () => assert.fail("must not connect"));
  const pending = fetchBoundedHttps("https://example.com/", { signal: signal.signal });
  signal.abort();
  await assert.rejects(pending, { name: "AbortError" });
  lookup.resolve([{ address: "1.1.1.1", family: 4 }]);
  await new Promise((done) => setImmediate(done));
  assert.equal(connections.mock.callCount(), 0);
});

test("a malformed redirect cannot escape the request and its body is not consumed", async (t) => {
  t.mock.method(dns, "lookup", async () => [{ address: "1.1.1.1", family: 4 }]);
  let closed = 0;
  t.mock.method(https, "request", (args, receive) => {
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.end = () => queueMicrotask(() => receive({
      statusCode: 302, headers: { location: "https://[" }, destroy() { ++closed; },
    }));
    return request;
  });
  await assert.rejects(fetchBoundedHttps("https://example.com/", { followRedirects: false }), /重定向/);
  await assert.rejects(fetchBoundedHttps("https://example.com/"), { code: "ERR_INVALID_URL" });
  assert.equal(closed, 2);
});
