// The promises together, under the worst a deploy or an outage does: the processes of the
// service are killed with SIGKILL at random while messages are created and delivered to
// receivers that fail at random. Needs a real PostgreSQL: `bun run db`.
import { SQL, type Subprocess } from "bun";
import { expect, test } from "bun:test";
import { Webhook } from "standardwebhooks";
import { createService } from "../src/service.ts";
import { closeReceivers, receiver, sleep } from "./helpers.ts";

const base =
  process.env.DATABASE_URL ?? "postgres://postgres@127.0.0.1:54330/postgres";
const MESSAGES = 4000;
const ENDPOINTS = 3;
const WORKERS = 3;
const between = (min: number, max: number) => min + Math.random() * (max - min);

test("every message reaches every endpoint, and every delivery ends, while the service is killed", async () => {
  const admin = new SQL(base, { max: 1 });
  const name = `chaos_${process.pid}`;
  await admin.unsafe(`create database ${name}`);
  const url = new URL(base);
  url.pathname = `/${name}`;
  const sql = new SQL(url.href, { max: 10 });
  const service = createService({ sql, allowInsecure: true });
  await service.migrate();
  const app = await service.createApplication({ name: "chaos" });

  // What each receiver got of each message, and how many times it said yes
  const seen = new Map<string, { requests: number; accepted: number }>();
  const secrets: string[] = [];
  const endpoints: string[] = [];
  let unsigned = 0;
  for (let n = 0; n < ENDPOINTS; n++) {
    const hook = receiver(async (request) => {
      try {
        new Webhook(secrets[n]!).verify(request.body, request.headers);
      } catch {
        unsigned++;
      }
      const key = `${request.id} ${endpoints[n]}`;
      const entry = seen.get(key) ?? { requests: 0, accepted: 0 };
      seen.set(key, entry);
      entry.requests++;
      await sleep(between(2, 30));
      if (Math.random() < 0.3) return new Response("no", { status: 500 });
      entry.accepted++;
      return new Response("ok");
    });
    const endpoint = await service.createEndpoint(app.id, { url: hook.url });
    secrets.push(endpoint.secret);
    endpoints.push(endpoint.id);
  }

  // Retries come quickly and do not run out: what is tested is that none is lost
  const spawn = () =>
    Bun.spawn(["bun", `${import.meta.dir}/service-process.ts`], {
      env: {
        ...process.env,
        DATABASE_URL: url.href,
        SCHEDULE: JSON.stringify(Array(60).fill(100)),
        LEASE: "1000",
      },
      stdout: "ignore",
      stderr: "inherit",
    });
  const workers: Subprocess[] = Array.from({ length: WORKERS }, spawn);
  let kills = 0;
  let killing = true;
  const killer = (async () => {
    while (killing) {
      await sleep(between(150, 400));
      const victim = Math.floor(Math.random() * WORKERS);
      workers[victim]!.kill("SIGKILL");
      await workers[victim]!.exited;
      kills++;
      workers[victim] = spawn();
    }
  })();

  try {
    for (let n = 0; n < MESSAGES; n += 20) {
      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          service.createMessage(app.id, { type: "chaos.test", data: n + i }),
        ),
      );
    }

    const started = Date.now();
    for (;;) {
      const [{ left }] =
        await sql`select count(*)::int as left from deliveries where state = 'pending'`;
      if (left === 0) break;
      if (Date.now() - started > 150_000)
        throw new Error(`${left} deliveries never ended`);
      await sleep(200);
    }
    killing = false;
    await killer;

    const deliveries = await sql`
      select d.message_id, d.endpoint_id, d.state,
        count(a.id) filter (where a.status is not null)::int as answered,
        count(a.id) filter (where a.status between 200 and 299)::int as accepted,
        count(a.id) filter (where a.error = 'worker lost')::int as lost
      from deliveries d
      left join attempts a on a.message_id = d.message_id and a.endpoint_id = d.endpoint_id
      group by d.message_id, d.endpoint_id`;
    let requests = 0;
    let lost = 0;
    const wrong: string[] = [];
    for (const row of deliveries) {
      const got = seen.get(`${row.message_id} ${row.endpoint_id}`);
      requests += got?.requests ?? 0;
      lost += row.lost;
      // Delivered, with one 2xx on record that the receiver did give, and no answer on
      // record that the receiver did not give
      const right =
        row.state === "delivered" &&
        row.accepted === 1 &&
        got !== undefined &&
        got.accepted >= 1 &&
        row.answered <= got.requests;
      if (!right) wrong.push(JSON.stringify({ ...row, got }));
    }
    console.log(
      `chaos: ${MESSAGES} messages to ${ENDPOINTS} endpoints in ${requests} requests, ` +
        `${kills} processes killed, ${lost} attempts lost with their workers: ` +
        `${wrong.length} deliveries wrong, ${unsigned} requests with a bad signature`,
    );
    expect(deliveries).toHaveLength(MESSAGES * ENDPOINTS);
    expect(wrong.slice(0, 5)).toEqual([]);
    expect(unsigned).toBe(0);
    expect(seen.size).toBe(MESSAGES * ENDPOINTS);
    expect(kills).toBeGreaterThan(10);
  } finally {
    killing = false;
    await killer.catch(() => {});
    for (const worker of workers) worker.kill("SIGKILL");
    await Promise.all(workers.map((worker) => worker.exited));
    closeReceivers();
    await sql.close();
    await admin.unsafe(`drop database ${name} with (force)`);
    await admin.close();
  }
}, 180_000);
