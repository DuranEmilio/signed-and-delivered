// One test per promise of SPEC.md, through the HTTP API, against a real PostgreSQL
// (`bun run db`) and receivers that are real HTTP servers.
import { SQL } from "bun";
import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { WorkerOptions } from "skip-locked";
import { Webhook } from "standardwebhooks";
import { createApi } from "../src/http.ts";
import { createService, type Options } from "../src/service.ts";
import { closeReceivers, receiver, sleep, until } from "./helpers.ts";

const base =
  process.env.DATABASE_URL ?? "postgres://postgres@127.0.0.1:54330/postgres";
const admin = new SQL(base, { max: 2 });
// Room for a slow machine: some tests start processes and wait for leases
setDefaultTimeout(20_000);
const KEY = "a-key-for-the-tests-of-at-least-32-characters";

// Every test gets a database of its own, so no test sees another's jobs
let databases = 0;
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0)) await undo();
  closeReceivers();
});
afterAll(() => admin.close());

async function setup(
  options: Partial<Options> = {},
  work: WorkerOptions | false = {},
) {
  const name = `test_${process.pid}_${++databases}`;
  await admin.unsafe(`create database ${name}`);
  const url = new URL(base);
  url.pathname = `/${name}`;
  const sql = new SQL(url.href, { max: 10 });
  const service = createService({
    sql,
    allowInsecure: true,
    schedule: [100, 100, 100],
    timeout: 1000,
    rescueEvery: 1000,
    ...options,
  });
  await service.migrate();
  const worker =
    work === false
      ? undefined
      : service.work({ pollInterval: 50, onError: () => {}, ...work });
  cleanup.push(async () => {
    await worker?.stop({ timeout: 0 });
    await sql.close();
    await admin.unsafe(`drop database ${name} with (force)`);
  });

  const api = createApi(service, KEY, () => {});
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = { authorization: `Bearer ${KEY}` },
  ) => {
    const response = await api(
      new Request(`http://service${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null };
  };

  return {
    sql,
    service,
    call,
    url: url.href,
    /** An application with one endpoint at `url`. */
    async start(url: string, endpoint: object = {}) {
      const app = (await call("POST", "/api/applications", { name: "acme" }))
        .json;
      const created = await call(
        "POST",
        `/api/applications/${app.id}/endpoints`,
        { url, ...endpoint },
      );
      expect(created.status).toBe(201);
      return { app, endpoint: created.json };
    },
    async send(app: { id: string }, data: unknown = 1, key?: string) {
      const headers: Record<string, string> = {
        authorization: `Bearer ${KEY}`,
      };
      if (key) headers["idempotency-key"] = key;
      const created = await call(
        "POST",
        `/api/applications/${app.id}/messages`,
        { type: "order.paid", data },
        headers,
      );
      expect([200, 201]).toContain(created.status);
      return created.json as { id: string; deliveries: number };
    },
    /** The delivery of a message to an endpoint, or to its only one. */
    async delivery(message: { id: string }, endpoint?: { id: string }) {
      const { json } = await call("GET", `/api/messages/${message.id}`);
      return json.deliveries.find(
        (each: any) => !endpoint || each.endpointId === endpoint.id,
      ) as {
        state: string;
        attempts: number;
        nextAttemptAt: string | null;
        log: {
          number: number;
          manual: boolean;
          status: number | null;
          error: string | null;
          response: string | null;
          durationMs: number;
        }[];
      };
    },
    /** Resolves when the delivery is no longer pending. */
    ended(message: { id: string }, endpoint?: { id: string }, ms?: number) {
      return until(
        "the delivery to end",
        async () => {
          const delivery = await this.delivery(message, endpoint);
          return delivery.state !== "pending" && delivery;
        },
        ms,
      );
    },
  };
}

const failing = () => new Response("no", { status: 500 });
const count = async (sql: SQL, table: string) => {
  const [row] = await sql.unsafe(`select count(*)::int as n from ${table}`);
  return row.n as number;
};

/** The service's workers in a process of their own, to be killed. */
function spawnWorkers(url: string, env: Record<string, string> = {}) {
  const child = Bun.spawn(["bun", `${import.meta.dir}/service-process.ts`], {
    env: { ...process.env, DATABASE_URL: url, ...env },
    stdout: "ignore",
    stderr: "inherit",
  });
  cleanup.unshift(async () => {
    child.kill("SIGKILL");
    await child.exited;
  });
  return child;
}

test("1. a message is stored with its deliveries and its jobs, or not at all", async () => {
  const t = await setup({}, false);
  const { app } = await t.start("http://127.0.0.1:9/hook");
  await t.call("POST", `/api/applications/${app.id}/endpoints`, {
    url: "http://127.0.0.1:9/other",
  });

  // The last step of the transaction, enqueueing, is made to fail
  await t.sql.unsafe(`
    create function refuse() returns trigger language plpgsql as $$
      begin raise exception 'no jobs today'; end $$;
    create trigger refuse before insert on skip_locked.jobs
      for each row when (new.name = 'attempt') execute function refuse()`);
  const failed = await t.call("POST", `/api/applications/${app.id}/messages`, {
    type: "order.paid",
    data: 1,
  });
  expect(failed.status).toBe(500);
  expect(await count(t.sql, "messages")).toBe(0);
  expect(await count(t.sql, "deliveries")).toBe(0);

  await t.sql.unsafe(`drop trigger refuse on skip_locked.jobs`);
  const created = await t.call("POST", `/api/applications/${app.id}/messages`, {
    type: "order.paid",
    data: { orderId: 8841 },
  });
  expect(created.status).toBe(201);
  expect(created.json).toMatchObject({ type: "order.paid", deliveries: 2 });
  expect(created.json.id).toMatch(/^msg_[0-9a-f]{32}$/);
  expect(await count(t.sql, "messages")).toBe(1);
  expect(await count(t.sql, "deliveries")).toBe(2);
  expect(await count(t.sql, "skip_locked.jobs where name = 'attempt'")).toBe(2);

  // The body is built once, in the form of Standard Webhooks
  const { json } = await t.call("GET", `/api/messages/${created.json.id}`);
  expect(JSON.parse(json.body)).toEqual({
    type: "order.paid",
    timestamp: created.json.createdAt,
    data: { orderId: 8841 },
  });
  expect(json.body).not.toContain(" ");
});

test("a message goes to the endpoints that are enabled and want its type", async () => {
  const t = await setup();
  const all = receiver();
  const paid = receiver();
  const refunds = receiver();
  const off = receiver();
  const { app } = await t.start(all.url);
  const endpoints = `/api/applications/${app.id}/endpoints`;
  await t.call("POST", endpoints, {
    url: paid.url,
    types: ["order.paid", "x.y"],
  });
  await t.call("POST", endpoints, {
    url: refunds.url,
    types: ["order.refunded"],
  });
  const disabled = await t.call("POST", endpoints, { url: off.url });
  await t.call("PATCH", `/api/endpoints/${disabled.json.id}`, {
    disabled: true,
  });

  const message = await t.send(app);
  expect(message.deliveries).toBe(2);
  await until(
    "both deliveries",
    () => all.seen.length + paid.seen.length === 2,
  );
  await sleep(150);
  expect([all.seen.length, paid.seen.length]).toEqual([1, 1]);
  expect([refunds.seen.length, off.seen.length]).toEqual([0, 0]);
  expect(all.seen[0]!.id).toBe(message.id);
});

test("2. an idempotency key creates one message, however many requests carry it", async () => {
  const t = await setup();
  const hook = receiver();
  const { app } = await t.start(hook.url);
  const other = (await t.call("POST", "/api/applications", { name: "other" }))
    .json;

  const answers = await Promise.all(
    Array.from({ length: 30 }, (_, n) =>
      t.call(
        "POST",
        `/api/applications/${app.id}/messages`,
        { type: "order.paid", data: n },
        { authorization: `Bearer ${KEY}`, "idempotency-key": "order-8841" },
      ),
    ),
  );
  expect(answers.filter((answer) => answer.status === 201)).toHaveLength(1);
  expect(answers.filter((answer) => answer.status === 200)).toHaveLength(29);
  expect(new Set(answers.map((answer) => answer.json.id)).size).toBe(1);
  expect(await count(t.sql, "messages")).toBe(1);
  expect(await count(t.sql, "deliveries")).toBe(1);
  expect(answers.every((answer) => answer.json.deliveries === 1)).toBe(true);

  // The key belongs to the application, and a message without key is always new
  await t.send(other, 1, "order-8841");
  await t.send(app);
  await t.send(app);
  expect(await count(t.sql, "messages")).toBe(4);

  await until("the deliveries", () => hook.seen.length === 3);
  await sleep(150);
  expect(hook.seen).toHaveLength(3);
});

test("3 and 4. a delivery whose process is killed in the middle of a request still ends, and only a 2xx delivers it", async () => {
  const t = await setup({}, false);
  let held = true;
  const hook = receiver(() =>
    held ? new Promise<Response>(() => {}) : new Response("ok"),
  );
  const { app } = await t.start(hook.url);
  const message = await t.send(app);

  const first = spawnWorkers(t.url, { LEASE: "400" });
  await until("the request", () => hook.seen.length === 1, 10_000);
  first.kill("SIGKILL");
  await first.exited;
  // The request went out and nothing was recorded: the delivery is not delivered
  expect(await t.delivery(message)).toMatchObject({
    state: "pending",
    attempts: 0,
    log: [],
  });

  held = false;
  spawnWorkers(t.url, { LEASE: "400" });
  const delivery = await t.ended(message, undefined, 15_000);
  expect(delivery).toMatchObject({ state: "delivered", attempts: 1 });
  expect(delivery.log).toMatchObject([{ number: 1, status: 200 }]);
  // The receiver got the message twice, and can tell by its id
  expect(hook.seen.map((seen) => seen.id)).toEqual([message.id, message.id]);
});

test("3. a delivery whose wake-up call was lost goes on with its schedule", async () => {
  const t = await setup({}, false);
  const hook = receiver();
  const { app } = await t.start(hook.url);
  const message = await t.send(app);
  // What the queue leaves when a job's workers died five times
  await t.sql`
    update skip_locked.jobs set state = 'failed', attempts = max_attempts, finished_at = now()
    where name = 'attempt'`;

  const worker = t.service.work({ pollInterval: 50, onError: () => {} });
  cleanup.unshift(() => worker.stop({ timeout: 0 }));
  const delivery = await t.ended(message, undefined, 10_000);
  expect(delivery.state).toBe("delivered");
  expect(delivery.log).toMatchObject([
    { number: 1, status: null, error: "worker lost" },
    { number: 2, status: 200 },
  ]);
  expect(await count(t.sql, "skip_locked.jobs where state = 'failed'")).toBe(0);
});

test("4. only a 2xx delivers, and a redirect is not followed", async () => {
  const t = await setup({ schedule: [] });
  const elsewhere = receiver();
  // Answers with the status that the path names
  const hook = receiver((seen) => {
    const status = Number(seen.path.split("/").pop());
    return new Response(null, {
      status,
      headers: status === 302 ? { location: elsewhere.url } : {},
    });
  });
  const app = (await t.call("POST", "/api/applications", { name: "acme" }))
    .json;
  const statuses = [200, 201, 204, 302, 400, 404, 500];
  const endpoints: { id: string }[] = [];
  for (const status of statuses) {
    const created = await t.call(
      "POST",
      `/api/applications/${app.id}/endpoints`,
      { url: `${hook.url}/${status}` },
    );
    endpoints.push(created.json);
  }

  const message = await t.send(app);
  for (const [index, status] of statuses.entries()) {
    const delivery = await t.ended(message, endpoints[index]);
    expect([status, delivery.state]).toEqual([
      status,
      status < 300 ? "delivered" : "failed",
    ]);
    expect(delivery.log).toMatchObject([{ number: 1, status }]);
  }
  expect(hook.seen).toHaveLength(statuses.length);
  expect(elsewhere.seen).toHaveLength(0);
});

test("a wake-up call that comes twice moves its delivery once", async () => {
  const t = await setup({ schedule: [100, 100] }, false);
  const hook = receiver(async () => {
    // The first two requests are the same attempt, made at the same time
    if (hook.seen.length <= 2) {
      await until("both requests", () => hook.seen.length >= 2);
      return failing();
    }
    await sleep(200);
    return new Response("ok");
  });
  const { app } = await t.start(hook.url);
  const message = await t.send(app);
  await t.sql`
    insert into skip_locked.jobs (name, payload, max_attempts)
    select name, payload, max_attempts from skip_locked.jobs where name = 'attempt'`;

  const worker = t.service.work({ pollInterval: 50, onError: () => {} });
  cleanup.unshift(() => worker.stop({ timeout: 0 }));
  expect(await t.ended(message)).toMatchObject({
    state: "delivered",
    attempts: 2,
  });
  await sleep(400);
  // Two rows for the attempt that was made twice, and one retry, not two
  expect((await t.delivery(message)).log).toMatchObject([
    { number: 1, status: 500 },
    { number: 1, status: 500 },
    { number: 2, status: 200 },
  ]);
  expect(hook.seen).toHaveLength(3);
});

test("a wake-up call that comes late finds nothing to do", async () => {
  const t = await setup({ schedule: [400, 400] });
  const answers = [500, 500];
  const hook = receiver(
    () => new Response(null, { status: answers.shift() ?? 200 }),
  );
  const { app, endpoint } = await t.start(hook.url);
  const message = await t.send(app);
  await until(
    "the first attempt",
    async () => (await t.delivery(message)).attempts === 1,
  );
  // Attempt 2 is made now, by hand. The call for it that the schedule left comes later
  const resent = await t.call("POST", `/api/messages/${message.id}/resend`, {
    endpointId: endpoint.id,
  });
  expect(resent.status).toBe(202);

  expect(await t.ended(message)).toMatchObject({
    state: "delivered",
    attempts: 3,
  });
  await sleep(500);
  expect((await t.delivery(message)).log).toMatchObject([
    { number: 1, manual: false, status: 500 },
    { number: 2, manual: true, status: 500 },
    { number: 3, manual: false, status: 200 },
  ]);
  expect(hook.seen).toHaveLength(3);
});

test("5 and 6. every request of a message has its id and a signature of its endpoint", async () => {
  const t = await setup();
  let failures = 2;
  const flaky = receiver(() =>
    failures-- > 0 ? failing() : new Response("ok"),
  );
  const steady = receiver();
  const { app, endpoint } = await t.start(flaky.url);
  const second = (
    await t.call("POST", `/api/applications/${app.id}/endpoints`, {
      url: steady.url,
    })
  ).json;
  expect(endpoint.secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
  expect(endpoint.secret).not.toBe(second.secret);

  const message = await t.send(app, { orderId: 8841 });
  await t.ended(message, endpoint);
  await t.ended(message, second);
  expect(flaky.seen).toHaveLength(3);
  expect(steady.seen).toHaveLength(1);

  const { json } = await t.call("GET", `/api/messages/${message.id}`);
  for (const [seen, secret] of [
    ...flaky.seen.map((each) => [each, endpoint.secret] as const),
    [steady.seen[0]!, second.secret] as const,
  ]) {
    expect(seen.id).toBe(message.id);
    expect(seen.body).toBe(json.body);
    new Webhook(secret).verify(seen.body, seen.headers); // the reference library
  }
  // One endpoint's secret does not verify another's requests
  expect(() =>
    new Webhook(second.secret).verify(
      flaky.seen[0]!.body,
      flaky.seen[0]!.headers,
    ),
  ).toThrow();
  // The secret is shown once
  const shown = await t.call("GET", `/api/endpoints/${endpoint.id}`);
  expect(JSON.stringify(shown.json)).not.toContain("whsec_");
  const listed = await t.call("GET", `/api/applications/${app.id}/endpoints`);
  expect(JSON.stringify(listed.json)).not.toContain("whsec_");
});

test("6. after a rotation requests carry both signatures for 24 hours, then only the new one", async () => {
  const t = await setup();
  const hook = receiver();
  const { app, endpoint } = await t.start(hook.url);
  const rotated = await t.call("POST", `/api/endpoints/${endpoint.id}/rotate`);
  expect(rotated.status).toBe(200);
  expect(rotated.json.secret).toMatch(/^whsec_/);
  expect(rotated.json.secret).not.toBe(endpoint.secret);

  await t.ended(await t.send(app));
  const during = hook.seen[0]!;
  expect(during.headers["webhook-signature"]!.split(" ")).toHaveLength(2);
  new Webhook(rotated.json.secret).verify(during.body, during.headers);
  new Webhook(endpoint.secret).verify(during.body, during.headers);

  await t.sql`update endpoints set previous_secret_until = now() - interval '1 second'`;
  await t.ended(await t.send(app));
  const after = hook.seen[1]!;
  expect(after.headers["webhook-signature"]!.split(" ")).toHaveLength(1);
  new Webhook(rotated.json.secret).verify(after.body, after.headers);
  expect(() =>
    new Webhook(endpoint.secret).verify(after.body, after.headers),
  ).toThrow();
});

test("7. retries wait what the schedule says, and then the delivery fails", async () => {
  const t = await setup({ schedule: [300, 600] });
  const hook = receiver(failing);
  const { app } = await t.start(hook.url);
  const message = await t.send(app);
  const delivery = await t.ended(message, undefined, 8000);

  expect(delivery).toMatchObject({ state: "failed", attempts: 3 });
  expect(hook.seen).toHaveLength(3);
  const [first, second, third] = hook.seen.map((seen) => seen.at);
  expect(second! - first!).toBeWithin(295, 300 * 1.1 + 400);
  expect(third! - second!).toBeWithin(595, 600 * 1.1 + 400);
  await sleep(300);
  expect(hook.seen).toHaveLength(3);
});

test("7. an endpoint that says retry-after is not asked again before that", async () => {
  const t = await setup({ schedule: [50, 50] });
  let answers = 0;
  const hook = receiver(() =>
    answers++ === 0
      ? new Response("busy", { status: 503, headers: { "retry-after": "1" } })
      : new Response("ok"),
  );
  const { app } = await t.start(hook.url);
  const delivery = await t.ended(await t.send(app), undefined, 8000);
  expect(delivery.state).toBe("delivered");
  expect(hook.seen[1]!.at - hook.seen[0]!.at).toBeWithin(995, 1800);

  // Asked to wait a week, it waits a day
  const patient = receiver(
    () =>
      new Response(null, { status: 429, headers: { "retry-after": "604800" } }),
  );
  const { app: other } = await t.start(patient.url);
  const message = await t.send(other);
  await until(
    "the first attempt",
    async () => (await t.delivery(message)).attempts === 1,
  );
  const next = Date.parse((await t.delivery(message)).nextAttemptAt!);
  expect(next - Date.now()).toBeWithin(86_400_000 - 5000, 86_400_000 + 1000);
});

test("8. an endpoint that answers 410 is disabled at once", async () => {
  const t = await setup({ schedule: [60_000] });
  const answers = [500, 410];
  const hook = receiver(
    () => new Response(null, { status: answers.shift() ?? 200 }),
  );
  const { app, endpoint } = await t.start(hook.url);
  // The first message fails once and waits a minute for its retry
  const waiting = await t.send(app);
  await until(
    "the first attempt",
    async () => (await t.delivery(waiting)).attempts === 1,
  );
  const gone = await t.send(app);

  expect(await t.ended(gone)).toMatchObject({ state: "failed", attempts: 1 });
  const { json } = await t.call("GET", `/api/endpoints/${endpoint.id}`);
  expect(json.disabledAt).not.toBeNull();
  expect(json.disabledReason).toBe("it answered 410 Gone");
  // What it had pending ends without a request, and new messages do not go to it
  expect(await t.delivery(waiting)).toMatchObject({
    state: "failed",
    attempts: 1,
  });
  expect((await t.send(app)).deliveries).toBe(0);
  await sleep(200);
  expect(hook.seen).toHaveLength(2);

  // Enabled again by hand, it receives
  const enabled = await t.call("PATCH", `/api/endpoints/${endpoint.id}`, {
    disabled: false,
  });
  expect(enabled.json).toMatchObject({
    disabledAt: null,
    disabledReason: null,
  });
  expect((await t.ended(await t.send(app))).state).toBe("delivered");
});

test("8. an endpoint that fails for a whole schedule without one success is disabled", async () => {
  const t = await setup({ schedule: [150, 150] });
  // This endpoint fails one message for its whole schedule, and accepts another meanwhile
  let doomed = "";
  const mixed = receiver((seen) =>
    seen.id === doomed ? failing() : new Response("ok"),
  );
  const { app, endpoint } = await t.start(mixed.url);
  const bad = await t.send(app, "bad");
  doomed = bad.id;
  await sleep(100);
  const good = await t.send(app, "good");
  expect((await t.ended(good)).state).toBe("delivered");
  expect(await t.ended(bad)).toMatchObject({ state: "failed", attempts: 3 });
  expect(
    (await t.call("GET", `/api/endpoints/${endpoint.id}`)).json.disabledAt,
  ).toBeNull();

  // This one never succeeds
  const dead = receiver(failing);
  const { app: other, endpoint: lost } = await t.start(dead.url);
  expect(await t.ended(await t.send(other))).toMatchObject({
    state: "failed",
    attempts: 3,
  });
  const { json } = await t.call("GET", `/api/endpoints/${lost.id}`);
  expect(json.disabledAt).not.toBeNull();
  expect(json.disabledReason).toMatch(/whole schedule/);
  expect(dead.seen).toHaveLength(3);
});

test("9. an endpoint cannot name a private address, and a name that resolves to one gets nothing", async () => {
  const hook = receiver();
  const t = await setup({
    allowInsecure: false,
    resolve: async () => [{ address: "127.0.0.1", family: 4 }],
  });
  const app = (await t.call("POST", "/api/applications", { name: "acme" }))
    .json;
  const endpoints = `/api/applications/${app.id}/endpoints`;
  for (const url of [
    hook.url,
    "https://127.0.0.1/hook",
    "https://[::1]/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://user:secret@example.com/hook",
    "ftp://example.com/hook",
    "nonsense",
  ]) {
    const refused = await t.call("POST", endpoints, { url });
    expect([url, refused.status, refused.json.error.code]).toEqual([
      url,
      400,
      "invalid",
    ]);
  }

  const created = await t.call("POST", endpoints, {
    url: `https://internal.test:${hook.port}/hook`,
  });
  expect(created.status).toBe(201);
  // Changing the URL goes through the same check
  const moved = await t.call("PATCH", `/api/endpoints/${created.json.id}`, {
    url: "https://10.0.0.8/hook",
  });
  expect(moved.status).toBe(400);

  const message = await t.send(app);
  await until(
    "the first attempt",
    async () => (await t.delivery(message)).attempts === 1,
  );
  expect((await t.delivery(message)).log).toMatchObject([
    { status: null, error: "address refused: 127.0.0.1" },
  ]);
  expect(hook.seen).toHaveLength(0);
});

test("10. the record has every attempt, and resending adds to it", async () => {
  const t = await setup({ schedule: [100, 60_000] });
  const answers = [500, 503];
  const hook = receiver(
    () => new Response("x".repeat(3000), { status: answers.shift() ?? 200 }),
  );
  const { app, endpoint } = await t.start(hook.url);
  const message = await t.send(app);

  // Two failures, and the third attempt is a minute away
  await until(
    "two attempts",
    async () => (await t.delivery(message)).attempts === 2,
  );
  const waiting = await t.delivery(message);
  expect(waiting.state).toBe("pending");
  expect(Date.parse(waiting.nextAttemptAt!) - Date.now()).toBeGreaterThan(
    50_000,
  );

  // Resending a pending delivery makes its next attempt now
  const resend = () =>
    t.call("POST", `/api/messages/${message.id}/resend`, {
      endpointId: endpoint.id,
    });
  expect((await resend()).status).toBe(202);
  const delivered = await t.ended(message);
  expect(delivered).toMatchObject({ state: "delivered", attempts: 3 });

  // Resending a finished one starts its schedule over
  answers.push(500);
  expect((await resend()).status).toBe(202);
  await until(
    "the new round",
    async () => (await t.delivery(message)).attempts === 5,
  );
  const again = await t.delivery(message);
  expect(again.state).toBe("delivered");
  expect(again.log).toMatchObject([
    { number: 1, manual: false, status: 500, error: null },
    { number: 2, manual: false, status: 503 },
    { number: 3, manual: true, status: 200 },
    { number: 4, manual: true, status: 500 },
    { number: 5, manual: false, status: 200 },
  ]);
  // What the record says is what the receiver saw
  expect(hook.seen).toHaveLength(5);
  for (const entry of again.log) {
    expect(entry.response).toBe("x".repeat(1024));
    expect(entry.durationMs).toBeWithin(0, 1000);
  }

  expect(
    (
      await t.call("POST", `/api/messages/${message.id}/resend`, {
        endpointId: "ep_none",
      })
    ).status,
  ).toBe(404);
  await t.call("PATCH", `/api/endpoints/${endpoint.id}`, { disabled: true });
  expect((await resend()).status).toBe(409);
});

test("an endpoint that does not answer in time is a failed attempt", async () => {
  const t = await setup({ schedule: [], timeout: 200 });
  const hook = receiver(() => new Promise<Response>(() => {}));
  const { app } = await t.start(hook.url);
  const delivery = await t.ended(await t.send(app));
  expect(delivery.state).toBe("failed");
  expect(delivery.log).toMatchObject([{ status: null, error: "timeout" }]);
  expect(delivery.log[0]!.durationMs).toBeWithin(190, 900);
});

test("11. no route answers without the key", async () => {
  const t = await setup({}, false);
  const { app, endpoint } = await t.start("http://127.0.0.1:9/hook");
  const message = await t.send(app);
  const routes: [string, string][] = [
    ["POST", "/api/applications"],
    ["GET", "/api/applications"],
    ["GET", `/api/applications/${app.id}`],
    ["DELETE", `/api/applications/${app.id}`],
    ["POST", `/api/applications/${app.id}/endpoints`],
    ["GET", `/api/applications/${app.id}/endpoints`],
    ["GET", `/api/endpoints/${endpoint.id}`],
    ["PATCH", `/api/endpoints/${endpoint.id}`],
    ["DELETE", `/api/endpoints/${endpoint.id}`],
    ["POST", `/api/endpoints/${endpoint.id}/rotate`],
    ["GET", `/api/endpoints/${endpoint.id}/deliveries`],
    ["POST", `/api/applications/${app.id}/messages`],
    ["GET", `/api/applications/${app.id}/messages`],
    ["GET", `/api/messages/${message.id}`],
    ["POST", `/api/messages/${message.id}/resend`],
    ["GET", "/api/stats"],
    ["GET", "/api/nothing"],
  ];
  for (const headers of [
    {},
    { authorization: "Bearer wrong" },
    { authorization: "Bearer" },
    { authorization: `Bearer ${KEY.slice(0, 20)}` },
    { authorization: `Bearer ${KEY}x` },
    { authorization: `Basic ${KEY}` },
    { authorization: KEY },
  ] as Record<string, string>[]) {
    for (const [method, path] of routes) {
      const answer = await t.call(
        method,
        path,
        method === "GET" ? undefined : {},
        headers,
      );
      expect([method, path, answer.status]).toEqual([method, path, 401]);
      expect(answer.json.error.code).toBe("unauthorized");
    }
  }
  // Nothing was touched
  expect(await count(t.sql, "applications")).toBe(1);
  expect(await count(t.sql, "endpoints")).toBe(1);
  expect((await t.call("GET", "/health", undefined, {})).status).toBe(200);
});

test("the API says what is wrong with a request", async () => {
  const t = await setup({}, false);
  const { app, endpoint } = await t.start("http://127.0.0.1:9/hook");
  const messages = `/api/applications/${app.id}/messages`;
  const bad: [string, string, unknown, number][] = [
    ["POST", "/api/applications", {}, 400],
    ["POST", "/api/applications", { name: "" }, 400],
    ["POST", messages, { data: 1 }, 400],
    ["POST", messages, { type: "order paid", data: 1 }, 400],
    ["POST", messages, { type: "order..paid", data: 1 }, 400],
    ["POST", messages, { type: "order.paid" }, 400],
    ["POST", messages, { type: "order.paid", data: "x".repeat(300_000) }, 413],
    [
      "POST",
      `/api/applications/${app.id}/endpoints`,
      { url: "http://127.0.0.1:9/", types: [] },
      400,
    ],
    [
      "POST",
      `/api/applications/${app.id}/endpoints`,
      { url: "http://127.0.0.1:9/", types: ["a b"] },
      400,
    ],
    ["PATCH", `/api/endpoints/${endpoint.id}`, { disabled: "yes" }, 400],
    [
      "GET",
      `/api/endpoints/${endpoint.id}/deliveries?state=lost`,
      undefined,
      400,
    ],
    [
      "POST",
      "/api/applications/app_none/messages",
      { type: "a.b", data: 1 },
      404,
    ],
    [
      "POST",
      "/api/applications/app_none/endpoints",
      { url: "http://127.0.0.1:9/" },
      404,
    ],
    ["GET", "/api/applications/app_none", undefined, 404],
    ["GET", "/api/endpoints/ep_none", undefined, 404],
    ["GET", "/api/messages/msg_none", undefined, 404],
    ["DELETE", "/api/endpoints/ep_none", undefined, 404],
    ["PUT", "/api/applications", {}, 404],
  ];
  for (const [method, path, body, status] of bad) {
    const answer = await t.call(method, path, body);
    expect([method, path, answer.status]).toEqual([method, path, status]);
    expect(answer.json.error.message).toBeString();
  }
  const text = await t.call("POST", messages, undefined);
  expect(text.status).toBe(400);
  expect(await count(t.sql, "messages")).toBe(0);
  // null is a value like any other
  expect(
    (await t.call("POST", messages, { type: "order.paid", data: null })).status,
  ).toBe(201);
});

test("lists come newest first and in pages, and deleting takes everything along", async () => {
  const t = await setup();
  const hook = receiver((seen) =>
    seen.body.includes('"data":2') ? failing() : new Response("ok"),
  );
  const { app, endpoint } = await t.start(hook.url, {
    types: ["order.paid"],
    description: "Billing",
  });
  const sent = [];
  for (const n of [1, 2, 3]) sent.push(await t.send(app, n));
  for (const message of sent) await t.ended(message, undefined, 8000);

  const messages = `/api/applications/${app.id}/messages`;
  const first = await t.call("GET", `${messages}?limit=2`);
  expect(first.json.map((message: any) => message.id)).toEqual([
    sent[2]!.id,
    sent[1]!.id,
  ]);
  expect(first.json[1]).toMatchObject({
    type: "order.paid",
    deliveries: 1,
    pending: 0,
    failed: 1,
  });
  const rest = await t.call("GET", `${messages}?limit=2&before=${sent[1]!.id}`);
  expect(rest.json.map((message: any) => message.id)).toEqual([sent[0]!.id]);

  const deliveries = `/api/endpoints/${endpoint.id}/deliveries`;
  expect((await t.call("GET", deliveries)).json).toHaveLength(3);
  const failed = await t.call("GET", `${deliveries}?state=failed`);
  expect(failed.json).toMatchObject([
    { messageId: sent[1]!.id, state: "failed", attempts: 4 },
  ]);

  expect((await t.call("GET", "/api/stats")).json).toEqual({
    pending: 0,
    delivered: 2,
    failed: 1,
    waiting: null,
  });
  expect(
    (await t.call("GET", `/api/endpoints/${endpoint.id}`)).json,
  ).toMatchObject({
    applicationId: app.id,
    url: hook.url,
    types: ["order.paid"],
    description: "Billing",
  });
  expect((await t.call("GET", "/api/applications")).json).toMatchObject([
    { id: app.id, name: "acme" },
  ]);

  expect((await t.call("DELETE", `/api/applications/${app.id}`)).status).toBe(
    204,
  );
  for (const table of [
    "applications",
    "endpoints",
    "messages",
    "deliveries",
    "attempts",
  ]) {
    expect([table, await count(t.sql, table)]).toEqual([table, 0]);
  }
});

test("finished messages are deleted when their time is up, and pending ones are kept", async () => {
  const t = await setup({ schedule: [60_000], retentionDays: 1 });
  const hook = receiver((seen) =>
    seen.body.includes('"data":"stuck"') ? failing() : new Response("ok"),
  );
  const { app } = await t.start(hook.url);
  const old = await t.send(app, "old");
  const recent = await t.send(app, "recent");
  const stuck = await t.send(app, "stuck");
  await t.ended(old);
  await t.ended(recent);
  await until(
    "the attempt",
    async () => (await t.delivery(stuck)).attempts === 1,
  );
  await t.sql`update messages set created_at = now() - interval '2 days' where id in (${old.id}, ${stuck.id})`;

  // The daily job, asked for now
  await t.sql`insert into skip_locked.jobs (name, payload, max_attempts) values ('purge', 'null', 1)`;
  await until("the purge", async () => (await count(t.sql, "messages")) === 2);
  const left = await t.sql`select id from messages order by id`;
  expect(left.map((row: any) => row.id)).toEqual([recent.id, stuck.id]);
  expect(await count(t.sql, "attempts")).toBe(2);
});

test("migrate() can run from many instances at once, and again later", async () => {
  const t = await setup({}, false);
  await Promise.all(
    Array.from({ length: 5 }, () => {
      const sql = new SQL(t.url, { max: 2 });
      cleanup.unshift(() => sql.close());
      return createService({ sql }).migrate();
    }),
  );
  await t.service.migrate();
  const versions = await t.sql`select version from migrations order by version`;
  expect(versions.map((row: any) => row.version)).toEqual([1]);
});
