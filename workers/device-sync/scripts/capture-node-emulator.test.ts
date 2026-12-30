import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHTTPServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createRestrictedConnectProxy } from "../../capture-node/src/egress-proxy.ts";
import {
  assertQualificationDockerResourceRemoved,
  canBindEmulatorIdentity,
  closeQualificationServer,
  independentPNGDimensions,
  redactQualificationSecret,
  trackQualificationServer,
} from "./capture-node-emulator-fixtures.ts";

const PNG_320_BY_240 = Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAUAAAADwAQAAAABZVoDGAAAAIElEQVR4nO3BgQAAAADDoPlTH+ECVQEAAAAAAAAAAMA3JnAAAUpU78EAAAAASUVORK5CYII=",
  "base64",
));

test("independent emulator validation pins enrollment keys and verifies PNG chunks, CRCs, and dimensions", () => {
  const first = { nodeID: "qualification-a", publicKey: Uint8Array.of(1, 2, 3) };
  assert.equal(canBindEmulatorIdentity(null, first), true, "the first valid principal can bind");
  assert.equal(canBindEmulatorIdentity(first, { ...first, publicKey: Uint8Array.of(1, 2, 3) }), true,
    "an identical enrollment retry is idempotent");
  assert.equal(canBindEmulatorIdentity(first, { ...first, nodeID: "qualification-b" }), false,
    "a second node cannot replace the enrolled identity");
  assert.equal(canBindEmulatorIdentity(first, { ...first, publicKey: Uint8Array.of(9, 9, 9) }), false,
    "a replacement key cannot take over the enrolled node id");

  assert.deepEqual(independentPNGDimensions(PNG_320_BY_240), { width: 320, height: 240 });
  assert.equal(independentPNGDimensions(new Uint8Array(45)), null);
  assert.equal(independentPNGDimensions(PNG_320_BY_240.subarray(0, 23)), null);
  const malformedIHDR = new Uint8Array(PNG_320_BY_240);
  new DataView(malformedIHDR.buffer, malformedIHDR.byteOffset, malformedIHDR.byteLength).setUint32(8, 12, false);
  assert.equal(independentPNGDimensions(malformedIHDR), null);
  const changedIHDR = new Uint8Array(PNG_320_BY_240);
  changedIHDR[19] ^= 1;
  assert.equal(independentPNGDimensions(changedIHDR), null, "changed chunk data with the old CRC is rejected");
  const changedCRC = new Uint8Array(PNG_320_BY_240);
  changedCRC[changedCRC.byteLength - 5] ^= 1;
  assert.equal(independentPNGDimensions(changedCRC), null, "a corrupt IEND CRC is rejected");
  const trailingBytes = new Uint8Array(PNG_320_BY_240.byteLength + 1);
  trailingBytes.set(PNG_320_BY_240);
  assert.equal(independentPNGDimensions(trailingBytes), null, "bytes after IEND are rejected");
  const zeroWidth = new Uint8Array(PNG_320_BY_240);
  new DataView(zeroWidth.buffer).setUint32(16, 0, false);
  assert.equal(independentPNGDimensions(zeroWidth), null, "zero-sized images are rejected");
});

test("qualification cleanup closes an HTTP fixture with an active tunnel", async () => {
  const server = createHTTPServer(() => undefined);
  trackQualificationServer(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = connect(address.port, "127.0.0.1");
  await once(client, "connect");
  const requestSeen = once(server, "request");
  client.write("GET /held-open HTTP/1.1\r\nHost: loopback.test\r\nConnection: keep-alive\r\n\r\n");
  await requestSeen;
  await closeQualificationServer(server);
  client.destroy();
  assert.equal(server.listening, false);
});

test("qualification diagnostics redact complete and wrapped private key material", () => {
  const secret = "-----BEGIN PRIVATE KEY-----\nYWJjZGVmZ2hpamts\n-----END PRIVATE KEY-----\n";
  const logs = `raw=${secret} compact=YWJjZGVmZ2hpamts`;
  const redacted = redactQualificationSecret(logs, secret);
  assert.equal(redacted.includes(secret), false);
  assert.equal(redacted.includes("YWJjZGVmZ2hpamts"), false);
  assert.match(redacted, /\[redacted private key\]/);
});

test("Docker fixture cleanup fails if a scoped resource remains after removal", () => {
  assert.throws(
    () => assertQualificationDockerResourceRemoved("network", "ribbonfish-qualification-test", 1,
      ["ribbonfish-qualification-test"]),
    /qualification_docker_cleanup_failed:network:ribbonfish-qualification-test:rm_status=1:resource_still_exists/,
  );
  assert.doesNotThrow(() => assertQualificationDockerResourceRemoved(
    "container", "ribbonfish-agent-test", 1, []), "a failed remove is harmless after absence is verified");
});

test("qualification entrypoint trusts only the fixture CA before starting Archerfish and fails closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "ribbonfish-qualification-ca-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const logPath = join(root, "commands.log");
  const certutilPath = join(bin, "certutil");
  const nodePath = join(bin, "node");
  const entrypointPath = fileURLToPath(new URL("./fixtures/archerfish-qualification-entrypoint.sh", import.meta.url));

  try {
    await import("node:fs/promises").then(({ mkdir, chmod }) => mkdir(bin).then(() => chmod(bin, 0o700)));
    await writeFile(certutilPath, "#!/bin/sh\nprintf 'certutil' >> \"$QUALIFICATION_COMMAND_LOG\"\n" +
      "for arg in \"$@\"; do printf ' %s' \"$arg\" >> \"$QUALIFICATION_COMMAND_LOG\"; done\n" +
      "printf '\\n' >> \"$QUALIFICATION_COMMAND_LOG\"\n" +
      "if [ \"${CERTUTIL_FAIL_ON_ADD:-0}\" = 1 ] && [ \"$1\" = -A ]; then exit 7; fi\n", { mode: 0o700 });
    await writeFile(nodePath, "#!/bin/sh\nprintf 'node %s\\n' \"$*\" >> \"$QUALIFICATION_COMMAND_LOG\"\n", { mode: 0o700 });

    const runEntrypoint = (failOnAdd: boolean) => spawnSync("sh", [entrypointPath], {
      encoding: "utf8",
      timeout: 3000,
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, QUALIFICATION_COMMAND_LOG: logPath,
        ...(failOnAdd ? { CERTUTIL_FAIL_ON_ADD: "1" } : {}) },
    });
    const started = runEntrypoint(false);
    assert.equal(started.error, undefined);
    assert.equal(started.status, 0, `${started.stderr}\n${started.stdout}`);
    const lines = (await readFile(logPath, "utf8")).trim().split("\n");
    assert.equal(lines.length, 3);
    assert.match(lines[0]!, /^certutil -N --empty-password -d sql:/);
    assert.match(lines[1]!, /^certutil -A -d sql:/);
    assert.match(lines[1]!, /-n Ribbonfish qualification CA -t C,, -i \/usr\/local\/share\/ca-certificates\/ribbonfish-qualification-ca\.crt$/);
    assert.equal(lines[2], "node src/main.ts", "the wrapper starts the actual Archerfish entry point after CA import");

    await writeFile(logPath, "");
    const rejected = runEntrypoint(true);
    assert.equal(rejected.error, undefined);
    assert.notEqual(rejected.status, 0, "CA import failure must fail the agent startup");
    assert.doesNotMatch(await readFile(logPath, "utf8"), /^node /m, "the agent must not start without the fixture CA");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an intentional qualification failure closes an active CONNECT tunnel promptly and keeps a nonzero exit", async () => {
  const root = await mkdtemp(join(tmpdir(), "ribbonfish-cleanup-regression-"));
  const fixturePath = join(root, "deliberate-failure.mjs");
  const markerPath = join(root, "cleanup.marker");
  const proxyURL = new URL("../../capture-node/src/egress-proxy.ts", import.meta.url).href;
  const cleanupURL = new URL("./capture-node-emulator-fixtures.ts", import.meta.url).href;
  const source = String.raw`
import assert from "node:assert/strict";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { createRestrictedConnectProxy } from ${JSON.stringify(proxyURL)};
import { closeQualificationServer, createQualificationCleanup, trackQualificationServer } from ${JSON.stringify(cleanupURL)};
const markerPath = ${JSON.stringify(markerPath)};
test("intentional failure after opening an HTTP CONNECT tunnel", async (t) => {
  const cleanup = createQualificationCleanup(t);
  cleanup.defer("record completed cleanup", () => writeFile(markerPath, "cleaned"));
  const upstream = createServer(() => undefined);
  trackQualificationServer(upstream);
  cleanup.defer("close TCP tunnel destination", () => closeQualificationServer(upstream));
  let proxy = null;
  let client = null;
  cleanup.defer("destroy CONNECT client", () => client?.destroy());
  cleanup.defer("close CONNECT proxy", () => proxy ? closeQualificationServer(proxy) : undefined);
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress !== "string");
  proxy = createRestrictedConnectProxy({
    allowedHosts: ["control.synthetic.example"],
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    connect: () => connect({ host: "127.0.0.1", port: upstreamAddress.port }),
  });
  trackQualificationServer(proxy);
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const proxyAddress = proxy.address();
  assert.ok(proxyAddress && typeof proxyAddress !== "string");
  client = connect(proxyAddress.port, "127.0.0.1");
  await once(client, "connect");
  const handshake = new Promise((resolveHandshake, rejectHandshake) => {
    let received = "";
    client.on("data", (chunk) => {
      received += chunk.toString("latin1");
      if (received.includes("\r\n\r\n")) resolveHandshake(received);
    });
    client.on("error", rejectHandshake);
  });
  client.write("CONNECT control.synthetic.example:443 HTTP/1.1\r\nHost: control.synthetic.example:443\r\n\r\n");
  assert.match(await handshake, /^HTTP\/1\.1 200 Connection Established/);
  assert.fail("intentional cleanup sentinel: test failure must remain nonzero");
});
`;

  try {
    await writeFile(fixturePath, source);
    const startedAt = Date.now();
    const child = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-timeout=3000", fixturePath], {
      encoding: "utf8",
      timeout: 8_000,
      maxBuffer: 1024 * 1024,
      env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" },
    });
    const output = `${child.stdout ?? ""}\n${child.stderr ?? ""}`;
    assert.equal(child.error, undefined, `deliberate child failure did not clean up promptly: ${output}`);
    assert.notEqual(child.status, 0, "the deliberate failing assertion must preserve a nonzero child exit");
    assert.match(output, /not ok 1 - intentional failure after opening an HTTP CONNECT tunnel/);
    assert.match(output, /intentional cleanup sentinel/);
    assert.doesNotMatch(output, /qualification_cleanup_failed|qualification_cleanup_timeout|qualification_server_close_timeout/);
    const marker = await readFile(markerPath, "utf8").catch((error: NodeJS.ErrnoException) => `<missing:${error.code}>`);
    assert.equal(marker, "cleaned", `the failing test's teardown completed; child output: ${output}`);
    assert.ok(Date.now() - startedAt < 5_000, "cleanup should finish within the bounded failure window");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
