import type { SQL } from "bun";
import { type Job, Queue, type WorkerOptions } from "skip-locked";
import { type Outcome, refusal, send, type SendOptions } from "./send.ts";

/** Milliseconds a delivery waits before its attempts 2, 3… The example of Standard Webhooks. */
export const SCHEDULE = [
  5_000, 300_000, 1_800_000, 7_200_000, 18_000_000, 36_000_000, 50_400_000,
  72_000_000, 86_400_000,
];

const DAY = 86_400_000;
const TYPE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/;
const STATES = ["pending", "delivered", "failed"];

/** An error that is the caller's to fix, with the HTTP status that says so. */
export class Problem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const invalid = (message: string): never => {
  throw new Problem(400, "invalid", message);
};
const missing = (what: string): never => {
  throw new Problem(404, "not_found", `no such ${what}`);
};

export type Options = Partial<Omit<SendOptions, "timeout">> & {
  sql: SQL;
  /** Waits before attempts 2, 3… A delivery fails after one more attempt than there are waits. */
  schedule?: number[];
  /** Milliseconds one request may take. Default 15 000. */
  timeout?: number;
  /** Days a finished message is kept. Default 30. */
  retentionDays?: number;
  /** Milliseconds between looks for wake-up calls that were lost. Default 60 000. */
  rescueEvery?: number;
};

export type Page = { limit?: number; before?: string };

/** A wake-up call: "make attempt `n` of this delivery, unless someone already did". */
type Wake = { m: string; e: string; n: number; manual?: boolean };

// Applied in order by migrate(), each one once. A released migration is never edited.
const MIGRATIONS = [
  `create table applications (
     id text primary key,
     name text not null,
     created_at timestamptz not null default now()
   );
   create table endpoints (
     id text primary key,
     application_id text not null references applications on delete cascade,
     url text not null,
     description text not null default '',
     types text[], -- null: every type
     secret text not null,
     previous_secret text,
     previous_secret_until timestamptz,
     disabled_at timestamptz,
     disabled_reason text,
     last_success_at timestamptz,
     created_at timestamptz not null default now()
   );
   create index endpoints_application on endpoints (application_id, id);
   create table messages (
     id text primary key,
     application_id text not null references applications on delete cascade,
     type text not null,
     body text not null, -- the exact bytes every attempt sends and signs
     idempotency_key text,
     created_at timestamptz not null default now()
   );
   create index messages_application on messages (application_id, id);
   create unique index messages_key on messages (application_id, idempotency_key)
     where idempotency_key is not null;
   create table deliveries (
     message_id text not null references messages on delete cascade,
     endpoint_id text not null references endpoints on delete cascade,
     state text not null default 'pending' check (state in ('pending', 'delivered', 'failed')),
     attempts int not null default 0, -- recorded so far. It only grows
     round_from int not null default 0, -- the value of attempts when the current schedule began
     next_attempt_at timestamptz default now(),
     finished_at timestamptz,
     primary key (message_id, endpoint_id)
   );
   create index deliveries_endpoint on deliveries (endpoint_id, message_id);
   create index deliveries_pending on deliveries (next_attempt_at) where state = 'pending';
   create index deliveries_finished on deliveries (finished_at) where state <> 'pending';
   create table attempts (
     id bigint generated always as identity primary key,
     message_id text not null,
     endpoint_id text not null,
     number int not null,
     manual boolean not null default false,
     at timestamptz not null default now(),
     status int,
     error text,
     duration_ms int not null,
     response text,
     foreign key (message_id, endpoint_id) references deliveries on delete cascade
   );
   create index attempts_delivery on attempts (message_id, endpoint_id, id);`,
];

const id = (prefix: string) =>
  `${prefix}_${Bun.randomUUIDv7("hex").replaceAll("-", "")}`;

const text = (value: unknown, what: string, max = 255) => {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    invalid(`${what} must be a text of 1 to ${max} characters`);
  }
  return value as string;
};

const types = (value: unknown) => {
  if (value == null) return null;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((type) => typeof type !== "string" || !TYPE.test(type))
  ) {
    invalid(
      "types must be a list of event types such as order.paid, or be left out",
    );
  }
  return value as string[];
};

const application = (row: any) => ({
  id: row.id as string,
  name: row.name as string,
  createdAt: row.created_at as Date,
});

const endpoint = (row: any) => ({
  id: row.id as string,
  applicationId: row.application_id as string,
  url: row.url as string,
  description: row.description as string,
  types: row.types as string[] | null,
  disabledAt: row.disabled_at as Date | null,
  disabledReason: row.disabled_reason as string | null,
  lastSuccessAt: row.last_success_at as Date | null,
  createdAt: row.created_at as Date,
});

const delivery = (row: any) => ({
  state: row.state as "pending" | "delivered" | "failed",
  attempts: row.attempts as number,
  nextAttemptAt: row.next_attempt_at as Date | null,
  finishedAt: row.finished_at as Date | null,
});

export type Service = ReturnType<typeof createService>;

export function createService({
  sql,
  schedule = SCHEDULE,
  timeout = 15_000,
  retentionDays = 30,
  rescueEvery = 60_000,
  allowInsecure = false,
  resolve,
  ca,
}: Options) {
  const queue = new Queue(sql);
  const jobs = sql("skip_locked.jobs");
  const page = ({ limit = 50, before }: Page) => ({
    limit: Math.min(200, Math.max(1, Math.floor(limit) || 50)),
    before: before ?? null,
  });

  /** Disables an endpoint and ends what it had pending. With `since`, only if it has had no success from then on. */
  async function disable(
    tx: SQL,
    endpointId: string,
    reason: string,
    since?: Date,
  ) {
    const [disabled] = await tx`
      update endpoints set disabled_at = now(), disabled_reason = ${reason}
      where id = ${endpointId} and disabled_at is null
        and (${since ?? null}::timestamptz is null or last_success_at is null or last_success_at < ${since ?? null})
      returning id`;
    if (disabled) {
      await tx`
        update deliveries set state = 'failed', next_attempt_at = null, finished_at = now()
        where endpoint_id = ${endpointId} and state = 'pending'`;
    }
  }

  /**
   * Writes down what an attempt got and moves its delivery on: it ends, or the next attempt
   * is enqueued in the same transaction. The delivery moves only if nobody recorded this
   * attempt first, so the same attempt made twice leaves two rows and one change.
   */
  async function record(
    { m, e, n, manual = false }: Wake,
    { round_from, created_at }: { round_from: number; created_at: Date },
    outcome: Outcome,
  ) {
    const { status } = outcome;
    const delivered = status !== null && status >= 200 && status < 300;
    const gone = status === 410;
    const round = n - round_from; // 1 for the first attempt of this schedule
    const last = round > schedule.length;
    const state = delivered ? "delivered" : gone || last ? "failed" : "pending";

    let next: Date | null = null;
    if (state === "pending") {
      // Up to 10% longer, so that retries do not arrive in step
      const wait = schedule[round - 1]! * (1 + Math.random() / 10);
      const asked = Math.min(outcome.retryAfter ?? 0, DAY);
      // ponytail: this process's clock decides the moment. Two instances whose clocks
      // differ shift a retry by that much; take the time from the database if it matters.
      next = new Date(Date.now() + Math.max(wait, asked));
    }

    await sql.begin(async (tx) => {
      const [moved] = await tx`
        with logged as (
          insert into attempts (message_id, endpoint_id, number, manual, status, error, duration_ms, response)
          values (${m}, ${e}, ${n}, ${manual}, ${status}, ${outcome.error}, ${outcome.duration}, ${outcome.response})
        )
        update deliveries set
          attempts = ${n},
          state = ${state},
          next_attempt_at = ${next},
          finished_at = case when ${state !== "pending"} then now() end
        where message_id = ${m} and endpoint_id = ${e} and state = 'pending' and attempts = ${n - 1}
        returning endpoint_id`;
      if (!moved) return;

      if (delivered) {
        await tx`update endpoints set last_success_at = now() where id = ${e}`;
      } else if (gone) {
        await disable(tx, e, "it answered 410 Gone");
      } else if (last) {
        await disable(
          tx,
          e,
          "a delivery failed for its whole schedule, with no success in between",
          created_at,
        );
      } else {
        await attempt.enqueue({ m, e, n: n + 1 }, { tx, runAt: next! });
      }
    });
  }

  const attempt = queue.define<Wake>("attempt", async (wake, job: Job) => {
    const { m, e, n } = wake;
    const [row] = await sql`
      select d.state, d.attempts, d.round_from, m.body, m.created_at, e.url, e.secret, e.disabled_at,
        case when e.previous_secret_until > now() then e.previous_secret end as previous_secret
      from deliveries d
      join messages m on m.id = d.message_id
      join endpoints e on e.id = d.endpoint_id
      where d.message_id = ${m} and d.endpoint_id = ${e}`;
    // The table is the truth: a wake-up call that comes twice or late finds nothing to do
    if (!row || row.state !== "pending" || row.attempts !== n - 1) return;
    if (row.disabled_at) {
      await sql`
        update deliveries set state = 'failed', next_attempt_at = null, finished_at = now()
        where message_id = ${m} and endpoint_id = ${e} and state = 'pending'`;
      return;
    }

    // No transaction is open and no connection is held while the request is on its way
    const outcome = await send(
      {
        url: row.url,
        secrets: row.previous_secret
          ? [row.secret, row.previous_secret]
          : [row.secret],
        id: m,
        body: row.body,
        signal: job.signal,
      },
      { timeout, allowInsecure, resolve, ca },
    );
    await record(wake, row, outcome);
  });

  // A job that used up the queue's own attempts is a wake-up call that was lost: its
  // workers kept dying, or the database could not be reached. The attempt is recorded as
  // failed and the delivery goes on with its schedule, so none waits forever.
  queue.define(
    "rescue",
    async () => {
      // Every pass deletes what it read, so this ends
      for (;;) {
        const lost = await sql`
          select id, payload from ${jobs}
          where name = 'attempt' and state = 'failed' order by id limit 100`;
        if (lost.length === 0) return;
        for (const { id: job, payload } of lost) {
          const wake = payload as Wake;
          const [row] = await sql`
            select d.round_from, m.created_at
            from deliveries d join messages m on m.id = d.message_id
            where d.message_id = ${wake.m} and d.endpoint_id = ${wake.e}
              and d.state = 'pending' and d.attempts = ${wake.n - 1}`;
          if (row) {
            await record(wake, row, {
              status: null,
              error: "worker lost",
              response: null,
              retryAfter: null,
              duration: 0,
            });
          }
          await sql`delete from ${jobs} where id = ${job} and state = 'failed'`;
        }
      }
    },
    { every: rescueEvery },
  );

  queue.define(
    "purge",
    () => sql`
      delete from messages m
      where m.created_at < now() - ${retentionDays} * interval '1 day'
        and not exists (
          select from deliveries d where d.message_id = m.id and d.state = 'pending'
        )`,
    { every: DAY },
  );

  // `where` has to be a fragment of the same `db`
  const messages = (db: SQL, where: SQL.Query<unknown>, limit: number) => db`
    select m.id, m.type, m.created_at,
      count(d.*)::int as deliveries,
      count(*) filter (where d.state = 'pending')::int as pending,
      count(*) filter (where d.state = 'failed')::int as failed
    from messages m left join deliveries d on d.message_id = m.id
    where ${where}
    group by m.id order by m.id desc limit ${limit}`;
  const message = (row: any) => ({
    id: row.id as string,
    type: row.type as string,
    createdAt: row.created_at as Date,
    deliveries: row.deliveries as number,
    pending: row.pending as number,
    failed: row.failed as number,
  });

  return {
    /** Creates or updates the tables, the queue's included. Safe from every instance at once. */
    async migrate() {
      await queue.migrate();
      await sql.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtext('signed-and-delivered'))`;
        await tx.unsafe(
          `create table if not exists migrations (
             version int primary key,
             applied_at timestamptz not null default now()
           )`,
        );
        const [row] =
          await tx`select coalesce(max(version), 0)::int as version from migrations`;
        for (
          let version: number = row.version;
          version < MIGRATIONS.length;
          version++
        ) {
          await tx.unsafe(MIGRATIONS[version]!);
          await tx`insert into migrations (version) values (${version + 1})`;
        }
      });
    },

    /** Starts making attempts. */
    work: (options?: WorkerOptions) => queue.work(options),

    async createApplication(input: any) {
      const name = text(input?.name, "name");
      const [row] = await sql`
        insert into applications (id, name) values (${id("app")}, ${name}) returning *`;
      return application(row);
    },

    async listApplications(options: Page) {
      const { limit, before } = page(options);
      const rows = await sql`
        select * from applications where ${before}::text is null or id < ${before}
        order by id desc limit ${limit}`;
      return rows.map(application);
    },

    async getApplication(applicationId: string) {
      const [row] =
        await sql`select * from applications where id = ${applicationId}`;
      return application(row ?? missing("application"));
    },

    async deleteApplication(applicationId: string) {
      const [row] =
        await sql`delete from applications where id = ${applicationId} returning id`;
      if (!row) missing("application");
    },

    /** The secret is in the answer, and nowhere else afterwards. */
    async createEndpoint(applicationId: string, input: any) {
      const url = text(input?.url, "url", 2000);
      const reason = refusal(url, allowInsecure);
      if (reason) invalid(`url ${reason}`);
      const description =
        input.description == null ? "" : text(input.description, "description");
      const secret = `whsec_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`;
      const [row] = await sql`
        insert into endpoints (id, application_id, url, description, types, secret)
        select ${id("ep")}, id, ${url}, ${description}, ${types(input.types)}::text[], ${secret}
        from applications where id = ${applicationId}
        returning *`;
      return { ...endpoint(row ?? missing("application")), secret };
    },

    async listEndpoints(applicationId: string) {
      const rows = await sql`
        select * from endpoints where application_id = ${applicationId} order by id desc`;
      return rows.map(endpoint);
    },

    async getEndpoint(endpointId: string) {
      const [row] = await sql`select * from endpoints where id = ${endpointId}`;
      return endpoint(row ?? missing("endpoint"));
    },

    async updateEndpoint(endpointId: string, input: any) {
      const url = input?.url == null ? null : text(input.url, "url", 2000);
      const reason = url && refusal(url, allowInsecure);
      if (reason) invalid(`url ${reason}`);
      const description =
        input?.description == null
          ? null
          : text(input.description, "description");
      const { disabled } = input ?? {};
      if (disabled != null && typeof disabled !== "boolean") {
        invalid("disabled must be true or false");
      }
      const kinds = "types" in (input ?? {}) ? types(input.types) : undefined;

      return sql.begin(async (tx) => {
        if (disabled) await disable(tx, endpointId, "disabled by hand");
        const [row] = await tx`
          update endpoints set
            url = coalesce(${url}, url),
            description = coalesce(${description}, description),
            types = case when ${kinds !== undefined} then ${kinds ?? null}::text[] else types end,
            disabled_at = case when ${disabled === false} then null else disabled_at end,
            disabled_reason = case when ${disabled === false} then null else disabled_reason end
          where id = ${endpointId}
          returning *`;
        return endpoint(row ?? missing("endpoint"));
      });
    },

    async deleteEndpoint(endpointId: string) {
      const [row] =
        await sql`delete from endpoints where id = ${endpointId} returning id`;
      if (!row) missing("endpoint");
    },

    /** A new secret. For 24 hours requests are signed with the old one too. */
    async rotate(endpointId: string) {
      const secret = `whsec_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`;
      const [row] = await sql`
        update endpoints set
          previous_secret = secret,
          previous_secret_until = now() + interval '24 hours',
          secret = ${secret}
        where id = ${endpointId}
        returning *`;
      return { ...endpoint(row ?? missing("endpoint")), secret };
    },

    /**
     * Stores a message with one delivery for every endpoint that wants it, and wakes the
     * workers, in one transaction. With a key that the application already used, it
     * creates nothing and answers with the first message.
     */
    async createMessage(applicationId: string, input: any, key?: string) {
      const type = text(input?.type, "type", 128);
      if (!TYPE.test(type)) {
        invalid(
          "type must be letters, digits and _ in parts separated by dots",
        );
      }
      if (input.data === undefined) invalid("data is required");
      if (key !== undefined) text(key, "Idempotency-Key");

      const messageId = id("msg");
      const at = new Date();
      // Built once: every attempt, to every endpoint, sends and signs these same bytes
      const body = JSON.stringify({
        type,
        timestamp: at.toISOString(),
        data: input.data,
      });

      return sql.begin(async (tx) => {
        // The lock keeps the application from being deleted under this transaction
        const [owner] = await tx`
          select id from applications where id = ${applicationId} for key share`;
        if (!owner) missing("application");

        const [created] = await tx`
          insert into messages (id, application_id, type, body, idempotency_key, created_at)
          values (${messageId}, ${applicationId}, ${type}, ${body}, ${key ?? null}, ${at})
          on conflict (application_id, idempotency_key) where idempotency_key is not null do nothing
          returning id`;
        if (!created) {
          // The insert waited for whoever holds the key, so this statement sees their message
          const [first] = await messages(
            tx,
            tx`m.application_id = ${applicationId} and m.idempotency_key = ${key ?? null}`,
            1,
          );
          return { created: false, message: message(first) };
        }

        const targets = await tx`
          insert into deliveries (message_id, endpoint_id)
          select ${messageId}, id from endpoints
          where application_id = ${applicationId} and disabled_at is null
            and (types is null or ${type} = any(types))
          returning endpoint_id`;
        await attempt.enqueueMany(
          targets.map((target: any) => ({
            m: messageId,
            e: target.endpoint_id,
            n: 1,
          })),
          { tx },
        );
        return {
          created: true,
          message: {
            id: messageId,
            type,
            createdAt: at,
            deliveries: targets.length,
            pending: targets.length,
            failed: 0,
          },
        };
      });
    },

    async listMessages(applicationId: string, options: Page) {
      const { limit, before } = page(options);
      const rows = await messages(
        sql,
        sql`m.application_id = ${applicationId} and (${before}::text is null or m.id < ${before})`,
        limit,
      );
      return rows.map(message);
    },

    /** A message with its deliveries and every attempt of each. */
    async getMessage(messageId: string) {
      const [row] = await sql`select * from messages where id = ${messageId}`;
      if (!row) missing("message");
      const rows = await sql`
        select d.*, e.url,
          coalesce((
            select json_agg(json_build_object(
              'number', a.number, 'at', a.at, 'manual', a.manual, 'status', a.status,
              'error', a.error, 'durationMs', a.duration_ms, 'response', a.response
            ) order by a.id)
            from attempts a
            where a.message_id = d.message_id and a.endpoint_id = d.endpoint_id
          ), '[]'::json) as log
        from deliveries d join endpoints e on e.id = d.endpoint_id
        where d.message_id = ${messageId}
        order by d.endpoint_id`;
      return {
        id: row.id as string,
        applicationId: row.application_id as string,
        type: row.type as string,
        body: row.body as string,
        createdAt: row.created_at as Date,
        deliveries: rows.map((each: any) => ({
          endpointId: each.endpoint_id as string,
          url: each.url as string,
          ...delivery(each),
          log: each.log as unknown[],
        })),
      };
    },

    /**
     * Sends a message again to one endpoint. A finished delivery starts its schedule over.
     * A pending one makes its next attempt now.
     */
    async resend(messageId: string, input: any) {
      const endpointId = text(input?.endpointId, "endpointId");
      await sql.begin(async (tx) => {
        const [row] = await tx`
          select d.attempts, e.disabled_at
          from deliveries d join endpoints e on e.id = d.endpoint_id
          where d.message_id = ${messageId} and d.endpoint_id = ${endpointId}
          for update of d`;
        if (!row) missing("delivery");
        if (row.disabled_at) {
          throw new Problem(
            409,
            "endpoint_disabled",
            "the endpoint is disabled",
          );
        }
        await tx`
          update deliveries set
            round_from = case when state = 'pending' then round_from else attempts end,
            state = 'pending',
            next_attempt_at = now(),
            finished_at = null
          where message_id = ${messageId} and endpoint_id = ${endpointId}`;
        // Ahead of the attempts the schedule asked for
        await attempt.enqueue(
          { m: messageId, e: endpointId, n: row.attempts + 1, manual: true },
          { tx, priority: 1 },
        );
      });
    },

    async listDeliveries(
      endpointId: string,
      options: Page & { state?: string },
    ) {
      const { limit, before } = page(options);
      const state = options.state ?? null;
      if (state !== null && !STATES.includes(state)) {
        invalid(`state must be one of ${STATES.join(", ")}`);
      }
      const rows = await sql`
        select d.*, m.type, m.created_at
        from deliveries d join messages m on m.id = d.message_id
        where d.endpoint_id = ${endpointId}
          and (${state}::text is null or d.state = ${state})
          and (${before}::text is null or d.message_id < ${before})
        order by d.message_id desc limit ${limit}`;
      return rows.map((row: any) => ({
        messageId: row.message_id as string,
        type: row.type as string,
        createdAt: row.created_at as Date,
        ...delivery(row),
      }));
    },

    /** The numbers of the panel's first page. */
    async stats() {
      const [[counts], kinds] = await Promise.all([
        sql`
          select
            count(*) filter (where state = 'pending')::int as pending,
            count(*) filter (where state = 'delivered')::int as delivered,
            count(*) filter (where state = 'failed')::int as failed
          from deliveries
          where state = 'pending' or finished_at > now() - interval '24 hours'`,
        queue.stats(),
      ]);
      return {
        pending: counts.pending as number,
        /** In the last 24 hours. */
        delivered: counts.delivered as number,
        /** In the last 24 hours. */
        failed: counts.failed as number,
        /** Milliseconds the oldest attempt that is due has been waiting for a worker. */
        waiting: kinds.find((kind) => kind.name === "attempt")?.wait ?? null,
      };
    },

    /** Throws when the database does not answer. */
    health: () => sql`select 1`,
  };
}
