import { enableAutoUnmount, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import type { Task } from "@its-personal/shared";
import AppShell from "../components/AppShell.vue";
import { loadPlannerChangeVersion, loadSnapshot } from "../services/api.js";
import * as offline from "../services/offline.js";
import { usePlannerStore } from "../stores/planner.js";
import { useSessionStore } from "../stores/session.js";
import { useSettingsStore } from "../stores/settings.js";

const { currentRoute, push } = vi.hoisted(() => ({
  currentRoute: { value: { path: "/notes", fullPath: "/notes?tag=work" } },
  push: vi.fn()
}));

vi.mock("virtual:pwa-register", () => ({
  registerSW: vi.fn(() => vi.fn())
}));

vi.mock("vue-router", () => ({
  RouterLink: {
    props: ["to", "custom"],
    template: "<slot :navigate='() => {}' :is-active='false' />"
  },
  useRouter: () => ({ currentRoute, push })
}));

vi.mock("../services/api.js", () => ({
  loadPlannerChangeVersion: vi.fn(async () => 1),
  loadSnapshot: vi.fn(async () => ({ tasks: [], subtasks: [], tags: [], links: [], attachments: [] })),
  cachedSnapshot: vi.fn(() => null),
  plannerApi: {}
}));

const task = (patch: Partial<Task> = {}): Task => ({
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

const noteEditorStubs = {
  Button: { props: ["label"], emits: ["click"], template: "<button type='button' @click='$emit(\"click\")'>{{ label }}<slot /></button>" },
  Dialog: true, FileUpload: true, InputText: true, MultiSelect: true, Select: true,
  Textarea: { props: ["modelValue"], template: "<textarea :value='modelValue' @input='$emit(\"update:modelValue\", $event.target.value)' />" }
};

const syncStubs = {
  Button: { props: ["label"], template: "<button>{{ label }}</button>" },
  Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
  SubtaskCreateDialog: true,
  TaskDetailPanel: true
};

const rejectedOperation: offline.PendingOperation = {
  operationId: "rejected",
  entityType: "task",
  entityId: "task",
  method: "PATCH",
  path: "/api/planner/tasks/task",
  body: { operationId: "rejected", title: "Local edit" },
  state: "failed",
  retryable: false,
  createdAt: "2026-05-21T00:00:00.000Z",
  updatedAt: "2026-05-21T00:00:00.000Z"
};

enableAutoUnmount(afterEach);

describe("AppShell", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setActivePinia(createPinia());
    vi.clearAllMocks();
    useSessionStore().startActivityTracking = vi.fn();
    currentRoute.value = { path: "/notes", fullPath: "/notes?tag=work" };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("closes the task detail menu when the frosted backdrop is clicked", async () => {
    const planner = usePlannerStore();
    planner.tasks = [task({ id: "open-task" })];
    planner.selectedTaskId = "open-task";
    planner.refreshPendingStatus = vi.fn();
    planner.refreshIfChanged = vi.fn();

    const wrapper = mount(AppShell, {
      global: {
        stubs: {
          Button: { props: ["label", "icon"], template: "<button type='button' @click='$emit(\"click\")'>{{ label }}<slot /></button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          SubtaskCreateDialog: true,
          TaskDetailPanel: { template: "<aside class='detail'>Task detail</aside>" }
        }
      }
    });

    const backdrop = wrapper.find(".detail-backdrop");
    expect(backdrop.exists()).toBe(true);
    expect(backdrop.attributes("aria-label")).toBe("Close task menu");

    await backdrop.trigger("click");

    expect(planner.selectedTaskId).toBeNull();
  });

  it.each([".detail-close-button", ".detail-backdrop", "switch", "offline"])("keeps an online note on its original task across %s", async (action) => {
    const planner = usePlannerStore();
    planner.tasks = [task({ notes: "A" }), task({ id: "other", notes: "Other note" })];
    planner.selectedTaskId = "task";
    vi.spyOn(planner, "writeOperation").mockResolvedValue(undefined);
    useSettingsStore().loadState = "loaded";
    const wrapper = mount(AppShell, { global: { stubs: noteEditorStubs } });

    const notes = () => wrapper.get<HTMLTextAreaElement>("textarea.notes-textarea");
    await notes().setValue("AB");
    await notes().setValue("A");
    await vi.advanceTimersByTimeAsync(501);
    expect(planner.writeOperation).not.toHaveBeenCalled();
    expect(planner.tasks[0]?.notes).toBe("A");

    await notes().setValue("AB");
    expect(planner.writeOperation).not.toHaveBeenCalled();
    if (action === "offline") {
      const onLine = vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
      window.dispatchEvent(new Event("offline"));
      onLine.mockRestore();
      expect(vi.mocked(planner.writeOperation).mock.calls[0]?.slice(0, 2)).toEqual([
        expect.objectContaining({ entityId: "task", body: expect.objectContaining({ notes: "AB" }) }), true
      ]);
    } else if (action === "switch") planner.selectedTaskId = "other";
    else await wrapper.get(action).trigger("click");
    await nextTick();
    expect(planner.tasks.map(({ notes }) => notes)).toEqual(["AB", "Other note"]);
    if (action === "switch") expect(notes().element.value).toBe("Other note");
    planner.selectedTaskId = "task";
    await nextTick();
    expect(notes().element.value).toBe("AB");
    await vi.advanceTimersByTimeAsync(501);
    expect(planner.writeOperation).toHaveBeenCalledTimes(1);
  });

  it.each([
    [".detail-close-button", "Line one\n  Line two ", false],
    [".detail-backdrop", "", false],
    ["switch", "Recovered text", false],
    ["switch", "Still pending", true]
  ])("recovers a rejected note after %s (%j) and retries without retyping", async (action, draft, reopenWhilePending) => {
    const planner = usePlannerStore();
    planner.tasks = [task({ notes: "Accepted" }), task({ id: "other", notes: "Other note" })];
    planner.selectedTaskId = "task";
    useSettingsStore().loadState = "loaded";
    vi.spyOn(offline, "hasDurableOutbox").mockReturnValue(true);
    vi.spyOn(planner, "refreshPendingStatus").mockResolvedValue(undefined);
    let rejectEnqueue!: (reason: Error) => void;
    const pending = new Promise<never>((_resolve, reject) => { rejectEnqueue = reject; });
    const enqueue = vi.spyOn(offline, "enqueuePendingOperation").mockReturnValueOnce(pending)
      .mockResolvedValue({ operation: null, statusChanged: false });
    const wrapper = mount(AppShell, { global: { stubs: noteEditorStubs } });
    const notes = () => wrapper.get<HTMLTextAreaElement>("textarea.notes-textarea");

    await notes().setValue(draft);
    expect(enqueue).not.toHaveBeenCalled();
    if (action === "switch") planner.selectedTaskId = "other";
    else await wrapper.get(action).trigger("click");
    await vi.advanceTimersByTimeAsync(0);
    expect(enqueue).toHaveBeenCalledTimes(1);
    if (action === "switch") expect(notes().element.value).toBe("Other note");
    else expect(wrapper.find("textarea.notes-textarea").exists()).toBe(false);

    if (reopenWhilePending) {
      planner.selectedTaskId = "task";
      await nextTick();
      expect(notes().element.value).toBe(draft);
    }
    rejectEnqueue(new Error("Synthetic storage failure"));
    await vi.advanceTimersByTimeAsync(0);
    expect(planner.tasks.map(({ notes }) => notes)).toEqual(["Accepted", "Other note"]);
    expect(wrapper.get("[role=alert]").text()).toContain("Could not save the task on this device");
    if (action === "switch" && !reopenWhilePending) expect(notes().element.value).toBe("Other note");

    planner.selectedTaskId = "task";
    await nextTick();
    expect(notes().element.value).toBe(draft);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const save = wrapper.findAll("button").find((button) => button.text() === "Save");
    await save!.trigger("click");
    await vi.advanceTimersByTimeAsync(0);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls[1]?.[0]).toMatchObject({ entityId: "task", body: { notes: draft } });
    expect(wrapper.find("[role=alert]").exists()).toBe(false);
  });

  it.each(["A", ""])("accepts a newer snapshot after restoring the accepted note %j", async (accepted) => {
    const planner = usePlannerStore();
    planner.tasks = [task({ notes: accepted })];
    planner.selectedTaskId = "task";
    useSettingsStore().loadState = "loaded";
    vi.spyOn(offline, "hasDurableOutbox").mockReturnValue(true);
    vi.spyOn(planner, "refreshPendingStatus").mockResolvedValue(undefined);
    let rejectEnqueue!: (reason: Error) => void;
    const pending = new Promise<never>((_resolve, reject) => { rejectEnqueue = reject; });
    const enqueue = vi.spyOn(offline, "enqueuePendingOperation").mockReturnValueOnce(pending)
      .mockResolvedValue({ operation: null, statusChanged: false });
    const wrapper = mount(AppShell, { global: { stubs: noteEditorStubs } });
    const notes = () => wrapper.get<HTMLTextAreaElement>("textarea.notes-textarea");

    expect(notes().element.value).toBe(accepted);
    await notes().setValue("B");
    // Let the editor observe the optimistic note before storage rejects it.
    await vi.advanceTimersByTimeAsync(501);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]?.[0]).toMatchObject({ entityId: "task", body: { notes: "B" } });
    expect(planner.selectedTask?.notes).toBe("B");

    rejectEnqueue(new Error("Synthetic storage failure"));
    await vi.advanceTimersByTimeAsync(0);
    expect(planner.selectedTask?.notes).toBe(accepted);
    expect(notes().element.value).toBe("B");
    expect(wrapper.get(".detail [role=alert]").text()).toContain("Could not save the task on this device");

    await notes().setValue(accepted);
    await vi.advanceTimersByTimeAsync(501);
    expect(notes().element.value).toBe(accepted);
    expect(wrapper.find(".detail [role=alert]").exists()).toBe(false);
    expect(enqueue).toHaveBeenCalledTimes(1);

    planner.apply({ tasks: [task({ notes: "C" })], subtasks: [], tags: [], links: [], attachments: [] });
    await nextTick();
    expect(planner.selectedTask?.notes).toBe("C");
    expect(notes().element.value).toBe("C");
    expect(enqueue).toHaveBeenCalledTimes(1);

    await wrapper.get(".detail textarea[rows='2']").setValue("Updated title");
    const save = wrapper.findAll(".detail button").find((button) => button.text() === "Save");
    await save!.trigger("click");
    await vi.advanceTimersByTimeAsync(0);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls[1]?.[0]).toMatchObject({ entityId: "task", body: { title: "Updated title", notes: "C" } });
  });

  it("only polls and handles reconnects while the shell is mounted, including after navigation", async () => {
    const planner = usePlannerStore();
    planner.pendingCount = 1;
    planner.refreshPendingStatus = vi.fn(async () => {});
    planner.refreshIfChanged = vi.fn(async () => {});
    planner.refresh = vi.fn(async () => {});
    planner.refreshCurrentDate = vi.fn();
    const session = useSessionStore();
    session.token = "token";
    session.lastActivityAt = Date.now();
    useSettingsStore().loadState = "loaded";

    const options = {
      global: {
        stubs: { Button: true, Dialog: true, SubtaskCreateDialog: true, TaskDetailPanel: true }
      }
    };
    const firstShell = mount(AppShell, options);
    expect(planner.refreshPendingStatus).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(planner.refreshIfChanged).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(planner.refreshIfChanged).toHaveBeenCalledTimes(1);

    firstShell.unmount();
    await vi.advanceTimersByTimeAsync(60_000);
    window.dispatchEvent(new Event("online"));
    expect(planner.refreshIfChanged).toHaveBeenCalledTimes(1);
    expect(planner.refresh).not.toHaveBeenCalled();
    expect(planner.refreshCurrentDate).not.toHaveBeenCalled();

    const secondShell = mount(AppShell, options);
    expect(planner.refreshPendingStatus).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(planner.refreshIfChanged).toHaveBeenCalledTimes(13);
    expect(planner.refresh).toHaveBeenCalledTimes(1);
    expect(planner.refreshCurrentDate).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event("online"));
    expect(planner.refresh).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(planner.refreshIfChanged).toHaveBeenCalledTimes(13);

    secondShell.unmount();
    await vi.advanceTimersByTimeAsync(60_000);
    window.dispatchEvent(new Event("online"));
    expect(planner.refreshIfChanged).toHaveBeenCalledTimes(13);
    expect(planner.refresh).toHaveBeenCalledTimes(2);
    expect(planner.refreshCurrentDate).toHaveBeenCalledTimes(1);
  });

  it("leaves rejected edits for manual recovery without polling full snapshots until the server changes", async () => {
    const planner = usePlannerStore();
    planner.changeVersion = 1;
    const session = useSessionStore();
    session.token = "token";
    session.lastActivityAt = Date.now();
    useSettingsStore().loadState = "loaded";

    await offline.savePendingOperation(rejectedOperation);
    try {
      const wrapper = mount(AppShell, { global: { stubs: syncStubs } });
      await vi.advanceTimersByTimeAsync(180_000);

      expect(loadPlannerChangeVersion).toHaveBeenCalledTimes(36);
      expect(loadSnapshot).not.toHaveBeenCalled();
      expect(wrapper.get(".sync-status").text()).toBe("1 sync failed");
      await wrapper.get(".sync-status").trigger("click");
      expect(wrapper.text()).toContain("Discard failed changes");
      expect(wrapper.text()).not.toContain("Retry now");

      const remoteSnapshot = { tasks: [task({ id: "remote" })], subtasks: [], tags: [], links: [], attachments: [], changeVersion: 2 };
      vi.mocked(loadPlannerChangeVersion).mockResolvedValueOnce(2).mockResolvedValueOnce(2);
      vi.mocked(loadSnapshot).mockResolvedValueOnce(remoteSnapshot);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(loadSnapshot).toHaveBeenCalledTimes(1);
      expect(planner.changeVersion).toBe(2);
      expect(planner.tasks.some(({ id }) => id === "remote")).toBe(true);
      expect(await offline.pendingOperations()).toEqual([rejectedOperation]);
      expect(wrapper.get(".sync-status").text()).toBe("1 sync failed");
    } finally {
      await offline.removePendingOperation(rejectedOperation.operationId);
    }
  });

  it.each([
    { state: "pending", retryable: true },
    { state: "failed", retryable: true }
  ] as const)("retries $state work added to a rejected-only queue and stops when it is gone", async ({ state, retryable }) => {
    const planner = usePlannerStore();
    planner.applyPendingStatus([rejectedOperation]);
    planner.refreshPendingStatus = vi.fn(async () => {});
    planner.refreshIfChanged = vi.fn(async () => {});
    planner.refresh = vi.fn(async () => {});
    const session = useSessionStore();
    session.token = "token";
    session.lastActivityAt = Date.now();
    useSettingsStore().loadState = "loaded";
    const wrapper = mount(AppShell, { global: { stubs: syncStubs } });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(planner.refresh).not.toHaveBeenCalled();

    const eligibleOperation = { ...rejectedOperation, operationId: "eligible", entityId: "eligible-task", state, retryable };
    planner.applyPendingStatus([rejectedOperation, eligibleOperation]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(planner.refresh).toHaveBeenCalledTimes(1);
    await wrapper.get(".sync-status").trigger("click");
    expect(wrapper.text()).toContain("Retry now");

    planner.applyPendingStatus([eligibleOperation]);
    await nextTick();
    expect(wrapper.get(".sync-status").text()).toBe(state === "failed" ? "1 sync failed" : "1 pending");
    expect(wrapper.get(".sync-status").classes().includes("sync-status-error")).toBe(state === "failed");

    planner.applyPendingStatus([rejectedOperation]);
    await vi.advanceTimersByTimeAsync(60_000);
    planner.applyPendingStatus([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(planner.refresh).toHaveBeenCalledTimes(1);
    expect(wrapper.find(".sync-status").exists()).toBe(false);

    planner.applyPendingStatus([eligibleOperation]);
    session.token = null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(planner.refresh).toHaveBeenCalledTimes(1);
  });

  it("uses one configured order for desktop and mobile navigation", async () => {
    const planner = usePlannerStore();
    planner.refreshPendingStatus = vi.fn();
    planner.refreshIfChanged = vi.fn();
    const settings = useSettingsStore();
    settings.loadState = "loaded";
    settings.mainNavigationOrder = ["settings", "planner", "notes", "schedule", "tracker", "all", "archive"];

    const wrapper = mount(AppShell, {
      global: {
        stubs: {
          Button: { props: ["label", "icon"], template: "<button type='button' @click='$emit(\"click\")'>{{ label }}<slot /></button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          SubtaskCreateDialog: true,
          TaskDetailPanel: true
        }
      }
    });

    const labels = (selector: string) => wrapper.find(selector).findAll("button").map((button) => button.text());
    expect(labels(".desktop-nav")).toEqual(["Settings", "Planner", "Notes", "Schedule", "Tracker", "All Tasks", "Archive"]);

    await wrapper.find(".mobile-nav-button").trigger("click");
    expect(labels(".mobile-nav")).toEqual(["Settings", "Planner", "Notes", "Schedule", "Tracker", "All Tasks", "Archive"]);
  });

  it("preserves the interrupted route when the session becomes locked", async () => {
    const planner = usePlannerStore();
    planner.refreshPendingStatus = vi.fn();
    planner.refreshIfChanged = vi.fn();
    const session = useSessionStore();
    session.token = "token";
    session.lastActivityAt = Date.now();

    mount(AppShell, {
      global: {
        stubs: {
          Button: true,
          Dialog: true,
          SubtaskCreateDialog: true,
          TaskDetailPanel: true
        }
      }
    });

    session.lockLocal();
    await nextTick();

    expect(push).toHaveBeenCalledWith({ path: "/unlock", query: { redirect: "/notes?tag=work" } });
  });
});
