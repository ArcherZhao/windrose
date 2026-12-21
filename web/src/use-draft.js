import { useSyncExternalStore } from "react";

const identity = value => value;

// Select a primitive or an existing immutable reference. The selected result
// remains identical when unrelated fields or another draft change.
export function useDraftValue(store, key, select = identity) {
  return useSyncExternalStore(
    listener => store.subscribeKey(key, listener),
    () => select(store.get(key)),
  );
}
