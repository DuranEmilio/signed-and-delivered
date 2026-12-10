// One request at a time, with no database: what is signed, where it goes and what comes back.
import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Webhook } from "standardwebhooks";
import { isPublic } from "../src/addresses.ts";
import { refusal, send, sign } from "../src/send.ts";
import { closeReceivers, receiver } from "./helpers.ts";

afterAll(closeReceivers);

const secret = `whsec_${Buffer.from("signed-and-delivered-example-key").toString("base64")}`;
const local = { timeout: 2000, allowInsecure: true };
const message = (url: string, secrets = [secret]) => ({
  url,
  secrets,
  id: "msg_test",
  body: '{"type":"a.b","data":1}',
});
const loopback = async () => [{ address: "127.0.0.1", family: 4 }];

test("only public unicast addresses pass", () => {
  for (const address of [
    "8.8.8.8",
    "1.1.1.1",
    "93.184.216.34",
    "172.15.255.255",
    "172.32.0.1",
    "2606:4700:4700::1111",
    "2a00:1450:4001:81b::200e",
  ]) {
    expect([address, isPublic(address)]).toEqual([address, true]);
  }
  for (const address of [
    "127.0.0.1",
    "127.255.255.254",
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.1",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:8.8.8.8",
    "64:ff9b::7f00:1",
    "2001::1",
    "2001:db8::1",
    "2002:7f00:1::",
    "3fff::1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "fe80::1%lo0",
    "ff02::1",
    "localhost",
    "0x7f.1",
    "",
  ]) {
    expect([address, isPublic(address)]).toEqual([address, false]);
  }
});

test("an endpoint URL is https, has no credentials and names no private address", () => {
  expect(refusal("https://example.com/hooks?a=1", false)).toBeUndefined();
  expect(refusal("https://8.8.8.8/hooks", false)).toBeUndefined();
  expect(refusal("not a url", false)).toBe("is not a URL");
  expect(refusal("http://example.com/", false)).toBe("must be https");
  expect(refusal("ftp://example.com/", true)).toBe("must be https");
  expect(refusal("https://user:pass@example.com/", false)).toMatch(/user/);
  // Every way of writing an address is read the way the request would read it
  for (const host of [
    "127.0.0.1",
    "2130706433",
    "0x7f.1",
    "127.1",
    "[::1]",
    "[::ffff:127.0.0.1]",
    "169.254.169.254",
    "10.0.0.8",
  ]) {
    expect([host, refusal(`https://${host}/x`, false)]).toEqual([
      host,
      "names an address that is not public",
    ]);
  }
  expect(refusal("http://127.0.0.1:8080/x", true)).toBeUndefined();
});

test("a request carries a signature that the reference library accepts", async () => {
  // The worked example of SPEC.md, section 6
  const body =
    '{"type":"order.paid","timestamp":"2026-12-09T18:04:11.120Z","data":{"orderId":8841,"total":"129.00"}}';
  const id = "msg_01a25bfa29f075c692c720d720a0e4b1";
  const expected = "v1,tKWccU/hbGfgf0AUCuE2zXHuDYW4JkFEhbc7inGb/2k=";
  expect(sign(secret, id, 1796839451, body)).toBe(expected);
  expect(new Webhook(secret).sign(id, new Date(1796839451_000), body)).toBe(
    expected,
  );

  const { seen, url } = receiver();
  const before = Math.floor(Date.now() / 1000);
  const outcome = await send(message(url), local);
  expect(outcome).toMatchObject({ status: 200, error: null, response: "ok" });
  const [request] = seen;
  expect(request!.body).toBe('{"type":"a.b","data":1}');
  expect(request!.headers).toMatchObject({
    "content-type": "application/json",
    "user-agent": "signed-and-delivered/0.1",
    "webhook-id": "msg_test",
  });
  expect(Number(request!.headers["webhook-timestamp"])).toBeWithin(
    before,
    before + 3,
  );
  new Webhook(secret).verify(request!.body, request!.headers); // throws when it does not hold
  expect(() =>
    new Webhook(secret).verify(`${request!.body} `, request!.headers),
  ).toThrow();
});

test("with two secrets a request verifies with either", async () => {
  const older = `whsec_${Buffer.from("x".repeat(32)).toString("base64")}`;
  const { seen, url } = receiver();
  await send(message(url, [secret, older]), local);
  const { body, headers } = seen[0]!;
  expect(headers["webhook-signature"]!.split(" ")).toHaveLength(2);
  expect(headers["webhook-signature"]).toStartWith(
    sign(secret, "msg_test", Number(headers["webhook-timestamp"]), body),
  );
  new Webhook(secret).verify(body, headers);
  new Webhook(older).verify(body, headers);
  const stranger = `whsec_${Buffer.from("y".repeat(32)).toString("base64")}`;
  expect(() => new Webhook(stranger).verify(body, headers)).toThrow();
});

test("the outcome says what the endpoint answered", async () => {
  const busy = receiver(
    () =>
      new Response("later", { status: 503, headers: { "retry-after": "120" } }),
  );
  expect(await send(message(busy.url), local)).toMatchObject({
    status: 503,
    response: "later",
    retryAfter: 120_000,
  });

  const dated = receiver(
    () =>
      new Response(null, {
        status: 429,
        headers: {
          "retry-after": new Date(Date.now() + 60_000).toUTCString(),
        },
      }),
  );
  const { retryAfter } = await send(message(dated.url), local);
  expect(retryAfter).toBeWithin(55_000, 61_000);

  const long = receiver(() => new Response("é".repeat(5000)));
  const { response } = await send(message(long.url), local);
  expect(Buffer.byteLength(response!)).toBeWithin(1020, 1030); // 1 KiB, give or take a cut character
});

test("a redirect is an answer, and nobody follows it", async () => {
  const inside = receiver();
  const outside = receiver(() => Response.redirect(inside.url, 302));
  expect(await send(message(outside.url), local)).toMatchObject({
    status: 302,
    error: null,
  });
  expect(outside.seen).toHaveLength(1);
  expect(inside.seen).toHaveLength(0);
});

test("no answer in time, a closed port and an unknown name are outcomes too", async () => {
  const slow = receiver(() => new Promise(() => {}));
  const late = await send(message(slow.url), { ...local, timeout: 200 });
  expect(late).toMatchObject({ status: null, error: "timeout" });
  expect(late.duration).toBeWithin(190, 800);

  const closed = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const { port } = closed;
  closed.stop(true);
  const refused = await send(message(`http://127.0.0.1:${port}/`), local);
  expect(refused.status).toBeNull();
  expect(refused.error).toBeTruthy();

  const unknown = await send(message("http://nowhere.test/"), {
    ...local,
    resolve: () =>
      Promise.reject(Object.assign(new Error("x"), { code: "ENOTFOUND" })),
  });
  expect(unknown.error).toBe("name not resolved: ENOTFOUND");

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  const stopped = await send(
    { ...message(slow.url), signal: controller.signal },
    local,
  );
  expect(stopped.error).toBe("aborted");
});

test("nothing is sent to a name that resolves to a private address", async () => {
  // A plain TCP server: it counts connections, so not even a handshake gets through
  let connections = 0;
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open() {
        connections++;
      },
      data() {},
    },
  });
  const url = `https://internal.test:${listener.port}/hook`;
  const strict = { timeout: 2000, allowInsecure: false };

  for (const addresses of [
    [{ address: "127.0.0.1", family: 4 }],
    [{ address: "::ffff:127.0.0.1", family: 6 }],
    [{ address: "::1", family: 6 }],
    // One private address among public ones is enough
    [
      { address: "93.184.216.34", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ],
  ]) {
    const outcome = await send(message(url), {
      ...strict,
      resolve: async () => addresses,
    });
    expect(outcome.status).toBeNull();
    expect(outcome.error).toStartWith("address refused: ");
  }
  expect(connections).toBe(0);

  // The same name is reached when the check is off, so the test above could have failed
  const open = await send(message(url.replace("https", "http")), {
    ...local,
    resolve: loopback,
  });
  expect(open.error).not.toStartWith("address refused");
  expect(connections).toBe(1);
  listener.stop(true);
});

test("the request goes to the address that was checked, and the name is not resolved again", async () => {
  const calls: { url: string; init: any }[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: unknown,
    init: unknown,
  ) => {
    calls.push({ url: String(input), init });
    return new Response("ok");
  }) as unknown as typeof fetch);
  try {
    // A name that answers a public address to the check and a private one afterwards
    let answers = 0;
    const rebinding = async () =>
      answers++ === 0
        ? [{ address: "93.184.216.34", family: 4 }]
        : [{ address: "127.0.0.1", family: 4 }];
    const strict = { timeout: 2000, allowInsecure: false };
    const outcome = await send(message("https://rebind.test:8443/hook?a=1"), {
      ...strict,
      resolve: rebinding,
    });
    expect(outcome.status).toBe(200);
    expect(answers).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://93.184.216.34:8443/hook?a=1");
    expect(calls[0]!.init).toMatchObject({
      method: "POST",
      redirect: "manual",
      proxy: false,
      tls: { serverName: "rebind.test" },
    });
    expect(calls[0]!.init.headers.host).toBe("rebind.test:8443");

    await send(message("https://six.test/hook"), {
      ...strict,
      resolve: async () => [{ address: "2606:4700:4700::1111", family: 6 }],
    });
    expect(calls[1]!.url).toBe("https://[2606:4700:4700::1111]/hook");
  } finally {
    spy.mockRestore();
  }
});

test("a certificate is checked against the name, although the request goes to an address", async () => {
  // A certificate authority of our own, and a certificate for good.test signed by it
  const dir = mkdtempSync(join(tmpdir(), "signed-and-delivered-"));
  const openssl = (...args: string[]) => {
    const { exitCode, stderr } = Bun.spawnSync(["openssl", ...args], {
      cwd: dir,
    });
    if (exitCode !== 0) throw new Error(stderr.toString());
  };
  const key = ["-newkey", "rsa:2048", "-nodes"];
  openssl(
    "req",
    "-x509",
    ...key,
    "-keyout",
    "ca.key",
    "-out",
    "ca.crt",
    "-subj",
    "/CN=test authority",
    "-days",
    "2",
  );
  openssl(
    "req",
    ...key,
    "-keyout",
    "leaf.key",
    "-out",
    "leaf.csr",
    "-subj",
    "/CN=good.test",
  );
  writeFileSync(join(dir, "ext.cnf"), "subjectAltName=DNS:good.test\n");
  openssl(
    "x509",
    "-req",
    "-in",
    "leaf.csr",
    "-CA",
    "ca.crt",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-out",
    "leaf.crt",
    "-days",
    "2",
    "-extfile",
    "ext.cnf",
  );
  const read = (name: string) => readFileSync(join(dir, name), "utf8");

  const { seen, port } = receiver(undefined, {
    cert: read("leaf.crt"),
    key: read("leaf.key"),
  });
  const trusting = { ...local, resolve: loopback, ca: read("ca.crt") };

  const good = await send(message(`https://good.test:${port}/hook`), trusting);
  expect(good).toMatchObject({ status: 200, error: null });
  expect(seen[0]!.headers.host).toBe(`good.test:${port}`);

  // The same server and the same address, under a name its certificate does not carry
  const other = await send(
    message(`https://other.test:${port}/hook`),
    trusting,
  );
  expect(other).toMatchObject({
    status: null,
    error: "ERR_TLS_CERT_ALTNAME_INVALID",
  });
  // And without our authority nobody vouches for the certificate
  const untrusted = await send(message(`https://good.test:${port}/hook`), {
    ...local,
    resolve: loopback,
  });
  expect(untrusted).toMatchObject({
    status: null,
    error: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  });
  expect(seen).toHaveLength(1);
});
