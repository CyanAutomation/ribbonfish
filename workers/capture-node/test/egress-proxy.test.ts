import assert from "node:assert/strict";
import test from "node:test";
import { parseConnectAuthority, resolvePinnedCaptureTarget } from "../src/egress-proxy.ts";

test("CONNECT parser permits only exact DNS hosts over port 443", () => {
  assert.deepEqual(parseConnectAuthority("status.example.test:443"), { hostname: "status.example.test", port: 443 });
  assert.equal(parseConnectAuthority("status.example.test:80"), null);
  assert.equal(parseConnectAuthority("127.0.0.1:443"), null);
  assert.deepEqual(parseConnectAuthority("status.example.test.evil.test:443"),
    { hostname: "status.example.test.evil.test", port: 443 });
  assert.equal(parseConnectAuthority("user@status.example.test:443"), null);
});

test("proxy DNS resolution is pinned to a public address and rejects mixed or rebound answers", async () => {
  const resolve = async () => [{ address: "1.1.1.1", family: 4 }];
  assert.deepEqual(await resolvePinnedCaptureTarget("status.example.test:443", ["status.example.test"], resolve),
    { hostname: "status.example.test", address: "1.1.1.1", family: 4, port: 443 });
  assert.equal(await resolvePinnedCaptureTarget("status.example.test:443", ["status.example.test"],
    async () => [{ address: "1.1.1.1", family: 4 }, { address: "169.254.169.254", family: 4 }]), null);
  assert.equal(await resolvePinnedCaptureTarget("other.example.test:443", ["status.example.test"], resolve), null);
  assert.equal(await resolvePinnedCaptureTarget("status.example.test.evil.test:443", ["status.example.test"], resolve), null);
});
