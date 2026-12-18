import { afterAll, expect, test } from "bun:test";
import type {
  PersistedClient,
  Persister,
} from "@tanstack/query-persist-client-core";
import { dehydrate, QueryClient } from "@tanstack/react-query";
import { SIGNED_OUT } from "./api.ts";
import { queryClient, restoreCache } from "./query.ts";

// The parts of a browser that the saved copy uses.
const before = {
  localStorage: globalThis.localStorage,
  document: globalThis.document,
};
const items = new Map<string, string>();
globalThis.localStorage = {
  getItem: (key: string) => items.get(key) ?? null,
  setItem: (key: string, value: string) => items.set(key, value),
  removeItem: (key: string) => items.delete(key),
  clear: () => items.clear(),
} as unknown as Storage;
globalThis.document = { querySelector: () => null } as unknown as Document;
afterAll(() => Object.assign(globalThis, before));

const ME = { user: { id: "alice" } };

/** A saved copy of what Alice saw, in memory. */
function savedCopy() {
  const shown = new QueryClient();
  shown.setQueryData(["me"], ME);
  let copy: PersistedClient | undefined = {
    timestamp: Date.now(),
    buster: "",
    clientState: dehydrate(shown),
  };
  const persister: Persister = {
    persistClient: (client) => {
      copy = client;
    },
    restoreClient: () => copy,
    removeClient: () => {
      copy = undefined;
    },
  };
  return { persister, saves: () => copy?.clientState.queries.length };
}

const answer = (status: number, user: string) =>
  (async () =>
    Response.json(
      { user: { id: user } },
      { status }
    )) as unknown as typeof fetch;

test("a signed-out browser shows nothing of the saved copy, which waits for its person and goes for another person", async () => {
  const { persister, saves } = savedCopy();
  items.set(SIGNED_OUT, "1");
  items.set("shadow-person", "alice");
  items.set("shadow-outbox", "{}");

  await restoreCache(persister, answer(401, ""));
  expect(queryClient.getQueryData(["me"])).toBeUndefined();
  // What the app loads while nobody is signed in does not go over the copy.
  queryClient.setQueryData(["other"], 1);
  await Bun.sleep(1);
  expect(saves()).toBe(1);
  queryClient.clear();

  await restoreCache(persister, answer(200, "alice"));
  expect(queryClient.getQueryData(["me"])).toEqual(ME);
  expect(items.has(SIGNED_OUT)).toBe(false);
  expect(items.has("shadow-outbox")).toBe(true);

  items.set(SIGNED_OUT, "1");
  await restoreCache(persister, answer(200, "bob"));
  expect(queryClient.getQueryData(["me"])).toBeUndefined();
  expect(items.has("shadow-outbox")).toBe(false);
  expect(items.get("shadow-person")).toBe("bob");
});
