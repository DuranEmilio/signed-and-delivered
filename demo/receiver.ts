// The receivers of the recording. The path says what each one does:
// /always-ok answers 200, /fails-twice answers 503 twice per message and then 200,
// /gone answers 410.
//
//   bun demo/receiver.ts
const failures = new Map<string, number>();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(Bun.env.RECEIVER_PORT ?? 4010),
  async fetch(request) {
    const { pathname } = new URL(request.url);
    const id = request.headers.get("webhook-id") ?? "";
    await request.text();
    if (pathname === "/always-ok") return Response.json({ received: true });
    if (pathname === "/gone")
      return new Response("this integration was removed", { status: 410 });
    if (pathname === "/fails-twice") {
      const seen = failures.get(id) ?? 0;
      failures.set(id, seen + 1);
      return seen < 2
        ? new Response("service unavailable, try later", { status: 503 })
        : Response.json({ received: true });
    }
    return new Response("not found", { status: 404 });
  },
});
console.log(`receivers on ${server.url}`);
