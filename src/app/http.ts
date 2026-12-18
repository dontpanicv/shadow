import { Effect } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { currentUser, type User } from "../platform/auth.ts";
import { HttpError } from "../platform/errors.ts";
import type { App } from "./app.ts";

export interface RouteInput {
  readonly app: App;
  readonly request: Request;
  readonly params: Readonly<Record<string, string | undefined>>;
}
export type AuthedInput = RouteInput & { readonly user: User };
/** Who a route answers: only a signed-in person, also a person who is not signed in, or it never reads the session. */
export type RouteAuth = "required" | "optional" | "none";
type Handle = (input: RouteInput) => Promise<Response>;
/** A route's handler, which declares its `auth`: `signedIn` and `api` make `required`, `withAuth` the others. */
export type Handler = Handle & { readonly auth: RouteAuth };
export type Route = readonly [
  method: "GET" | "POST" | "PUT" | "DELETE" | "*",
  path: `/${string}`,
  handler: Handler,
  /** `share`: the route answers only on the host of `share_url`, and that host answers nothing else. */
  options?: { readonly share: true },
];

/** Registers plain `Request` → `Response` handlers on the Effect router. */
export function routes(app: App, table: readonly Route[]) {
  return HttpRouter.use((router) =>
    Effect.forEach(table, ([method, path, handler, options]) =>
      router.add(method, path, (request) =>
        Effect.gen(function* () {
          const params = yield* HttpRouter.params;
          const web = yield* HttpServerRequest.toWeb(request);
          const response = yield* Effect.promise(() =>
            onShareHost({ app, request: web }) === (options?.share === true)
              ? handler({ app, request: web, params }).catch((error: unknown) =>
                  errorResponse(error)
                )
              : Promise.resolve(new Response("Not found", { status: 404 }))
          );
          return HttpServerResponse.fromWeb(response);
        }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              console.error("request failed", error);
              return HttpServerResponse.empty({ status: 400 });
            })
          )
        )
      )
    )
  );
}

/** Whether a request came to the public host of `share_url`, which serves only public artifacts. */
export function onShareHost({
  app,
  request,
}: Pick<RouteInput, "app" | "request">): boolean {
  const { shareUrl } = app.config;
  // Bun builds the URL from the Host header, which Cloudflare's tunnel keeps.
  return (
    shareUrl !== null && new URL(request.url).host === new URL(shareUrl).host
  );
}

/** Runs `handler` for a signed-in user; others get `onSignedOut`. */
export function signedIn(
  handler: (input: AuthedInput) => Promise<Response>,
  onSignedOut: () => Response
): Handler {
  const route: Handle = async (input) => {
    const user = await currentUser(
      input.app.auth,
      input.request,
      input.app.config.allowedEmails
    );
    return user ? handler({ ...input, user }) : onSignedOut();
  };
  return Object.assign(route, { auth: "required" as const });
}

/**
 * Declares the `auth` of a route that does not use `signedIn`: one that answers without a signed-in person, or that
 * checks the person in its own way. `test/server.test.ts` lists every route that is not `required`.
 */
export function withAuth(auth: RouteAuth, handler: Handle): Handler {
  return Object.assign((input: RouteInput) => handler(input), { auth });
}

/** A JSON answer, which the browser never stores: the next person at that browser must not read it. */
export function json(body: unknown, status = 200): Response {
  return new Response(clientJson(body), {
    status,
    headers: {
      "content-type": "application/json;charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

/**
 * JSON that every client can read. Text cut inside an emoji keeps half of a UTF-16 pair, which strict decoders
 * refuse, so it becomes U+FFFD; and the line ends that `JSON.stringify` leaves, but on which some readers split an
 * event stream, are escaped.
 */
export function clientJson(body: unknown): string {
  return JSON.stringify(body, (_key, value) =>
    typeof value === "string" ? value.toWellFormed() : value
  ).replace(
    /[\u0085\u2028\u2029]/g,
    (end) => `\\u${end.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

/** Pictures, PDFs, plain text, audio, and video open in the browser. */
const INLINE_TYPES =
  /^(image\/(png|jpeg|gif|webp|avif)|application\/pdf|text\/plain|audio\/|video\/)/;

/**
 * A stored file, which the browser never stores. Other kinds download, so that an uploaded web page or SVG never runs
 * on this site.
 */
export function fileResponse(path: string, name: string): Response {
  const file = Bun.file(path);
  const inline = INLINE_TYPES.test(file.type);
  return new Response(file, {
    headers: {
      "content-type": inline ? file.type : "application/octet-stream",
      "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
}

function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) {
    return json({ error: error.message }, error.status);
  }
  console.error(error);
  return json({ error: "Something went wrong" }, 500);
}
