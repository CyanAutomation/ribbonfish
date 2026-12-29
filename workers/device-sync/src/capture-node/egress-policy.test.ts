// @typecheck-node-test
import assert from "node:assert/strict";
import test from "node:test";
import { isPublicCaptureAddress, validateCaptureNavigation, validateResolvedCaptureHost } from "./egress-policy.ts";

test("capture navigation allows only HTTPS on an exact allowlisted hostname", () => {
  assert.equal(validateCaptureNavigation("https://status.example.test/", ["status.example.test"]), true);
  assert.equal(validateCaptureNavigation("http://status.example.test/", ["status.example.test"]), false);
  assert.equal(validateCaptureNavigation("https://sub.status.example.test/", ["status.example.test"]), false);
  assert.equal(validateCaptureNavigation("https://status.example.test.evil.test/", ["status.example.test"]), false);
  assert.equal(validateCaptureNavigation("https://user:password@status.example.test/", ["status.example.test"]), false);
  assert.equal(validateCaptureNavigation("https://127.0.0.1/", ["127.0.0.1"]), false);
  assert.equal(validateCaptureNavigation("file:///etc/passwd", ["status.example.test"]), false);
});

test("egress address policy blocks local, private, link-local, metadata, and reserved IPs", () => {
  for (const address of ["0.0.0.0", "10.0.0.2", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1",
    "192.0.0.8", "192.168.1.1", "224.0.0.1", "::", "::1", "fc00::1", "fe80::1", "ff02::1",
    "2001:db8::1", "2002:c000:0208::1", "3fff:0000::1"]) {
    assert.equal(isPublicCaptureAddress(address), false, `${address} must be blocked`);
  }
  assert.equal(isPublicCaptureAddress("1.1.1.1"), true);
  assert.equal(isPublicCaptureAddress("2606:4700:4700::1111"), true);
});

test("DNS pinning requires every resolved address to be public and the host allowlisted", () => {
  assert.deepEqual(validateResolvedCaptureHost("status.example.test", ["1.1.1.1"], ["status.example.test"]), ["1.1.1.1"]);
  assert.equal(validateResolvedCaptureHost("status.example.test", ["1.1.1.1", "10.0.0.1"], ["status.example.test"]), null);
  assert.equal(validateResolvedCaptureHost("other.example.test", ["1.1.1.1"], ["status.example.test"]), null);
  assert.equal(validateResolvedCaptureHost("status.example.test", [], ["status.example.test"]), null);
});
