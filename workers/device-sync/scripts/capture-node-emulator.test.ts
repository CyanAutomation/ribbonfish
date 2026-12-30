import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import test from "node:test";
import {
  canBindEmulatorIdentity,
  closeQualificationServer,
  independentPNGDimensions,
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
  const server = createServer(() => undefined);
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
