// The panel: a page for the people who operate the service. It reads the same API as
// everyone else and asks again every few seconds.
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

type Application = { id: string; name: string; createdAt: string };
type Endpoint = {
  id: string;
  applicationId: string;
  url: string;
  description: string;
  types: string[] | null;
  disabledAt: string | null;
  disabledReason: string | null;
  lastSuccessAt: string | null;
  secret?: string;
};
type Delivery = {
  state: "pending" | "delivered" | "failed";
  attempts: number;
  nextAttemptAt: string | null;
  finishedAt: string | null;
};
type Message = {
  id: string;
  type: string;
  createdAt: string;
  deliveries: number;
  pending: number;
  failed: number;
};
type Attempt = {
  number: number;
  at: string;
  manual: boolean;
  status: number | null;
  error: string | null;
  durationMs: number;
  response: string | null;
};
type Stats = {
  pending: number;
  delivered: number;
  failed: number;
  waiting: number | null;
};

const STORED = "signed-and-delivered:key";
const EVERY = 4000; // milliseconds between two reads of what a page shows

/** Calls the API with the key of this tab. Without a valid key, the page asks for it again. */
async function api<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    headers: { authorization: `Bearer ${sessionStorage.getItem(STORED)}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 401) {
    sessionStorage.removeItem(STORED);
    location.reload();
  }
  const text = await response.text();
  const json = text ? JSON.parse(text) : null;
  if (!response.ok)
    throw new Error(json?.error?.message ?? response.statusText);
  return json;
}

/** What a path of the API answers, read again every few seconds. */
function useData<T>(path: string) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    let current = true;
    const read = () =>
      api<T>("GET", path).then(
        (value) => current && (setData(value), setError("")),
        (failure) => current && setError(failure.message),
      );
    read();
    const timer = setInterval(read, EVERY);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [path, turn]);
  return { data, error, reload: () => setTurn((value) => value + 1) };
}

const when = (date: string | null) =>
  date ? new Date(date).toLocaleString() : "never";

const State = ({ state }: { state: string }) => (
  <span className={`state ${state}`}>{state}</span>
);

const Problem = ({ children }: { children: ReactNode }) =>
  children ? (
    <p className="error" role="alert">
      {children}
    </p>
  ) : null;

/** A button that does something on the server and says so when it fails. */
function Action({
  label,
  run,
}: {
  label: string;
  run: () => Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError("");
          run()
            .catch((failure) => setError(failure.message))
            .finally(() => setBusy(false));
        }}
      >
        {label}
      </button>
      <Problem>{error}</Problem>
    </>
  );
}

function Login() {
  const [error, setError] = useState("");
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const key = String(new FormData(event.currentTarget).get("key"));
    const response = await fetch("/api/stats", {
      headers: { authorization: `Bearer ${key}` },
    });
    if (!response.ok) return setError("That key was not accepted.");
    sessionStorage.setItem(STORED, key);
    location.reload();
  };
  return (
    <form onSubmit={submit}>
      <label>
        API key
        <input
          name="key"
          type="password"
          autoComplete="off"
          required
          autoFocus
        />
      </label>
      <button type="submit">Open</button>
      <Problem>{error}</Problem>
    </form>
  );
}

function Overview() {
  const stats = useData<Stats>("/stats");
  const applications = useData<Application[]>("/applications?limit=200");
  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    await api("POST", "/applications", {
      name: new FormData(form).get("name"),
    });
    form.reset();
    applications.reload();
  };
  const waiting = stats.data?.waiting;
  return (
    <>
      <Problem>{stats.error || applications.error}</Problem>
      <div className="tiles">
        <div>
          <strong>{stats.data?.pending ?? "…"}</strong> deliveries pending
        </div>
        <div>
          <strong>{stats.data?.delivered ?? "…"}</strong> delivered in 24 hours
        </div>
        <div>
          <strong>{stats.data?.failed ?? "…"}</strong> failed in 24 hours
        </div>
        <div>
          <strong>
            {waiting == null ? "0 s" : `${(waiting / 1000).toFixed(1)} s`}
          </strong>
          the oldest due attempt has waited
        </div>
      </div>
      <h2>Applications</h2>
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Id</th>
            <th>Created</th>
          </tr>
        </thead>
        <tbody>
          {applications.data?.map((application) => (
            <tr key={application.id}>
              <td>
                <a href={`#/applications/${application.id}`}>
                  {application.name}
                </a>
              </td>
              <td className="mono">{application.id}</td>
              <td>{when(application.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <form onSubmit={create}>
        <label>
          New application
          <input name="name" required maxLength={255} placeholder="Name" />
        </label>
        <button type="submit">Create</button>
      </form>
    </>
  );
}

/** A secret is shown once: when its endpoint is created or rotated. */
const Secret = ({ secret }: { secret: string }) =>
  secret ? (
    <p className="notice">
      The secret of this endpoint, shown only now: <code>{secret}</code>
    </p>
  ) : null;

function ApplicationPage({ id }: { id: string }) {
  const application = useData<Application>(`/applications/${id}`);
  const endpoints = useData<Endpoint[]>(`/applications/${id}/endpoints`);
  const [limit, setLimit] = useState(50);
  const messages = useData<Message[]>(
    `/applications/${id}/messages?limit=${limit}`,
  );
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const types = String(data.get("types"))
      .split(/[\s,]+/)
      .filter(Boolean);
    try {
      const created = await api<Endpoint>(
        "POST",
        `/applications/${id}/endpoints`,
        {
          url: data.get("url"),
          description: data.get("description") || undefined,
          types: types.length > 0 ? types : undefined,
        },
      );
      setSecret(created.secret ?? "");
      setError("");
      form.reset();
      endpoints.reload();
    } catch (failure) {
      setError((failure as Error).message);
    }
  };
  return (
    <>
      <Problem>
        {application.error || endpoints.error || messages.error}
      </Problem>
      <h2>{application.data?.name ?? "…"}</h2>
      <p className="soft mono">{id}</p>

      <h2>Endpoints</h2>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>URL</th>
              <th>Types</th>
              <th>State</th>
              <th>Last success</th>
            </tr>
          </thead>
          <tbody>
            {endpoints.data?.map((endpoint) => (
              <tr key={endpoint.id}>
                <td className="wide">
                  <a href={`#/endpoints/${endpoint.id}`}>{endpoint.url}</a>
                  <div className="soft">{endpoint.description}</div>
                </td>
                <td>{endpoint.types?.join(", ") ?? "every type"}</td>
                <td>
                  {endpoint.disabledAt ? (
                    <span className="state failed">disabled</span>
                  ) : (
                    <span className="state delivered">enabled</span>
                  )}
                </td>
                <td>{when(endpoint.lastSuccessAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <form onSubmit={create}>
        <label>
          URL
          <input name="url" type="url" required placeholder="https://" />
        </label>
        <label>
          Types, empty for all
          <input name="types" placeholder="order.paid, order.refunded" />
        </label>
        <label>
          Description
          <input name="description" maxLength={255} />
        </label>
        <button type="submit">Add endpoint</button>
      </form>
      <Problem>{error}</Problem>
      <Secret secret={secret} />

      <h2>Messages</h2>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Message</th>
              <th>Type</th>
              <th>Created</th>
              <th>Deliveries</th>
            </tr>
          </thead>
          <tbody>
            {messages.data?.map((message) => (
              <tr key={message.id}>
                <td className="mono">
                  <a href={`#/messages/${message.id}`}>{message.id}</a>
                </td>
                <td>{message.type}</td>
                <td>{when(message.createdAt)}</td>
                <td>
                  {message.deliveries}
                  {message.pending > 0 && (
                    <span className="state pending">
                      {" "}
                      · {message.pending} pending
                    </span>
                  )}
                  {message.failed > 0 && (
                    <span className="state failed">
                      {" "}
                      · {message.failed} failed
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {messages.data?.length === limit && limit < 200 && (
        <div className="actions">
          <button type="button" onClick={() => setLimit(200)}>
            Show more
          </button>
        </div>
      )}
    </>
  );
}

function EndpointPage({ id }: { id: string }) {
  const endpoint = useData<Endpoint>(`/endpoints/${id}`);
  const [state, setState] = useState("");
  const deliveries = useData<
    (Delivery & { messageId: string; type: string })[]
  >(`/endpoints/${id}/deliveries?limit=100${state && `&state=${state}`}`);
  const [secret, setSecret] = useState("");
  const data = endpoint.data;
  return (
    <>
      <Problem>{endpoint.error || deliveries.error}</Problem>
      <h2>{data?.url ?? "…"}</h2>
      {data && (
        <>
          <p>
            <a href={`#/applications/${data.applicationId}`}>Its application</a>
            {" · "}
            {data.types?.join(", ") ?? "every type"}
            {data.description && ` · ${data.description}`}
          </p>
          <p>
            {data.disabledAt ? (
              <>
                <span className="state failed">Disabled</span> on{" "}
                {when(data.disabledAt)}: {data.disabledReason}.
              </>
            ) : (
              <span className="state delivered">Enabled</span>
            )}{" "}
            Last success: {when(data.lastSuccessAt)}.
          </p>
          <div className="actions">
            <Action
              label={data.disabledAt ? "Enable" : "Disable"}
              run={() =>
                api("PATCH", `/endpoints/${id}`, {
                  disabled: !data.disabledAt,
                }).then(endpoint.reload)
              }
            />
            <Action
              label="Rotate the secret"
              run={() =>
                api<Endpoint>("POST", `/endpoints/${id}/rotate`).then(
                  (rotated) => setSecret(rotated.secret ?? ""),
                )
              }
            />
          </div>
          <Secret secret={secret} />
        </>
      )}

      <h2>Deliveries</h2>
      <form>
        <label>
          Show
          <select
            value={state}
            onChange={(event) => setState(event.target.value)}
          >
            <option value="">All</option>
            <option value="failed">Failed</option>
            <option value="pending">Pending</option>
            <option value="delivered">Delivered</option>
          </select>
        </label>
      </form>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Message</th>
              <th>Type</th>
              <th>State</th>
              <th>Attempts</th>
              <th>Next attempt</th>
            </tr>
          </thead>
          <tbody>
            {deliveries.data?.map((delivery) => (
              <tr key={delivery.messageId}>
                <td className="mono">
                  <a href={`#/messages/${delivery.messageId}`}>
                    {delivery.messageId}
                  </a>
                </td>
                <td>{delivery.type}</td>
                <td>
                  <State state={delivery.state} />
                </td>
                <td>{delivery.attempts}</td>
                <td>
                  {delivery.nextAttemptAt ? when(delivery.nextAttemptAt) : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function MessagePage({ id }: { id: string }) {
  const message = useData<
    Message & {
      applicationId: string;
      body: string;
      deliveries: (Delivery & {
        endpointId: string;
        url: string;
        log: Attempt[];
      })[];
    }
  >(`/messages/${id}`);
  const data = message.data;
  return (
    <>
      <Problem>{message.error}</Problem>
      <h2 className="mono">{id}</h2>
      {data && (
        <>
          <p>
            <a href={`#/applications/${data.applicationId}`}>Its application</a>
            {" · "}
            {data.type} · {when(data.createdAt)}
          </p>
          <pre>{data.body}</pre>
          {data.deliveries.length === 0 && (
            <p className="soft">No endpoint wanted this message.</p>
          )}
          {data.deliveries.map((delivery) => (
            <section key={delivery.endpointId}>
              <h2>
                <a href={`#/endpoints/${delivery.endpointId}`}>
                  {delivery.url}
                </a>
              </h2>
              <p>
                <State state={delivery.state} />
                {delivery.nextAttemptAt &&
                  ` · next attempt ${when(delivery.nextAttemptAt)}`}
              </p>
              <div className="actions">
                <Action
                  label="Resend"
                  run={() =>
                    api("POST", `/messages/${id}/resend`, {
                      endpointId: delivery.endpointId,
                    }).then(message.reload)
                  }
                />
              </div>
              <div className="scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Attempt</th>
                      <th>When</th>
                      <th>Result</th>
                      <th>Took</th>
                      <th>Response</th>
                    </tr>
                  </thead>
                  <tbody>
                    {delivery.log.map((attempt, index) => (
                      <tr key={index}>
                        <td>
                          {attempt.number}
                          {attempt.manual && (
                            <span className="soft"> · by hand</span>
                          )}
                        </td>
                        <td>{when(attempt.at)}</td>
                        <td>
                          {attempt.status ?? (
                            <span className="error">{attempt.error}</span>
                          )}
                        </td>
                        <td>{attempt.durationMs} ms</td>
                        <td className="wide mono">{attempt.response}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ))}
        </>
      )}
    </>
  );
}

function App() {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const changed = () => setHash(location.hash);
    addEventListener("hashchange", changed);
    return () => removeEventListener("hashchange", changed);
  }, []);
  const [, page, id = ""] = hash.replace(/^#/, "").split("/");
  const signedIn = sessionStorage.getItem(STORED) !== null;
  return (
    <main>
      <header>
        <h1>
          <a href="#/">signed-and-delivered</a>
        </h1>
        {signedIn && (
          <button
            type="button"
            onClick={() => {
              sessionStorage.removeItem(STORED);
              location.reload();
            }}
          >
            Close
          </button>
        )}
      </header>
      {!signedIn ? (
        <Login />
      ) : page === "applications" ? (
        <ApplicationPage key={id} id={id} />
      ) : page === "endpoints" ? (
        <EndpointPage key={id} id={id} />
      ) : page === "messages" ? (
        <MessagePage key={id} id={id} />
      ) : (
        <Overview />
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
