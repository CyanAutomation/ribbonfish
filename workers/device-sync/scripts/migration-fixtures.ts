export function withoutCaptureNodeExecutionTriggers(schema: string) {
  return schema
    .replace(/CREATE TRIGGER IF NOT EXISTS capture_jobs_claim_execution_slot[\s\S]*?END;\n\n/, "")
    .replace(/CREATE TRIGGER IF NOT EXISTS capture_jobs_record_execution_generation[\s\S]*?END;\n\n/, "");
}
