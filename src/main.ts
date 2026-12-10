import { SQL } from "bun";
import { createApi } from "./http.ts";
import panel from "./panel/index.html";
import { createService } from "./service.ts";

const { DATABASE_URL, API_KEY } = Bun.env;
if (!DATABASE_URL) throw new Error("DATABASE_URL is required");
if (!API_KEY || API_KEY.length < 32) {
  throw new Error("API_KEY is required, and must have 32 characters or more");
}
const whole = (name: string, fallback: number) => {
  const value = Number(Bun.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a whole number, 1 or more`);
  }
  return value;
};
const allowInsecure = Bun.env.ALLOW_INSECURE_ENDPOINTS === "1";
if (allowInsecure) {
  console.warn(
    "ALLOW_INSECURE_ENDPOINTS is on: http URLs are accepted and no address is refused. For development only.",
  );
}

// Everything is read before anything is opened, so a wrong value stops the start
const port = whole("PORT", 3000);
const concurrency = whole("CONCURRENCY", 10);
const retentionDays = whole("RETENTION_DAYS", 30);

const sql = new SQL(DATABASE_URL);
const service = createService({ sql, allowInsecure, retentionDays });
await service.migrate();
const worker = service.work({ concurrency });
const server = Bun.serve({
  port,
  development: false,
  // The API answers 413 above 256 KiB. This stops a body that never says its size
  maxRequestBodySize: 1024 * 1024,
  routes: { "/": panel },
  fetch: createApi(service, API_KEY),
});
console.log(`signed-and-delivered is listening on ${server.url}`);

let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    await server.stop();
    // Waits for the attempts on their way, which the request limit keeps short
    await worker.stop();
    await sql.close();
    process.exit(0);
  });
}
