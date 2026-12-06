/**
 * Failure triage for executor runs.
 *
 * A missing API key or a missing binary will never fix itself by retrying: burning the attempt
 * budget on it means the task dies with `retryable: true` and no hint about what a human must
 * change. Conversely a network blip inside a long build must stay retryable.
 */

export interface FailureClass {
  /** Whether retrying the same task on the same executor can plausibly succeed. */
  readonly retryable: boolean;
  /** Whether the executor is unusable until someone changes the environment. */
  readonly fatal: boolean;
  /** Trimmed, length-capped message safe to store. */
  readonly error: string;
}

const CREDENTIAL = /no api key|missing_credential|invalid api key|authentication fails|\bauth\b|unauthori[sz]ed|\b401\b|invalid token/i;
const ENVIRONMENT = /enoent|command not found|eacces|permission denied|spawn .* enoent|no such file or directory \(cwd\)/i;

/**
 * Classify one failure message.
 * @param message - raw error text from the executor or the transport.
 * @returns retryability, fatality, and the stored message.
 */
export function classifyFailure(message: string): FailureClass {
  const error = String(message ?? "").trim().slice(0, 900) || "unknown failure";
  if (CREDENTIAL.test(error)) return { retryable: false, fatal: true, error };
  if (ENVIRONMENT.test(error)) return { retryable: false, fatal: true, error };
  return { retryable: true, fatal: false, error };
}
