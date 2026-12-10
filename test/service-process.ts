// The workers of the service in a process of their own, for the tests that kill them.
import { SQL } from "bun";
import { createService } from "../src/service.ts";

const sql = new SQL(process.env.DATABASE_URL!, { max: 5 });
const service = createService({
  sql,
  allowInsecure: true,
  schedule: JSON.parse(process.env.SCHEDULE ?? "[100, 100, 100]"),
  timeout: 2000,
  rescueEvery: 1000,
});
service.work({
  lease: Number(process.env.LEASE ?? 600),
  concurrency: Number(process.env.CONCURRENCY ?? 10),
  pollInterval: 50,
  onError: () => {},
});
