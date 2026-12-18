import { createAsyncStoragePersister } from "@tanstack/query-async-storage-persister";
import {
  type Persister,
  persistQueryClientRestore,
  persistQueryClientSubscribe,
} from "@tanstack/query-persist-client-core";
import { MutationCache, QueryClient } from "@tanstack/react-query";
import { del, get, set } from "idb-keyval";
import { showError } from "../ui/toast.tsx";
import { SIGNED_OUT, signedOut } from "./api.ts";

const WEEK = 7 * 24 * 60 * 60 * 1000;

/**
 * The browser's copy of everything the app loaded. The collections of each module keep their rows in it, and it is
 * saved in IndexedDB, so the app opens on what it showed last and then brings it up to date.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { gcTime: WEEK, networkMode: "offlineFirst" },
  },
  mutationCache: new MutationCache({ onError: showError }),
});

const persister = createAsyncStoragePersister({
  storage: { getItem: get, setItem: set, removeItem: del },
  key: "shadow",
});

/**
 * Loads the saved copy before the app shows anything, then saves every change to it. After a session ended or a
 * sign-in started, Shadow first says whose session this is (`confirmPerson`). Signed out, the app gets nothing of the
 * copy and saves nothing over it: the copy waits in IndexedDB for its person.
 */
export async function restoreCache(
  saved: Persister = persister,
  fetch: typeof globalThis.fetch = globalThis.fetch
): Promise<void> {
  // The address of the app's script holds a hash of the whole build: a new build drops the copy of an older one.
  const buster =
    document.querySelector<HTMLScriptElement>('script[type="module"]')?.src ??
    "";
  await persistQueryClientRestore({
    queryClient,
    persister: saved,
    maxAge: WEEK,
    buster,
  }).catch(() => undefined);
  await confirmPerson(saved, fetch);
  if (signedOut()) {
    queryClient.clear();
    return;
  }
  persistQueryClientSubscribe({ queryClient, persister: saved, buster });
}

/** The id of the person whose copy and outbox this browser keeps. */
const PERSON = "shadow-person";

/**
 * After a session ended or a sign-in started, asks Shadow whose session this is. The same person keeps the copy and the
 * outbox, which sends again; for another person, the browser forgets both first. Signed out or offline, it waits.
 */
async function confirmPerson(
  saved: Persister,
  fetch: typeof globalThis.fetch
): Promise<void> {
  if (!signedOut()) {
    return;
  }
  const response = await fetch("/api/v1/me").catch(() => null);
  if (!response?.ok) {
    return;
  }
  const { user } = (await response.json()) as { user: { id: string } };
  // A copy from before this tag has the person it showed; a copy of nobody known is forgotten.
  const owner =
    localStorage.getItem(PERSON) ??
    queryClient.getQueryData<{ user: { id: string } }>(["me"])?.user.id;
  if (owner !== user.id) {
    await clearCache(saved);
  }
  localStorage.setItem(PERSON, user.id);
  localStorage.removeItem(SIGNED_OUT);
}

/** Forgets everything, as at sign-out: another person may use this browser next. */
export async function clearCache(saved: Persister = persister): Promise<void> {
  // Also the outbox of messages not sent yet, and the page the app opens on.
  localStorage.clear();
  queryClient.clear();
  await saved.removeClient();
}
