// What the test files share: receivers of webhooks, and waiting.
export type Seen = {
  /** The `webhook-id` of the request. */
  id: string;
  headers: Record<string, string>;
  body: string;
  path: string;
  /** When it arrived, in milliseconds of `performance.now()`. */
  at: number;
};

export const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves with the first truthy value that `check` gives. */
export async function until<T>(
  what: string,
  check: () => T | Promise<T>,
  ms = 5000,
): Promise<Exclude<T, false | null | undefined | 0 | "">> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as Exclude<T, false | null | undefined | 0 | "">;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(15);
  }
}

const closing: (() => unknown)[] = [];
/** Stops every receiver started so far. */
export function closeReceivers() {
  for (const close of closing.splice(0)) close();
}

/** An HTTP server on this machine that remembers what it gets and answers what it is told. */
export function receiver(
  answer: (seen: Seen) => Response | Promise<Response> = () =>
    new Response("ok"),
  tls?: { cert: string; key: string },
) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls,
    async fetch(request) {
      const item = {
        id: request.headers.get("webhook-id") ?? "",
        headers: Object.fromEntries(request.headers),
        body: await request.text(),
        path: new URL(request.url).pathname,
        at: performance.now(),
      };
      seen.push(item);
      return answer(item);
    },
  });
  closing.push(() => server.stop(true));
  return {
    seen,
    port: server.port,
    url: `http://127.0.0.1:${server.port}/hook`,
  };
}
