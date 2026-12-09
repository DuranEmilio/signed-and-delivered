# signed-and-delivered

A service that delivers webhooks, for Bun and PostgreSQL.

Your backend tells it that something happened to one of your customers. It sends a signed
HTTP request to every URL that customer registered, keeps trying for about three days until
each one answers, and records every attempt.

**Status: specification. No code has been written.** [`SPEC.md`](SPEC.md) says what version
0.1 will do, what it will not do, and how its promises will be tested.

## The plan in short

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
- **Tests that kill the service** in the middle of a delivery, to prove that every delivery
  still ends.

Delivery is at-least-once: a receiver can get the same message twice, with the same id. The
specification lists that and everything else the service does not promise.
