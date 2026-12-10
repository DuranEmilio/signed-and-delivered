# signed-and-delivered

A service that delivers webhooks, for [Bun](https://bun.com) and PostgreSQL.

Your backend tells it that something happened to one of your customers. It sends a signed
HTTP request to every URL that customer registered, keeps trying for about three days until
each one answers, and records every attempt.

> **Status: v0.1.** Tested with Bun 1.4.4 and PostgreSQL 18. [`SPEC.md`](SPEC.md) says what
> it does and what it does not do, in full.

- **One process, one database.** The queue is
  [skip-locked](https://github.com/DuranEmilio/skip-locked), which lives in PostgreSQL, so a
  message and its deliveries are written in one transaction. There is no Redis.
- **Signatures anyone can verify.** Requests follow
  [Standard Webhooks](https://www.standardwebhooks.com/), so receivers use the libraries
  that already exist for it.
- **Retries for three days**, honoring `retry-after`, and endpoints that are gone get
  disabled.
- **No requests to private addresses**, whatever a webhook URL says or resolves to.
- **A record of every attempt**, and a panel to read it and to send a message again.

![The panel while a delivery fails twice and is sent again by hand](demo/panel.webp)

The panel, with a message that one endpoint takes and another answers with `503` twice,
until it is sent again by hand.

## Run it

```sh
export API_KEY=$(openssl rand -base64 32)
docker compose up
```

The API and the panel are on `http://localhost:3000`. The panel asks for that key.

Without Docker, with a PostgreSQL of your own:

```sh
bun install
DATABASE_URL=postgres://… API_KEY=… bun start
```

The service creates its tables when it starts.

## Use it

```sh
api=http://localhost:3000/api
auth="Authorization: Bearer $API_KEY"

# An application is one of your customers
curl $api/applications -H "$auth" -d '{ "name": "Acme" }'

# An endpoint is a URL of theirs. The answer carries its secret, this once
curl $api/applications/app_…/endpoints -H "$auth" \
  -d '{ "url": "https://example.com/hooks", "types": ["order.paid"] }'

# A message goes to every endpoint of the application that wants its type
curl $api/applications/app_…/messages -H "$auth" -H "Idempotency-Key: order-8841-paid" \
  -d '{ "type": "order.paid", "data": { "orderId": 8841, "total": "129.00" } }'
```

The endpoint receives this, and the same again after every failure until it answers with a
`2xx`:

```http
POST /hooks
Content-Type: application/json
webhook-id: msg_01a25bfa29f075c692c720d720a0e4b1
webhook-timestamp: 1796839451
webhook-signature: v1,tKWccU/hbGfgf0AUCuE2zXHuDYW4JkFEhbc7inGb/2k=

{"type":"order.paid","timestamp":"2026-12-09T18:04:11.120Z","data":{"orderId":8841,"total":"129.00"}}
```

It verifies the request with any Standard Webhooks library, and ignores a `webhook-id` it
has already handled:

```ts
import { Webhook } from "standardwebhooks";

const body = await request.text();
const headers = Object.fromEntries(request.headers);
const event = new Webhook(secret).verify(body, headers);
```

[Section 5 of the specification](SPEC.md#5-http-api) lists every route.

## What it promises

Each promise has a test in [`test/service.test.ts`](test/service.test.ts) or
[`test/send.test.ts`](test/send.test.ts), against a real PostgreSQL and HTTP servers that
the tests start.

1. **All or nothing.** A message is stored with a delivery for every endpoint that wants it,
   or nothing is.
2. **Once per idempotency key**, also when the requests arrive at the same moment.
3. **Every delivery ends**, as `delivered` or as `failed`, whichever process is killed and
   whenever.
4. **Delivered means a 2xx.** Nothing else delivers, and a redirect is not followed.
5. **One id per message**, in every attempt, so a receiver recognizes a repetition.
6. **Every request is signed** with the secret of its endpoint. For 24 hours after a
   rotation, with the new one and the old one.
7. **Retries follow the schedule**, and never come before the time an endpoint asked for
   with `retry-after`.
8. **A dead endpoint stops receiving.** One that answers `410`, or that fails a message for
   its whole schedule without one success, is disabled.
9. **No request goes to a private address.** Not when the URL names one, not when a name
   resolves to one, not after a redirect, and not when the name changes its answer between
   the check and the connection.
10. **Every attempt is on record**: when, who asked for it, how long it took, the status and
    the first bytes of the response.
11. **Nothing without the key.**

Delivery is at-least-once: a receiver gets a message twice when a worker dies after sending
and before recording. There is no order between messages either.
[Section 4](SPEC.md#4-what-it-does-not-promise) lists everything the service does not
promise.

[`test/chaos.test.ts`](test/chaos.test.ts) checks the promises together: 4,000 messages go
to three endpoints that fail three requests in ten, while three processes of the service
run and one of them is killed and replaced every 150 to 400 ms. At the end every delivery
is `delivered`, every request had a valid signature, and no answer is on record that a
receiver did not give. A typical run kills about 65 processes and makes about 17,600
requests for the 12,000 deliveries.

The tests are checked too: [`test/mutate.ts`](test/mutate.ts) breaks the service in 53
ways, one at a time (no transaction, no check of the addresses a name resolves to,
certificates not verified, retries that do not wait...), and expects a test to fail each
time.

## How it works

The state of a delivery is a row in a table. A job in the queue only says "look at this
delivery now": one that arrives twice or late finds nothing to do, and one that never
arrives is noticed and its attempt recorded as lost. Recording an attempt and enqueueing the
next one are one transaction, and no transaction is open while a request is on its way.
[Section 9](SPEC.md#9-how-it-works) has the details.

The request goes to an address that was resolved and checked, with the name in `Host` and in
the TLS handshake, so a name cannot answer something else between the check and the
connection.

## Configuration

| Variable                   | Default  | What it is                                           |
| -------------------------- | -------- | ---------------------------------------------------- |
| `DATABASE_URL`             | required | The PostgreSQL database                              |
| `API_KEY`                  | required | The key of the API, 32 characters or more            |
| `PORT`                     | `3000`   | Where the API and the panel listen                   |
| `CONCURRENCY`              | `10`     | Requests on their way at the same time, per instance |
| `RETENTION_DAYS`           | `30`     | How long a finished message is kept                  |
| `ALLOW_INSECURE_ENDPOINTS` | off      | Development only: accepts `http` and any address     |

The API and the panel are for your backend and your team, on a network you control. There
is one key and there are no roles.

## Development

```sh
bun install
bun run db      # PostgreSQL 18 in Docker, on port 54330
bun test        # about 35 seconds
bun run mutate  # checks the tests, about 10 minutes
bun check && bun fmt
```

The recording at the top comes from [`demo/`](demo): local receivers, the data, and a script
that drives the panel in Chrome. The first lines of each file say how to run it.

## License

MIT
