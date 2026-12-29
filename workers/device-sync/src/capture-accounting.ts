import type { BrowserUsageHeaderStatus } from "./capture-provider.ts";

type CaptureAccountingDeferral = { at: number; reason: string };
type CaptureAccountingSource = "response_header" | "reserve" | "unknown";

export interface CaptureAccountingObservation {
  browserMs: number;
  browserMsHeaderStatus: BrowserUsageHeaderStatus;
  browserRunElapsedMs: number;
  browserStarted: boolean;
}

export interface AccountedCaptureUsage extends CaptureAccountingObservation {
  browserMsSource: CaptureAccountingSource;
  reserveMs: number;
}

/** Provider-specific budget and usage operations kept outside capture job and history orchestration. */
export interface CaptureProviderAccounting {
  defer(env: ManagementBindings, now: number): Promise<CaptureAccountingDeferral | null>;
  markStarted(env: ManagementBindings, now: number): Promise<void>;
  accountAttempt(env: ManagementBindings, input: {
    jobID: string;
    at: number;
    outcome: "succeeded" | "failed";
    observation: CaptureAccountingObservation;
  }): Promise<AccountedCaptureUsage>;
}
