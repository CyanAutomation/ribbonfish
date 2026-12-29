/**
 * The render-provider boundary used by screenshot capture.
 *
 * The Worker normalizes and allowlist-checks `url` before calling a provider.
 * An empty `allowed_hosts` array preserves the current optional allowlist
 * behavior. Providers must still constrain redirects, subresources, and
 * private addresses according to their own network policy.
 */
export type BrowserUsageHeaderStatus = "present" | "missing" | "invalid" | "unavailable";

export interface CaptureRenderSpec {
  /** Canonical public HTTPS target, validated by the Worker before dispatch. */
  readonly url: string;
  /** Exact hostnames from CAPTURE_ALLOWED_HOSTS; empty means no configured host restriction. */
  readonly allowed_hosts: readonly string[];
  readonly viewport: Readonly<{ width: number; height: number }>;
  readonly wait_for_selector: string | null;
  /** Bounded render timeout in milliseconds. */
  readonly timeout_ms: number;
}

/** Browser Run usage evidence is optional because it is provider-specific. */
export interface BrowserRunUsageEvidence {
  readonly provider: "cloudflare-browser-run";
  readonly milliseconds: number;
  readonly header_status: BrowserUsageHeaderStatus;
}

export interface CaptureRenderResult {
  /** PNG bytes are bounded by the provider and validated again before publication. */
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
  /**
   * Provider timing evidence. Browser Run measures through Quick Action response arrival,
   * before PNG body drain; the common capture duration includes body drain and publication.
   */
  readonly elapsed_ms: number;
  readonly usage?: BrowserRunUsageEvidence;
}

type CaptureProviderFailureClassification =
  | "unavailable"
  | "transport"
  | "http"
  | "invalid_response";

interface CaptureProviderErrorOptions {
  readonly classification: CaptureProviderFailureClassification;
  readonly retryable: boolean;
  readonly status?: number | null;
  readonly started?: boolean;
  readonly elapsed_ms?: number;
  readonly usage?: BrowserRunUsageEvidence;
  readonly cause?: unknown;
}

/** A provider failure with enough stable evidence for the existing retry and accounting lifecycle. */
export class CaptureProviderError extends Error {
  readonly classification: CaptureProviderFailureClassification;
  readonly retryable: boolean;
  readonly status: number | null;
  readonly started: boolean;
  readonly elapsed_ms: number;
  readonly usage: BrowserRunUsageEvidence | undefined;

  constructor(message: string, options: CaptureProviderErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "CaptureProviderError";
    this.classification = options.classification;
    this.retryable = options.retryable;
    this.status = options.status ?? null;
    this.started = options.started ?? false;
    this.elapsed_ms = options.elapsed_ms ?? 0;
    this.usage = options.usage;
  }
}

export interface CaptureProvider {
  render(spec: CaptureRenderSpec): Promise<CaptureRenderResult>;
}
