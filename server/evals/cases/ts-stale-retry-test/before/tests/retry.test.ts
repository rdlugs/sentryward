import { describe, expect, it, vi } from "vitest";
import { retryDelay, withRetry } from "../src/retry.ts";

describe("retryDelay", () => {
  it("starts at the base delay and doubles", () => {
    const options = { attempts: 4, baseDelayMs: 100 };
    expect([1, 2, 3].map((retry) => retryDelay(retry, options))).toEqual([100, 200, 400]);
  });
});

describe("withRetry", () => {
  it("retries until the call succeeds, waiting between attempts", async () => {
    const fn = vi.fn().mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce("ok");
    const sleep = vi.fn().mockResolvedValue(undefined);

    await expect(withRetry(fn, { attempts: 3, baseDelayMs: 50 }, sleep)).resolves.toBe("ok");
    expect(sleep).toHaveBeenCalledWith(50);
  });

  it("gives up after the last attempt", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("down"));
    const sleep = vi.fn().mockResolvedValue(undefined);

    await expect(withRetry(fn, { attempts: 2, baseDelayMs: 10 }, sleep)).rejects.toThrow("down");
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
