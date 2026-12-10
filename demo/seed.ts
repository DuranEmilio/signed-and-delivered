// Fills an empty service with what the recording shows: one application, three endpoints
// and a few messages from before. It takes about two minutes, and the messages to
// /fails-twice end five minutes later, with their third attempt.
//
//   API_KEY=… bun demo/seed.ts
const api = `${Bun.env.SERVICE ?? "http://localhost:3000"}/api`;
const receivers = Bun.env.RECEIVERS ?? "http://localhost:4010";
const key = Bun.env.API_KEY; // the one the service was started with
if (!key) throw new Error("API_KEY is not set");

async function call<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(api + path, {
    method,
    headers: { authorization: `Bearer ${key}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok)
    throw new Error(
      `${method} ${path}: ${response.status} ${await response.text()}`,
    );
  return response.json() as Promise<T>;
}

const { id: app } = await call<{ id: string }>("POST", "/applications", {
  name: "Acme Store",
});
for (const [path, description] of [
  ["always-ok", "Demo receiver: always answers 200"],
  ["fails-twice", "Demo receiver: fails twice per message, then answers 200"],
  ["gone", "Demo receiver: answers 410"],
])
  await call("POST", `/applications/${app}/endpoints`, {
    url: `${receivers}/${path}`,
    description,
  });

const history: [string, object][] = [
  ["customer.created", { customerId: 3107, email: "ada@example.com" }],
  ["order.paid", { orderId: 8838, total: "54.90" }],
  ["order.paid", { orderId: 8839, total: "212.00" }],
  ["order.refunded", { orderId: 8830, total: "19.99" }],
  ["customer.created", { customerId: 3108, email: "lin@example.com" }],
  ["order.paid", { orderId: 8840, total: "75.50" }],
];
for (const [type, data] of history) {
  await call("POST", `/applications/${app}/messages`, { type, data });
  await Bun.sleep(8000 + Math.random() * 22_000); // they did not all happen at once
}
console.log(app);
