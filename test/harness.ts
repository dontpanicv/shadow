import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { serializeSignedCookie } from "better-call";
import { HttpRouter } from "effect/http";
import { type App, closeApp, createApp } from "../src/app/app.ts";
import { routes } from "../src/app/http.ts";
import { allRoutes } from "../src/app/routes.ts";
import type { Connector } from "../src/integrations/integrations.ts";
import type { SlackBotOptions } from "../src/integrations/slack-bot.ts";
import { Secrets } from "../src/platform/secrets.ts";

export interface CallOptions {
  method?: string;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export type TestApp = Awaited<ReturnType<typeof startTestApp>>;

/**
 * A Shadow server in a temporary folder with the faux LLM provider; alice, bob, and eve may sign in.
 *
 * @example
 * const shadow = await startTestApp();
 * const alice = await shadow.signIn("Alice", "alice@example.com");
 * const me = await shadow.call("/api/v1/me", { token: alice });
 * await shadow.close();
 */
export async function startTestApp(
  setup: {
    readonly catalog?: readonly Connector[];
    readonly slack?: SlackBotOptions;
  } = {}
) {
  const faux = fauxProvider();
  const model = faux.getModel();
  const dataDirectory = await mkdtemp(join(tmpdir(), "shadow-"));
  const app: App = await createApp(
    {
      configDirectory: dataDirectory,
      dataDirectory,
      host: "127.0.0.1",
      port: 0,
      baseUrl: "http://shadow.test",
      shareUrl: "http://share.shadow.test",
      allowedEmails: [
        "alice@example.com",
        "bob@example.com",
        "eve@example.com",
      ],
      google: {
        clientId: "test-client.apps.googleusercontent.com",
        clientSecret: "test-secret",
      },
      sources: [],
      gitToken: null,
    },
    { provider: faux.provider, name: "Test model", defaultModel: model.id },
    Secrets.forTests(),
    null,
    setup.catalog,
    setup.slack
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes(app, allRoutes), {
    disableLogger: true,
  });

  /** A request to the server; `token` is a session's, which goes as the signed cookie that a browser sends. */
  async function call(
    path: string,
    options: CallOptions = {}
  ): Promise<Response> {
    const headers = new Headers(options.headers);
    if (options.token) {
      headers.set("cookie", await sessionCookie(options.token));
    }
    if (options.body !== undefined) {
      headers.set("content-type", "application/json");
    }
    return handler(
      new Request(`http://shadow.test${path}`, {
        method: options.method ?? (options.body === undefined ? "GET" : "POST"),
        headers,
        body:
          options.body === undefined ? undefined : JSON.stringify(options.body),
      })
    );
  }

  /** What a Google sign-in does after Google confirms the email: makes the user on first sign-in, then a session. */
  async function signIn(name: string, email: string): Promise<string> {
    const { internalAdapter } = await app.auth.$context;
    const user =
      (await internalAdapter.findUserByEmail(email))?.user ??
      (await internalAdapter.createUser(
        { name, email, emailVerified: true },
        { method: "oauth", oauth: { providerId: "google" } }
      ));
    return (await internalAdapter.createSession(user.id)).token;
  }

  /** The session cookie value for a token, signed as better-auth signs it. */
  async function signedCookie(token: string): Promise<string> {
    const { secret } = await app.auth.$context;
    return (await serializeSignedCookie("", token, secret)).slice(1);
  }

  /** The `cookie` header a browser sends for a signed-in session. */
  function sessionCookie(token: string): Promise<string> {
    return cookieOf(app, token);
  }

  async function close(): Promise<void> {
    await dispose();
    await closeApp(app);
    await rm(dataDirectory, { recursive: true, force: true });
  }

  return {
    app,
    dataDirectory,
    faux,
    model,
    handler,
    call,
    signIn,
    signedCookie,
    sessionCookie,
    close,
  };
}

/** The `cookie` header of a session token for an app, signed as better-auth signs it. */
export async function cookieOf(app: App, token: string): Promise<string> {
  const { secret } = await app.auth.$context;
  const signed = await serializeSignedCookie("", token, secret);
  return `better-auth.session_token=${signed.slice(1)}`;
}

export function cookies(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}

export async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean
): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = await read();
    if (done(value)) {
      return value;
    }
    await Bun.sleep(20);
  }
  throw new Error("Timed out");
}

/** A faux model's call of a namespaced tool, which the model reaches only through a codemode script. */
export function scriptCall(name: string, args: object) {
  return fauxToolCall("codemode", {
    code: `text(await tools.${name}(${JSON.stringify(args)}));`,
  });
}
