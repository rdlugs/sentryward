import { describe, expect, it } from "vitest";
import { ForgeHttp, linkHeaderNext, type FetchLike } from "../src/review/forge/http.ts";

// A fetch that accepts the connection and never answers, honoring the signal
// the way real fetch does: the returned promise rejects when it aborts.
function hangingFetch(calls: { signal: AbortSignal | null }[] = []) {
  return async (_url: string, init: RequestInit = {}) => {
    const signal = init.signal ?? null;
    calls.push({ signal });
    return new Promise<Response>((_resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
}

const http = (fetch: FetchLike, timeoutMs?: number) =>
  new ForgeHttp({
    baseUrl: "https://forge.acme.com",
    headers: async () => ({ authorization: "token tok" }),
    fetch,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });

describe("ForgeHttp timeouts", () => {
  it("aborts a request when the forge never answers", async () => {
    const calls: { signal: AbortSignal | null }[] = [];
    const pending = http(hangingFetch(calls), 30).request("/repos/acme/web");
    await expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
    expect(calls[0]!.signal).not.toBeNull();
  });

  it("bounds the whole redirect chain with one signal", async () => {
    const calls: { signal: AbortSignal | null }[] = [];
    const fetch = async (url: string, init: RequestInit = {}) => {
      if (calls.length === 0) {
        calls.push({ signal: init.signal ?? null });
        return new Response(null, { status: 301, headers: { location: "https://forge.acme.com/moved" } });
      }
      return hangingFetch(calls)(url, init);
    };
    const pending = http(fetch, 30).request("/repos/acme/web");
    await expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
    expect(calls.length).toBe(2);
    expect(calls[1]!.signal).not.toBeNull();
    // Both hops share the deadline; a fresh signal per hop would double it.
    expect(calls[1]!.signal).toBe(calls[0]!.signal);
  });

  it("keeps a caller-provided signal instead of the timeout", async () => {
    const calls: { signal: AbortSignal | null }[] = [];
    const caller = new AbortController();
    const pending = http(hangingFetch(calls), 30_000).request("/repos/acme/web", { signal: caller.signal });
    caller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(calls[0]!.signal).toBe(caller.signal);
  });
});

describe("ForgeHttp errors", () => {
  it("includes GitHub's errors array in the message", async () => {
    const fetch = async () =>
      new Response(JSON.stringify({ message: "Unprocessable Entity", errors: ["Review Can not approve your own pull request", { code: "invalid" }] }), {
        status: 422,
      });
    await expect(http(fetch).request("/repos/acme/web/pulls/1/reviews", { method: "POST" })).rejects.toMatchObject({
      status: 422,
      message: expect.stringMatching(/Unprocessable Entity: Review Can not approve your own pull request; invalid$/),
    });
  });
});

describe("ForgeHttp pagination", () => {
  // Pages of one item each, every page linking to the next until `pages`.
  const pagedFetch = (pages: number): FetchLike => async (url: string) => {
    const page = Number(new URL(url).searchParams.get("page") ?? "1");
    const headers: Record<string, string> =
      page < pages ? { link: `<https://forge.acme.com/items?page=${page + 1}>; rel="next"` } : {};
    return new Response(JSON.stringify([page]), { headers });
  };

  it("says a list stopped at the page cap is not complete", async () => {
    const result = await http(pagedFetch(5)).paginateUpTo<number>("https://forge.acme.com/items?page=1", linkHeaderNext, 3);
    expect(result).toEqual({ items: [1, 2, 3], complete: false });
  });

  it("says a list read to its end is complete, even on the last page the cap allows", async () => {
    expect(await http(pagedFetch(3)).paginateUpTo<number>("https://forge.acme.com/items?page=1", linkHeaderNext, 3)).toEqual({
      items: [1, 2, 3],
      complete: true,
    });
    expect(await http(pagedFetch(3)).paginate<number>("https://forge.acme.com/items?page=1", linkHeaderNext, 3)).toEqual([1, 2, 3]);
  });
});
