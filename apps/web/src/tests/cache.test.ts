import { afterEach, describe, expect, it, vi } from "vitest";
import { cachedSnapshot, updateCachedTaskNotes } from "../services/api.js";

const key = "its-personal-last-snapshot";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem(key);
});

describe("offline snapshot cache", () => {
  it("returns last planner snapshot for read-only offline use", () => {
    localStorage.setItem(key, JSON.stringify({ tasks: [], tags: [], links: [], attachments: [] }));
    expect(cachedSnapshot()).toEqual({ tasks: [], tags: [], links: [], attachments: [] });
  });

  it("updates only the acknowledged task's note without advancing the snapshot version", () => {
    const tasks = [{ id: "task-1", notes: "Old", title: "Cached title" }, { id: "task-2", notes: "Unrelated" }];
    const snapshot = { tasks, tags: [], links: [], attachments: [], changeVersion: 7 };
    localStorage.setItem(key, JSON.stringify(snapshot));

    updateCachedTaskNotes("task-1", "");
    updateCachedTaskNotes("missing", "Not a whole task");

    expect(cachedSnapshot()).toEqual({ ...snapshot, tasks: [{ ...tasks[0], notes: "" }, tasks[1]] });
  });

  it("treats invalid cache data as missing and leaves it alone", () => {
    localStorage.setItem(key, "{");
    expect(cachedSnapshot()).toBeNull();
    updateCachedTaskNotes("task-1", "New");
    expect(localStorage.getItem(key)).toBe("{");
  });

  it("does not throw when cache storage rejects the update", () => {
    localStorage.setItem(key, JSON.stringify({ tasks: [{ id: "task-1", notes: "Old" }] }));
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("Full", "QuotaExceededError"); });
    expect(() => updateCachedTaskNotes("task-1", "New")).not.toThrow();
    expect(write).toHaveBeenCalledOnce();
    expect(cachedSnapshot()?.tasks[0]?.notes).toBe("Old");
  });
});
