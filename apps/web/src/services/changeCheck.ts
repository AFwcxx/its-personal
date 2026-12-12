import { useSessionStore } from "../stores/session.js";

const pendingChecks = new WeakMap<object, Promise<void>>();

export function refreshOnChange(
  store: { changeVersion: number | null; refresh: () => Promise<void> },
  loadVersion: () => Promise<number>,
  canPoll: () => boolean
): Promise<void> {
  const pending = pendingChecks.get(store);
  if (pending) return pending;

  const session = useSessionStore();
  if (!session.isUnlocked || !canPoll()) return Promise.resolve();
  const token = session.token;
  const check = (async () => {
    const version = await loadVersion();
    if (session.token !== token || !session.isUnlocked || !canPoll()) return;
    // A version without a snapshot is not a baseline (for example, after an offline first load).
    if (version !== store.changeVersion) await store.refresh();
  })().finally(() => pendingChecks.delete(store));
  pendingChecks.set(store, check);
  return check;
}
