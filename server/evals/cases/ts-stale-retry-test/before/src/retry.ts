export interface RetryOptions {
  attempts: number;
  baseDelayMs: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Delay before the given retry (1 for the first), doubling each time.
export function retryDelay(retry: number, options: RetryOptions): number {
  return options.baseDelayMs * 2 ** (retry - 1);
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= options.attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt < options.attempts) await sleep(retryDelay(attempt, options));
    }
  }
  throw lastError;
}
