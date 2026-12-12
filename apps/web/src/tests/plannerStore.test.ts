import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Subtask, Task } from "@its-personal/shared";
import { cachedSnapshot, loadPlannerChangeVersion, loadSnapshot, plannerApi } from "../services/api.js";
import { clearPendingOperations, pendingOperations, savePendingOperation, saveCompactedPendingOperation } from "../services/offline.js";
import * as offline from "../services/offline.js";
import { usePlannerStore } from "../stores/planner.js";
import { useSessionStore } from "../stores/session.js";

vi.mock("../services/api.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/api.js")>(),
  loadSnapshot: vi.fn(async () => ({ tasks: [], subtasks: [], tags: [], links: [], attachments: [] })),
  loadPlannerChangeVersion: vi.fn(async () => 0),
  cachedSnapshot: vi.fn(() => null),
  plannerApi: {
    completeTask: vi.fn(),
    createSubtask: vi.fn(),
    updateTask: vi.fn(),
    updateSubtask: vi.fn(),
    reorderSubtasks: vi.fn()
  }
}));

const subtask = (patch: Partial<Subtask>): Subtask => ({
  id: patch.id ?? "subtask",
  taskId: patch.taskId ?? "task",
  title: patch.title ?? "Subtask",
  completedAt: patch.completedAt ?? null,
  order: patch.order ?? 1000,
  createdAt: patch.createdAt ?? "2026-05-21T00:00:00.000Z",
  updatedAt: patch.updatedAt ?? "2026-05-21T00:00:00.000Z",
  deletedAt: patch.deletedAt ?? null
});

const task = (patch: Partial<Task>): Task => ({
  id: patch.id ?? "task",
  title: patch.title ?? "Task",
  parentId: patch.parentId ?? null,
  dueDate: patch.dueDate ?? "2026-05-21",
  recurrenceDate: patch.recurrenceDate ?? null,
  completedAt: patch.completedAt ?? null,
  pinned: patch.pinned ?? false,
  subtasksCollapsed: patch.subtasksCollapsed ?? false,
  tagId: patch.tagId ?? null,
  tagIds: patch.tagIds ?? [],
  notes: patch.notes ?? "",
  recurrence: patch.recurrence ?? { type: "none" },
  order: patch.order ?? 1000,
  createdAt: patch.createdAt ?? "2026-05-21T00:00:00.000Z",
  updatedAt: patch.updatedAt ?? "2026-05-21T00:00:00.000Z",
  deletedAt: patch.deletedAt ?? null
});

describe("planner store subtask ordering", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("creates the next subtask before the current optimistic sibling order", async () => {
    vi.useFakeTimers();
    const planner = usePlannerStore();
    const first = subtask({ id: "first", order: 1000 });
    const second = subtask({ id: "second", order: 2000 });
    const created = subtask({ id: "third", title: "Third", order: 0 });
    vi.mocked(plannerApi.reorderSubtasks).mockResolvedValue([second, first]);
    vi.mocked(plannerApi.createSubtask).mockResolvedValue(created);
    planner.subtasks = [first, second];

    planner.reorderSubtasks([second, first]);
    await planner.createSubtask("task", "Third");
    await vi.advanceTimersByTimeAsync(250);

    expect(plannerApi.createSubtask).toHaveBeenCalledWith({ taskId: "task", title: "Third", order: 0 });
  });

  it("coalesces rapid subtask reorders into the latest list-level sync", async () => {
    vi.useFakeTimers();
    const planner = usePlannerStore();
    const first = subtask({ id: "first", order: 1000 });
    const second = subtask({ id: "second", order: 2000 });
    const third = subtask({ id: "third", order: 3000 });
    vi.mocked(plannerApi.reorderSubtasks).mockResolvedValue([third, second, first]);
    planner.subtasks = [first, second, third];

    planner.reorderSubtasks([second, first, third]);
    planner.reorderSubtasks([third, second, first]);
    await vi.advanceTimersByTimeAsync(250);

    expect(plannerApi.reorderSubtasks).toHaveBeenCalledTimes(1);
    expect(plannerApi.reorderSubtasks).toHaveBeenCalledWith("task", { orderedIds: ["third", "second", "first"] });
  });

  it("sends the latest subtask order again after an older in-flight reorder finishes", async () => {
    vi.useFakeTimers();
    const planner = usePlannerStore();
    const first = subtask({ id: "first", order: 1000 });
    const second = subtask({ id: "second", order: 2000 });
    const third = subtask({ id: "third", order: 3000 });
    const responses: Array<(subtasks: Subtask[]) => void> = [];
    vi.mocked(plannerApi.reorderSubtasks).mockImplementation(() => new Promise((resolve) => responses.push(resolve)));
    planner.subtasks = [first, second, third];

    planner.reorderSubtasks([second, first, third]);
    await vi.advanceTimersByTimeAsync(250);
    planner.reorderSubtasks([third, second, first]);

    expect(plannerApi.reorderSubtasks).toHaveBeenCalledTimes(1);
    expect(plannerApi.reorderSubtasks).toHaveBeenNthCalledWith(1, "task", { orderedIds: ["second", "first", "third"] });

    responses[0]!([second, first, third]);
    await vi.advanceTimersByTimeAsync(0);

    expect(plannerApi.reorderSubtasks).toHaveBeenCalledTimes(2);
    expect(plannerApi.reorderSubtasks).toHaveBeenNthCalledWith(2, "task", { orderedIds: ["third", "second", "first"] });
  });

  it("keeps reordered subtasks when a completion response returns stale order", async () => {
    const planner = usePlannerStore();
    const first = subtask({ id: "first", order: 1000 });
    const second = subtask({ id: "second", order: 2000 });
    vi.mocked(plannerApi.updateSubtask).mockImplementation(async (id, patch) => subtask({
      id,
      ...patch,
      order: id === "second" ? 2000 : 1000
    }));
    planner.subtasks = [first, second];
    planner.subtasks = planner.subtasks.map((candidate) => candidate.id === "second" ? { ...candidate, order: 1000 } : { ...candidate, order: 2000 });

    await planner.toggleSubtask("second");

    expect(planner.subtasks.find((candidate) => candidate.id === "second")?.order).toBe(1000);
    expect(planner.subtasks.find((candidate) => candidate.id === "second")?.completedAt).not.toBeNull();
  });

  it("auto-expands a collapsed task when adding a new subtask", async () => {
    const planner = usePlannerStore();
    const created = subtask({ id: "created", title: "Created" });
    const expanded = task({ subtasksCollapsed: false });
    vi.mocked(plannerApi.createSubtask).mockResolvedValue(created);
    vi.mocked(plannerApi.updateTask).mockResolvedValue(expanded);
    planner.tasks = [task({ subtasksCollapsed: true })];

    await planner.createSubtask("task", "Created");

    expect(plannerApi.updateTask).toHaveBeenCalledWith("task", { subtasksCollapsed: false });
    expect(planner.tasks[0]?.subtasksCollapsed).toBe(false);
  });

  it("keeps offline collapse toggles local without queueing an API update", async () => {
    const planner = usePlannerStore();
    planner.status = "offline";
    planner.tasks = [task({ subtasksCollapsed: false })];

    await planner.setSubtasksCollapsed("task", true);

    expect(planner.tasks[0]?.subtasksCollapsed).toBe(true);
    expect(plannerApi.updateTask).not.toHaveBeenCalled();
  });

  it("projects an offline tracker clear over a stale cached mark", () => {
    const planner = usePlannerStore();
    planner.trackerMarks = [{ trackerId: "exercise", date: "2026-05-21", completedAt: "2026-05-21T00:00:00.000Z", updatedAt: "2026-05-21T00:00:00.000Z" }];

    planner.applyPendingTrackerMarkOperation({
      operationId: "op-clear",
      entityType: "tracker-mark",
      entityId: "tracker-mark:exercise:2026-05-21",
      method: "PATCH",
      path: "/api/planner/trackers/exercise/marks/2026-05-21",
      body: { trackerId: "exercise", date: "2026-05-21", completed: false },
      state: "pending",
      createdAt: "2026-05-21T01:00:00.000Z",
      updatedAt: "2026-05-21T01:00:00.000Z"
    });

    expect(planner.trackerMarks).toEqual([]);
  });

  it("refuses to complete a task while an active subtask is still open", async () => {
    const planner = usePlannerStore();
    planner.tasks = [task({ id: "parent" })];
    planner.subtasks = [subtask({ id: "open-subtask", taskId: "parent" })];

    const completed = await planner.completeTask("parent");

    expect(completed).toBe("blocked");
    expect(planner.tasks[0]?.completedAt).toBeNull();
    expect(plannerApi.completeTask).not.toHaveBeenCalled();
  });
});

describe("planner store live refresh", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it("refreshes snapshots only when the server change version moves", async () => {
    Object.assign(useSessionStore(), { token: "live-session", lastActivityAt: Date.now() });
    const planner = usePlannerStore();
    planner.changeVersion = 1;
    vi.mocked(loadPlannerChangeVersion).mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    vi.mocked(loadSnapshot).mockResolvedValueOnce({ tasks: [task({ id: "remote", title: "Remote task" })], subtasks: [], tags: [], links: [], attachments: [], changeVersion: 2 } as Awaited<ReturnType<typeof loadSnapshot>>);

    await planner.refreshIfChanged();
    expect(loadSnapshot).not.toHaveBeenCalled();

    await planner.refreshIfChanged();
    expect(loadSnapshot).toHaveBeenCalledTimes(1);
    expect(planner.tasks.map((candidate) => candidate.title)).toEqual(["Remote task"]);
    expect(planner.changeVersion).toBe(2);
  });
});

describe("planner store task update ordering", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it("does not let an older note save response overwrite a newer local note edit", async () => {
    const planner = usePlannerStore();
    planner.tasks = [task({ notes: "" })];
    const responses: Array<(value: Task) => void> = [];
    vi.mocked(plannerApi.updateTask).mockImplementation(() => new Promise<Task>((resolve) => responses.push(resolve)));

    const firstSave = planner.updateTask("task", { notes: "Keep deleted words" });
    const secondSave = planner.updateTask("task", { notes: "Keep words" });

    responses[1]!(task({ notes: "Keep words" }));
    await secondSave;
    responses[0]!(task({ notes: "Keep deleted words" }));
    await firstSave;

    expect(planner.tasks[0]?.notes).toBe("Keep words");
  });

  it("keeps reordered task order when an expand response returns stale order", async () => {
    const planner = usePlannerStore();
    const first = task({ id: "first", order: 1000, subtasksCollapsed: true });
    const second = task({ id: "second", order: 2000 });
    vi.mocked(plannerApi.updateTask).mockImplementation(async (id, patch) => task({
      id,
      ...patch,
      order: id === "first" ? 1000 : 2000
    }));
    planner.tasks = [first, second];
    planner.tasks = planner.tasks.map((candidate) => candidate.id === "first" ? { ...candidate, order: 2000 } : { ...candidate, order: 1000 });

    await planner.setSubtasksCollapsed("first", false);

    expect(planner.tasks.find((candidate) => candidate.id === "first")?.order).toBe(2000);
    expect(planner.tasks.find((candidate) => candidate.id === "first")?.subtasksCollapsed).toBe(false);
  });
});

describe("planner store pending projection replay", () => {
  it("keeps offline link notes through create compaction, refresh, and clearing", async () => {
    const planner = usePlannerStore();
    const now = "2026-09-08T00:00:00.000Z";
    const create = { operationId: "link-create", entityType: "link" as const, entityId: "link", method: "POST" as const, path: "/api/planner/links", body: { taskId: "task", url: "https://example.com" }, state: "pending" as const, createdAt: now, updatedAt: now };
    await saveCompactedPendingOperation(create);
    await saveCompactedPendingOperation({ ...create, operationId: "link-edit", method: "PATCH", path: "/api/planner/links/link", body: { note: "Offline note" } });
    const queued = await pendingOperations();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.body.note).toBe("Offline note");
    vi.mocked(loadSnapshot).mockRejectedValue(new TypeError("offline"));
    vi.mocked(cachedSnapshot).mockReturnValue({ tasks: [], subtasks: [], tags: [], links: [], attachments: [], today: "2026-09-08" });
    await planner.refresh();
    expect(planner.links[0]?.note).toBe("Offline note");
    await clearPendingOperations();
    vi.mocked(cachedSnapshot).mockReturnValue({ tasks: [], subtasks: [], tags: [], links: [...planner.links], attachments: [], today: "2026-09-08" });
    await savePendingOperation({ ...create, operationId: "link-clear", method: "PATCH", path: "/api/planner/links/link", body: { note: null } });
    await planner.refresh();
    expect(planner.links[0]).toMatchObject({ note: null, deletedAt: null, url: "https://example.com" });
  });
  beforeEach(async () => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    await clearPendingOperations();
  });

  it("replays pending creates over a cached snapshot after an offline refresh", async () => {
    vi.mocked(loadSnapshot).mockRejectedValue(new TypeError("offline"));
    vi.mocked(cachedSnapshot).mockReturnValue({ tasks: [task({ id: "task-1", title: "Cached" })], subtasks: [], tags: [], links: [], attachments: [], today: "2026-05-25" });
    await savePendingOperation({
      operationId: "op-create",
      entityType: "task",
      entityId: "task-local",
      method: "POST",
      path: "/api/planner/tasks",
      body: { id: "task-local", operationId: "op-create", title: "Offline task", dueDate: "2026-05-25", parentId: null, tagIds: [] },
      state: "pending",
      retryable: true,
      createdAt: "2026-05-25T00:00:00.000Z",
      updatedAt: "2026-05-25T00:00:00.000Z"
    });

    const planner = usePlannerStore();
    await planner.refresh();

    expect(planner.status).toBe("offline");
    expect(planner.tasks.map((candidate) => candidate.title)).toEqual(["Cached", "Offline task"]);
    expect(planner.pendingEntityStates["task-local"]).toBeDefined();
  });

  it("keeps pending deletes hidden after replaying over a cached snapshot", async () => {
    vi.mocked(loadSnapshot).mockRejectedValue(new TypeError("offline"));
    vi.mocked(cachedSnapshot).mockReturnValue({ tasks: [task({ id: "task-1", title: "Cached" })], subtasks: [], tags: [], links: [], attachments: [], today: "2026-05-25" });
    await savePendingOperation({
      operationId: "op-delete",
      entityType: "task",
      entityId: "task-1",
      method: "DELETE",
      path: "/api/planner/tasks/task-1",
      body: { operationId: "op-delete" },
      state: "pending",
      retryable: true,
      createdAt: "2026-05-25T00:00:00.000Z",
      updatedAt: "2026-05-25T00:00:00.000Z"
    });

    const planner = usePlannerStore();
    await planner.refresh();

    expect(planner.allVisible().map((candidate) => candidate.id)).toEqual([]);
    expect(planner.pendingEntityStates["task-1"]).toBeDefined();
  });

  it("shows reconstructable pending creates even when no cached snapshot exists", async () => {
    vi.mocked(loadSnapshot).mockRejectedValue(new TypeError("offline"));
    vi.mocked(cachedSnapshot).mockReturnValue(null);
    await savePendingOperation({
      operationId: "op-create",
      entityType: "task",
      entityId: "task-local",
      method: "POST",
      path: "/api/planner/tasks",
      body: { id: "task-local", operationId: "op-create", title: "Offline task", dueDate: "2026-05-25", parentId: null, tagIds: [] },
      state: "pending",
      retryable: true,
      createdAt: "2026-05-25T00:00:00.000Z",
      updatedAt: "2026-05-25T00:00:00.000Z"
    });

    const planner = usePlannerStore();
    await planner.refresh();

    expect(planner.status).toBe("offline");
    expect(planner.tasks.map((candidate) => candidate.title)).toEqual(["Offline task"]);
  });
});

describe("planner store session-expired pending writes", () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    vi.restoreAllMocks();
    await clearPendingOperations();
    Object.defineProperty(window.navigator, "userAgent", { value: "Chrome", configurable: true });
    (window as unknown as { __forceMemoryOutbox: boolean }).__forceMemoryOutbox = true;
    const session = useSessionStore();
    session.token = "expired-token";
    session.lastActivityAt = Date.now();
  });

  it("keeps a user write retryable when the server returns 401", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "expired" }), { status: 401 })));
    const planner = usePlannerStore();

    await planner.createTask("After expiry", "2026-05-25");

    const operations = await pendingOperations();
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({ state: "pending", retryable: true });
    expect(useSessionStore().isUnlocked).toBe(false);
  });

  it("does not make an existing pending operation non-retryable when sync hits 401", async () => {
    await savePendingOperation({
      operationId: "op-create",
      entityType: "task",
      entityId: "task-local",
      method: "POST",
      path: "/api/planner/tasks",
      body: { id: "task-local", operationId: "op-create", title: "After expiry", dueDate: "2026-05-25", parentId: null, tagIds: [] },
      state: "pending",
      retryable: true,
      createdAt: "2026-05-25T00:00:00.000Z",
      updatedAt: "2026-05-25T00:00:00.000Z"
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "expired" }), { status: 401 })));

    await usePlannerStore().syncPending();

    const operations = await pendingOperations();
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({ state: "pending", retryable: true });
    expect(useSessionStore().isUnlocked).toBe(false);
  });
});

describe("planner store failed sync recovery", () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    vi.restoreAllMocks();
    await clearPendingOperations();
    vi.mocked(loadSnapshot).mockResolvedValue({ tasks: [], subtasks: [], tags: [], links: [], attachments: [] });
  });

  it("tracks retryable failed writes separately from rejected writes", async () => {
    await savePendingOperation({
      operationId: "op-retryable",
      entityType: "task",
      entityId: "task-retryable",
      method: "PATCH",
      path: "/api/planner/tasks/task-retryable",
      body: { operationId: "op-retryable", title: "Retryable" },
      state: "failed",
      retryable: true,
      createdAt: "2026-05-25T00:00:00.000Z",
      updatedAt: "2026-05-25T00:00:00.000Z"
    });
    await savePendingOperation({
      operationId: "op-rejected",
      entityType: "task",
      entityId: "task-rejected",
      method: "PATCH",
      path: "/api/planner/tasks/task-rejected",
      body: { operationId: "op-rejected", title: "Rejected" },
      state: "failed",
      retryable: false,
      createdAt: "2026-05-25T00:00:01.000Z",
      updatedAt: "2026-05-25T00:00:01.000Z"
    });

    const planner = usePlannerStore();
    await planner.refreshPendingStatus();

    expect(planner.failedSyncCount).toBe(2);
    expect(planner.retryableFailedSyncCount).toBe(1);
  });

  it("discards failed local writes when the user confirms recovery", async () => {
    await savePendingOperation({
      operationId: "op-rejected",
      entityType: "task",
      entityId: "task-rejected",
      method: "PATCH",
      path: "/api/planner/tasks/task-rejected",
      body: { operationId: "op-rejected", title: "Rejected" },
      state: "failed",
      retryable: false,
      createdAt: "2026-05-25T00:00:00.000Z",
      updatedAt: "2026-05-25T00:00:00.000Z"
    });

    const planner = usePlannerStore();
    await planner.discardFailedSyncOperations();

    expect(await pendingOperations()).toEqual([]);
    expect(planner.failedSyncCount).toBe(0);
  });
});

describe("planner store offline write responsiveness", () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.useFakeTimers();
    sessionStorage.clear();
    await clearPendingOperations();
    Object.defineProperty(window.navigator, "userAgent", { value: "Chrome", configurable: true });
    Object.defineProperty(window.navigator, "onLine", { value: true, configurable: true });
    (window as unknown as { __forceMemoryOutbox: boolean }).__forceMemoryOutbox = true;
    const session = useSessionStore();
    session.token = "token";
    session.lastActivityAt = Date.now();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["single", "compacted"] as const)("clears the warning after acknowledging a %s deferred note write", async (mode) => {
    const planner = usePlannerStore();
    const original = task({ notes: "Original note" });
    planner.tasks = [original];
    const send = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", send);

    if (mode === "compacted") await planner.updateTask(original.id, { notes: "First edit" }, true);
    await planner.updateTask(original.id, { notes: "Final edit" }, true);
    const queued = await pendingOperations();
    expect(queued).toMatchObject([{ body: { notes: "Final edit" } }]);
    expect(planner.taskWriteError).toMatchObject({ taskId: original.id, message: expect.stringContaining("Offline storage is unavailable") });
    expect(send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
      body: expect.stringContaining('"notes":"Final edit"')
    }));
    expect(await pendingOperations()).toEqual([]);
    expect(planner.taskWriteError).toBeNull();
    expect(planner.tasks[0]?.notes).toBe("Final edit");
  });

  it.each(["pending", "rejected", "other task"] as const)("keeps a newer %s edit's warning when an older write succeeds", async (mode) => {
    const planner = usePlannerStore();
    const original = task({ notes: "Original note" });
    const newerTask = mode === "other task" ? task({ id: "other", notes: "Other note" }) : original;
    planner.tasks = mode === "other task" ? [original, newerTask] : [original];
    let acknowledgeOlder!: (response: Response) => void;
    const olderResponse = new Promise<Response>((resolve) => { acknowledgeOlder = resolve; });
    const send = vi.fn(async () => new Response(null, { status: 204 })).mockReturnValueOnce(olderResponse);
    vi.stubGlobal("fetch", send);

    await planner.updateTask(original.id, { notes: "Older edit" }, true);
    await vi.advanceTimersByTimeAsync(500);
    expect(send).toHaveBeenCalledTimes(1);

    if (mode === "rejected") vi.spyOn(offline, "enqueuePendingOperation").mockRejectedValueOnce(new Error("Storage rejected"));
    await planner.updateTask(newerTask.id, { notes: "Newer edit" }, true);
    const newerWarning = planner.taskWriteError;
    expect(newerWarning).toMatchObject({
      taskId: newerTask.id,
      message: expect.stringContaining(mode === "rejected" ? "Could not save the task" : "Offline storage is unavailable")
    });

    acknowledgeOlder(new Response(null, { status: 204 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(planner.taskWriteError).toBe(newerWarning);
    if (mode === "rejected") {
      expect(await pendingOperations()).toEqual([]);
      expect(planner.taskNoteDrafts.get(original.id)).toMatchObject({ text: "Newer edit", rejected: true });
    } else {
      expect(await pendingOperations()).toMatchObject([{ entityId: newerTask.id, body: { notes: "Newer edit" } }]);
      expect(planner.tasks.find(({ id }) => id === newerTask.id)?.notes).toBe("Newer edit");
      await vi.advanceTimersByTimeAsync(500);
      expect(send).toHaveBeenCalledTimes(2);
      expect(await pendingOperations()).toEqual([]);
      expect(planner.taskWriteError).toBeNull();
    }
  });

  it.each(["create", "complete", "delete"] as const)("does not finalize a rejected %s and accepts an offline retry", async (action) => {
    const planner = usePlannerStore();
    const original = task({ id: "existing" });
    const child = subtask({ taskId: original.id, completedAt: original.createdAt });
    planner.tasks = [original];
    planner.subtasks = [child];
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    vi.spyOn(offline, "enqueuePendingOperation").mockRejectedValueOnce(new Error("Storage rejected"));
    const run = () => action === "create" ? planner.createTask("New task", "2026-05-25", null, ["tag-1"])
      : action === "complete" ? planner.completeTask(original.id) : planner.deleteTask(original.id);

    const rejected = await run();
    expect(planner.tasks).toEqual([original]);
    expect(planner.subtasks).toEqual([child]);
    expect(rejected).toBe(action === "create" ? null : action === "complete" ? "storage-error" : false);
    expect(planner.taskWriteError).toMatchObject({ action });
    expect(planner.savedOfflineDialogVisible).toBe(false);
    expect(await pendingOperations()).toEqual([]);
    expect(send).not.toHaveBeenCalled();

    Object.defineProperty(window.navigator, "onLine", { value: false, configurable: true });
    const result = await run();
    const operations = await pendingOperations();
    expect(operations).toHaveLength(1);
    if (action === "create") {
      const created = planner.tasks.find(({ title }) => title === "New task");
      expect(created).toMatchObject({ dueDate: "2026-05-25", tagIds: ["tag-1"] });
      expect(result).toEqual(created);
      expect(operations[0]).toMatchObject({ method: "POST", path: "/api/planner/tasks", body: { title: "New task" } });
    } else if (action === "complete") {
      expect(result).toBe("completed");
      expect(planner.tasks[0]?.completedAt).toEqual(expect.any(String));
      expect(operations[0]).toMatchObject({ method: "POST", path: "/api/planner/tasks/existing/complete" });
    } else {
      expect(result).toBe(true);
      expect(planner.tasks[0]?.deletedAt).toEqual(expect.any(String));
      expect(planner.subtasks[0]?.deletedAt).toEqual(expect.any(String));
      expect(operations[0]).toMatchObject({ method: "DELETE", path: "/api/planner/tasks/existing" });
    }
    expect(planner.taskWriteError).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("preserves a newer edit when completion is rejected", async () => {
    const planner = usePlannerStore();
    const original = task({});
    planner.tasks = [original];
    Object.defineProperty(window.navigator, "onLine", { value: false, configurable: true });
    vi.spyOn(offline, "enqueuePendingOperation").mockRejectedValueOnce(new Error("Storage rejected"));

    const completing = planner.completeTask(original.id);
    const editing = planner.updateTask(original.id, { title: "New title", notes: "New notes" });
    expect(await completing).toBe("storage-error");
    await editing;
    expect(planner.tasks[0]).toMatchObject({ completedAt: null, title: "New title", notes: "New notes" });
  });

  it("finalizes a deletion acknowledged by the server with no response body", async () => {
    const planner = usePlannerStore();
    const original = task({});
    planner.tasks = [original];
    const send = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", send);

    expect(await planner.deleteTask(original.id)).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith(`/api/planner/tasks/${original.id}`, expect.objectContaining({ method: "DELETE" }));
    expect(planner.tasks[0]?.deletedAt).toEqual(expect.any(String));
    expect(await pendingOperations()).toEqual([]);
  });

  it("accepts deletion that cancels an unsent create without queuing a delete", async () => {
    const planner = usePlannerStore();
    Object.defineProperty(window.navigator, "onLine", { value: false, configurable: true });
    const created = await planner.createTask("Temporary task");
    if (!created) throw new Error("Expected task to be queued");
    expect(await pendingOperations()).toHaveLength(1);
    expect(await planner.deleteTask(created.id)).toBe(true);
    expect(planner.tasks[0]?.deletedAt).toEqual(expect.any(String));
    expect(await pendingOperations()).toEqual([]);
  });

  it("does not block task creation when the immediate offline write never settles", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    const planner = usePlannerStore();

    const create = planner.createTask("Offline task", "2026-05-25");
    await vi.advanceTimersByTimeAsync(1500);
    const task = await create;

    expect(task?.title).toBe("Offline task");
    expect(planner.tasks.map((candidate) => candidate.title)).toEqual(["Offline task"]);
    expect(planner.savedOfflineDialogVisible).toBe(true);
    const operations = await pendingOperations();
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({ state: "pending", retryable: true });
  });

  it("shows a retryable task failure until the server acknowledges the original write", async () => {
    const planner = usePlannerStore();
    const original = task({});
    planner.tasks = [original];
    const send = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", send);

    await planner.updateTask(original.id, { title: "New title" });
    const operations = await pendingOperations();
    expect(operations).toHaveLength(1);
    const [operation] = operations;
    if (!operation) throw new Error("Expected the original task operation to be queued");
    expect(operation).toMatchObject({
      state: "failed", retryable: true, sent: true, body: { title: "New title" }
    });
    const request = [`/api/planner/tasks/${original.id}`, expect.objectContaining({
      method: "PATCH", body: JSON.stringify(operation.body)
    })];
    expect(operation.body.operationId).toBe(operation.operationId);
    expect(send).toHaveBeenCalledExactlyOnceWith(...request);
    expect(planner.tasks[0]?.title).toBe("New title");
    expect(planner.pendingCount).toBe(1);
    expect(planner.failedSyncCount).toBe(1);
    expect(planner.retryableFailedSyncCount).toBe(1);
    expect(planner.pendingEntityStates[original.id]).toBe("failed");

    await planner.syncPending();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenNthCalledWith(2, ...request);
    expect(await pendingOperations()).toEqual([{ ...operation, updatedAt: expect.any(String) }]);
    expect(planner.pendingCount).toBe(1);
    expect(planner.failedSyncCount).toBe(1);
    expect(planner.retryableFailedSyncCount).toBe(1);
    expect(planner.pendingEntityStates[original.id]).toBe("failed");

    await planner.syncPending();
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenNthCalledWith(3, ...request);
    expect(await pendingOperations()).toEqual([]);
    expect(planner.pendingCount).toBe(0);
    expect(planner.failedSyncCount).toBe(0);
    expect(planner.retryableFailedSyncCount).toBe(0);
    expect(planner.pendingEntityStates[original.id]).toBeUndefined();
    expect(planner.tasks[0]?.title).toBe("New title");
  });

  it.each(["timeout", "server error", "network error"])("holds only the dependent subtask after a parent %s", async (failure) => {
    const planner = usePlannerStore();
    Object.defineProperty(window.navigator, "onLine", { value: false, configurable: true });
    const parent = await planner.createTask("New parent");
    if (!parent) throw new Error("Expected parent to be queued");
    const child = await planner.createSubtask(parent.id, "Dependent subtask");
    const unrelated = await planner.createSubtask("existing-task", "Independent subtask");
    const queued = await pendingOperations();
    Object.defineProperty(window.navigator, "onLine", { value: true, configurable: true });

    const requests: Record<string, unknown>[] = [];
    let acknowledgeParent = false;
    vi.stubGlobal("fetch", vi.fn(async (_path, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      requests.push(body);
      if (body.id === parent.id && !acknowledgeParent) {
        if (failure === "timeout") return await new Promise<Response>(() => undefined);
        if (failure === "server error") return new Response(null, { status: 503 });
        throw new TypeError("Simulated network failure");
      }
      if (body.taskId === parent.id && !acknowledgeParent) return new Response(null, { status: 404 });
      return new Response(null, { status: 201 });
    }));

    const sync = planner.syncPending();
    await vi.advanceTimersByTimeAsync(1500);
    await sync;
    expect(requests.map(({ id }) => id)).toEqual([parent.id, unrelated.id]);
    const serverError = failure === "server error";
    expect(await pendingOperations()).toEqual(queued.filter(({ entityId }) => entityId !== unrelated.id).map((operation) =>
      operation.entityId === parent.id ? {
        ...operation, sent: true, ...(serverError && { state: "failed", updatedAt: expect.any(String) })
      } : operation));
    expect(planner.failedSyncCount).toBe(serverError ? 1 : 0);
    expect(planner.retryableFailedSyncCount).toBe(serverError ? 1 : 0);
    expect(planner.pendingEntityStates[child.id]).toBe("pending");

    acknowledgeParent = true;
    await planner.syncPending();
    expect(requests.map(({ id }) => id)).toEqual([parent.id, unrelated.id, parent.id, child.id]);
    expect(requests[2]).toEqual(requests[0]);
    expect(requests[3]).toEqual(queued.find(({ entityId }) => entityId === child.id)?.body);
    expect(await pendingOperations()).toEqual([]);
    expect(planner.pendingCount).toBe(0);
    expect(planner.failedSyncCount).toBe(0);
  });

  it("keeps an online subtask and its edits queued while its parent create is unconfirmed", async () => {
    const planner = usePlannerStore();
    const fetch = vi.fn(async (path: string) => path === "/api/planner/tasks"
      ? await new Promise<Response>(() => undefined)
      : new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    const creating = planner.createTask("New parent");
    await vi.advanceTimersByTimeAsync(1500);
    const parent = await creating;
    if (!parent) throw new Error("Expected parent to be queued");

    const child = await planner.createSubtask(parent.id, "New subtask");
    await planner.updateSubtask(child.id, { title: "Renamed subtask" });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await pendingOperations()).find(({ entityId }) => entityId === child.id)).toMatchObject({
      method: "POST", state: "pending", retryable: true, body: { taskId: parent.id, title: "Renamed subtask" }
    });
  });

  it.each([
    { saveB: false, saveC: false, accepted: "A", queued: undefined, next: "B" },
    { saveB: false, saveC: true, accepted: "C", queued: "C", next: "B" },
    { saveB: true, saveC: false, accepted: "B", queued: "B", next: "A" }
  ])("keeps only accepted notes when overlapping enqueues: B=$saveB, C=$saveC", async ({ saveB, saveC, accepted, queued, next }) => {
    Object.defineProperty(window.navigator, "onLine", { value: false, configurable: true });
    // Use real compaction with the in-memory backend, while exercising the durable success path in the store.
    vi.spyOn(offline, "hasDurableOutbox").mockReturnValue(true);
    const enqueue = offline.enqueuePendingOperation;
    let releaseB!: () => void;
    const waitForB = new Promise<void>((resolve) => { releaseB = resolve; });
    vi.spyOn(offline, "enqueuePendingOperation").mockImplementation(async (operation) => {
      if (operation.body.notes === "B") await waitForB;
      if ((operation.body.notes === "B" && !saveB) || (operation.body.notes === "C" && !saveC)) {
        throw new Error("Synthetic storage failure");
      }
      return await enqueue(operation);
    });
    const planner = usePlannerStore();
    planner.tasks = [task({ notes: "A" })];
    const first = planner.updateTask("task", { notes: "B" });
    const second = planner.updateTask("task", { notes: "C" });
    expect(planner.tasks[0]?.notes).toBe("C");
    releaseB();
    await Promise.all([first, second]);

    expect(planner.tasks[0]?.notes).toBe(accepted);
    expect(Boolean(planner.taskWriteError)).toBe(!saveC);
    if (saveC) expect(planner.taskNoteDrafts.has("task")).toBe(false);
    else expect(planner.taskNoteDrafts.get("task")).toMatchObject({ text: "C", rejected: true });
    expect((await pendingOperations()).map((operation) => [operation.body.notes, operation.base?.notes]))
      .toEqual(queued ? [[queued, "A"]] : []);

    vi.mocked(offline.enqueuePendingOperation).mockImplementation(enqueue);
    await planner.updateTask("task", { notes: next });
    expect((await pendingOperations()).map((operation) => [operation.body.notes, operation.base?.notes]))
      .toEqual(next === "A" ? [] : [[next, "A"]]);
    expect(planner.taskWriteError).toBeNull();
    expect(planner.taskNoteDrafts.has("task")).toBe(false);
  });

  it("keeps an outstanding note across cached refresh and rolls back only the note if storage rejects it", async () => {
    const original = task({ notes: "A" });
    const planner = usePlannerStore();
    planner.tasks = [original];
    let rejectEnqueue!: (reason: Error) => void;
    const pending = new Promise<never>((_resolve, reject) => { rejectEnqueue = reject; });
    vi.spyOn(offline, "enqueuePendingOperation").mockReturnValueOnce(pending);
    vi.mocked(loadSnapshot).mockRejectedValueOnce(new TypeError("offline"));
    vi.mocked(cachedSnapshot).mockReturnValueOnce({ tasks: [{ ...original, title: "Refreshed title" }], subtasks: [], tags: [], links: [], attachments: [] });

    const save = planner.updateTask(original.id, { notes: "B" });
    await planner.refresh();
    expect(planner.tasks[0]).toMatchObject({ notes: "B", title: "Refreshed title" });
    rejectEnqueue(new Error("Synthetic storage failure"));
    await save;
    expect(planner.tasks[0]).toMatchObject({ notes: "A", title: "Refreshed title" });
    expect(planner.taskWriteError?.taskId).toBe(original.id);
  });

  it("queues the newest note behind an uncertain send and replays that original ID first", async () => {
    const original = task({ notes: "A" });
    const planner = usePlannerStore();
    planner.tasks = [original];
    const requests: { operationId: string; notes: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_path, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      requests.push(body);
      if (requests.length === 1) return await new Promise<Response>(() => undefined);
      return new Response(JSON.stringify({ ...original, notes: body.notes }));
    }));

    const first = planner.updateTask(original.id, { notes: "AB" });
    await vi.advanceTimersByTimeAsync(1500);
    await first;
    await planner.updateTask(original.id, { notes: "ABC" }, true);
    await planner.updateTask(original.id, { notes: "A" }, true);
    await vi.advanceTimersByTimeAsync(499);
    expect(requests.map(({ notes }) => notes)).toEqual(["AB"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests.map(({ notes }) => notes)).toEqual(["AB", "AB", "A"]);
    expect(requests[1]?.operationId).toBe(requests[0]?.operationId);
    expect(requests[2]?.operationId).not.toBe(requests[0]?.operationId);
    expect(await pendingOperations()).toEqual([]);
    expect(planner.tasks[0]?.notes).toBe("A");
  });

  it("does not apply a snapshot fetched before the final note was acknowledged", async () => {
    const planner = usePlannerStore();
    const original = task({ notes: "Old note" });
    const staleSnapshot = { tasks: [original], subtasks: [], tags: [], links: [], attachments: [] };
    planner.tasks = [original];
    let resolveSnapshot!: (snapshot: typeof staleSnapshot) => void;
    vi.mocked(loadSnapshot).mockImplementationOnce(() => new Promise((resolve) => { resolveSnapshot = resolve; }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ...original, notes: "New note" }))));

    const refresh = planner.refresh();
    await vi.advanceTimersByTimeAsync(0);
    const mayCache = vi.mocked(loadSnapshot).mock.calls[0]?.[0];
    expect(mayCache?.()).toBe(true);
    await planner.updateTask(original.id, { notes: "New note" });
    expect(await pendingOperations()).toEqual([]);
    expect(mayCache?.()).toBe(false);
    resolveSnapshot(staleSnapshot);
    await refresh;
    expect(planner.tasks[0]?.notes).toBe("New note");
  });

  it.each([
    { fallback: "cached", status: "offline", timing: "before" },
    { fallback: "empty", status: "error", timing: "before" },
    { fallback: "cached", status: "offline", timing: "during" },
    { fallback: "empty", status: "error", timing: "during" }
  ])("keeps a note acknowledged $timing a failed refresh with a $fallback fallback", async ({ fallback, status, timing }) => {
    const planner = usePlannerStore();
    const original = task({ notes: "Old note" });
    const updated = { ...original, notes: "New note" };
    planner.tasks = [original];
    vi.mocked(cachedSnapshot).mockReturnValueOnce(fallback === "cached"
      ? { tasks: [original], subtasks: [], tags: [], links: [], attachments: [] }
      : null);
    let rejectSnapshot!: (error: Error) => void;
    vi.mocked(loadSnapshot).mockImplementationOnce(() => new Promise((_, reject) => { rejectSnapshot = reject; }));
    const send = vi.fn(async () => new Response(JSON.stringify(updated)));
    vi.stubGlobal("fetch", send);

    if (timing === "before") await planner.updateTask(original.id, { notes: updated.notes });
    const refresh = planner.refresh();
    await vi.advanceTimersByTimeAsync(0);
    if (timing === "during") await planner.updateTask(original.id, { notes: updated.notes });
    expect(await pendingOperations()).toEqual([]);
    rejectSnapshot(new TypeError("offline"));
    await refresh;

    expect(planner.tasks).toMatchObject([{ id: original.id, notes: updated.notes }]);
    expect(await pendingOperations()).toEqual([]);
    expect(planner.pendingCount).toBe(0);
    expect(planner.status).toBe(status);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(["already loaded", "initial load"])("handles an acknowledgement during sync before a failed refresh (%s)", async (state) => {
    const planner = usePlannerStore();
    const original = task({ notes: "Old note" });
    const updated = { ...original, notes: "New note" };
    if (state === "already loaded") planner.tasks = [updated];
    vi.mocked(cachedSnapshot).mockReturnValueOnce({ tasks: [original], subtasks: [], tags: [], links: [], attachments: [] });
    vi.mocked(loadSnapshot).mockRejectedValueOnce(new TypeError("offline"));
    const send = vi.fn(async () => new Response(JSON.stringify(updated)));
    vi.stubGlobal("fetch", send);
    const now = new Date().toISOString();
    await savePendingOperation({
      operationId: "note-edit", entityType: "task", entityId: original.id, method: "PATCH",
      path: `/api/planner/tasks/${original.id}`, body: { notes: updated.notes, operationId: "note-edit" },
      state: "pending", retryable: true, createdAt: now, updatedAt: now
    });

    await planner.refresh();

    expect(planner.tasks).toMatchObject([{ id: original.id, notes: updated.notes }]);
    expect(await pendingOperations()).toEqual([]);
    expect(planner.pendingCount).toBe(0);
    expect(planner.status).toBe("offline");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("persists an acknowledged note even if the next load starts with a new store", async () => {
    const original = task({ notes: "Old note" });
    const snapshot = { tasks: [original], subtasks: [], tags: [], links: [], attachments: [] };
    const key = "its-personal-last-snapshot";
    localStorage.setItem(key, JSON.stringify(snapshot));
    try {
      const planner = usePlannerStore();
      planner.tasks = [original];
      const updated = { ...original, notes: "" };
      const send = vi.fn(async () => new Response(JSON.stringify(updated)));
      vi.stubGlobal("fetch", send);
      await planner.updateTask(original.id, { notes: updated.notes });

      setActivePinia(createPinia());
      vi.mocked(cachedSnapshot).mockReturnValueOnce(JSON.parse(localStorage.getItem(key)!));
      vi.mocked(loadSnapshot).mockRejectedValueOnce(new TypeError("offline"));
      const restarted = usePlannerStore();
      await restarted.refresh();

      expect(restarted.tasks).toMatchObject([{ id: original.id, notes: "" }]);
      expect(await pendingOperations()).toEqual([]);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      localStorage.removeItem(key);
    }
  });

  it("replays newer pending notes over acknowledgements and lets a successful snapshot supersede both", async () => {
    const planner = usePlannerStore();
    const original = task({ notes: "Old note" });
    const updated = { ...original, notes: "Acknowledged note" };
    planner.tasks = [original];
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(updated))));
    await planner.updateTask(original.id, { notes: updated.notes });

    const snapshot = { tasks: [original], subtasks: [], tags: [], links: [], attachments: [] };
    Object.defineProperty(window.navigator, "onLine", { value: false, configurable: true });
    await planner.updateTask(original.id, { notes: "Pending note" });
    vi.mocked(cachedSnapshot).mockReturnValueOnce(snapshot);
    vi.mocked(loadSnapshot).mockRejectedValueOnce(new TypeError("offline"));
    await planner.refresh();
    expect(planner.tasks[0]?.notes).toBe("Pending note");

    await clearPendingOperations();
    const remote = { ...snapshot, tasks: [{ ...original, notes: "Server note" }] };
    vi.mocked(loadSnapshot).mockResolvedValueOnce(remote).mockRejectedValueOnce(new TypeError("offline"));
    await planner.refresh();
    vi.mocked(cachedSnapshot).mockReturnValueOnce(remote);
    await planner.refresh();
    expect(planner.tasks[0]?.notes).toBe("Server note");
  });

  it("does not restore cached notes if a note is acknowledged while fallback reads the outbox", async () => {
    const planner = usePlannerStore();
    const original = task({ notes: "Old note" });
    const updated = { ...original, notes: "New note" };
    planner.tasks = [original];
    vi.mocked(cachedSnapshot).mockReturnValueOnce({ tasks: [original], subtasks: [], tags: [], links: [], attachments: [] });
    vi.mocked(loadSnapshot).mockImplementationOnce(async () => {
      // Pause only the fallback read, not the reads needed to acknowledge the edit.
      vi.spyOn(offline, "pendingOperations").mockImplementationOnce(() => new Promise((resolve) => {
        finishFallbackRead = () => resolve([]);
      }));
      throw new TypeError("offline");
    });
    let finishFallbackRead!: () => void;
    const send = vi.fn(async () => new Response(JSON.stringify(updated)));
    vi.stubGlobal("fetch", send);

    const refresh = planner.refresh();
    await vi.advanceTimersByTimeAsync(0);
    await planner.updateTask(original.id, { notes: updated.notes });
    expect(await pendingOperations()).toEqual([]);
    finishFallbackRead();
    await refresh;

    expect(planner.tasks).toMatchObject([{ id: original.id, notes: updated.notes }]);
    expect(await pendingOperations()).toEqual([]);
    expect(planner.pendingCount).toBe(0);
    expect(planner.status).toBe("offline");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not flash pending state for a successful online subtask toggle", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(subtask({ id: "subtask", completedAt: "2026-05-25T00:00:00.000Z" })), {
      status: 200,
      headers: { "content-type": "application/json" }
    })));
    const planner = usePlannerStore();
    planner.subtasks = [subtask({ id: "subtask", completedAt: null })];

    await planner.toggleSubtask("subtask");

    expect(planner.pendingCount).toBe(0);
    expect(planner.pendingEntityStates).toEqual({});
    expect(await pendingOperations()).toEqual([]);
  });

  it("shows pending state immediately for a known-offline subtask toggle", async () => {
    Object.defineProperty(window.navigator, "onLine", { value: false, configurable: true });
    const planner = usePlannerStore();
    planner.subtasks = [subtask({ id: "subtask", completedAt: null })];

    await planner.toggleSubtask("subtask");

    expect(planner.pendingCount).toBe(1);
    expect(planner.pendingEntityStates.subtask).toBe("pending");
    expect(await pendingOperations()).toHaveLength(1);
  });

  it("queues reordered task order from the original stored order", async () => {
    Object.defineProperty(window.navigator, "onLine", { value: false, configurable: true });
    const planner = usePlannerStore();
    planner.tasks = [
      task({ id: "first", order: 1000 }),
      task({ id: "second", order: 2000 }),
      task({ id: "third", order: 3000 })
    ];

    await planner.reorderTasks([planner.tasks[1]!, planner.tasks[2]!, planner.tasks[0]!]);

    const operations = await pendingOperations();
    expect(operations).toHaveLength(3);
    expect(operations.map((operation) => ({
      entityId: operation.entityId,
      order: operation.body.order,
      baseOrder: operation.base?.order
    }))).toEqual([
      { entityId: "second", order: 1000, baseOrder: 2000 },
      { entityId: "third", order: 2000, baseOrder: 3000 },
      { entityId: "first", order: 3000, baseOrder: 1000 }
    ]);
  });

  it("keeps tag and note edits folded into an offline-created task", async () => {
    Object.defineProperty(window.navigator, "onLine", { value: false, configurable: true });
    const planner = usePlannerStore();

    const task = await planner.createTask("Offline task", "2026-05-25");
    if (!task) throw new Error("Expected task to be queued");
    await planner.updateTask(task.id, { tagIds: ["tag-1"], notes: "Keep this note" });

    const operations = await pendingOperations();
    expect(operations).toHaveLength(1);
    expect(operations[0]?.method).toBe("POST");
    expect(operations[0]?.body).toMatchObject({
      operationId: operations[0]?.operationId,
      tagIds: ["tag-1"],
      notes: "Keep this note"
    });
  });
});
