# signed-and-delivered: specification of version 0.1

**Status: specification. No code has been written.** This document says what the service
will do, what it will not do, and how its promises will be tested. What is still undecided is
listed in [Open questions](#13-open-questions).

## 1. What it is

A service that delivers webhooks. Your backend tells it that something happened to one of
your customers. It sends a signed HTTP request to every URL that customer registered, keeps
trying for about three days until each one answers, and records every attempt.

It is one Bun process and one PostgreSQL database, and nothing else. The queue is
[skip-locked](https://github.com/DuranEmilio/skip-locked), which lives in that same database,
so a message and its deliveries are written in one transaction.

Requests are signed as the [Standard Webhooks](https://www.standardwebhooks.com/)
specification describes, so a receiver verifies them with the libraries that already exist
for it, in any language.

|          |                                                       |
| -------- | ----------------------------------------------------- |
| Runtime  | Bun 1.4.4 or later, TypeScript                        |
| Database | PostgreSQL 18                                         |
| Queue    | skip-locked 0.2                                       |
| Panel    | React, served by the same process                     |
| Others   | None at runtime. The tests add the reference verifier |

## 2. Concepts

- **Application**: one of your customers. It owns endpoints and messages.
- **Endpoint**: a URL of an application, with a secret of its own and, optionally, the list
  of event types it wants.
- **Event type**: a name such as `order.paid`. Letters, digits and `_`, in parts separated by
  `.`.
- **Message**: one event of one application. It has a type and a body, and it never changes.
- **Delivery**: one message for one endpoint. It is `pending` until it ends as `delivered` or
  as `failed`.
- **Attempt**: one HTTP request of a delivery, with what came back.

## 3. What it promises

Each of these will have a test that runs against a real PostgreSQL and real HTTP servers
(section 10).

1. **All or nothing.** When creating a message answers `201`, the message and one delivery
   for every endpoint that wants it are stored. When it answers anything else, nothing is.
2. **Once per idempotency key.** Creating a message twice with the same key creates one
   message, also when both requests arrive at the same moment.
3. **Every delivery ends.** It ends as `delivered` or as `failed`. None waits forever,
   whichever process is killed and whenever.
4. **Delivered means a 2xx.** A delivery is `delivered` only after the endpoint answered a
   request for that message with a status from 200 to 299.
5. **One id per message.** Every attempt of a message, to every endpoint, carries the same
   `webhook-id`, so a receiver can recognize a repetition.
6. **Every request is signed** with the secret of its endpoint, over the exact bytes it
   carries. For 24 hours after a secret is rotated, with the new one and the old one.
7. **Retries follow the schedule.** No attempt is made before its time, and never before the
   time an endpoint asked for with `retry-after`.
8. **A dead endpoint stops receiving.** An endpoint that answers `410`, or that fails for the
   whole schedule of a message without one success, is disabled.
9. **No request goes to a private address.** Not when the URL names one, not when a name
   resolves to one, not after a redirect, and not when the name changes its answer between
   the check and the connection.
10. **Every attempt is on record**: when, why, how long it took, the status and the first
    bytes of the response.
11. **Nothing without the key.** Every route under `/api` needs the API key.

## 4. What it does not promise

- **Exactly once.** Delivery is at-least-once. A receiver gets a message twice when a worker
  dies after sending and before recording, or when its `2xx` is lost on the way. Receivers
  must ignore a `webhook-id` they have already handled.
- **Order.** Deliveries run at the same time, and a retry can arrive after newer messages.
- **A message for an endpoint that did not exist.** A message goes to the endpoints that are
  enabled and want its type at the moment it is created. Endpoints created or enabled later
  do not receive it.
- **Rate limits per endpoint.** Apart from honoring `retry-after`, an endpoint gets its
  deliveries as fast as the workers send them.
- **A public face.** The API and the panel are for your backend and your team, on a network
  you control. There is one API key, no roles, and no portal for your customers.
- **Encrypted secrets.** Endpoint secrets are stored as they are, because signing needs them.
  Whoever can read the database can sign as the service.
- Not in this version either: asymmetric signatures (`v2a`), wildcards in event types,
  transformations of the body, sending again what an endpoint missed while it was disabled.

## 5. HTTP API

JSON in and out. Every route under `/api` needs `Authorization: Bearer <API key>`.

| Route                                     | What it does                                     |
| ----------------------------------------- | ------------------------------------------------ |
| `POST /api/applications`                  | Creates an application                           |
| `GET /api/applications`                   | Lists them                                       |
| `GET /api/applications/:app`              | One application                                  |
| `DELETE /api/applications/:app`           | Deletes it with everything it owns               |
| `POST /api/applications/:app/endpoints`   | Creates an endpoint and shows its secret         |
| `GET /api/applications/:app/endpoints`    | Lists the endpoints of an application            |
| `GET /api/endpoints/:endpoint`            | One endpoint, without its secret                 |
| `PATCH /api/endpoints/:endpoint`          | Changes its URL or types, disables or enables it |
| `DELETE /api/endpoints/:endpoint`         | Deletes it with its deliveries                   |
| `POST /api/endpoints/:endpoint/rotate`    | Gives it a new secret and shows it               |
| `GET /api/endpoints/:endpoint/deliveries` | Its deliveries, optionally of one state          |
| `POST /api/applications/:app/messages`    | Creates a message                                |
| `GET /api/applications/:app/messages`     | Lists the messages of an application             |
| `GET /api/messages/:message`              | One message with its deliveries and attempts     |
| `POST /api/messages/:message/resend`      | Sends it again to one endpoint                   |
| `GET /api/stats`                          | Counts for the panel                             |
| `GET /health`                             | `200` when the database answers. Needs no key    |

Identifiers are a prefix (`app_`, `ep_`, `msg_`) and a version 7 UUID in hexadecimal, so
they sort by time and contain no `.`.

Lists come newest first. `limit` (50 by default, 200 at most) and `before` (an id) page
through them.

Errors are `{ "error": { "code": "…", "message": "…" } }` with `400` for a request that is
not valid, `401` without the key, `404`, `413` for a body over the limit, and `500`.

### Creating a message

```http
POST /api/applications/app_01a18dfbc9f077b5b600ca4dbf558a88/messages
Authorization: Bearer …
Idempotency-Key: order-8841-paid
Content-Type: application/json

{ "type": "order.paid", "data": { "orderId": 8841, "total": "129.00" } }
```

```json
{
  "id": "msg_01a25bfa29f075c692c720d720a0e4b1",
  "type": "order.paid",
  "createdAt": "2026-12-09T18:04:11.120Z",
  "deliveries": 2
}
```

- `type` is required. `data` is required and is any JSON value. The request body is at most
  256 KiB.
- `Idempotency-Key` is optional, 1 to 255 characters, and belongs to the application. While
  the first message exists, a request with the same key creates nothing and answers `200`
  with that message. Its content is not compared with the first one.
- The service builds the body its endpoints will receive once, when the message is created,
  and stores it as text, without spaces or line breaks:

  ```text
  {"type":"order.paid","timestamp":"2026-12-09T18:04:11.120Z","data":{"orderId":8841,"total":"129.00"}}
  ```

  Every attempt, to every endpoint, sends those same bytes, because the signature covers
  them.

### Creating an endpoint

```json
{
  "url": "https://example.com/hooks",
  "types": ["order.paid", "order.refunded"],
  "description": "Billing"
}
```

- `url` must be `https`, without a user or a password. Section 7 says which addresses are
  refused.
- `types` is optional. Without it the endpoint receives every type. Types match exactly.
- The answer carries `secret`: `whsec_` and 32 random bytes in base64. The API shows a secret
  only here and when it is rotated.

## 6. Deliveries

### The request

```http
POST /hooks
Host: example.com
Content-Type: application/json
User-Agent: signed-and-delivered/0.1
webhook-id: msg_01a25bfa29f075c692c720d720a0e4b1
webhook-timestamp: 1796839451
webhook-signature: v1,tKWccU/hbGfgf0AUCuE2zXHuDYW4JkFEhbc7inGb/2k=
```

- `webhook-id` is the id of the message.
- `webhook-timestamp` is the moment of this attempt, in seconds. It is new in every attempt.
- `webhook-signature` is `v1,` and the base64 of an HMAC-SHA256. The key is the secret
  without `whsec_`, decoded from base64. What is signed is `id.timestamp.body`: the two
  headers above and the bytes of the body, joined with `.`.
- During the 24 hours after a rotation the header carries two signatures separated by a
  space, the new secret's first.
- The request above is a worked example. It carries the body of section 5, and its signature
  is the real one for a key made of the 32 bytes of the text
  `signed-and-delivered-example-key`.

### What counts as what

The request has 15 seconds in all: to connect, to send and to read the answer.

| What happens                                                | Result                                     |
| ----------------------------------------------------------- | ------------------------------------------ |
| A status from 200 to 299                                    | `delivered`                                |
| `410`                                                       | `failed` now, and the endpoint is disabled |
| A status from 300 to 399                                    | A failure. The redirect is not followed    |
| Any other status                                            | A failure                                  |
| No answer in time, or the connection or TLS fails           | A failure                                  |
| The name does not resolve, or resolves to a refused address | A failure. Nothing is sent                 |

Of the response the service reads and stores the first 1 KiB, and no more.

### The schedule

After a failure the delivery waits and tries again. These are the times of the Standard
Webhooks example, each made up to 10% longer at random so that retries do not arrive in
step:

| Attempt | 1   | 2   | 3     | 4      | 5   | 6   | 7    | 8    | 9    | 10   |
| ------- | --- | --- | ----- | ------ | --- | --- | ---- | ---- | ---- | ---- |
| Waits   | 0   | 5 s | 5 min | 30 min | 2 h | 5 h | 10 h | 14 h | 20 h | 24 h |

That is 10 attempts in a little over 75 hours. After the tenth failure the delivery is
`failed`.

- **`retry-after`.** When a failed response carries it, in seconds or as a date, the next
  attempt is not made before that moment. More than 24 hours counts as 24.
- **Disabling.** When a delivery ends as `failed` after its tenth attempt and its endpoint
  has not had one success since that message was created, the endpoint is disabled. It keeps
  its deliveries and receives no new ones. The deliveries it still had pending end as
  `failed` without a request.
- **Resending.** `resend` works on a delivery in any state. A finished one starts the
  schedule again from the first attempt. A pending one makes its next attempt now. The record
  keeps every attempt, and says which ones a person asked for.

## 7. Addresses the service refuses

A webhook URL is written by someone else and the request comes from inside your network, so
the service connects only to public addresses.

- Refused: every address that is not a public unicast one. Among them loopback (`127.0.0.0/8`,
  `::1`), private ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`),
  link-local (`169.254.0.0/16`, which includes the metadata address of cloud providers, and
  `fe80::/10`), carrier NAT (`100.64.0.0/10`), `0.0.0.0/8`, multicast and reserved ranges, and
  IPv6 addresses that carry one of those inside (`::ffff:0:0/96`, `64:ff9b::/96`,
  `2002::/16`).
- When an endpoint is created or changed, a URL that names such an address is rejected.
- Before every attempt the name is resolved. If any of its addresses is refused, nothing is
  sent.
- The request then goes to the addresses that were checked, one after another until one
  connects, with the name in `Host` and in the TLS handshake. The name is not resolved again,
  so it cannot give a different answer between the check and the connection.
- Redirects are not followed.

This check is one layer. Running the service where it cannot reach internal systems is the
other, and it is still yours to do.

`ALLOW_INSECURE_ENDPOINTS=1` accepts `http` URLs and refuses no address. The rest stays: the
request still goes to the address that was resolved, and a certificate is still checked
against the name. It exists for development and for the tests, which deliver to servers on
`127.0.0.1`. The service says so in its log when it starts with it.

## 8. Panel

A page served by the same process, for the people who operate the service. It asks for the
API key and keeps it for as long as the tab is open.

- **Overview**: deliveries pending, delivered and failed in the last 24 hours, and how long
  the oldest due attempt has been waiting.
- **Application**: its endpoints with their state, and its latest messages.
- **Endpoint**: its URL and types, whether it is disabled and why, its last success, and its
  deliveries, with a filter for the failed ones. Disable, enable, rotate the secret.
- **Message**: its body and, for each endpoint, the attempts with their time, status,
  duration and the first bytes of the response. A button resends.

It reads the same API as everyone else and asks again every few seconds. There are no
sockets.

## 9. How it will work

### Tables

| Table          | What a row is             | Worth noting                                                                                 |
| -------------- | ------------------------- | -------------------------------------------------------------------------------------------- |
| `applications` | A customer                |                                                                                              |
| `endpoints`    | A URL of an application   | Its secret, the previous one until it expires, `disabled_at` and why, `last_success_at`      |
| `messages`     | An event                  | The body as text. A unique index on application and idempotency key                          |
| `deliveries`   | A message for an endpoint | State, attempts made, when the next one is due                                               |
| `attempts`     | A request                 | When, asked by the schedule or by a person, status or error, duration, start of the response |

The queue's own tables are in the `skip_locked` schema, in the same database.

### The table is the truth, a job is a wake-up call

The state of a delivery is in `deliveries`. A job only says "look at this delivery now". A
job that arrives twice or late finds nothing to do, and a job that never arrives is noticed.

**Creating a message** is one transaction:

1. Insert the message. The unique index decides whether its idempotency key is new.
2. Insert one delivery for each endpoint of the application that is enabled and wants the
   type.
3. Enqueue one job per delivery with `enqueueMany`, in that transaction.

At commit PostgreSQL wakes the workers, so the first attempt starts at once.

**An attempt** is a job that carries a message, an endpoint and the number of the attempt:

1. Read the delivery. If it is not pending, or that attempt was already recorded, stop. If
   its endpoint is disabled, the delivery ends as `failed` and the job stops.
2. Resolve the name, check the addresses, sign and send. No transaction is open and no
   database connection is held while the request is on its way.
3. In one transaction: insert the attempt, and change the delivery only if nobody recorded
   that attempt first. Then, depending on the answer, the delivery ends, or the job for the
   next attempt is enqueued in that same transaction for the moment the schedule says.

Two workers that run the same attempt leave two rows in the record and move the delivery
once. A worker that dies before step 3 leaves nothing: its lease expires and the job runs
again. That is where a repeated request to the receiver comes from.

The queue gives every job five attempts of its own. They are for what is not the endpoint's
fault: the process was killed, or the database could not be reached.

### What it uses of skip-locked

| Feature                      | Used for                                                                 |
| ---------------------------- | ------------------------------------------------------------------------ |
| Enqueue inside a transaction | A message with its deliveries; an attempt's record with the next attempt |
| `enqueueMany`                | One job per endpoint of a message, in one statement                      |
| `runAt`                      | The schedule                                                             |
| Priorities                   | Attempts a person asked for go first                                     |
| Leases and retries           | A killed worker's attempts run again elsewhere                           |
| Recurring jobs               | The two jobs below                                                       |
| `stats()` and the jobs table | The panel's numbers; finding jobs that ended as failed                   |

Two recurring jobs:

- **Every minute**: a job that used up the queue's five attempts is a wake-up call that was
  lost. Its attempt is recorded as failed with the reason `worker lost`, and the delivery
  goes on with its schedule. This is what keeps promise 3 when a delivery keeps killing the
  process that sends it.
- **Every day**: messages older than the retention time whose deliveries have all ended are
  deleted with their deliveries and attempts.

### One process

`bun start` runs the API, the panel and the workers. Several instances can run against the
same database: they share the work through the queue and need to know nothing about each
other. On `SIGTERM` an instance stops taking attempts and waits for the ones on their way,
which the 15-second limit keeps short.

## 10. How the promises will be tested

The tests start the service against a real PostgreSQL and deliver to HTTP servers they start
themselves, which answer what each test tells them to.

- **1.** A message whose transaction is made to fail leaves no message, delivery or job.
- **2.** The same key from many requests at once: one message, one delivery per endpoint.
- **3 and 4.** The service runs in its own process and is killed with `SIGKILL` in the middle
  of a request. Every delivery still ends, and none is `delivered` without a `2xx`.
- **5 and 6.** Every request a receiver gets is verified with the `standardwebhooks` library,
  not with code of this project. After a rotation, with both secrets.
- **7.** With a short schedule, the time between attempts is measured. A `retry-after` longer
  than the schedule is waited for.
- **8.** `410` disables the endpoint at once. Ten failures without a success disable it; with
  a success in between they do not.
- **9.** A server on `127.0.0.1` must receive nothing: through a literal address, through a
  name that resolves to it, through an IPv6 address that carries it, and through a name whose
  second answer differs from the first. A redirect is recorded as a failure, and the server
  it points to receives nothing. A local TLS server with a certificate for another name is
  refused, although its address was the one resolved.
- **10.** The record of each test above is compared with what its receiver saw.
- **11.** Every route is called without the key and with a wrong one.

Two more, taken from skip-locked:

- **A chaos test.** Thousands of messages go to several endpoints whose receivers fail at
  random, while the processes of the service are killed and replaced. At the end every
  message reached every endpoint at least once with a valid signature, and no delivery is
  pending.
- **A check of the tests.** A script breaks the service in a list of ways, one at a time
  (no signature check of the body, no address check, retries without waiting...), and
  expects a test to fail each time.

## 11. Configuration

| Variable                   | Default  | What it is                                           |
| -------------------------- | -------- | ---------------------------------------------------- |
| `DATABASE_URL`             | required | The PostgreSQL database                              |
| `API_KEY`                  | required | The key of the API, 32 characters or more            |
| `PORT`                     | `3000`   | Where the API and the panel listen                   |
| `CONCURRENCY`              | `10`     | Requests on their way at the same time, per instance |
| `RETENTION_DAYS`           | `30`     | How long a finished message is kept                  |
| `ALLOW_INSECURE_ENDPOINTS` | off      | Development only: see section 7                      |

The service creates and updates its tables when it starts. `docker compose up` will start it
with its database.

## 12. Later

- A demo that anyone can open. It needs a server with PostgreSQL and a process that stays
  up.
- Secrets encrypted in the database, with a key from the environment.
- A limit of requests per endpoint.
- Sending an endpoint what it missed while it was disabled.
- Asymmetric signatures (`v2a`, ed25519).
- Wildcards in event types.

## 13. Open questions

1. **Does Bun check the certificate against the name when the URL holds an address?** Its
   documentation says so. A first trial got a `200` from a public server through an address
   that had been resolved and checked. The trial with a wrong name failed too, but it was
   the server that refused the handshake, so it proved nothing. The test with a local TLS
   server (section 10) settles it, and it is the first thing to write. If Bun did not check,
   section 7 needs another way to connect.
2. **Should skip-locked give `backoff` the error?** Today it receives only the number of the
   attempt, so the queue cannot wait for a `retry-after` by itself. That is why each attempt
   is a job of its own here. With the error, a delivery could be one job that the queue
   retries. It would be simpler, and the delivery's state would live in two places.
3. **What `resend` does to a finished delivery.** Here it starts the whole schedule again.
   The other choice is a single attempt.
4. **Whether a repeated idempotency key with different content should be an error.** Here
   the second request is answered with the first message. Comparing would catch a bug in the
   caller and needs a rule for when two bodies are the same.
5. **Where the demo runs.**

## Prior art

Svix and Hookdeck Outpost are open-source services that do this and much more, in Rust and
in Go. Postel is a TypeScript library that sends webhooks from inside an application. This
project is smaller than any of them: a service short enough to read, built on a queue that
is a table in its own database.
