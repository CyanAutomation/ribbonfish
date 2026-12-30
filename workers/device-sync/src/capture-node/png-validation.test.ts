// @typecheck-node-test
import assert from "node:assert/strict";
import test from "node:test";
import { validateCapturePng } from "./png-validation.ts";

function validPng(): Uint8Array {
  return Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAUAAAADwAQAAAABZVoDGAAAAIElEQVR4nO3BgQAAAADDoPlTH+ECVQEAAAAAAAAAAMA3JnAAAUpU78EAAAAASUVORK5CYII=", "base64"));
}

test("capture PNG validation checks bounded bytes, signature, and exact requested dimensions", () => {
  const expected = { width: 320, height: 240, maxBytes: 1024 };
  const valid = validPng();
  assert.equal(validateCapturePng(valid, expected).ok, true);
  const dimensions = validateCapturePng(valid, { ...expected, width: 319 });
  const malformed = validateCapturePng(new Uint8Array([1, 2, 3]), expected);
  const corrupted = new Uint8Array(valid);
  corrupted[corrupted.length - 5] ^= 1;
  const badCRC = validateCapturePng(corrupted, expected);
  const oversized = validateCapturePng(valid, { ...expected, maxBytes: 10 });
  assert.equal(dimensions.ok ? null : dimensions.reason, "wrong_dimensions");
  assert.equal(malformed.ok ? null : malformed.reason, "malformed_png");
  assert.equal(badCRC.ok ? null : badCRC.reason, "malformed_png");
  assert.equal(oversized.ok ? null : oversized.reason, "payload_too_large");
});
