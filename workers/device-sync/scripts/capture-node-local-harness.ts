import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer as createHTTPSServer, request as httpsRequest, type RequestOptions } from "node:https";
import { DatabaseSync } from "node:sqlite";
import { isIPv4 } from "node:net";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { collectCaptureNodeResponse, type CaptureNodeSimulatorResponse } from "./capture-node-simulator.ts";

const DEVICE_SYNC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPOSITORY_ROOT = resolve(DEVICE_SYNC_ROOT, "../..");
const WRANGLER_ENTRY = join(DEVICE_SYNC_ROOT, "node_modules/wrangler/bin/wrangler.js");
const LEGACY_BOOTSTRAP = join(DEVICE_SYNC_ROOT, "scripts/fixtures/capture-node-legacy-bootstrap.sql");

interface LocalWorkerHarnessOptions {
  captureAllowedHosts?: string;
  captureNodeEnabled?: boolean;
  listenHost?: string;
  port?: number;
}

function localEnvironment(configHome: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    TZ: "UTC",
    CI: "true",
    WRANGLER_HIDE_BANNER: "true",
    WRANGLER_SEND_METRICS: "false",
    XDG_CONFIG_HOME: configHome,
  };
}

function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeout?: number } = {}) {
  const safeEnvironment = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    TZ: "UTC",
    CI: "true",
    XDG_CONFIG_HOME: join(tmpdir(), "ribbonfish-qualification-xdg"),
  };
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPOSITORY_ROOT,
    env: options.env ?? safeEnvironment,
    input: options.input,
    encoding: "utf8",
    timeout: options.timeout ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const diagnostic = `${result.stderr ?? ""}\n${result.stdout ?? ""}`.trim().slice(-8000);
    throw new Error(`${command} ${args[0] ?? ""} exited ${String(result.status)}: ${diagnostic}`);
  }
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function wrapperEnvironment(tempRoot: string): NodeJS.ProcessEnv {
  return localEnvironment(join(tempRoot, "xdg"));
}

function signalWorkerTree(worker: ChildProcess, signal: NodeJS.Signals) {
  if (process.platform === "win32" || !worker.pid) {
    if (worker.exitCode === null) worker.kill(signal);
    return;
  }
  try {
    process.kill(-worker.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function signalWorker(worker: ChildProcess, signal: NodeJS.Signals) {
  if (worker.exitCode !== null || worker.signalCode !== null) return;
  worker.kill(signal);
}

function workerHasClosed(worker: ChildProcess) {
  const exited = worker.exitCode !== null || worker.signalCode !== null;
  const streamsClosed = [worker.stdin, worker.stdout, worker.stderr].every((stream) => !stream || stream.destroyed);
  return exited && streamsClosed;
}

function waitForWorkerClose(worker: ChildProcess, timeoutMs: number) {
  if (workerHasClosed(worker)) return Promise.resolve(true);
  return new Promise<boolean>((resolveExit) => {
    const onClose = () => {
      clearTimeout(timer);
      resolveExit(true);
    };
    const timer = setTimeout(() => {
      worker.removeListener("close", onClose);
      resolveExit(false);
    }, timeoutMs);
    worker.once("close", onClose);
  });
}

async function freePort(host: string) {
  const server = (await import("node:net")).createServer();
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
  return port;
}

export async function makeQualificationCertificate(directory: string, serverIP = "127.0.0.1") {
  if (!isIPv4(serverIP)) throw new Error("qualification_certificate_requires_ipv4_listener");
  const caKey = join(directory, "test-root-ca.key");
  const caCert = join(directory, "test-root-ca.crt");
  const leafKey = join(directory, "test-leaf.key");
  const leafCSR = join(directory, "test-leaf.csr");
  const leafCert = join(directory, "test-leaf.crt");
  const extensions = join(directory, "test-leaf.ext");
  run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-sha256", "-nodes", "-days", "2", "-keyout", caKey,
    "-out", caCert, "-subj", "/CN=Ribbonfish disposable qualification CA", "-addext", "basicConstraints=critical,CA:TRUE",
    "-addext", "keyUsage=critical,keyCertSign,cRLSign"]);
  run("openssl", ["req", "-newkey", "rsa:2048", "-sha256", "-nodes", "-keyout", leafKey, "-out", leafCSR,
    "-subj", "/CN=control.synthetic.example"]);
  const listenerSAN = serverIP === "127.0.0.1" ? "" : `,IP:${serverIP}`;
  await writeFile(extensions, `subjectAltName=DNS:control.synthetic.example,DNS:capture.synthetic.example,IP:127.0.0.1${listenerSAN}\n` +
    "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n");
  run("openssl", ["x509", "-req", "-sha256", "-days", "2", "-in", leafCSR, "-CA", caCert, "-CAkey", caKey,
    "-CAcreateserial", "-out", leafCert, "-extfile", extensions]);
  return { caCert, leafCert, leafKey };
}

export class LocalWorkerHarness {
  readonly root: string;
  readonly persist: string;
  readonly config: string;
  readonly databaseName: string;
  readonly bucketName: string;
  readonly queueName: string;
  readonly listenHost: string;
  readonly baseURL: URL;
  readonly ca: Buffer;
  readonly certificate: { caCert: string; leafCert: string; leafKey: string };
  readonly logs: string[] = [];
  private readonly configText: string;
  private worker: ChildProcess | null = null;
  private dbPath: string | null = null;
  private readonly environment: NodeJS.ProcessEnv;
  private closed = false;

  private constructor(
    root: string,
    port: number,
    listenHost: string,
    ca: Buffer,
    certificate: { caCert: string; leafCert: string; leafKey: string },
    options: LocalWorkerHarnessOptions,
  ) {
    const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
    this.root = root;
    this.persist = join(root, "persist");
    this.databaseName = `ribbonfish-capture-qualification-${suffix}`;
    this.bucketName = `ribbonfish-capture-qualification-${suffix}`;
    this.queueName = `ribbonfish-capture-qualification-${suffix}`;
    this.config = join(root, "wrangler.local.toml");
    this.listenHost = listenHost;
    this.baseURL = new URL(`https://${listenHost}:${port}`);
    this.ca = ca;
    this.certificate = certificate;
    this.environment = wrapperEnvironment(root);
    const databaseID = randomUUID();
    const main = join(DEVICE_SYNC_ROOT, "src/index.ts");
    const migrations = join(DEVICE_SYNC_ROOT, "migrations");
    const deadLetter = `${this.queueName}-dead-letter`;
    const config = [
      'name = "ribbonfish-capture-node-local-qualification"',
      `main = ${JSON.stringify(main)}`,
      'compatibility_date = "2026-10-26"',
      'compatibility_flags = ["global_fetch_strictly_public"]',
      "workers_dev = true",
      "",
      "[vars]",
      'ADMIN_ENABLED = "true"',
      'ADMIN_ACCESS_REQUIRED = "false"',
      `CAPTURE_NODE_ENABLED = "${options.captureNodeEnabled === false ? "false" : "true"}"`,
      `CAPTURE_ALLOWED_HOSTS = ${JSON.stringify(options.captureAllowedHosts ?? "capture.synthetic.example")}`,
      'CAPTURE_ANALYSIS_MODE = "shadow"',
      'ASSET_RECONCILIATION_INTERVAL_SECONDS = "900"',
      "",
      "[[r2_buckets]]",
      'binding = "ASSETS"',
      `bucket_name = ${JSON.stringify(this.bucketName)}`,
      "",
      "[[d1_databases]]",
      'binding = "DB"',
      `database_name = ${JSON.stringify(this.databaseName)}`,
      `database_id = ${JSON.stringify(databaseID)}`,
      `migrations_dir = ${JSON.stringify(migrations)}`,
      "",
      "[[queues.producers]]",
      'binding = "CAPTURE_QUEUE"',
      `queue = ${JSON.stringify(this.queueName)}`,
      "",
      "[[queues.consumers]]",
      `queue = ${JSON.stringify(this.queueName)}`,
      "max_batch_size = 1",
      "max_batch_timeout = 1",
      "max_retries = 2",
      `dead_letter_queue = ${JSON.stringify(deadLetter)}`,
      "max_concurrency = 1",
      "retry_delay = 1",
      "",
      "[[queues.consumers]]",
      `queue = ${JSON.stringify(deadLetter)}`,
      "max_batch_size = 1",
      "max_batch_timeout = 1",
      "max_retries = 2",
      "max_concurrency = 1",
      "retry_delay = 1",
      "",
      "[triggers]",
      'crons = ["* * * * *"]',
      "",
    ].join("\n");
    this.configText = config;
  }

  static async start(options: LocalWorkerHarnessOptions = {}) {
    const root = await mkdtemp(join(tmpdir(), "ribbonfish-capture-qualification-"));
    const listenHost = options.listenHost ?? "127.0.0.1";
    const certificate = await makeQualificationCertificate(root, listenHost);
    const port = options.port ?? await freePort(listenHost);
    const harness = new LocalWorkerHarness(root, port, listenHost, await readFile(certificate.caCert), certificate, options);
    try {
      await harness.initialize();
      return harness;
    } catch (error) {
      await harness.close();
      throw error;
    }
  }

  private async initialize() {
    await writeFile(this.config, this.configText, { mode: 0o600, flag: "wx" });
    const localArgs = ["--local", "--persist-to", this.persist, "--config", this.config];
    run(process.execPath, [WRANGLER_ENTRY, "d1", "execute", this.databaseName, ...localArgs, "--file", LEGACY_BOOTSTRAP],
      { cwd: DEVICE_SYNC_ROOT, env: this.environment });
    run(process.execPath, [WRANGLER_ENTRY, "d1", "migrations", "apply", this.databaseName, ...localArgs, "--force"],
      { cwd: DEVICE_SYNC_ROOT, env: this.environment });

    const d1Directory = join(this.persist, "v3/d1/miniflare-D1DatabaseObject");
    const databaseFiles = (await readdir(d1Directory)).filter((name) => name.endsWith(".sqlite") && name !== "metadata.sqlite");
    assert.equal(databaseFiles.length, 1, "the disposable Worker must have exactly one local D1 file");
    this.dbPath = join(d1Directory, databaseFiles[0]!);
    const migrations = this.query<{ name: string }>("SELECT name FROM d1_migrations ORDER BY id");
    assert.equal(migrations.length, 33, "all repository migrations must be applied to the local D1 database");
    assert.equal(migrations.at(-1)?.name, "0033_capture_node_failure_witness.sql");

    const args = ["dev", "--local", "--test-scheduled", "--config", this.config, "--persist-to", this.persist,
      "--port", String(new URL(this.baseURL).port), "--ip", this.listenHost, "--local-protocol", "https",
      "--https-key-path", this.certificate.leafKey, "--https-cert-path", this.certificate.leafCert, "--log-level", "warn"];
    this.worker = spawn(process.execPath, [WRANGLER_ENTRY, ...args], { cwd: DEVICE_SYNC_ROOT, env: this.environment,
      stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    for (const stream of [this.worker.stdout, this.worker.stderr]) {
      stream?.on("data", (data: Buffer) => {
        this.logs.push(data.toString("utf8"));
        if (this.logs.join("").length > 50_000) this.logs.splice(0, this.logs.length - 1);
      });
    }
    await this.waitFor(async () => {
      const response = await this.request("/healthz");
      return response.status > 0;
    }, 20_000, "Wrangler did not serve the local Worker");
  }

  request(path: string, options: { method?: string; body?: Uint8Array | string; contentType?: string; headers?: Record<string, string> } = {}): Promise<CaptureNodeSimulatorResponse> {
    const url = new URL(path, this.baseURL);
    const body = typeof options.body === "string" ? Buffer.from(options.body) : Buffer.from(options.body ?? new Uint8Array());
    const requestOptions: RequestOptions = {
      method: options.method ?? "GET",
      headers: {
        ...(body.byteLength ? { "Content-Length": String(body.byteLength) } : {}),
        ...(options.contentType ? { "Content-Type": options.contentType } : {}),
        ...options.headers,
      },
      ca: this.ca,
      rejectUnauthorized: true,
      timeout: 10_000,
    };
    return new Promise<CaptureNodeSimulatorResponse>((resolveResponse, reject) => {
      const outgoing = httpsRequest(url, requestOptions, (incoming) => {
        void collectCaptureNodeResponse(incoming, 2 * 1024 * 1024, "local qualification response too large")
          .then(resolveResponse, reject);
      });
      outgoing.on("timeout", () => outgoing.destroy(new Error("local qualification request timeout")));
      outgoing.on("error", reject);
      if (body.byteLength) outgoing.write(body);
      outgoing.end();
    });
  }

  query<T extends Record<string, unknown>>(sql: string, ...values: (string | number | null)[]): T[] {
    assert.ok(this.dbPath, "local D1 must be initialized before queries");
    const db = new DatabaseSync(this.dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA query_only = ON");
      return db.prepare(sql).all(...values) as T[];
    } finally {
      db.close();
    }
  }

  write(sql: string, ...values: (string | number | null)[]) {
    assert.ok(this.dbPath, "local D1 must be initialized before writes");
    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.prepare(sql).run(...values);
    } finally {
      db.close();
    }
  }

  async readR2(key: string) {
    const path = join(this.root, "r2-download.png");
    const args = [WRANGLER_ENTRY, "r2", "object", "get", `${this.bucketName}/${key}`, "--local", "--persist-to", this.persist,
      "--config", this.config, "--file", path];
    run(process.execPath, args, { cwd: DEVICE_SYNC_ROOT, env: this.environment });
    return await readFile(path);
  }

  async writeR2(key: string, bytes: Uint8Array) {
    const path = join(this.root, "r2-upload.png");
    await writeFile(path, bytes, { mode: 0o600 });
    const args = [WRANGLER_ENTRY, "r2", "object", "put", `${this.bucketName}/${key}`, "--local", "--persist-to", this.persist,
      "--config", this.config, "--file", path, "--content-type", "image/png", "--force"];
    run(process.execPath, args, { cwd: DEVICE_SYNC_ROOT, env: this.environment });
  }

  async waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs: number, message: string, intervalMs = 100) {
    const deadline = Date.now() + timeoutMs;
    let lastError = "";
    while (Date.now() < deadline) {
      if (this.worker?.exitCode !== null && this.worker?.exitCode !== undefined) {
        throw new Error(`${message}: Wrangler exited ${this.worker.exitCode}: ${this.logs.join("").slice(-4000)}`);
      }
      try {
        if (await predicate()) return;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
    }
    throw new Error(`${message}: ${lastError}\n${this.logs.join("").slice(-4000)}`);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.worker && !workerHasClosed(this.worker)) {
        // Let Wrangler handle SIGTERM first so it can stop and reap workerd.
        signalWorker(this.worker, "SIGTERM");
        if (!await waitForWorkerClose(this.worker, 5_000)) {
          // If Wrangler or a descendant still holds a pipe, terminate the isolated group.
          signalWorkerTree(this.worker, "SIGTERM");
          if (!await waitForWorkerClose(this.worker, 1_000)) {
            signalWorkerTree(this.worker, "SIGKILL");
          }
          if (!await waitForWorkerClose(this.worker, 2_000)) {
            throw new Error("local qualification Wrangler/workerd process tree did not stop");
          }
        }
      }
    } finally {
      await rm(this.root, { recursive: true, force: true });
    }
  }
}

export function writeLocalDatabase(harness: LocalWorkerHarness, sql: string, ...values: (string | number | null)[]) {
  harness.write(sql, ...values);
}

export function readLocalAsset(harness: LocalWorkerHarness, key: string) {
  return harness.readR2(key);
}

export function writeLocalAsset(harness: LocalWorkerHarness, key: string, bytes: Uint8Array) {
  return harness.writeR2(key, bytes);
}
