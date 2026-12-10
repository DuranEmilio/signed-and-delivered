import { timingSafeEqual } from "node:crypto";
import { Problem, type Service } from "./service.ts";

const LIMIT = 256 * 1024; // bytes of a request body

type Handler = (context: {
  params: Record<string, string>;
  query: URLSearchParams;
  /** The request body as JSON. */
  body: () => Promise<unknown>;
  request: Request;
}) => unknown;

const digest = (value: string) =>
  new Bun.CryptoHasher("sha256").update(value).digest();

const problem = ({ status, code, message }: Problem) =>
  Response.json({ error: { code, message } }, { status });

/** The HTTP API over a service: a function from a request to its response. */
export function createApi(
  service: Service,
  apiKey: string,
  onError: (error: unknown) => void = console.error,
) {
  const expected = digest(apiKey);
  const page = (query: URLSearchParams) => ({
    limit: query.has("limit") ? Number(query.get("limit")) : undefined,
    before: query.get("before") ?? undefined,
  });

  // What each handler returns is the JSON of the response. A `Response` goes out as it is.
  const routes: [method: string, path: string, handler: Handler][] = [
    [
      "POST",
      "/api/applications",
      async ({ body }) =>
        created(await service.createApplication(await body())),
    ],
    [
      "GET",
      "/api/applications",
      ({ query }) => service.listApplications(page(query)),
    ],
    [
      "GET",
      "/api/applications/:app",
      ({ params }) => service.getApplication(params.app!),
    ],
    [
      "DELETE",
      "/api/applications/:app",
      async ({ params }) => gone(await service.deleteApplication(params.app!)),
    ],
    [
      "POST",
      "/api/applications/:app/endpoints",
      async ({ params, body }) =>
        created(await service.createEndpoint(params.app!, await body())),
    ],
    [
      "GET",
      "/api/applications/:app/endpoints",
      ({ params }) => service.listEndpoints(params.app!),
    ],
    [
      "GET",
      "/api/endpoints/:endpoint",
      ({ params }) => service.getEndpoint(params.endpoint!),
    ],
    [
      "PATCH",
      "/api/endpoints/:endpoint",
      async ({ params, body }) =>
        service.updateEndpoint(params.endpoint!, await body()),
    ],
    [
      "DELETE",
      "/api/endpoints/:endpoint",
      async ({ params }) =>
        gone(await service.deleteEndpoint(params.endpoint!)),
    ],
    [
      "POST",
      "/api/endpoints/:endpoint/rotate",
      ({ params }) => service.rotate(params.endpoint!),
    ],
    [
      "GET",
      "/api/endpoints/:endpoint/deliveries",
      ({ params, query }) =>
        service.listDeliveries(params.endpoint!, {
          ...page(query),
          state: query.get("state") ?? undefined,
        }),
    ],
    [
      "POST",
      "/api/applications/:app/messages",
      async ({ params, body, request }) => {
        const key = request.headers.get("idempotency-key") ?? undefined;
        const result = await service.createMessage(
          params.app!,
          await body(),
          key,
        );
        return Response.json(result.message, {
          status: result.created ? 201 : 200,
        });
      },
    ],
    [
      "GET",
      "/api/applications/:app/messages",
      ({ params, query }) => service.listMessages(params.app!, page(query)),
    ],
    [
      "GET",
      "/api/messages/:message",
      ({ params }) => service.getMessage(params.message!),
    ],
    [
      "POST",
      "/api/messages/:message/resend",
      async ({ params, body }) => {
        await service.resend(params.message!, await body());
        return new Response(null, { status: 202 });
      },
    ],
    ["GET", "/api/stats", () => service.stats()],
  ];
  const created = (value: unknown) => Response.json(value, { status: 201 });
  const gone = (_: unknown) => new Response(null, { status: 204 });
  const table = routes.map(([method, path, handler]) => ({
    method,
    parts: path.split("/"),
    handler,
  }));

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/health") {
        await service.health();
        return Response.json({ ok: true });
      }
      if (!url.pathname.startsWith("/api/")) {
        throw new Problem(404, "not_found", "no such route");
      }
      // Both sides are hashed first: the comparison takes the same time whatever was sent
      const [scheme, given = ""] = (
        request.headers.get("authorization") ?? ""
      ).split(" ");
      if (scheme !== "Bearer" || !timingSafeEqual(digest(given), expected)) {
        throw new Problem(
          401,
          "unauthorized",
          "the API key is missing or wrong",
        );
      }

      const parts = url.pathname.split("/");
      for (const route of table) {
        if (
          route.method !== request.method ||
          route.parts.length !== parts.length
        )
          continue;
        const params: Record<string, string> = {};
        const matches = route.parts.every((part, index) => {
          if (!part.startsWith(":")) return part === parts[index];
          params[part.slice(1)] = decodeURIComponent(parts[index]!);
          return parts[index] !== "";
        });
        if (!matches) continue;

        const result = await route.handler({
          params,
          query: url.searchParams,
          request,
          async body() {
            if (Number(request.headers.get("content-length")) > LIMIT) {
              throw new Problem(
                413,
                "too_large",
                "the body is larger than 256 KiB",
              );
            }
            const text = await request.text();
            if (Buffer.byteLength(text) > LIMIT) {
              throw new Problem(
                413,
                "too_large",
                "the body is larger than 256 KiB",
              );
            }
            try {
              return JSON.parse(text);
            } catch {
              throw new Problem(400, "invalid", "the body is not JSON");
            }
          },
        });
        return result instanceof Response ? result : Response.json(result);
      }
      throw new Problem(404, "not_found", "no such route");
    } catch (error) {
      if (error instanceof Problem) return problem(error);
      if (error instanceof URIError)
        return problem(new Problem(400, "invalid", "the path is not valid"));
      onError(error);
      return problem(
        new Problem(500, "internal", "something failed on our side"),
      );
    }
  };
}
