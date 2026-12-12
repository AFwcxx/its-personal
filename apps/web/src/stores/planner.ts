import { addDays, normalizeRecurrence, overdueTasks, plannerTasksForDate, scheduledTasksForDate, sortPlannerItems, todayISO, visibleArchiveItems, type Attachment, type PlannerSnapshot, type Subtask, type Tag, type Task, type TaskLink, type Tracker, type TrackerMark } from "@its-personal/shared";
import { defineStore } from "pinia";
import { cachedSnapshot, deleteAttachment as deleteAttachmentRequest, loadPlannerChangeVersion, loadSnapshot, plannerApi, updateCachedTaskNotes } from "../services/api.js";
import { refreshOnChange } from "../services/changeCheck.js";
import { claimTaskOperation, enqueuePendingOperation, generateLocalId, hasDurableOutbox, hasPendingTaskCreate, markPendingOperationFailed, pendingOperations, removeFailedPendingOperations, removePendingOperation, saveCompactedPendingOperation, sendPendingOperation, shouldShowOfflineDialog, type PendingOperation, type PendingState } from "../services/offline.js";
import { useSessionStore } from "./session.js";

type TaskWriteResult<T> = { accepted: true; response?: T } | { accepted: false };
type TaskAction = "create" | "complete" | "delete";
export const taskStorageErrorMessage = "Could not save the task on this device. Keep this page open and try again.";

const subtaskReorderDebounceMs = 250;
const taskNotesSendDelayMs = 500;
const taskNotesSendTimers = new WeakMap<object, Map<string, ReturnType<typeof setTimeout>>>();
const taskSendLocks = new Map<string, Promise<unknown>>();
const reconnectRefreshes = new WeakMap<object, Promise<void>>();
const taskEnqueues = new WeakMap<object, Map<string, {
  tail: Promise<unknown>;
  notes?: { accepted: string | undefined; latestId: string };
}>>();
let subtaskReorderRevision = 0;
const pendingSubtaskReorders = new Map<string, { orderedIds: string[]; revision: number; timer: ReturnType<typeof setTimeout> | null; inFlight: boolean }>();

export const usePlannerStore = defineStore("planner", {
  state: () => ({
    tasks: [] as Task[],
    subtasks: [] as Subtask[],
    tags: [] as Tag[],
    links: [] as TaskLink[],
    attachments: [] as Attachment[],
    trackers: [] as Tracker[],
    trackerMarks: [] as TrackerMark[],
    selectedTaskId: null as string | null,
    subtaskDialogTaskId: null as string | null,
    currentDate: todayISO(),
    timezone: null as string | null,
    status: "idle" as "idle" | "loading" | "offline" | "error",
    error: "",
    pendingEntityStates: {} as Record<string, PendingState>,
    pendingCount: 0,
    failedSyncCount: 0,
    retryableFailedSyncCount: 0,
    savedOfflineDialogVisible: false,
    taskWriteError: null as { taskId: string; operationId?: string; action?: TaskAction; kind?: "memory-only"; message: string } | null,
    taskNoteDrafts: new Map<string, { text: string; operationId: string; rejected: boolean }>(),
    taskNotesVersion: 0,
    acknowledgedTaskNotes: new Map<string, string>(),
    changeVersion: null as number | null
  }),
  getters: {
    selectedTask: (state) => state.tasks.find((task) => task.id === state.selectedTaskId) ?? null,
    activeTags: (state) => state.tags.filter((tag) => !tag.deletedAt && !tag.archivedAt),
    archiveTasks: (state) => visibleArchiveItems(state.tasks),
    today: (state) => state.currentDate
  },
  actions: {
    apply(snapshot: PlannerSnapshot) {
      this.tasks = snapshot.tasks.map((task) => ({
        ...task,
        recurrenceDate: task.recurrenceDate ?? null,
        tagIds: task.tagIds ?? (task.tagId ? [task.tagId] : []),
        subtasksCollapsed: task.subtasksCollapsed ?? false,
        recurrence: normalizeRecurrence(task.recurrence)
      }));
      this.subtasks = snapshot.subtasks ?? [];
      this.currentDate = snapshot.today ?? this.currentDate;
      this.timezone = snapshot.timezone ?? this.timezone;
      this.tags = snapshot.tags;
      this.links = snapshot.links;
      this.attachments = snapshot.attachments;
      this.trackers = snapshot.trackers ?? [];
      this.trackerMarks = snapshot.trackerMarks ?? [];
      this.changeVersion = snapshotChangeVersion(snapshot) ?? this.changeVersion;
    },
    async refresh() {
      this.status = "loading";
      const fallbackNotesVersion = this.taskNotesVersion;
      // The cache predates sync, but a cold load has no in-memory tasks to preserve.
      const isFallbackCurrent = () => this.tasks.length === 0 || fallbackNotesVersion === this.taskNotesVersion;
      try {
        await this.syncPending();
        const notesVersion = this.taskNotesVersion;
        const isCurrent = () => notesVersion === this.taskNotesVersion;
        await this.applyPendingProjection(await loadSnapshot(isCurrent), isCurrent);
        this.status = "idle";
      } catch (error) {
        const cached = cachedSnapshot();
        await this.applyPendingProjection(cached, isFallbackCurrent, true);
        if (cached || this.pendingCount > 0) {
          this.status = "offline";
        } else {
          this.status = "error";
          this.error = error instanceof Error ? error.message : "Unable to load planner";
        }
      }
    },
    tasksFor(date: string) {
      return plannerTasksForDate(this.tasks, date);
    },
    scheduledTasksFor(date: string) {
      return scheduledTasksForDate(this.tasks, date);
    },
    hasOpenSubtasks(taskId: string) {
      return this.subtasks.some((subtask) => subtask.taskId === taskId && subtask.completedAt === null && subtask.deletedAt === null);
    },
    overdue() {
      return overdueTasks(this.tasks, this.currentDate);
    },
    allVisible(search = "", showCompleted = false) {
      const q = search.toLowerCase();
      return sortPlannerItems(this.tasks.filter((task) => !task.deletedAt && (showCompleted || !task.completedAt) && task.title.toLowerCase().includes(q)));
    },
    async createTask(title: string, dueDate?: string, parentId: string | null = null, tagIds: string[] = []) {
      const now = new Date().toISOString();
      const id = generateLocalId("task");
      const operationId = generateLocalId("op");
      const task: Task = { id, title, parentId, dueDate: dueDate ?? this.currentDate, recurrenceDate: null, completedAt: null, pinned: false, subtasksCollapsed: false, tagId: tagIds[0] ?? null, tagIds, notes: "", recurrence: { type: "none" }, order: Date.now(), createdAt: now, updatedAt: now, deletedAt: null };
      this.tasks.push(task);
      const result = await this.writeTaskOperation<Task>({
        operationId,
        entityType: "task",
        entityId: id,
        method: "POST",
        path: "/api/planner/tasks",
        body: { id, operationId, title, dueDate: task.dueDate, parentId, tagIds },
        state: "pending",
        retryable: true,
        createdAt: now,
        updatedAt: now
      });
      if (!result.accepted) {
        this.tasks = this.tasks.filter((candidate) => candidate.id !== id);
        return null;
      }
      const saved = result.response;
      if (saved) this.tasks = this.tasks.map((candidate) => candidate.id === id ? preserveNewerNotes(candidate, task, saved) : candidate);
      return saved ?? task;
    },
    async createSubtask(taskId: string, title: string) {
      const siblingSubtasks = this.subtasks.filter((subtask) => subtask.taskId === taskId && subtask.deletedAt === null);
      const nextOrder = siblingSubtasks.length === 0 ? 1000 : Math.min(...siblingSubtasks.map((subtask) => subtask.order)) - 1000;
      const now = new Date().toISOString();
      const id = generateLocalId("subtask");
      const operationId = generateLocalId("op");
      const local: Subtask = { id, taskId, title, completedAt: null, order: nextOrder, createdAt: now, updatedAt: now, deletedAt: null };
      this.subtasks.push(local);
      const subtask = await this.writeOperation<Subtask>({
        operationId,
        entityType: "subtask",
        entityId: id,
        method: "POST",
        path: "/api/planner/subtasks",
        body: { id, operationId, taskId, title, order: nextOrder },
        state: "pending",
        retryable: true,
        createdAt: now,
        updatedAt: now
      }) ?? local;
      this.subtasks = this.subtasks.map((candidate) => candidate.id === id ? subtask : candidate);
      const task = this.tasks.find((candidate) => candidate.id === taskId);
      if (task?.subtasksCollapsed) await this.setSubtasksCollapsed(taskId, false);
      return subtask;
    },
    async updateTask(id: string, patch: Partial<Task>, deferSend = false) {
      if (typeof patch.notes === "string") this.taskNotesVersion++;
      const index = this.tasks.findIndex((candidate) => candidate.id === id);
      const current = this.tasks[index];
      const now = new Date().toISOString();
      const optimistic = current && { ...current, ...patch, updatedAt: now };
      if (optimistic) this.tasks[index] = optimistic;
      const optimisticEntry = this.tasks[index];
      const operationId = generateLocalId("op");
      const rollbackNotes = typeof patch.notes === "string" ? (accepted: string | undefined) => {
        const latestIndex = this.tasks.findIndex((candidate) => candidate.id === id);
        const latest = this.tasks[latestIndex];
        if (!latest || latest.notes !== patch.notes || accepted === undefined) return;
        this.tasks[latestIndex] = { ...(latest === optimisticEntry && current ? current : latest), notes: accepted };
      } : undefined;
      const task = await this.writeOperation<Task>({ operationId, entityType: "task", entityId: id, method: "PATCH", path: `/api/planner/tasks/${id}`, body: { ...patch, operationId }, ...(current && { base: baseForPatch(current, patch) }), state: "pending", retryable: true, createdAt: now, updatedAt: now }, deferSend, rollbackNotes);
      if (task && optimistic) this.tasks = this.tasks.map((candidate) => candidate.id === id ? reconcileTaskResponse(candidate, optimistic, task, patch) : candidate);
      if (!rollbackNotes && this.taskWriteError?.operationId === operationId && this.tasks[index] === optimisticEntry && current) this.tasks[index] = current;
      return task ?? optimistic;
    },
    async updateSubtask(id: string, patch: Partial<Subtask>) {
      const current = this.subtasks.find((candidate) => candidate.id === id);
      if (!current) throw new Error("Subtask not found");
      const optimistic = { ...current, ...patch, updatedAt: new Date().toISOString() };
      this.subtasks = this.subtasks.map((candidate) => candidate.id === id ? optimistic : candidate);
      const operationId = generateLocalId("op");
      const subtask = await this.writeOperation<Subtask>({ operationId, entityType: "subtask", entityId: id, method: "PATCH", path: `/api/planner/subtasks/${id}`, body: { ...patch, operationId }, base: baseForPatch(current, patch), state: "pending", retryable: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      if (subtask) this.subtasks = this.subtasks.map((candidate) => candidate.id === id ? reconcileSubtaskResponse(candidate, optimistic, subtask, patch) : candidate);
      return subtask ?? optimistic;
    },
    async completeTask(id: string) {
      const current = this.tasks.find((candidate) => candidate.id === id);
      if (!current || current.deletedAt) return "not-found" as const;
      if (this.hasOpenSubtasks(id)) return "blocked" as const;
      const completedAt = new Date().toISOString();
      const optimistic = { ...current, completedAt, updatedAt: completedAt };
      this.tasks = this.tasks.map((candidate) => candidate.id === id ? optimistic : candidate);
      const optimisticEntry = this.tasks.find((candidate) => candidate.id === id);
      const operationId = generateLocalId("op");
      const result = await this.writeTaskOperation<Task>({ operationId, entityType: "task", entityId: id, method: "POST", path: `/api/planner/tasks/${id}/complete`, body: { operationId, completedAt }, state: "pending", retryable: true, createdAt: completedAt, updatedAt: completedAt });
      if (!result.accepted) {
        this.tasks = this.tasks.map((candidate) => candidate.id === id && candidate.completedAt === completedAt
          ? { ...candidate, completedAt: current.completedAt, updatedAt: candidate === optimisticEntry ? current.updatedAt : candidate.updatedAt }
          : candidate);
        return "storage-error" as const;
      }
      const task = result.response;
      if (task) this.tasks = this.tasks.map((candidate) => candidate.id === id ? preserveNewerNotes(candidate, current, task) : candidate);
      return "completed" as const;
    },
    async toggleSubtask(id: string) {
      const subtask = this.subtasks.find((candidate) => candidate.id === id);
      if (!subtask) return;
      await this.updateSubtask(id, { completedAt: subtask.completedAt ? null : new Date().toISOString() });
    },
    async setSubtasksCollapsed(id: string, collapsed: boolean) {
      if (this.status === "offline" && !hasDurableOutbox()) {
        this.tasks = this.tasks.map((task) => task.id === id ? { ...task, subtasksCollapsed: collapsed } : task);
        return;
      }
      await this.updateTask(id, { subtasksCollapsed: collapsed });
    },
    async reorderTasks(tasks: Task[]) {
      const originalById = new Map(this.tasks.map((task) => [task.id, task]));
      const updates = tasks.map((task, index) => ({ ...task, order: (index + 1) * 1000 }));
      this.tasks = this.tasks.map((task) => updates.find((updated) => updated.id === task.id) ?? task);
      for (const task of updates) {
        const original = originalById.get(task.id);
        if (!original || original.order === task.order) continue;
        const operationId = generateLocalId("op");
        const saved = await this.writeOperation<Task>({
          operationId,
          entityType: "task",
          entityId: task.id,
          method: "PATCH",
          path: `/api/planner/tasks/${task.id}`,
          body: { order: task.order, operationId },
          base: { order: original.order },
          state: "pending",
          retryable: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        });
        if (saved) this.tasks = this.tasks.map((candidate) => candidate.id === task.id ? reconcileTaskResponse(candidate, { ...original, order: task.order }, saved, { order: task.order }) : candidate);
      }
    },
    async reorderSubtasks(subtasks: Subtask[]) {
      const updates = subtasks.map((subtask, index) => ({ ...subtask, order: (index + 1) * 1000 }));
      const taskId = updates[0]?.taskId;
      this.subtasks = this.subtasks.map((subtask) => updates.find((updated) => updated.id === subtask.id) ?? subtask);
      if (!taskId || updates.some((subtask) => subtask.taskId !== taskId)) return;
      queueSubtaskReorder(this, taskId, updates.map((subtask) => subtask.id));
    },
    async deleteTask(id: string) {
      const operationId = generateLocalId("op");
      const result = await this.writeTaskOperation<void>({ operationId, entityType: "task", entityId: id, method: "DELETE", path: `/api/planner/tasks/${id}`, body: { operationId }, state: "pending", retryable: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      if (!result.accepted) return false;
      const deletedAt = new Date().toISOString();
      this.tasks = this.tasks.map((task) => task.id === id ? { ...task, deletedAt } : task);
      this.subtasks = this.subtasks.map((subtask) => subtask.taskId === id ? { ...subtask, deletedAt } : subtask);
      this.taskNoteDrafts.delete(id);
      return true;
    },
    async deleteSubtask(id: string) {
      const operationId = generateLocalId("op");
      await this.writeOperation<void>({ operationId, entityType: "subtask", entityId: id, method: "DELETE", path: `/api/planner/subtasks/${id}`, body: { operationId }, state: "pending", retryable: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      this.subtasks = this.subtasks.map((subtask) => subtask.id === id ? { ...subtask, deletedAt: new Date().toISOString() } : subtask);
    },
    async createTag(name: string, color: string | null) {
      const now = new Date().toISOString();
      const id = generateLocalId("tag");
      const operationId = generateLocalId("op");
      const tag: Tag = { id, name, color, archivedAt: null, createdAt: now, updatedAt: now, deletedAt: null };
      this.tags.push(tag);
      const saved = await this.writeOperation<Tag>({ operationId, entityType: "tag", entityId: id, method: "POST", path: "/api/planner/tags", body: { id, operationId, name, color }, state: "pending", retryable: true, createdAt: now, updatedAt: now });
      if (saved) this.tags = this.tags.map((candidate) => candidate.id === id ? saved : candidate);
      return saved ?? tag;
    },
    async updateTag(id: string, patch: Partial<Tag>) {
      const current = this.tags.find((tag) => tag.id === id);
      if (!current) throw new Error("Tag not found");
      const optimistic = { ...current, ...patch, updatedAt: new Date().toISOString() };
      this.tags = this.tags.map((tag) => tag.id === id ? optimistic : tag);
      const operationId = generateLocalId("op");
      const saved = await this.writeOperation<Tag>({ operationId, entityType: "tag", entityId: id, method: "PATCH", path: `/api/planner/tags/${id}`, body: { ...patch, operationId }, base: baseForPatch(current, patch), state: "pending", retryable: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      if (saved) this.tags = this.tags.map((tag) => tag.id === id ? saved : tag);
      return saved ?? optimistic;
    },
    async deleteTag(id: string) {
      const operationId = generateLocalId("op");
      await this.writeOperation<void>({ operationId, entityType: "tag", entityId: id, method: "DELETE", path: `/api/planner/tags/${id}`, body: { operationId }, state: "pending", retryable: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      this.tags = this.tags.filter((tag) => tag.id !== id);
    },
    async createLink(taskId: string, url: string) {
      const now = new Date().toISOString();
      const id = generateLocalId("link");
      const operationId = generateLocalId("op");
      const link: TaskLink = { id, taskId, url, label: null, note: null, createdAt: now, deletedAt: null };
      this.links.push(link);
      const saved = await this.writeOperation<TaskLink>({ operationId, entityType: "link", entityId: id, method: "POST", path: "/api/planner/links", body: { id, operationId, taskId, url }, state: "pending", retryable: true, createdAt: now, updatedAt: now });
      if (saved) this.links = this.links.map((candidate) => candidate.id === id ? saved : candidate);
      return saved ?? link;
    },
    async updateLink(id: string, patch: Pick<TaskLink, "note">) {
      const existing = this.links.find((link) => link.id === id && !link.deletedAt);
      if (!existing) return;
      const now = new Date().toISOString();
      const operationId = generateLocalId("op");
      this.links = this.links.map((link) => link.id === id ? { ...link, ...patch } : link);
      const saved = await this.writeOperation<TaskLink>({ operationId, entityType: "link", entityId: id, method: "PATCH", path: `/api/planner/links/${id}`, body: { ...patch, operationId }, base: { note: existing.note ?? null }, state: "pending", retryable: true, createdAt: now, updatedAt: now });
      if (saved) this.links = this.links.map((link) => link.id === id ? saved : link);
    },
    async deleteLink(id: string) {
      const operationId = generateLocalId("op");
      await this.writeOperation<void>({ operationId, entityType: "link", entityId: id, method: "DELETE", path: `/api/planner/links/${id}`, body: { operationId }, state: "pending", retryable: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      this.links = this.links.map((link) => link.id === id ? { ...link, deletedAt: new Date().toISOString() } : link);
    },
    async deleteAttachment(id: string) {
      await deleteAttachmentRequest(id);
      this.attachments = this.attachments.map((attachment) => attachment.id === id ? { ...attachment, deletedAt: new Date().toISOString() } : attachment);
    },
    async createTracker(name: string, activeFromMonth: string) {
      const now = new Date().toISOString();
      const id = generateLocalId("tracker");
      const operationId = generateLocalId("op");
      const tracker: Tracker = { id, name, activeFromMonth, retiredFromMonth: null, createdAt: now, updatedAt: now };
      this.trackers.push(tracker);
      const saved = await this.writeOperation<Tracker>({ operationId, entityType: "tracker", entityId: id, method: "POST", path: "/api/planner/trackers", body: { id, operationId, name, activeFromMonth }, state: "pending", retryable: true, createdAt: now, updatedAt: now });
      if (saved) this.trackers = this.trackers.map((candidate) => candidate.id === id ? saved : candidate);
      return saved ?? tracker;
    },
    async updateTracker(id: string, patch: Partial<Pick<Tracker, "name" | "retiredFromMonth">>) {
      const current = this.trackers.find((tracker) => tracker.id === id);
      if (!current) throw new Error("Tracker not found");
      const now = new Date().toISOString();
      const optimistic = { ...current, ...patch, updatedAt: now };
      this.trackers = this.trackers.map((tracker) => tracker.id === id ? optimistic : tracker);
      const operationId = generateLocalId("op");
      const saved = await this.writeOperation<Tracker>({ operationId, entityType: "tracker", entityId: id, method: "PATCH", path: `/api/planner/trackers/${id}`, body: { ...patch, operationId }, base: baseForPatch(current, patch), state: "pending", retryable: true, createdAt: now, updatedAt: now });
      if (saved) this.trackers = this.trackers.map((tracker) => tracker.id === id ? saved : tracker);
      return saved ?? optimistic;
    },
    async setTrackerMark(trackerId: string, date: string, completed: boolean) {
      const now = new Date().toISOString();
      const existing = this.trackerMarks.find((mark) => mark.trackerId === trackerId && mark.date === date);
      this.trackerMarks = completed
        ? [...this.trackerMarks.filter((mark) => mark.trackerId !== trackerId || mark.date !== date), { trackerId, date, completedAt: now, updatedAt: now }]
        : this.trackerMarks.filter((mark) => mark.trackerId !== trackerId || mark.date !== date);
      const operationId = generateLocalId("op");
      await this.writeOperation({ operationId, entityType: "tracker-mark", entityId: `tracker-mark:${trackerId}:${date}`, method: "PATCH", path: `/api/planner/trackers/${trackerId}/marks/${date}`, body: { operationId, trackerId, date, completed }, base: { completed: Boolean(existing) }, state: "pending", retryable: true, createdAt: now, updatedAt: now });
    },
    async writeOperation<T>(operation: PendingOperation, deferSend = false, rollbackNotes?: (accepted: string | undefined) => void) {
      if (operation.entityType === "task") {
        const result = await this.writeTaskOperation<T>(operation, deferSend, rollbackNotes);
        return result.accepted ? result.response : undefined;
      }
      const isJsdom = typeof navigator !== "undefined" && navigator.userAgent.includes("jsdom");
      if (isJsdom && !hasDurableOutbox()) return await this.writeOperationDirect<T>(operation);
      const compacted = await saveCompactedPendingOperation(operation);
      if (!compacted) {
        await this.refreshPendingStatus();
        return undefined;
      }
      try {
        const session = useSessionStore();
        if (typeof navigator !== "undefined" && navigator.onLine === false) {
          await this.refreshPendingStatus();
          if (shouldShowOfflineDialog()) this.savedOfflineDialogVisible = true;
          return undefined;
        }
        if (await waitsForTaskCreate(compacted)) {
          await this.refreshPendingStatus();
          return undefined;
        }
        const response = await sendPendingOperationWithTimeout(compacted, session);
        if (response.status === 401) {
          session.lockLocal();
          await this.refreshPendingStatus();
          return undefined;
        }
        if (!response.ok) {
          await markPendingOperationFailed(compacted.operationId, response.status >= 500);
          await this.refreshPendingStatus();
          if (response.status >= 400 && response.status < 500) return undefined;
          throw new Error(await response.text());
        }
        await removePendingOperation(compacted.operationId);
        await this.refreshPendingStatus();
        return response.status === 204 ? undefined : await response.json() as T;
      } catch {
        if (shouldShowOfflineDialog()) this.savedOfflineDialogVisible = true;
        await this.refreshPendingStatus();
        return undefined;
      }
    },
    async writeTaskOperation<T>(operation: PendingOperation, deferSend = false, rollbackNotes?: (accepted: string | undefined) => void): Promise<TaskWriteResult<T>> {
      const isJsdom = typeof navigator !== "undefined" && navigator.userAgent.includes("jsdom");
      if (isJsdom && !hasDurableOutbox()) return { accepted: true, response: await this.writeOperationDirect<T>(operation) };
      const id = operation.entityId;
      const action: TaskAction | undefined = operation.method === "DELETE" ? "delete"
        : operation.method === "POST" ? (operation.path.endsWith("/complete") ? "complete" : "create") : undefined;
      const error = this.taskWriteError;
      // Retried creates get a new task ID. Only clear the matching error seen at the start of this action.
      const priorError = action && error?.action === action && (action === "create" || error.taskId === id) ? error : null;
      const text = operation.body.notes;
      const noteEdit = typeof text === "string";
      const enqueues = taskEnqueues.get(this) ?? new Map();
      taskEnqueues.set(this, enqueues);
      const entry = enqueues.get(id) ?? { tail: Promise.resolve() };
      enqueues.set(id, entry);
      if (noteEdit) {
        const base = operation.base?.notes;
        entry.notes ??= { accepted: typeof base === "string" ? base : undefined, latestId: operation.operationId };
        entry.notes.latestId = operation.operationId;
        if (operation.method === "PATCH") {
          this.taskNoteDrafts.set(id, { text, operationId: operation.operationId, rejected: false });
        }
      }
      const notes = noteEdit ? entry.notes : undefined;
      // Order local persistence, not the network sends. Only a successful enqueue can advance the compaction base.
      const enqueue = entry.tail.then(async () => {
        if (notes?.accepted !== undefined) operation.base = { ...operation.base, notes: notes.accepted };
        try {
          const queued = await enqueuePendingOperation(operation);
          if (priorError && this.taskWriteError === priorError) this.taskWriteError = null;
          if (notes && noteEdit) notes.accepted = text;
          if (notes?.latestId === operation.operationId) {
            if (this.taskNoteDrafts.get(id)?.operationId === operation.operationId) this.taskNoteDrafts.delete(id);
            if (queued.operation && !hasDurableOutbox() && (navigator.onLine === false || deferSend)) {
              this.taskWriteError = {
                taskId: id,
                operationId: queued.operation.operationId,
                kind: "memory-only",
                message: "Offline storage is unavailable. Keep this page open and save again when online."
              };
            } else if (this.taskWriteError?.taskId === id) {
              this.taskWriteError = null;
            }
          }
          return queued;
        } catch {
          if (!notes || notes.latestId === operation.operationId) {
            this.taskWriteError = { taskId: id, operationId: operation.operationId, ...(action && { action }), message: taskStorageErrorMessage };
            const draft = this.taskNoteDrafts.get(id);
            if (draft?.operationId === operation.operationId) draft.rejected = true;
            rollbackNotes?.(notes?.accepted);
          }
          return undefined;
        } finally {
          if (notes?.latestId === operation.operationId) entry.notes = undefined;
          if (entry.tail === enqueue) enqueues.delete(id);
        }
      });
      entry.tail = enqueue;
      const queued = await enqueue;
      if (!queued) return { accepted: false };
      if (queued.operation && deferSend && navigator.onLine !== false) this.scheduleTaskNotesSend(id);
      if (navigator.onLine === false || deferSend || !queued.operation) {
        if (queued.statusChanged || !this.pendingEntityStates[id]) await this.refreshPendingStatus();
        if (queued.operation && (hasDurableOutbox() || !noteEdit) && navigator.onLine === false && shouldShowOfflineDialog()) {
          this.savedOfflineDialogVisible = true;
        }
        return { accepted: true };
      }
      const response = await this.flushTaskWrites(id, queued.operation.operationId, noteEdit);
      return response && response.status !== 204 ? { accepted: true, response: await response.json() as T } : { accepted: true };
    },
    scheduleTaskNotesSend(id: string) {
      const timers = taskNotesSendTimers.get(this) ?? new Map<string, ReturnType<typeof setTimeout>>();
      taskNotesSendTimers.set(this, timers);
      clearTimeout(timers.get(id));
      timers.set(id, setTimeout(() => {
        timers.delete(id);
        void this.flushTaskWrites(id);
      }, taskNotesSendDelayMs));
    },
    async flushTaskWrites(id: string, targetId?: string, noteEdit = true): Promise<Response | undefined> {
      try {
        return await withTaskSendLock(id, async () => {
          while (navigator.onLine !== false && (targetId || !taskNotesSendTimers.get(this)?.has(id))) {
            const result = await sendNextTaskOperation(this, id);
            if (!result || result.locked) return undefined;
            if (result.operationId === targetId) return result.response;
          }
        });
      } catch {
        if (hasDurableOutbox() || !noteEdit) {
          if (shouldShowOfflineDialog()) this.savedOfflineDialogVisible = true;
        } else {
          this.taskWriteError = { taskId: id, message: "The task could not be synced and offline storage is unavailable. Keep this page open and try again." };
        }
        return undefined;
      } finally {
        await this.refreshPendingStatus();
      }
    },
    async writeOperationDirect<T>(operation: PendingOperation) {
      const body = { ...operation.body };
      delete body.operationId;
      delete body.id;
      if (operation.entityType === "task" && operation.method === "POST" && operation.path.endsWith("/complete")) return await plannerApi.completeTask(operation.entityId) as T;
      if (operation.entityType === "task" && operation.method === "POST") return await plannerApi.createTask(body as Partial<Task> & { title: string }) as T;
      if (operation.entityType === "task" && operation.method === "PATCH") return await plannerApi.updateTask(operation.entityId, body as Partial<Task>) as T;
      if (operation.entityType === "task" && operation.method === "DELETE") return await plannerApi.deleteTask(operation.entityId) as T;
      if (operation.entityType === "subtask" && operation.method === "POST") return await plannerApi.createSubtask(body as Pick<Subtask, "taskId" | "title"> & Partial<Subtask>) as T;
      if (operation.entityType === "subtask" && operation.method === "PATCH") return await plannerApi.updateSubtask(operation.entityId, body as Partial<Subtask>) as T;
      if (operation.entityType === "subtask" && operation.method === "DELETE") return await plannerApi.deleteSubtask(operation.entityId) as T;
      if (operation.entityType === "subtask-order" && operation.method === "PATCH") return await plannerApi.reorderSubtasks(operation.entityId, body as { orderedIds: string[] }) as T;
      if (operation.entityType === "tag" && operation.method === "POST") return await plannerApi.createTag(body as Pick<Tag, "name"> & Partial<Tag>) as T;
      if (operation.entityType === "tag" && operation.method === "PATCH") return await plannerApi.updateTag(operation.entityId, body as Partial<Tag>) as T;
      if (operation.entityType === "tag" && operation.method === "DELETE") return await plannerApi.deleteTag(operation.entityId) as T;
      if (operation.entityType === "link" && operation.method === "POST") return await plannerApi.createLink(body as Pick<TaskLink, "taskId" | "url"> & Partial<TaskLink>) as T;
      if (operation.entityType === "link" && operation.method === "PATCH") return await plannerApi.updateLink(operation.entityId, body as Pick<TaskLink, "note">) as T;
      if (operation.entityType === "link" && operation.method === "DELETE") return await plannerApi.deleteLink(operation.entityId) as T;
      if (operation.entityType === "tracker" && operation.method === "POST") return await plannerApi.createTracker(body as Pick<Tracker, "name" | "activeFromMonth">) as T;
      if (operation.entityType === "tracker" && operation.method === "PATCH") return await plannerApi.updateTracker(operation.entityId, body as Partial<Pick<Tracker, "name" | "retiredFromMonth">>) as T;
      if (operation.entityType === "tracker-mark" && operation.method === "PATCH") return await plannerApi.setTrackerMark(String(body.trackerId), String(body.date), Boolean(body.completed)) as T;
      return undefined as T;
    },
    async refreshPendingStatus() {
      this.applyPendingStatus(await pendingOperations());
    },
    applyPendingStatus(operations: PendingOperation[]) {
      this.pendingCount = operations.length;
      this.failedSyncCount = operations.filter((operation) => operation.state === "failed").length;
      this.retryableFailedSyncCount = operations.filter((operation) => operation.state === "failed" && operation.retryable !== false).length;
      const states: Record<string, PendingState> = {};
      for (const { entityId, state } of operations) {
        if (states[entityId] !== "failed") states[entityId] = state;
      }
      this.pendingEntityStates = states;
    },
    refreshIfChanged(canPoll: () => boolean = () => true) {
      return refreshOnChange(this, loadPlannerChangeVersion, () => !reconnectRefreshes.has(this) && canPoll());
    },
    refreshOnReconnect() {
      const pending = reconnectRefreshes.get(this);
      if (pending) return pending;
      const refresh = this.refresh().finally(() => reconnectRefreshes.delete(this));
      reconnectRefreshes.set(this, refresh);
      return refresh;
    },
    waitForReconnect() {
      return reconnectRefreshes.get(this);
    },
    refreshCurrentDate(now = new Date()) {
      this.currentDate = todayISO(now, this.timezone ?? undefined);
    },
    async discardFailedSyncOperations() {
      await removeFailedPendingOperations();
      await this.refresh();
    },
    async applyPendingProjection(snapshot: PlannerSnapshot | null, isCurrent: () => boolean, fallback = false) {
      const operations = await pendingOperations();
      if (!isCurrent()) return;
      const enqueues = taskEnqueues.get(this);
      // A refresh can still see the old note while IndexedDB is accepting the edit.
      const optimisticNotes = enqueues?.size
        ? new Map(this.tasks.filter(({ id }) => enqueues.get(id)?.notes).map(({ id, notes }) => [id, notes]))
        : undefined;
      const acknowledged = this.acknowledgedTaskNotes;
      // A note can be acknowledged for a task that was never in the cache.
      const previous = fallback && snapshot && acknowledged.size
        ? this.tasks.filter(({ id }) => acknowledged.has(id))
        : [];
      if (snapshot) this.apply(snapshot);
      if (!fallback) {
        acknowledged.clear();
      } else if (acknowledged.size) {
        const ids = new Set(this.tasks.map(({ id }) => id));
        this.tasks = [...this.tasks, ...previous.filter(({ id }) => !ids.has(id))].map((task) => {
          const notes = acknowledged.get(task.id);
          return notes !== undefined && notes !== task.notes ? { ...task, notes } : task;
        });
      }
      for (const operation of operations) {
        this.applyPendingOperation(operation);
      }
      if (optimisticNotes?.size) {
        this.tasks = this.tasks.map((task) => {
          const notes = optimisticNotes.get(task.id);
          return notes !== undefined && notes !== task.notes ? { ...task, notes } : task;
        });
      }
      this.applyPendingStatus(operations);
    },
    applyPendingOperation(operation: PendingOperation) {
      if (operation.entityType === "task") {
        this.applyPendingTaskOperation(operation);
      } else if (operation.entityType === "subtask") {
        this.applyPendingSubtaskOperation(operation);
      } else if (operation.entityType === "subtask-order") {
        this.applyPendingSubtaskOrderOperation(operation);
      } else if (operation.entityType === "tag") {
        this.applyPendingTagOperation(operation);
      } else if (operation.entityType === "link") {
        this.applyPendingLinkOperation(operation);
      } else if (operation.entityType === "tracker") {
        this.applyPendingTrackerOperation(operation);
      } else if (operation.entityType === "tracker-mark") {
        this.applyPendingTrackerMarkOperation(operation);
      }
    },
    applyPendingTaskOperation(operation: PendingOperation) {
      const existing = this.tasks.find((task) => task.id === operation.entityId);
      if (operation.method === "POST" && operation.path.endsWith("/complete")) {
        if (this.hasOpenSubtasks(operation.entityId)) return;
        if (existing) this.tasks = this.tasks.map((task) => task.id === operation.entityId ? { ...task, completedAt: operation.body.completedAt as string ?? task.completedAt, updatedAt: operation.updatedAt } : task);
        return;
      }
      if (operation.method === "POST") {
        const task = taskFromPendingOperation(operation, existing);
        this.tasks = existing ? this.tasks.map((candidate) => candidate.id === task.id ? task : candidate) : [...this.tasks, task];
        return;
      }
      if (operation.method === "PATCH" && existing) {
        this.tasks = this.tasks.map((task) => task.id === operation.entityId ? normalizeTask({ ...task, ...bodyWithoutOperationId(operation.body), updatedAt: operation.updatedAt } as Task) : task);
        return;
      }
      if (operation.method === "DELETE" && existing) {
        this.tasks = this.tasks.map((task) => task.id === operation.entityId ? { ...task, deletedAt: operation.updatedAt } : task);
        this.subtasks = this.subtasks.map((subtask) => subtask.taskId === operation.entityId ? { ...subtask, deletedAt: operation.updatedAt } : subtask);
      }
    },
    applyPendingSubtaskOperation(operation: PendingOperation) {
      const existing = this.subtasks.find((subtask) => subtask.id === operation.entityId);
      if (operation.method === "POST") {
        const subtask = subtaskFromPendingOperation(operation, existing);
        this.subtasks = existing ? this.subtasks.map((candidate) => candidate.id === subtask.id ? subtask : candidate) : [...this.subtasks, subtask];
        return;
      }
      if (operation.method === "PATCH" && existing) {
        this.subtasks = this.subtasks.map((subtask) => subtask.id === operation.entityId ? { ...subtask, ...bodyWithoutOperationId(operation.body), updatedAt: operation.updatedAt } as Subtask : subtask);
        return;
      }
      if (operation.method === "DELETE" && existing) {
        this.subtasks = this.subtasks.map((subtask) => subtask.id === operation.entityId ? { ...subtask, deletedAt: operation.updatedAt } : subtask);
      }
    },
    applyPendingSubtaskOrderOperation(operation: PendingOperation) {
      if (operation.method !== "PATCH") return;
      const orderedIds = Array.isArray(operation.body.orderedIds) ? operation.body.orderedIds.filter((id): id is string => typeof id === "string") : [];
      if (orderedIds.length === 0) return;
      const orderById = new Map(orderedIds.map((id, index) => [id, (index + 1) * 1000]));
      this.subtasks = this.subtasks.map((subtask) => subtask.taskId === operation.entityId && orderById.has(subtask.id) ? { ...subtask, order: orderById.get(subtask.id)!, updatedAt: operation.updatedAt } : subtask);
    },
    applyPendingTagOperation(operation: PendingOperation) {
      const existing = this.tags.find((tag) => tag.id === operation.entityId);
      if (operation.method === "POST") {
        const tag = tagFromPendingOperation(operation, existing);
        this.tags = existing ? this.tags.map((candidate) => candidate.id === tag.id ? tag : candidate) : [...this.tags, tag];
        return;
      }
      if (operation.method === "PATCH" && existing) {
        this.tags = this.tags.map((tag) => tag.id === operation.entityId ? { ...tag, ...bodyWithoutOperationId(operation.body), updatedAt: operation.updatedAt } as Tag : tag);
        return;
      }
      if (operation.method === "DELETE" && existing) {
        this.tags = this.tags.map((tag) => tag.id === operation.entityId ? { ...tag, deletedAt: operation.updatedAt } : tag);
      }
    },
    applyPendingLinkOperation(operation: PendingOperation) {
      const existing = this.links.find((link) => link.id === operation.entityId);
      if (operation.method === "POST" || (operation.method === "PATCH" && existing)) {
        const link = linkFromPendingOperation(operation, existing);
        this.links = existing ? this.links.map((candidate) => candidate.id === link.id ? link : candidate) : [...this.links, link];
        return;
      }
      if (operation.method === "DELETE" && existing) {
        this.links = this.links.map((link) => link.id === operation.entityId ? { ...link, deletedAt: operation.updatedAt } : link);
      }
    },
    applyPendingTrackerOperation(operation: PendingOperation) {
      const existing = this.trackers.find((tracker) => tracker.id === operation.entityId);
      if (operation.method === "POST") {
        const tracker = trackerFromPendingOperation(operation, existing);
        this.trackers = existing ? this.trackers.map((candidate) => candidate.id === tracker.id ? tracker : candidate) : [...this.trackers, tracker];
      } else if (operation.method === "PATCH" && existing) {
        this.trackers = this.trackers.map((tracker) => tracker.id === operation.entityId ? { ...tracker, ...bodyWithoutOperationId(operation.body), updatedAt: operation.updatedAt } as Tracker : tracker);
      }
    },
    applyPendingTrackerMarkOperation(operation: PendingOperation) {
      if (operation.method !== "PATCH") return;
      const trackerId = stringValue(operation.body.trackerId, "");
      const date = stringValue(operation.body.date, "");
      this.trackerMarks = this.trackerMarks.filter((mark) => mark.trackerId !== trackerId || mark.date !== date);
      if (operation.body.completed === true) this.trackerMarks.push({ trackerId, date, completedAt: operation.updatedAt, updatedAt: operation.updatedAt });
    },
    async syncPending() {
      const operations = await pendingOperations();
      for (const operation of operations) {
        if (operation.retryable === false) continue;
        if (operation.entityType === "task") {
          const waitingForNote = operation.method === "PATCH" && taskNotesSendTimers.get(this)?.has(operation.entityId);
          if (navigator.onLine === false || waitingForNote) continue;
          const result = await withTaskSendLock(operation.entityId, () => sendNextTaskOperation(this, operation.entityId, operation.operationId)).catch(() => undefined);
          if (result?.locked) break;
          continue;
        }
        if (await waitsForTaskCreate(operation)) continue;
        try {
          const session = useSessionStore();
          const response = await sendPendingOperation(operation, session);
          if (response.status === 401) {
            session.lockLocal();
            break;
          }
          if (!response.ok) {
            await markPendingOperationFailed(operation.operationId, response.status >= 500);
            continue;
          }
          await removePendingOperation(operation.operationId);
        } catch {
          await markPendingOperationFailed(operation.operationId);
        }
      }
      await this.refreshPendingStatus();
    },
    dateForTab(tab: string, today?: string) {
      const baseDate = today ?? this.currentDate;
      if (tab === "today") return baseDate;
      if (tab === "tomorrow") return addDays(baseDate, 1);
      if (tab === "day-after") return addDays(baseDate, 2);
      return baseDate;
    }
  }
});

async function waitsForTaskCreate(operation: PendingOperation): Promise<boolean> {
  if (operation.entityType !== "subtask" || operation.method !== "POST" || operation.path !== "/api/planner/subtasks") return false;
  const taskId = operation.body.taskId;
  // Read current state in case this pass acknowledged the parent. Defer if storage cannot confirm it.
  return typeof taskId === "string" && await hasPendingTaskCreate(taskId).catch(() => true);
}

async function withTaskSendLock<T>(id: string, send: () => Promise<T>): Promise<T> {
  if (navigator.locks) return await navigator.locks.request(`its-personal-task:${id}`, send);
  const previous = taskSendLocks.get(id) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(send);
  taskSendLocks.set(id, current);
  try {
    return await current;
  } finally {
    if (taskSendLocks.get(id) === current) taskSendLocks.delete(id);
  }
}

async function sendNextTaskOperation(planner: ReturnType<typeof usePlannerStore>, id: string, expectedId?: string) {
  const operation = await claimTaskOperation(id, expectedId);
  if (!operation) return undefined;
  const session = useSessionStore();
  const response = await sendPendingOperationWithTimeout(operation, session);
  if (response.status === 401) {
    session.lockLocal();
    return { operationId: operation.operationId, locked: true };
  }
  if (!response.ok) {
    const retryable = response.status >= 500;
    await markPendingOperationFailed(operation.operationId, retryable);
    // A server error can leave the outcome unknown. Stop this flush and retry the sent head unchanged later.
    if (retryable) throw new Error("Task write failed");
    return { operationId: operation.operationId };
  }
  // A snapshot fetched before this acknowledgement may not contain the note we are about to dequeue.
  if (typeof operation.body.notes === "string") {
    planner.taskNotesVersion++;
    planner.acknowledgedTaskNotes.set(id, operation.body.notes);
    updateCachedTaskNotes(id, operation.body.notes);
  }
  await removePendingOperation(operation.operationId);
  const warning = planner.taskWriteError;
  if (warning?.kind === "memory-only" && warning.taskId === id && warning.operationId === operation.operationId) {
    planner.taskWriteError = null;
  }
  return { operationId: operation.operationId, response };
}

function queueSubtaskReorder(planner: ReturnType<typeof usePlannerStore>, taskId: string, orderedIds: string[]): void {
  const entry = pendingSubtaskReorders.get(taskId) ?? { orderedIds, revision: 0, timer: null, inFlight: false };
  entry.orderedIds = orderedIds;
  entry.revision = ++subtaskReorderRevision;
  if (entry.timer) clearTimeout(entry.timer);
  if (!entry.inFlight) {
    entry.timer = setTimeout(() => {
      void flushSubtaskReorder(planner, taskId);
    }, subtaskReorderDebounceMs);
  }
  pendingSubtaskReorders.set(taskId, entry);
}

async function flushSubtaskReorder(planner: ReturnType<typeof usePlannerStore>, taskId: string): Promise<void> {
  const entry = pendingSubtaskReorders.get(taskId);
  if (!entry || entry.inFlight) return;
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;
  entry.inFlight = true;
  const revision = entry.revision;
  const orderedIds = [...entry.orderedIds];
  const now = new Date().toISOString();
  const operationId = generateLocalId("op");
  await planner.writeOperation<Subtask[]>({
    operationId,
    entityType: "subtask-order",
    entityId: taskId,
    method: "PATCH",
    path: `/api/planner/tasks/${taskId}/subtasks/order`,
    body: { orderedIds, operationId },
    state: "pending",
    retryable: true,
    createdAt: now,
    updatedAt: now
  });
  const latest = pendingSubtaskReorders.get(taskId);
  if (!latest) return;
  latest.inFlight = false;
  if (latest.revision !== revision) {
    latest.timer = setTimeout(() => {
      void flushSubtaskReorder(planner, taskId);
    }, 0);
    return;
  }
  pendingSubtaskReorders.delete(taskId);
}

function baseForPatch<T extends Record<string, unknown>>(current: T, patch: Partial<T>): Record<string, unknown> {
  return Object.fromEntries(Object.keys(patch).map((key) => [key, current[key]]));
}

const immediateWriteTimeoutMs = 1500;

async function sendPendingOperationWithTimeout(operation: PendingOperation, session: ReturnType<typeof useSessionStore>): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      sendPendingOperation(operation, session),
      new Promise<Response>((_, reject) => { timer = setTimeout(() => reject(new Error("Write attempt timed out")), immediateWriteTimeoutMs); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function bodyWithoutOperationId(body: Record<string, unknown>): Record<string, unknown> {
  const { operationId: _operationId, ...rest } = body;
  return rest;
}

function normalizeTask(task: Task): Task {
  return {
    ...task,
    recurrenceDate: task.recurrenceDate ?? null,
    tagIds: task.tagIds ?? (task.tagId ? [task.tagId] : []),
    subtasksCollapsed: task.subtasksCollapsed ?? false,
    recurrence: normalizeRecurrence(task.recurrence)
  };
}

function preserveNewerNotes(current: Task, submitted: Task, response: Task): Task {
  return current.notes === submitted.notes ? response : { ...response, notes: current.notes };
}

function reconcileTaskResponse(current: Task, optimistic: Task, response: Task, patch: Partial<Task>): Task {
  const reconciled = { ...response };
  for (const key of Object.keys(current) as Array<keyof Task>) {
    if (!Object.prototype.hasOwnProperty.call(patch, key) || (key === "notes" ? current.notes !== optimistic.notes : JSON.stringify(current[key]) !== JSON.stringify(optimistic[key]))) {
      reconciled[key] = current[key] as never;
    }
  }
  return normalizeTask(reconciled);
}

function reconcileSubtaskResponse(current: Subtask, optimistic: Subtask, response: Subtask, patch: Partial<Subtask>): Subtask {
  const reconciled = { ...response };
  for (const key of Object.keys(current) as Array<keyof Subtask>) {
    if (!Object.prototype.hasOwnProperty.call(patch, key) || JSON.stringify(current[key]) !== JSON.stringify(optimistic[key])) {
      reconciled[key] = current[key] as never;
    }
  }
  return reconciled;
}

function taskFromPendingOperation(operation: PendingOperation, existing?: Task): Task {
  const body = operation.body;
  return normalizeTask({
    id: operation.entityId,
    title: stringValue(body.title, existing?.title ?? "Untitled task"),
    parentId: nullableStringValue(body.parentId, existing?.parentId ?? null),
    dueDate: stringValue(body.dueDate, existing?.dueDate ?? todayISO()),
    recurrenceDate: nullableStringValue(body.recurrenceDate, existing?.recurrenceDate ?? null),
    completedAt: nullableStringValue(body.completedAt, existing?.completedAt ?? null),
    pinned: booleanValue(body.pinned, existing?.pinned ?? false),
    subtasksCollapsed: booleanValue(body.subtasksCollapsed, existing?.subtasksCollapsed ?? false),
    tagId: nullableStringValue(body.tagId, existing?.tagId ?? (Array.isArray(body.tagIds) ? body.tagIds[0] as string | undefined ?? null : null)),
    tagIds: Array.isArray(body.tagIds) ? body.tagIds.filter((tagId): tagId is string => typeof tagId === "string") : existing?.tagIds ?? [],
    notes: stringValue(body.notes, existing?.notes ?? ""),
    recurrence: typeof body.recurrence === "object" && body.recurrence !== null ? body.recurrence as Task["recurrence"] : existing?.recurrence ?? { type: "none" },
    order: numberValue(body.order, existing?.order ?? Date.parse(operation.createdAt)),
    createdAt: existing?.createdAt ?? operation.createdAt,
    updatedAt: operation.updatedAt,
    deletedAt: nullableStringValue(body.deletedAt, existing?.deletedAt ?? null)
  });
}

function subtaskFromPendingOperation(operation: PendingOperation, existing?: Subtask): Subtask {
  const body = operation.body;
  return {
    id: operation.entityId,
    taskId: stringValue(body.taskId, existing?.taskId ?? ""),
    title: stringValue(body.title, existing?.title ?? "Untitled subtask"),
    completedAt: nullableStringValue(body.completedAt, existing?.completedAt ?? null),
    order: numberValue(body.order, existing?.order ?? Date.parse(operation.createdAt)),
    createdAt: existing?.createdAt ?? operation.createdAt,
    updatedAt: operation.updatedAt,
    deletedAt: nullableStringValue(body.deletedAt, existing?.deletedAt ?? null)
  };
}

function tagFromPendingOperation(operation: PendingOperation, existing?: Tag): Tag {
  const body = operation.body;
  return {
    id: operation.entityId,
    name: stringValue(body.name, existing?.name ?? "Untitled tag"),
    color: nullableStringValue(body.color, existing?.color ?? null),
    archivedAt: nullableStringValue(body.archivedAt, existing?.archivedAt ?? null),
    createdAt: existing?.createdAt ?? operation.createdAt,
    updatedAt: operation.updatedAt,
    deletedAt: nullableStringValue(body.deletedAt, existing?.deletedAt ?? null)
  };
}

function linkFromPendingOperation(operation: PendingOperation, existing?: TaskLink): TaskLink {
  const body = operation.body;
  return {
    id: operation.entityId,
    taskId: stringValue(body.taskId, existing?.taskId ?? ""),
    url: stringValue(body.url, existing?.url ?? ""),
    label: nullableStringValue(body.label, existing?.label ?? null),
    note: nullableStringValue(body.note, existing?.note ?? null),
    createdAt: existing?.createdAt ?? operation.createdAt,
    deletedAt: nullableStringValue(body.deletedAt, existing?.deletedAt ?? null)
  };
}

function trackerFromPendingOperation(operation: PendingOperation, existing?: Tracker): Tracker {
  const body = operation.body;
  return {
    id: operation.entityId,
    name: stringValue(body.name, existing?.name ?? "Untitled tracker"),
    activeFromMonth: stringValue(body.activeFromMonth, existing?.activeFromMonth ?? operation.createdAt.slice(0, 7)),
    retiredFromMonth: nullableStringValue(body.retiredFromMonth, existing?.retiredFromMonth ?? null),
    createdAt: existing?.createdAt ?? operation.createdAt,
    updatedAt: operation.updatedAt
  };
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function nullableStringValue(value: unknown, fallback: string | null): string | null {
  if (value === null) return null;
  return typeof value === "string" ? value : fallback;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === "number" ? value : fallback;
}

function snapshotChangeVersion(snapshot: PlannerSnapshot): number | undefined {
  const candidate = snapshot as PlannerSnapshot & { changeVersion?: unknown };
  return typeof candidate.changeVersion === "number" ? candidate.changeVersion : undefined;
}
