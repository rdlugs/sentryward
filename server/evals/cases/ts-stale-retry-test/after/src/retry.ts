export interface RetryOptions {
  attempts: number;
  baseDelayMs: number;
  // Up to this many milliseconds added to each delay, so clients that failed
  // together do not all retry at the same moment.
  jitterMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Delay before the given retry, doubling each time, plus jitter.
export function retryDelay(retry: number, options: RetryOptions, random: () => number = Math.random): number {
  const jitter = options.jitterMs ? Math.floor(random() * options.jitterMs) : 0;
  return options.baseDelayMs * 2 ** retry + jitter;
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
