/**
 * Storage factory. Turso when TURSO_DATABASE_URL + TURSO_AUTH_TOKEN are set,
 * otherwise the JSONL dev fallback (DEV_STORE_PATH, default
 * data/flowlock.jsonl) — the UI shows a banner when the fallback is active.
 */

import { devStorePath, storageMode, tursoAuthToken, tursoDatabaseUrl, type StorageMode } from "./config";
import { JsonlStore } from "./store/jsonl";
import { TursoStore } from "./store/turso";
import type { Store } from "./store/types";

export { devStorePath, storageMode };
export type { StorageMode };

const cache = new Map<string, Store>();

export function getStore(): Store {
  const mode = storageMode();
  if (mode === "turso") {
    const databaseUrl = tursoDatabaseUrl() as string;
    const authToken = tursoAuthToken() as string;
    const key = `turso:${databaseUrl}`;
    let store = cache.get(key);
    if (store === undefined) {
      store = new TursoStore(databaseUrl, authToken);
      cache.set(key, store);
    }
    return store;
  }
  const filePath = devStorePath();
  const key = `jsonl:${filePath}`;
  let store = cache.get(key);
  if (store === undefined) {
    store = new JsonlStore(filePath);
    cache.set(key, store);
  }
  return store;
}

/** For tests: drop cached stores (e.g. after changing env vars). */
export function resetStores(): void {
  cache.clear();
}
