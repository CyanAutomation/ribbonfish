import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

type SeccompRule = {
  action: string;
  names: string[];
  includes?: { caps?: string[] };
};

type SeccompProfile = {
  defaultAction: string;
  archMap: Array<{ architecture: string }>;
  syscalls: SeccompRule[];
};

const profile = JSON.parse(readFileSync(new URL("../archerfish-seccomp-profile.json", import.meta.url), "utf8")) as SeccompProfile;
const workflow = readFileSync(new URL("../../../.github/workflows/capture-node-image.yml", import.meta.url), "utf8");
const compose = readFileSync(new URL("../compose.example.yaml", import.meta.url), "utf8");

function allowedRulesFor(name: string): SeccompRule[] {
  return profile.syscalls.filter((rule) => rule.action === "SCMP_ACT_ALLOW" && rule.names.includes(name));
}

test("seccomp passes chroot to the kernel while retaining default deny and privileged syscall gates", () => {
  assert.equal(profile.defaultAction, "SCMP_ACT_ERRNO");
  assert.ok(profile.archMap.some(({ architecture }) => architecture === "SCMP_ARCH_X86_64"));
  assert.ok(profile.archMap.some(({ architecture }) => architecture === "SCMP_ARCH_AARCH64"));

  const chrootRules = allowedRulesFor("chroot");
  assert.equal(chrootRules.length, 1);
  assert.deepEqual(chrootRules[0]?.includes?.caps ?? [], [],
    "the seccomp rule must reach the kernel even after Docker dropped all container capabilities");

  for (const syscall of ["mount", "umount", "umount2", "bpf"]) {
    const rules = allowedRulesFor(syscall);
    assert.ok(rules.length > 0, `${syscall} remains in the explicit privileged-call rules`);
    assert.ok(rules.every((rule) => rule.includes?.caps?.includes("CAP_SYS_ADMIN")),
      `${syscall} must remain gated by CAP_SYS_ADMIN in seccomp`);
  }

  for (const syscall of ["reboot", "iopl", "ioperm"]) {
    const rules = allowedRulesFor(syscall);
    assert.ok(rules.length > 0, `${syscall} remains in the explicit privileged-call rules`);
    assert.ok(rules.every((rule) => (rule.includes?.caps?.length ?? 0) > 0),
      `${syscall} must not become an unconditional seccomp allow`);
  }
});

test("native image smoke and example Compose keep the container capability and isolation boundary", () => {
  assert.match(workflow, /--network none/);
  assert.match(workflow, /--read-only/);
  assert.match(workflow, /--cap-drop ALL/);
  assert.match(workflow, /--security-opt no-new-privileges:true/);
  assert.match(workflow, /--security-opt seccomp=workers\/capture-node\/archerfish-seccomp-profile\.json/);
  assert.doesNotMatch(workflow, /--cap-add|--privileged|--network host/);

  assert.match(compose, /user: "1000:1000"/);
  assert.match(compose, /read_only: true/);
  assert.match(compose, /cap_drop: \[ALL\]/);
  assert.match(compose, /no-new-privileges:true/);
  assert.doesNotMatch(compose, /cap_add:|privileged: true|network_mode: host/);
});
