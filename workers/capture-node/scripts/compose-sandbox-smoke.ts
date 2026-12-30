import assert from "node:assert/strict";
import { readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const service = process.argv[2];
const limits = service === "agent"
  ? { memory: "2147483648", cpu: "200000 100000", pids: "128" }
  : service === "proxy"
    ? { memory: "268435456", cpu: "25000 100000", pids: "32" }
    : undefined;

assert.ok(limits, "usage: compose-sandbox-smoke.ts agent|proxy");
assert.equal(process.getuid?.(), 1000, "service must run as uid 1000");
assert.equal(process.getgid?.(), 1000, "service must run as gid 1000");

const status = readFileSync("/proc/self/status", "utf8");
assert.match(status, /^NoNewPrivs:\s+1$/m, "no-new-privileges must be active");
assert.match(status, /^CapEff:\s+0{16}$/m, "all effective capabilities must be dropped");

const tmpMount = readFileSync("/proc/mounts", "utf8")
  .split("\n")
  .map((line) => line.split(" "))
  .find((fields) => fields[1] === "/tmp");
assert.ok(tmpMount, "/tmp must be mounted as writable temporary storage");
const tmpOptions = new Set(tmpMount[3].split(","));
assert.ok(tmpOptions.has("noexec"), "/tmp must have the kernel noexec mount option");
assert.ok(tmpOptions.has("nosuid"), "/tmp must have the nosuid mount option");

const probe = "/tmp/archerfish-noexec-probe";
writeFileSync(probe, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
const execution = spawnSync(probe, [], { encoding: "utf8" });
rmSync(probe, { force: true });
const executionError = execution.error as NodeJS.ErrnoException | undefined;
assert.equal(executionError?.code, "EACCES", "the kernel must refuse execution from /tmp");

const rootfsProbe = "/opt/ribbonfish/archerfish-agent/.compose-smoke-write-test";
let rootfsError: NodeJS.ErrnoException | undefined;
try {
  writeFileSync(rootfsProbe, "must remain read-only");
  rmSync(rootfsProbe, { force: true });
} catch (error) {
  rootfsError = error as NodeJS.ErrnoException;
}
assert.equal(rootfsError?.code, "EROFS", "the image root filesystem must be read-only");

assert.equal(readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim(), limits.memory);
assert.equal(readFileSync("/sys/fs/cgroup/cpu.max", "utf8").trim(), limits.cpu);
assert.equal(readFileSync("/sys/fs/cgroup/pids.max", "utf8").trim(), limits.pids);
if (service === "agent") {
  const shm = statfsSync("/dev/shm");
  assert.equal(shm.bsize * shm.blocks, 268435456, "agent shared memory must be limited to 256 MiB");
}

console.log(`${service} Compose sandbox controls passed (uid/gid, no-new-privileges, cap-drop, noexec, read-only rootfs, memory/CPU/PID limits${service === "agent" ? "/shared memory" : ""})`);
