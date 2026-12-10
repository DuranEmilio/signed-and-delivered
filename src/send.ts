import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isPublic } from "./addresses.ts";

export type Address = { address: string; family: number };

/** What came back from one request. */
export type Outcome = {
  /** The status of the response. `null` when there was none. */
  status: number | null;
  /** Why there was no response. */
  error: string | null;
  /** The first bytes of the response body. */
  response: string | null;
  /** Milliseconds the endpoint asked to wait, from `retry-after`. */
  retryAfter: number | null;
  /** Milliseconds the attempt took. */
  duration: number;
};

export type SendOptions = {
  /** Milliseconds for the whole request: to resolve, connect, send and read the answer. */
  timeout: number;
  /** Accept `http` and refuse no address. For development and tests. */
  allowInsecure: boolean;
  /** Resolves a name to all its addresses. */
  resolve?: (host: string) => Promise<Address[]>;
  /** Certificate authorities to trust besides the system's. */
  ca?: string;
};

const KEPT = 1024; // bytes of the response that are read and stored

/** The `v1` signature of Standard Webhooks, as it goes in the header. */
export function sign(
  secret: string,
  id: string,
  timestamp: number,
  body: string,
) {
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const mac = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`);
  return `v1,${mac.digest("base64")}`;
}

/** The host of a URL as a name or an address, without the brackets of IPv6. */
const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");

/** Why a URL cannot be an endpoint, or `undefined` when it can. */
export function refusal(url: string, allowInsecure: boolean) {
  if (!URL.canParse(url)) return "is not a URL";
  const parsed = new URL(url);
  const secure = parsed.protocol === "https:";
  if (!secure && !(allowInsecure && parsed.protocol === "http:")) {
    return "must be https";
  }
  if (parsed.username || parsed.password) {
    return "must not carry a user or a password";
  }
  const host = hostOf(parsed);
  if (!allowInsecure && isIP(host) && !isPublic(host)) {
    return "names an address that is not public";
  }
}

function retryAfter(value: string | null) {
  if (!value) return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(value) - Date.now();
  return ms > 0 ? ms : null; // NaN is not > 0
}

/** The first bytes of a response. The rest is not read. */
async function head(response: Response) {
  const chunks: Uint8Array[] = [];
  const reader = response.body?.getReader();
  try {
    for (let size = 0; reader && size < KEPT;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } catch {
    // The status already arrived: a body that breaks or stalls does not change the outcome
  }
  reader?.cancel().catch(() => {});
  const text = Buffer.concat(chunks).subarray(0, KEPT).toString("utf8");
  return text.replaceAll("\0", ""); // PostgreSQL text cannot hold a zero byte
}

/**
 * Makes one signed request and says what came back. It never throws: every way of failing
 * is an outcome.
 */
export async function send(
  message: {
    url: string;
    /** One signature goes out per secret. */
    secrets: string[];
    id: string;
    body: string;
    /** Aborts the request from outside. */
    signal?: AbortSignal;
  },
  { timeout, allowInsecure, resolve, ca }: SendOptions,
): Promise<Outcome> {
  const started = performance.now();
  const outcome = (result: Partial<Outcome>): Outcome => ({
    status: null,
    error: null,
    response: null,
    retryAfter: null,
    ...result,
    duration: Math.round(performance.now() - started),
  });

  const reason = refusal(message.url, allowInsecure);
  if (reason) return outcome({ error: `url ${reason}` });
  const url = new URL(message.url);
  const host = hostOf(url);
  const named = isIP(host) === 0;

  const signals = [AbortSignal.timeout(timeout)];
  if (message.signal) signals.push(message.signal);
  const deadline = AbortSignal.any(signals);
  const late = () =>
    outcome({ error: message.signal?.aborted ? "aborted" : "timeout" });

  let addresses: Address[] = [{ address: host, family: isIP(host) }];
  if (named) {
    try {
      addresses = await Promise.race([
        (resolve ?? ((name) => lookup(name, { all: true })))(host),
        new Promise<never>((_, reject) =>
          deadline.addEventListener("abort", () => reject(deadline.reason), {
            once: true,
          }),
        ),
      ]);
    } catch (error) {
      if (deadline.aborted) return late();
      return outcome({ error: `name not resolved: ${describe(error)}` });
    }
    if (addresses.length === 0) return outcome({ error: "name not resolved" });
  }
  // Every address of the name has to be public, not only the one that will be used
  const refused = addresses.find(({ address }) => !isPublic(address));
  if (refused && !allowInsecure) {
    return outcome({ error: `address refused: ${refused.address}` });
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "signed-and-delivered/0.1",
    "webhook-id": message.id,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": message.secrets
      .map((secret) => sign(secret, message.id, timestamp, message.body))
      .join(" "),
  };
  // The request goes to an address that was checked, with the name in `Host` and in the
  // TLS handshake. The name is not resolved again, so it cannot answer something else now.
  if (named) headers.host = url.host;

  let error = "no address";
  for (const { address, family } of addresses) {
    const pinned = new URL(url);
    pinned.hostname = family === 6 ? `[${address}]` : address;
    try {
      const response = await fetch(pinned, {
        method: "POST",
        headers,
        body: message.body,
        tls: named ? { ca, serverName: host } : { ca },
        proxy: false,
        redirect: "manual", // a redirect could point anywhere
        signal: deadline,
      });
      return outcome({
        status: response.status,
        response: await head(response),
        retryAfter: retryAfter(response.headers.get("retry-after")),
      });
    } catch (failure) {
      if (deadline.aborted) return late();
      error = describe(failure); // and the next address is tried
    }
  }
  return outcome({ error });
}

const describe = (error: unknown) =>
  (error as { code?: string }).code ??
  (error instanceof Error ? error.message : String(error));
