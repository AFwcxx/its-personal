import { enableAutoUnmount, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChangePolling } from "../composables/useChangePolling.js";
import { useNotesStore } from "../stores/notes.js";
import { usePlannerStore } from "../stores/planner.js";
import { useSessionStore } from "../stores/session.js";

function version(value: number) {
  return new Response(JSON.stringify({ version: value }));
}

function deferredResponse() {
  let resolve!: (value: Response) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Response>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

enableAutoUnmount(afterEach);

const endpoints = [
  ["planner", usePlannerStore],
  ["notes", useNotesStore]
] as const;

describe.each(endpoints)("%s change polling", (endpoint, useStore) => {
  const getSession = () => useSessionStore();
  const fetchVersion = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.useFakeTimers();
    setActivePinia(createPinia());
    Object.assign(getSession(), { token: "active", lastActivityAt: Date.now() });
    vi.stubGlobal("fetch", fetchVersion.mockReset().mockImplementation(async () => version(1)));
  });

  afterEach(() => {
    getSession().lockLocal();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function mountPoller() {
    const store = useStore();
    const session = getSession();
    return mount({
      setup() {
        useChangePolling({ isUnlocked: () => session.isUnlocked, check: store.refreshIfChanged });
        return () => null;
      }
    });
  }

  it("keeps one request across ticks and a remount, and retries after rejection", async () => {
    const store = useStore();
    store.changeVersion = 1;
    const slow = deferredResponse();
    fetchVersion.mockReturnValueOnce(slow.promise);
    const view = mountPoller();
    await vi.advanceTimersByTimeAsync(15_000);
    view.unmount();
    mountPoller();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchVersion).toHaveBeenCalledExactlyOnceWith(`/api/${endpoint}/changes`, expect.anything());
    slow.reject(new Error("Network unavailable"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchVersion).toHaveBeenCalledTimes(2);
  });

  it("waits until visible and online, and collapses repeated resume events", async () => {
    const store = useStore();
    store.changeVersion = 1;
    const refresh = vi.spyOn(store, "refresh").mockImplementation(async () => { store.changeVersion = 2; });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    mountPoller();
    await vi.advanceTimersByTimeAsync(15_000);
    online.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchVersion).not.toHaveBeenCalled();

    online.mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchVersion).not.toHaveBeenCalled();

    fetchVersion.mockImplementationOnce(async () => version(2));
    online.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchVersion).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps one trailing resume when a check is pending, including its snapshot refresh", async () => {
    const store = useStore();
    store.changeVersion = 1;
    const slow = deferredResponse();
    fetchVersion.mockReturnValueOnce(slow.promise);
    let finishRefresh!: () => void;
    const refresh = vi.spyOn(store, "refresh").mockReturnValue(new Promise<void>((resolve) => { finishRefresh = resolve; }));
    const visibility = vi.spyOn(document, "visibilityState", "get");
    mountPoller();
    await vi.advanceTimersByTimeAsync(5_000);
    slow.resolve(version(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);

    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchVersion).toHaveBeenCalledTimes(1);
    finishRefresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchVersion).toHaveBeenCalledTimes(2);
  });

  it("loads a snapshot instead of adopting a bare version after an offline first load", async () => {
    const store = useStore();
    expect(store.changeVersion).toBeNull();
    const refresh = vi.spyOn(store, "refresh").mockResolvedValue(undefined);
    await store.refreshIfChanged();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(store.changeVersion).toBeNull();
  });

  it("does not let a delayed unauthorized response lock a new session", async () => {
    const store = useStore();
    store.changeVersion = 1;
    const session = getSession();
    const slow = deferredResponse();
    fetchVersion.mockReturnValueOnce(slow.promise);
    mountPoller();
    const lastActivity = session.lastActivityAt;
    await vi.advanceTimersByTimeAsync(5_000);
    session.lockLocal();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchVersion).toHaveBeenCalledTimes(1);

    Object.assign(session, { token: "new", lastActivityAt: lastActivity });
    await vi.advanceTimersByTimeAsync(0);
    slow.resolve(new Response(null, { status: 401 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(session.token).toBe("new");
    expect(fetchVersion).toHaveBeenCalledTimes(2);
    expect(session.lastActivityAt).toBe(lastActivity);

    fetchVersion.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(session.isUnlocked).toBe(false);
  });
});
