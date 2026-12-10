// Checks the tests: breaks one promise at a time in a copy of the service and expects a
// test to fail. Needs the same PostgreSQL as the tests.
// `bun run mutate secret` runs only the mutations with "secret" in their name.
import { cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const project = join(import.meta.dir, "..");
const copy = mkdtempSync(join(tmpdir(), "signed-and-delivered-mutate-"));
for (const item of ["src", "test", "package.json", "tsconfig.json"]) {
  cpSync(join(project, item), join(copy, item), { recursive: true });
}
symlinkSync(join(project, "node_modules"), join(copy, "node_modules"));

type Mutation = [name: string, file: string, ...swaps: [string, string][]];
const service = "src/service.ts";
const send = "src/send.ts";
const http = "src/http.ts";
const addresses = "src/addresses.ts";
const key =
  'if (scheme !== "Bearer" || !timingSafeEqual(digest(given), expected)) {';

// ponytail: the mutations find their place by exact text, so a change in src/ can leave
// one without a target. It is reported and fails the run.
const mutations: Mutation[] = [
  // 1. All or nothing
  [
    "a message is created without a transaction",
    service,
    [
      "return sql.begin(async (tx) => {\n        // The lock keeps",
      "return (async (tx: SQL) => {\n        // The lock keeps",
    ],
    [
      "        };\n      });\n    },\n\n    async listMessages",
      "        };\n      })(sql);\n    },\n\n    async listMessages",
    ],
  ],
  [
    "types are ignored: every endpoint gets every message",
    service,
    ["and (types is null or ${type} = any(types))", ""],
  ],
  // 2. Once per idempotency key
  [
    "the idempotency key is ignored",
    service,
    ["${body}, ${key ?? null}, ${at})", "${body}, ${null}, ${at})"],
  ],
  // 3. Every delivery ends
  [
    "a failed attempt does not ask for the next one",
    service,
    ["await attempt.enqueue({ m, e, n: n + 1 }, { tx, runAt: next! });", ""],
  ],
  [
    "lost wake-up calls are not looked for",
    service,
    [
      "where name = 'attempt' and state = 'failed' order by id limit 100",
      "where false",
    ],
  ],
  [
    "the same attempt made twice moves the delivery twice",
    service,
    [
      "and state = 'pending' and attempts = ${n - 1}\n        returning endpoint_id",
      "and state = 'pending'\n        returning endpoint_id",
    ],
  ],
  [
    "a wake-up call that comes late makes its attempt anyway",
    service,
    [
      'if (!row || row.state !== "pending" || row.attempts !== n - 1) return;',
      'if (!row || row.state !== "pending") return;',
    ],
  ],
  // 4. Delivered means a 2xx
  [
    "a redirect counts as delivered",
    service,
    ["status >= 200 && status < 300", "status >= 200 && status < 400"],
  ],
  [
    "redirects are followed",
    send,
    [
      'redirect: "manual", // a redirect could point anywhere',
      'redirect: "follow",',
    ],
  ],
  // 5. One id per message
  [
    "every attempt has an id of its own",
    service,
    [
      "id: m,\n        body: row.body,",
      "id: `${m}.${n}`,\n        body: row.body,",
    ],
  ],
  // 6. Every request is signed
  [
    "the signature does not cover the body",
    send,
    ["update(`${id}.${timestamp}.${body}`)", "update(`${id}.${timestamp}.`)"],
  ],
  [
    "the signature does not cover the id",
    send,
    ["update(`${id}.${timestamp}.${body}`)", "update(`.${timestamp}.${body}`)"],
  ],
  [
    "the key is the text of the secret, not its bytes",
    send,
    [
      'Buffer.from(secret.slice("whsec_".length), "base64")',
      'Buffer.from(secret.slice("whsec_".length))',
    ],
  ],
  [
    "the timestamp is in milliseconds",
    send,
    ["Math.floor(Date.now() / 1000)", "Date.now()"],
  ],
  [
    "only the first secret signs",
    send,
    [
      "message.secrets\n      .map(",
      "message.secrets\n      .slice(0, 1)\n      .map(",
    ],
  ],
  [
    "after a rotation only the new secret is used",
    service,
    ["? [row.secret, row.previous_secret]", "? [row.secret]"],
  ],
  [
    "the old secret signs for ever",
    service,
    [
      "case when e.previous_secret_until > now() then e.previous_secret end as previous_secret",
      "e.previous_secret as previous_secret",
    ],
  ],
  [
    "an endpoint's secret is in every answer",
    service,
    [
      "createdAt: row.created_at as Date,\n});\n\nconst delivery",
      "createdAt: row.created_at as Date,\n  secret: row.secret,\n});\n\nconst delivery",
    ],
  ],
  // 7. Retries follow the schedule
  [
    "retries do not wait",
    service,
    [
      "const wait = schedule[round - 1]! * (1 + Math.random() / 10);",
      "const wait = 0;",
    ],
  ],
  [
    "a delivery fails one attempt early",
    service,
    [
      "const last = round > schedule.length;",
      "const last = round >= schedule.length;",
    ],
  ],
  [
    "retry-after is not read",
    send,
    ['retryAfter: retryAfter(response.headers.get("retry-after")),', ""],
  ],
  [
    "retry-after is ignored",
    service,
    [
      "const asked = Math.min(outcome.retryAfter ?? 0, DAY);",
      "const asked = 0;",
    ],
  ],
  [
    "retry-after has no limit",
    service,
    [
      "const asked = Math.min(outcome.retryAfter ?? 0, DAY);",
      "const asked = outcome.retryAfter ?? 0;",
    ],
  ],
  [
    "a request has no time limit",
    send,
    [
      "const signals = [AbortSignal.timeout(timeout)];",
      "const signals: AbortSignal[] = [];",
    ],
  ],
  // 8. A dead endpoint stops receiving
  [
    "410 does not disable the endpoint",
    service,
    ["const gone = status === 410;", "const gone = false;"],
  ],
  [
    "an endpoint that fails a whole schedule stays enabled",
    service,
    ["} else if (last) {", "} else if (false) {"],
  ],
  [
    "a success in between does not keep the endpoint enabled",
    service,
    [
      "and (${since ?? null}::timestamptz is null or last_success_at is null or last_success_at < ${since ?? null})",
      "",
    ],
  ],
  [
    "a disabled endpoint gets new messages",
    service,
    [
      "where application_id = ${applicationId} and disabled_at is null",
      "where application_id = ${applicationId}",
    ],
  ],
  [
    "disabling leaves the pending deliveries waiting",
    service,
    ["if (disabled) {\n      await tx", "if (false) {\n      await tx"],
  ],
  [
    "a message can be sent again to a disabled endpoint",
    service,
    [
      "if (row.disabled_at) {\n          throw",
      "if (false) {\n          throw",
    ],
  ],
  // 9. No request to a private address
  [
    "an endpoint URL is not checked when it is created",
    service,
    ["const reason = refusal(url, allowInsecure);", 'const reason = "";'],
  ],
  [
    "an endpoint URL is not checked when it changes",
    service,
    [
      "const reason = url && refusal(url, allowInsecure);",
      'const reason = "";',
    ],
  ],
  [
    "http is accepted",
    send,
    [
      'if (!secure && !(allowInsecure && parsed.protocol === "http:")) {',
      "if (false) {",
    ],
  ],
  [
    "a URL may carry a password",
    send,
    ["if (parsed.username || parsed.password) {", "if (false) {"],
  ],
  [
    "a URL may name a private address",
    send,
    ["if (!allowInsecure && isIP(host) && !isPublic(host)) {", "if (false) {"],
  ],
  [
    "addresses are not checked when sending",
    send,
    ["if (refused && !allowInsecure) {", "if (false) {"],
  ],
  [
    "only the first address of a name is checked",
    send,
    [
      "const refused = addresses.find(",
      "const refused = addresses.slice(0, 1).find(",
    ],
  ],
  [
    "the request goes to the name, which is resolved again",
    send,
    ["pinned.hostname = family === 6 ? `[${address}]` : address;", ""],
  ],
  [
    "certificates are not checked",
    send,
    [
      "tls: named ? { ca, serverName: host } : { ca },",
      "tls: { rejectUnauthorized: false },",
    ],
  ],
  ["loopback is public", addresses, ['  ["127.0.0.0", 8], // loopback\n', ""]],
  [
    "private networks are public",
    addresses,
    ['  ["10.0.0.0", 8], // private\n', ""],
  ],
  [
    "the address of cloud metadata is public",
    addresses,
    [
      '  ["169.254.0.0", 16], // link-local',
      '  ["169.254.0.0", 32], // link-local',
    ],
  ],
  [
    "every IPv6 address is public",
    addresses,
    [
      'return global6.check(address, "ipv6") && !special6.check(address, "ipv6");',
      "return true;",
    ],
  ],
  [
    "IPv6 addresses that carry an IPv4 one are public",
    addresses,
    ['  ["2002::", 16], // 6to4\n', ""],
  ],
  // 10. Every attempt on record
  [
    "responses are not stored",
    service,
    [
      "${outcome.duration}, ${outcome.response})",
      "${outcome.duration}, ${null})",
    ],
  ],
  [
    "the whole response is read and stored",
    send,
    ["const KEPT = 1024;", "const KEPT = 1024 * 1024;"],
  ],
  [
    "a delivery sent again does not start its schedule over",
    service,
    [
      "round_from = case when state = 'pending' then round_from else attempts end,",
      "",
    ],
  ],
  // 11. Nothing without the key
  ["the API answers without the key", http, [key, "if (false) {"]],
  [
    "the start of the key is enough",
    http,
    [key, 'if (scheme !== "Bearer" || !apiKey.startsWith(given)) {'],
  ],
  [
    "the key is accepted in any scheme",
    http,
    [key, "if (!timingSafeEqual(digest(given), expected)) {"],
  ],
  // Limits and retention
  [
    "a body has no size limit",
    http,
    ["const LIMIT = 256 * 1024;", "const LIMIT = Infinity;"],
  ],
  [
    "the purge takes messages with pending deliveries",
    service,
    [
      "d.message_id = m.id and d.state = 'pending'",
      "d.message_id = m.id and false",
    ],
  ],
  [
    "the purge takes recent messages",
    service,
    [
      "where m.created_at < now() - ${retentionDays} * interval '1 day'",
      "where true",
    ],
  ],
];

const only = process.argv[2] ?? "";
let caught = 0;
let expected = 0;
for (const [name, file, ...swaps] of mutations) {
  const original = await Bun.file(join(project, file)).text();
  let mutated = original;
  let found = true;
  for (const [find, to] of swaps) {
    found &&= mutated.includes(find);
    mutated = mutated.replace(find, () => to);
  }
  if (!found) {
    expected++; // reported whatever the filter says: it means this script is out of date
    console.log(`not found  ${name}: the text to replace is not in ${file}`);
    continue;
  }
  if (!name.includes(only)) continue;
  expected++;
  await Bun.write(join(copy, file), mutated);
  // What only sends is checked by the tests of sending, which need no database
  const tests =
    file === service || file === http
      ? ["test/service.test.ts"]
      : ["test/send.test.ts"];
  // The first test that fails is enough, and waiting for the others takes minutes
  const run = Bun.spawnSync(["bun", "test", "--bail", ...tests], {
    cwd: copy,
    stdout: "pipe",
    stderr: "pipe",
  });
  await Bun.write(join(copy, file), original);
  const output = run.stdout.toString() + run.stderr.toString();
  const failed = [...output.matchAll(/^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/gm)];
  if (failed.length > 0) caught++;
  console.log(`${failed.length > 0 ? "caught   " : "SURVIVED "}  ${name}`);
  for (const [, test] of failed) console.log(`             ↳ ${test}`);
  // No failed test and no passed one: the tests did not run at all
  if (failed.length === 0 && !/\d+ pass/.test(output))
    console.log(output.slice(-600));
}
rmSync(copy, { recursive: true, force: true });

console.log(`\n${caught} of ${expected} broken promises caught`);
if (caught < expected) process.exitCode = 1;
