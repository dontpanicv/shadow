import { expect, test } from "bun:test";
import { dirname, join, relative } from "node:path";
import { Glob } from "bun";
import { allRoutes } from "../src/app/routes.ts";

const SOURCE = join(import.meta.dir, "../src");
/** Modules in dependency order: a module may use only the modules before it. */
const MODULES = [
  "accounts",
  "companies",
  "llm",
  "integrations",
  "artifacts",
  "browser",
  "sources",
  "notifications",
  "threads",
  "search",
  "routines",
  "reminders",
  "agenda",
  "intake",
  "linear",
  "feedback",
  "slack",
  "mcp",
];
/** The files of a module that route or render; the other files are its service. */
const UI_FILES = new Set(["web.ts", "api.ts", "pages.ts"]);
/** What other modules may render from a module, next to its entry file. */
const SHARED_UI_FILES = new Set(["pages.ts"]);
/** The route helpers that module routes and pages use. */
const ROUTE_KIT = new Set(["app/http.ts", "app/web.ts", "app/api.ts"]);

test("modules import only what the module rules allow", async () => {
  const violations: string[] = [];
  for await (const file of new Glob("**/*.ts").scan(SOURCE)) {
    if (file.endsWith(".test.ts")) {
      continue;
    }
    const text = await Bun.file(join(SOURCE, file)).text();
    for (const [, specifier] of text.matchAll(/from "(\.[^"]+)"/g)) {
      const target = relative(SOURCE, join(SOURCE, dirname(file), specifier!));
      if (!(target.startsWith("..") || allowed(file, target))) {
        violations.push(`${file} imports ${target}`);
      }
    }
  }
  expect(violations).toEqual([]);
});

function allowed(file: string, target: string): boolean {
  if (file === "main.ts" || file === "app/routes.ts") {
    return true;
  }
  if (target.startsWith("platform/")) {
    return true;
  }
  if (file.startsWith("platform/")) {
    return false;
  }
  if (file === "app/app.ts") {
    return isServiceFile(target);
  }
  if (ROUTE_KIT.has(file)) {
    return ROUTE_KIT.has(target) || target === "app/app.ts";
  }
  const [module, name] = file.split("/") as [string, string];
  const [targetModule, targetName] = target.split("/") as [string, string];
  const ui = UI_FILES.has(name);
  if (targetModule === "app") {
    return ui && ROUTE_KIT.has(target);
  }
  if (targetModule === module) {
    return ui || !UI_FILES.has(targetName);
  }
  if (MODULES.indexOf(targetModule) >= MODULES.indexOf(module)) {
    return false;
  }
  return (
    targetName === `${targetModule}.ts` ||
    (ui && SHARED_UI_FILES.has(targetName))
  );
}

function isServiceFile(path: string): boolean {
  const [module, name] = path.split("/") as [string, string];
  return MODULES.includes(module) && !UI_FILES.has(name);
}

test("the rules catch a module that reaches past its neighbours", () => {
  expect(allowed("companies/companies.ts", "threads/threads.ts")).toBe(false);
  expect(allowed("threads/threads.ts", "companies/companies.ts")).toBe(true);
  expect(allowed("search/search.ts", "threads/pages.ts")).toBe(false);
  expect(allowed("artifacts/web.ts", "companies/pages.ts")).toBe(true);
  expect(allowed("routines/api.ts", "llm/web.ts")).toBe(false);
  expect(allowed("llm/llm.ts", "app/web.ts")).toBe(false);
  expect(allowed("platform/auth.ts", "companies/companies.ts")).toBe(false);
  expect(allowed("app/app.ts", "search/embedder.ts")).toBe(true);
  expect(allowed("app/app.ts", "search/web.ts")).toBe(false);
});

const WEB = join(import.meta.dir, "../web");
/**
 * The web app's modules, in the same order as the server's, and `settings`, which shows sections of several. `app/`
 * holds the API client, the browser's copy of the data, and the router; `ui/` the design system.
 */
const WEB_MODULES = [
  "accounts",
  "companies",
  "llm",
  "integrations",
  "artifacts",
  "notifications",
  "threads",
  "search",
  "routines",
  "agenda",
  "intake",
  "linear",
  "feedback",
  "slack",
  "settings",
];

test("the web app's modules import only the modules before them, app/, and ui/", async () => {
  const violations: string[] = [];
  for await (const file of new Glob("**/*.{ts,tsx}").scan(WEB)) {
    const text = await Bun.file(join(WEB, file)).text();
    for (const [, specifier] of text.matchAll(/from "(\.[^"]+)"/g)) {
      const target = relative(WEB, join(WEB, dirname(file), specifier!));
      if (!webAllowed(file, target)) {
        violations.push(`${file} imports ${target}`);
      }
    }
  }
  expect(violations).toEqual([]);
});

function webAllowed(file: string, target: string): boolean {
  // The web app never imports the server's code; it knows the server through the JSON API. It bundles the files of
  // `public/`, as `index.html` does.
  if (target.startsWith("..")) {
    return target.startsWith("../public/");
  }
  const [area] = file.split("/") as [string];
  const [targetArea] = target.split("/") as [string];
  if (
    file === "main.tsx" ||
    file === "app/router.tsx" ||
    area === targetArea ||
    targetArea === "ui"
  ) {
    return true;
  }
  if (area === "ui" || area === "app") {
    return false;
  }
  return (
    targetArea === "app" ||
    WEB_MODULES.indexOf(targetArea) < WEB_MODULES.indexOf(area)
  );
}

test("the web rules catch a module that reaches past its neighbours", () => {
  expect(webAllowed("threads/pages.tsx", "companies/shell.tsx")).toBe(true);
  expect(webAllowed("companies/shell.tsx", "threads/data.ts")).toBe(false);
  expect(webAllowed("ui/components.tsx", "app/api.ts")).toBe(false);
  expect(webAllowed("app/query.ts", "ui/toast.tsx")).toBe(true);
  expect(webAllowed("threads/data.ts", "../src/threads/threads.ts")).toBe(
    false
  );
});

test("every route declares its auth, and only these answer a person who is not signed in", () => {
  expect(
    allRoutes
      .filter(([, , handler]) => handler.auth !== "required")
      .map(([method, path, handler]) => `${handler.auth} ${method} ${path}`)
      .sort()
  ).toEqual([
    // The web app's own files and page, which hold no data.
    "none GET /",
    "none GET /.well-known/oauth-authorization-server",
    "none GET /.well-known/oauth-authorization-server/api/auth",
    "none GET /.well-known/oauth-protected-resource",
    "none GET /.well-known/oauth-protected-resource/mcp",
    "none GET /app/*",
    "none GET /assets/*",
    "none GET /c/*",
    "none GET /companies/new",
    "none GET /consent",
    "none GET /login",
    "none GET /mcp/skill.md",
    "none GET /settings",
    // better-auth's sign-in, and a public artifact's link.
    "optional * /api/auth/*",
    "optional GET /:artifact",
    "optional GET /:artifact/content",
    "optional GET /a/:artifact",
    "optional GET /a/:artifact/content",
    "optional POST /:artifact/rpc",
    "optional POST /a/:artifact/rpc",
  ]);
});
