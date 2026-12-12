import type { Attachment, MainNavigationId, Note, NotesSnapshot, PlannerSnapshot, Subtask, Tag, Task, TaskLink, Tracker } from "@its-personal/shared";
import { useSessionStore } from "../stores/session.js";

export async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const session = useSessionStore();
  const response = await fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...session.authHeaders(),
      ...init.headers
    }
  });
  if (response.status === 401) session.lockLocal();
  if (!response.ok) throw new Error(await response.text());
  session.recordActivity(false);
  return response.json() as Promise<T>;
}

const plannerSnapshotKey = "its-personal-last-snapshot";

export async function loadSnapshot(shouldCache = () => true): Promise<PlannerSnapshot> {
  const snapshot = await apiJson<PlannerSnapshot>("/api/planner/snapshot");
  if (shouldCache()) localStorage.setItem(plannerSnapshotKey, JSON.stringify(snapshot));
  return snapshot;
}

export async function loadPlannerChangeVersion(): Promise<number> {
  const session = useSessionStore();
  const headers = session.authHeaders();
  const token = session.token;
  const response = await fetch("/api/planner/changes", { headers });
  if (response.status === 401 && session.token === token) session.lockLocal();
  if (!response.ok) throw new Error(await response.text());
  const body = await response.json() as { version: number };
  return body.version;
}

export function cachedSnapshot(): PlannerSnapshot | null {
  try {
    const raw = localStorage.getItem(plannerSnapshotKey);
    const snapshot = raw ? JSON.parse(raw) as PlannerSnapshot : null;
    return Array.isArray(snapshot?.tasks) ? snapshot : null;
  } catch {
    return null;
  }
}

export function updateCachedTaskNotes(id: string, notes: string): void {
  const snapshot = cachedSnapshot();
  const task = snapshot?.tasks.find((candidate) => candidate?.id === id);
  if (!task || task.notes === notes) return;
  task.notes = notes;
  try {
    localStorage.setItem(plannerSnapshotKey, JSON.stringify(snapshot));
  } catch {
    // The acknowledgement still stands if the fallback cache cannot be written.
  }
}

export async function loadNotesSnapshot(): Promise<NotesSnapshot> {
  const snapshot = await apiJson<NotesSnapshot>("/api/notes/snapshot");
  localStorage.setItem("its-personal-last-notes-snapshot", JSON.stringify(snapshot));
  return snapshot;
}

export async function loadNotesChangeVersion(): Promise<number> {
  const session = useSessionStore();
  const headers = session.authHeaders();
  const token = session.token;
  const response = await fetch("/api/notes/changes", { headers });
  if (response.status === 401 && session.token === token) session.lockLocal();
  if (!response.ok) throw new Error(await response.text());
  const body = await response.json() as { version: number };
  return body.version;
}

export function cachedNotesSnapshot(): NotesSnapshot | null {
  const raw = localStorage.getItem("its-personal-last-notes-snapshot");
  return raw ? JSON.parse(raw) as NotesSnapshot : null;
}

type WriteMeta = { id?: string; operationId?: string };

export const plannerApi = {
  createTask: (body: Partial<Task> & { title: string } & WriteMeta) => apiJson<Task>("/api/planner/tasks", { method: "POST", body: JSON.stringify(body) }),
  updateTask: (id: string, body: Partial<Task>) => apiJson<Task>(`/api/planner/tasks/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  completeTask: (id: string) => apiJson<Task>(`/api/planner/tasks/${id}/complete`, { method: "POST" }),
  deleteTask: (id: string, body: { operationId?: string } = {}) => authenticatedFetch(`/api/planner/tasks/${id}`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  createSubtask: (body: Pick<Subtask, "taskId" | "title"> & Partial<Subtask> & WriteMeta) => apiJson<Subtask>("/api/planner/subtasks", { method: "POST", body: JSON.stringify(body) }),
  updateSubtask: (id: string, body: Partial<Subtask>) => apiJson<Subtask>(`/api/planner/subtasks/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  reorderSubtasks: (taskId: string, body: { orderedIds: string[] } & WriteMeta) => apiJson<Subtask[]>(`/api/planner/tasks/${taskId}/subtasks/order`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteSubtask: (id: string, body: { operationId?: string } = {}) => authenticatedFetch(`/api/planner/subtasks/${id}`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  createTag: (body: Pick<Tag, "name"> & Partial<Tag> & WriteMeta) => apiJson<Tag>("/api/planner/tags", { method: "POST", body: JSON.stringify(body) }),
  updateTag: (id: string, body: Partial<Tag>) => apiJson<Tag>(`/api/planner/tags/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteTag: (id: string, body: { operationId?: string } = {}) => authenticatedFetch(`/api/planner/tags/${id}`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  createLink: (body: Pick<TaskLink, "taskId" | "url"> & Partial<TaskLink> & WriteMeta) => apiJson<TaskLink>("/api/planner/links", { method: "POST", body: JSON.stringify(body) }),
  updateLink: (id: string, body: Pick<TaskLink, "note">) => apiJson<TaskLink>(`/api/planner/links/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteLink: (id: string, body: { operationId?: string } = {}) => authenticatedFetch(`/api/planner/links/${id}`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  createTracker: (body: Pick<Tracker, "name" | "activeFromMonth"> & WriteMeta) => apiJson<Tracker>("/api/planner/trackers", { method: "POST", body: JSON.stringify(body) }),
  updateTracker: (id: string, body: Partial<Pick<Tracker, "name" | "retiredFromMonth">>) => apiJson<Tracker>(`/api/planner/trackers/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  setTrackerMark: (id: string, date: string, completed: boolean) => apiJson<{ trackerId: string; date: string; completed: boolean }>(`/api/planner/trackers/${id}/marks/${date}`, { method: "PATCH", body: JSON.stringify({ completed }) })
};

export const notesApi = {
  createNote: (body: Partial<Note> & Pick<Note, "title" | "content" | "contentStyle" | "items"> & WriteMeta) => apiJson<Note>("/api/notes", { method: "POST", body: JSON.stringify(body) }),
  updateNote: (id: string, body: Partial<Note>) => apiJson<Note>(`/api/notes/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteNote: (id: string, body: { operationId?: string } = {}) => authenticatedFetch(`/api/notes/${id}`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
};

export const settingsApi = {
  loadMainNavigation: () => apiJson<{ orderedIds: MainNavigationId[] }>("/api/settings/main-navigation"),
  saveMainNavigation: (orderedIds: MainNavigationId[]) => apiJson<{ orderedIds: MainNavigationId[] }>("/api/settings/main-navigation", { method: "PUT", body: JSON.stringify({ orderedIds }) })
};

export async function uploadAttachment(taskId: string, file: File): Promise<Attachment> {
  const form = new FormData();
  form.set("taskId", taskId);
  form.set("file", file);
  const response = await authenticatedFetch("/api/attachments", { method: "POST", body: form });
  if (!response.ok) throw new Error(await response.text());
  return response.json() as Promise<Attachment>;
}

export async function openAttachment(id: string): Promise<void> {
  const opened = window.open("", "_blank");
  const blobUrl = await loadAttachmentUrl(id);
  if (opened) {
    opened.location.href = blobUrl;
  } else {
    window.location.href = blobUrl;
  }
}

export async function loadAttachmentUrl(id: string): Promise<string> {
  const response = await authenticatedFetch(`/api/attachments/${id}`);
  if (!response.ok) throw new Error(await response.text());
  return URL.createObjectURL(await response.blob());
}

export async function deleteAttachment(id: string): Promise<void> {
  const response = await authenticatedFetch(`/api/attachments/${id}`, { method: "DELETE" });
  if (!response.ok) throw new Error(await response.text());
}

async function authenticatedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const session = useSessionStore();
  const response = await fetch(path, {
    ...init,
    headers: {
      ...session.authHeaders(),
      ...init.headers
    }
  });
  if (response.status === 401) session.lockLocal();
  if (response.ok) session.recordActivity(false);
  return response;
}
