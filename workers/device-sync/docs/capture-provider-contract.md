# Screenshot capture provider contract

Screenshot providers implement the internal TypeScript contract exported from
`src/capture-provider.ts`. The request contains a canonical public HTTPS URL,
the configured exact-host allowlist, a bounded viewport, an optional CSS
readiness selector, and a timeout in milliseconds. An empty allowlist preserves
the existing behavior where no explicit host list is configured. The current
timeout is 45 seconds.

```ts
export interface CaptureRenderSpec {
  readonly url: string;
  readonly allowed_hosts: readonly string[];
  readonly viewport: Readonly<{ width: number; height: number }>;
  readonly wait_for_selector: string | null;
  readonly timeout_ms: number;
}

export interface CaptureRenderResult {
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly elapsed_ms: number;
  readonly usage?: BrowserRunUsageEvidence;
}

export interface CaptureProvider {
  render(spec: CaptureRenderSpec): Promise<CaptureRenderResult>;
}
```

The Worker validates the target URL, allowlist membership, viewport, and
selector before calling a provider. The provider must honor the timeout and
return bounded PNG bytes whose reported dimensions match the PNG IHDR. It also
reports elapsed timing and may return provider-specific usage evidence. For
Browser Run, `elapsed_ms` measures from the Quick Action call through response
arrival. It is recorded before the PNG response body is drained. The common
`capture_elapsed_ms` duration includes body drain and shared asset publication;
`browser_ms` remains the separately billed value from `X-Browser-Ms-Used` (or
the existing reserve when that header is absent or invalid). These measurements
have different boundaries and are not substituted for one another. Other
providers should define their own `elapsed_ms` boundary in their adapter docs.
Failures use `CaptureProviderError` with a stable classification, retryability,
optional HTTP status, whether provider work started, elapsed time, and optional
usage evidence.

`cloudflare-browser-run-provider.ts` adapts the existing `BROWSER.quickAction`
request and keeps the current navigation readiness, PNG response, usage-header,
and retry error semantics. The common `capture.ts` path revalidates PNG bytes
and publishes them through `storePngAsset`, including the existing digest,
staging lease, and shared R2 behavior. Queue claims, retries, D1 capture
history, duration samples, last-good updates, validators, and recovery stay in
`capture-workflow.ts`.

Cloudflare account policy lives in `cloudflare-browser-run-accounting.ts` behind
the `CaptureProviderAccounting` port in `capture-accounting.ts`. It owns the
existing request gap, daily budget, reserve fallback, and Browser Run usage
updates. Capture history remains in the common workflow. A future non-Cloudflare
provider must supply its own accounting strategy and must not report its
measurements as Browser Run usage or consume the Browser Run account budget.

## Future capture-node integration

Phase 2 can implement `CaptureProvider` using this render spec. Its durable
assignment envelope belongs outside the render contract and should carry the
protocol version, job and capture IDs, generation, and lease expiry. The result
envelope should echo the generation; the Worker must reject a stale or
wrong-generation result before shared asset publication. Assignment leases,
recovery, authentication, and result delivery are not responsibilities of the
render provider.

The current Browser Run provider remains the default in this phase. A future
provider selection or operational mode requires a separate reviewed change.
API-dashboard captures remain on the existing `renderDashboardPNG` path; the
later wallboard layout work should pass its parsed layout and explicit mapping
at that generated-capture call without routing dashboards through this
screenshot provider.

The machine-readable contract tests live in
`src/capture-provider.contract.test.ts`. `src/capture.test.ts` also verifies
that common URL validation and shared asset publication work with an injected
provider double.
