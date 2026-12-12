<script setup lang="ts">
import Button from "primevue/button";
import Dialog from "primevue/dialog";
import FileUpload from "primevue/fileupload";
import InputText from "primevue/inputtext";
import MultiSelect from "primevue/multiselect";
import Select from "primevue/select";
import Textarea from "primevue/textarea";
import { addDays, type Attachment, type Recurrence, type RecurrenceEnd, type TaskLink } from "@its-personal/shared";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { File, FileArchive, FileAudio, FileCode, FileImage, FileSpreadsheet, FileText, FileVideo, Globe, Trash2, X } from "lucide-vue-next";
import { loadAttachmentUrl, openAttachment, uploadAttachment } from "../services/api.js";
import { taskStorageErrorMessage, usePlannerStore } from "../stores/planner.js";
import TextEditDialog from "./TextEditDialog.vue";

const planner = usePlannerStore();
const title = ref("");
const dueDate = ref("");
const recurrenceDate = ref("");
const notes = ref("");
const selectedTagIds = ref<string[]>([]);
const linkUrl = ref("");
const editingLinkId = ref<string | null>(null);
const editedLinkNote = ref("");
const notePendingRemoval = ref(false);
const customIntervalDays = ref(1);
const recurrenceEnds = ref<RecurrenceEnd>({ type: "eternity" });
const taskPendingRemoval = ref(false);
const removingTask = ref(false);
const taskRemovalFailed = ref(false);
const tomorrowSavePending = ref(false);
const uploadingAttachment = ref(false);
const attachmentPreviewUrls = ref(new Map<string, string>());
const pendingAttachmentPreviews = new Map<string, symbol>();
const pendingItemRemoval = ref<{ type: "link"; item: TaskLink } | { type: "attachment"; item: Attachment } | null>(null);
let notesSaveTimer: ReturnType<typeof setTimeout> | undefined;
let notesDraft: { taskId: string; text: string } | undefined;
let syncedTaskId: string | null = null;
let syncedNotes = "";
let syncedRecurrenceDate = "";
let syncedDueDate = "";
const recurrenceOptions = [
  { label: "None", value: "none" },
  { label: "Daily", value: "daily" },
  { label: "Weekly", value: "weekly" },
  { label: "Monthly", value: "monthly" },
  { label: "Yearly", value: "yearly" },
  { label: "Every N days", value: "every_n_days" }
];
const recurrenceEndOptions = [
  { label: "Eternity", value: "eternity" },
  { label: "On date", value: "date" }
];

const task = computed(() => planner.selectedTask);
const taskId = computed(() => task.value?.id);
const taskError = computed(() => {
  const id = taskId.value;
  if (!id) return undefined;
  if (planner.taskWriteError?.taskId === id) return planner.taskWriteError.message;
  if (planner.taskNoteDrafts.get(id)?.rejected) return taskStorageErrorMessage;
});
const taskLinks = computed(() => planner.links
  .filter((link) => link.taskId === taskId.value && !link.deletedAt)
  .map((link) => ({ ...link, preview: linkPreview(link.url) })));
const taskAttachments = computed(() => planner.attachments
  .filter((attachment) => attachment.taskId === taskId.value && !attachment.deletedAt)
  .map((attachment) => ({ ...attachment, icon: attachmentIcon(attachment.mimeType) })));
const tagOptions = computed(() => planner.activeTags);
const editingLink = computed(() => taskLinks.value.find((link) => link.id === editingLinkId.value) ?? null);

function closeLinkNote() {
  editingLinkId.value = null;
  editedLinkNote.value = "";
  notePendingRemoval.value = false;
}

watch(taskId, () => {
  closeLinkNote();
  taskPendingRemoval.value = false;
});
watch(editingLink, (link) => { if (!link) closeLinkNote(); });

function openLinkNote(link: TaskLink) {
  editingLinkId.value = link.id;
  editedLinkNote.value = link.note ?? "";
}

async function saveLinkNote(note = editedLinkNote.value.trim() || null) {
  if (!editingLink.value) return;
  await planner.updateLink(editingLink.value.id, { note });
  closeLinkNote();
}
const canAddSubtask = computed(() => Boolean(task.value && task.value.completedAt === null && task.value.deletedAt === null));
const tagsById = computed(() => new Map(planner.activeTags.map((tag) => [tag.id, tag])));

const imageAttachmentIds = computed(() => new Set(taskAttachments.value
  .filter((attachment) => attachment.mimeType.startsWith("image/"))
  .map((attachment) => attachment.id)));

watch([taskId, imageAttachmentIds], ([id, ids], [previousId]) => {
  if (id !== previousId) clearAttachmentPreviews();
  for (const [attachmentId, url] of attachmentPreviewUrls.value) {
    if (ids.has(attachmentId)) continue;
    URL.revokeObjectURL(url);
    attachmentPreviewUrls.value.delete(attachmentId);
  }
  for (const attachmentId of pendingAttachmentPreviews.keys()) {
    if (!ids.has(attachmentId)) pendingAttachmentPreviews.delete(attachmentId);
  }
  for (const attachmentId of ids) {
    if (!attachmentPreviewUrls.value.has(attachmentId) && !pendingAttachmentPreviews.has(attachmentId)) {
      void loadAttachmentPreview(attachmentId);
    }
  }
}, { immediate: true });

async function loadAttachmentPreview(id: string) {
  const request = Symbol();
  pendingAttachmentPreviews.set(id, request);
  try {
    const url = await loadAttachmentUrl(id);
    // An attachment may have been removed and re-added while this request was pending.
    if (pendingAttachmentPreviews.get(id) === request) attachmentPreviewUrls.value.set(id, url);
    else URL.revokeObjectURL(url);
  } catch {
    // Keep the MIME icon and let a later refresh retry the preview.
  } finally {
    if (pendingAttachmentPreviews.get(id) === request) pendingAttachmentPreviews.delete(id);
  }
}

watch(task, (value) => {
  const changedTask = value?.id !== syncedTaskId;
  if (changedTask) flushNotesDraft();
  syncedTaskId = value?.id ?? null;
  const nextNotes = value?.notes ?? "";
  title.value = value?.title ?? "";
  const nextDueDate = value?.dueDate ?? "";
  if (changedTask || dueDate.value === syncedDueDate || dueDate.value === nextDueDate) {
    dueDate.value = nextDueDate;
    syncedDueDate = nextDueDate;
  }
  const nextRecurrenceDate = value?.recurrenceDate ?? value?.dueDate ?? "";
  if (changedTask || recurrenceDate.value === syncedRecurrenceDate || recurrenceDate.value === nextRecurrenceDate) {
    recurrenceDate.value = nextRecurrenceDate;
    syncedRecurrenceDate = nextRecurrenceDate;
  }
  const draft = value && planner.taskNoteDrafts.get(value.id);
  if (changedTask) {
    notes.value = draft?.text ?? nextNotes;
    syncedNotes = nextNotes;
  } else if (notes.value === nextNotes || (notes.value === syncedNotes && !taskError.value)) {
    notes.value = nextNotes;
    syncedNotes = nextNotes;
  }
  selectedTagIds.value = value?.tagIds ?? (value?.tagId ? [value.tagId] : []);
  if (value?.recurrence.type === "every_n_days") {
    customIntervalDays.value = value.recurrence.intervalDays;
    recurrenceEnds.value = value.recurrence.ends;
  } else if (value?.recurrence.type && value.recurrence.type !== "none") {
    recurrenceEnds.value = value.recurrence.ends;
  } else if (changedTask) {
    customIntervalDays.value = 1;
    recurrenceEnds.value = { type: "eternity" };
  }
}, { immediate: true });

function clearNotesDraft() {
  clearTimeout(notesSaveTimer);
  notesSaveTimer = undefined;
  notesDraft = undefined;
}

function flushNotesDraft() {
  const draft = notesDraft;
  clearNotesDraft();
  if (draft) void planner.updateTask(draft.taskId, { notes: draft.text }, shouldQueueNotesImmediately(draft.taskId));
}

function updateNotes(value: string) {
  notes.value = value;
  clearNotesDraft();
  const current = task.value;
  if (!current) return;
  if (value === current.notes) {
    const rejected = planner.taskNoteDrafts.get(current.id);
    if (rejected?.rejected) {
      syncedNotes = current.notes;
      planner.taskNoteDrafts.delete(current.id);
      if (planner.taskWriteError?.operationId === rejected.operationId) planner.taskWriteError = null;
      return;
    }
    if (planner.taskWriteError?.taskId !== current.id) return;
  }
  notesDraft = { taskId: current.id, text: value };
  if (shouldQueueNotesImmediately(notesDraft.taskId)) flushNotesDraft();
  else notesSaveTimer = setTimeout(flushNotesDraft, 500);
}

onMounted(() => window.addEventListener("offline", flushNotesDraft));

onBeforeUnmount(() => {
  window.removeEventListener("offline", flushNotesDraft);
  clearAttachmentPreviews();
  flushNotesDraft();
});

function clearAttachmentPreviews() {
  pendingAttachmentPreviews.clear();
  for (const url of attachmentPreviewUrls.value.values()) URL.revokeObjectURL(url);
  attachmentPreviewUrls.value.clear();
}

async function save() {
  const current = task.value;
  if (!current) return;
  clearNotesDraft();
  await planner.updateTask(current.id, {
    title: title.value,
    dueDate: dueDate.value || current.dueDate,
    recurrenceDate: current.recurrence.type === "none" ? current.recurrenceDate : recurrenceDate.value || dueDate.value || current.dueDate,
    notes: notes.value
  });
  if (planner.selectedTaskId === current.id && !taskError.value) planner.selectedTaskId = null;
}

function requestTomorrowSave() {
  if (!task.value) return;
  if (task.value.dueDate > planner.today) {
    tomorrowSavePending.value = true;
    return;
  }
  void saveTomorrow();
}

async function saveTomorrow() {
  tomorrowSavePending.value = false;
  dueDate.value = addDays(planner.today, 1);
  await save();
}

async function assignTags(tagIds: string[]) {
  selectedTagIds.value = tagIds;
  const currentTagIds = task.value?.tagIds ?? (task.value?.tagId ? [task.value.tagId] : []);
  if (!task.value || currentTagIds.join(",") === tagIds.join(",")) return;
  await planner.updateTask(task.value.id, { tagIds });
}

function tagStyle(tagId: string) {
  return { "--tag-color": tagsById.value.get(tagId)?.color ?? "#6b7280" };
}

function removeTagChip(event: MouseEvent, removeCallback: (event: Event, item?: unknown) => void) {
  removeCallback(event);
}

async function updateRecurrence(type: Recurrence["type"]) {
  if (!task.value) return;
  const recurrence: Recurrence = type === "every_n_days"
    ? { type, intervalDays: customIntervalDays.value, ends: recurrenceEnds.value }
    : type === "none"
      ? { type }
      : { type, ends: recurrenceEnds.value };
  await planner.updateTask(task.value.id, { recurrence });
}

async function updateCustomIntervalDays(value: string) {
  customIntervalDays.value = Math.min(3660, Math.max(1, Number.parseInt(value, 10) || 1));
  if (task.value?.recurrence.type === "every_n_days") {
    await planner.updateTask(task.value.id, { recurrence: { type: "every_n_days", intervalDays: customIntervalDays.value, ends: recurrenceEnds.value } });
  }
}

async function updateRecurrenceEndType(type: RecurrenceEnd["type"]) {
  if (!task.value || task.value.recurrence.type === "none") return;
  recurrenceEnds.value = type === "date"
    ? { type, date: task.value.dueDate }
    : { type };
  await updateRecurrence(task.value.recurrence.type);
}

async function updateRecurrenceEndDate(date: string) {
  if (!task.value || task.value.recurrence.type === "none" || !date || date < task.value.dueDate) return;
  recurrenceEnds.value = { type: "date", date };
  await updateRecurrence(task.value.recurrence.type);
}

function updateDueDate(value: string | undefined) {
  dueDate.value = value ?? "";
  if (task.value?.recurrence.type === "none" && task.value.recurrenceDate === null) recurrenceDate.value = dueDate.value;
}

function updateRecurrenceDate(value: string | undefined) {
  recurrenceDate.value = value || dueDate.value || task.value?.dueDate || "";
}

function shouldQueueNotesImmediately(taskId: string): boolean {
  if (planner.pendingEntityStates[taskId]) return true;
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function linkPreview(value: string): { src: string; kind: "thumbnail" | "favicon" } | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = url.hostname.replace(/^(www|m)\./, "");
    const videoId = host === "youtu.be"
      ? url.pathname.split("/")[1]
      : host === "youtube.com"
        ? url.pathname === "/watch"
          ? url.searchParams.get("v")
          : url.pathname.match(/^\/(?:shorts|embed)\/([^/]+)/)?.[1]
        : null;
    return videoId
      ? { src: `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/default.jpg`, kind: "thumbnail" }
      : { src: `${url.origin}/favicon.ico`, kind: "favicon" };
  } catch {
    return null;
  }
}

function hideBrokenThumbnail(event: Event) {
  (event.currentTarget as HTMLImageElement).hidden = true;
}

function attachmentIcon(mimeType: string) {
  if (mimeType.startsWith("image/")) return FileImage;
  if (mimeType.startsWith("audio/")) return FileAudio;
  if (mimeType.startsWith("video/")) return FileVideo;
  if (mimeType === "text/csv" || mimeType.includes("spreadsheet") || mimeType.includes("excel")) return FileSpreadsheet;
  if (mimeType.includes("zip") || mimeType.includes("compressed") || mimeType.includes("tar") || mimeType.includes("rar")) return FileArchive;
  if (mimeType.includes("json") || mimeType.includes("javascript") || mimeType.includes("xml") || mimeType === "text/html" || mimeType === "text/css") return FileCode;
  if (mimeType === "application/pdf" || mimeType.startsWith("text/")) return FileText;
  return File;
}

async function addLink() {
  if (!task.value || !linkUrl.value.trim()) return;
  await planner.createLink(task.value.id, linkUrl.value.trim());
  linkUrl.value = "";
}

async function addFile(event: { files: File[] }) {
  if (!task.value || uploadingAttachment.value) return;
  const file = event.files[0];
  if (!file) return;
  uploadingAttachment.value = true;
  try {
    planner.attachments.push(await uploadAttachment(task.value.id, file));
  } finally {
    uploadingAttachment.value = false;
  }
}

async function openTaskAttachment(id: string) {
  await openAttachment(id);
}

function requestLinkRemoval(link: TaskLink) {
  pendingItemRemoval.value = { type: "link", item: link };
}

function requestAttachmentRemoval(attachment: Attachment) {
  pendingItemRemoval.value = { type: "attachment", item: attachment };
}

async function confirmItemRemoval() {
  const pending = pendingItemRemoval.value;
  if (!pending) return;
  if (pending.type === "link") {
    await planner.deleteLink(pending.item.id);
  } else {
    await planner.deleteAttachment(pending.item.id);
  }
  pendingItemRemoval.value = null;
}

async function confirmRemove() {
  const id = taskId.value;
  if (!id || removingTask.value) return;
  removingTask.value = true;
  taskRemovalFailed.value = false;
  // Pause the draft so autosave cannot queue a write behind the deletion.
  const draft = notesDraft?.taskId === id ? notesDraft : undefined;
  if (draft) clearNotesDraft();
  let deleted = false;
  try {
    deleted = await planner.deleteTask(id);
    if (taskId.value !== id) return;
    if (!deleted) {
      taskRemovalFailed.value = true;
      return;
    }
    taskPendingRemoval.value = false;
    planner.selectedTaskId = null;
  } finally {
    removingTask.value = false;
    if (!deleted && draft) {
      if (taskId.value === id) {
        if (!notesDraft) updateNotes(draft.text);
      } else {
        void planner.updateTask(id, { notes: draft.text }, shouldQueueNotesImmediately(id));
      }
    }
  }
}

function openSubtaskDialog() {
  if (!task.value || !canAddSubtask.value) return;
  planner.subtaskDialogTaskId = task.value.id;
  planner.selectedTaskId = null;
}
</script>

<template>
  <aside v-if="task" class="detail">
    <div class="toolbar">
      <h2>{{ task.title }}</h2>
      <Button class="detail-close-button" aria-label="Close" severity="secondary" text @click="planner.selectedTaskId = null"><X :size="18" /></Button>
    </div>
    <Button v-if="canAddSubtask" class="detail-add-subtask-button" label="Add subtask" @click="openSubtaskDialog" />
    <div class="field-stack">
      <label>Title<Textarea v-model="title" rows="2" auto-resize /></label>
      <label>Due date<InputText :model-value="dueDate" type="date" :disabled="task.recurrence.type !== 'none' && recurrenceEnds.type === 'date'" @update:model-value="updateDueDate" /></label>
      <label>Notes<Textarea :model-value="notes" class="notes-textarea" rows="5" @update:model-value="updateNotes" /></label>
      <p v-if="taskError" role="alert">{{ taskError }}</p>
      <label>Recurrence
        <Select
          :model-value="task.recurrence.type"
          :options="recurrenceOptions"
          option-label="label"
          option-value="value"
          @update:model-value="updateRecurrence"
        />
      </label>
      <label v-if="task.recurrence.type !== 'none'">Recurrence date
        <InputText
          :model-value="recurrenceDate"
          aria-label="Recurrence date"
          type="date"
          @update:model-value="updateRecurrenceDate"
        />
      </label>
      <label v-if="task.recurrence.type === 'every_n_days'">Interval days
        <InputText
          :model-value="String(customIntervalDays)"
          aria-label="Custom recurrence interval days"
          inputmode="numeric"
          type="number"
          min="1"
          max="3660"
          @change="updateCustomIntervalDays(($event.target as HTMLInputElement).value)"
        />
      </label>
      <label v-if="task.recurrence.type !== 'none'">Ends
        <Select
          :model-value="recurrenceEnds.type"
          :options="recurrenceEndOptions"
          option-label="label"
          option-value="value"
          @update:model-value="updateRecurrenceEndType"
        />
      </label>
      <label v-if="task.recurrence.type !== 'none' && recurrenceEnds.type === 'date'">End date
        <InputText
          :model-value="recurrenceEnds.date"
          aria-label="Recurrence end date"
          type="date"
          :min="task.dueDate"
          @change="updateRecurrenceEndDate(($event.target as HTMLInputElement).value)"
        />
      </label>
      <div class="detail-save-actions">
        <Button label="Save" @click="save" />
        <Button
          v-if="dueDate === task.dueDate && (task.recurrence.type === 'none' || recurrenceEnds.type !== 'date')"
          class="detail-tomorrow-save-button"
          label="Set tmrw + save"
          @click="requestTomorrowSave"
        />
      </div>
      <label>Add tag
        <MultiSelect
          class="tag-multiselect"
          v-model="selectedTagIds"
          :options="tagOptions"
          option-label="name"
          option-value="id"
          display="chip"
          @update:model-value="assignTags"
        >
          <template #chip="{ value, removeCallback }">
            <span class="task-tag tag-multiselect-chip" :style="tagStyle(value)">
              <span>{{ tagsById.get(value)?.name ?? value }}</span>
              <button class="tag-chip-remove" type="button" aria-label="Remove tag" @click.stop="removeTagChip($event, removeCallback)">
                <X :size="14" />
              </button>
            </span>
          </template>
          <template #option="{ option }">
            <span class="task-tag" :style="{ '--tag-color': option.color ?? '#6b7280' }">{{ option.name }}</span>
          </template>
        </MultiSelect>
      </label>
      <label>Add link<InputText v-model="linkUrl" placeholder="https://example.com" @keydown.enter.prevent="addLink" /></label>
      <Button label="Add Link" @click="addLink" />
      <ul>
        <li v-for="link in taskLinks" :key="link.id" class="detail-linked-item">
          <div class="detail-linked-content">
            <button class="detail-item-visual link-note-button" type="button" :aria-label="`Note about this link: ${link.url}`" :title="link.note || 'Note about this link'" @click="openLinkNote(link)">
              <Globe :size="22" />
              <img v-if="link.preview" class="link-preview-image" :class="`link-preview-${link.preview.kind}`" :src="link.preview.src" alt="" loading="lazy" referrerpolicy="no-referrer" @error="hideBrokenThumbnail">
            </button>
            <a :href="link.url" target="_blank" rel="noreferrer">{{ link.url }}</a>
          </div>
          <Button class="task-row-icon-button" title="Delete link" aria-label="Delete link" severity="danger" text @click="requestLinkRemoval(link)">
            <Trash2 :size="16" />
          </Button>
        </li>
      </ul>
      <label>Attachment<FileUpload class="attachment-upload" mode="basic" custom-upload auto :choose-label="uploadingAttachment ? 'Uploading…' : 'Choose File'" :choose-button-props="{ loading: uploadingAttachment }" :disabled="uploadingAttachment" :aria-busy="uploadingAttachment" @select="addFile" /></label>
      <ul>
        <li v-for="attachment in taskAttachments" :key="attachment.id" class="detail-linked-item">
          <div class="detail-linked-content">
            <span class="detail-item-visual attachment-type-icon" aria-hidden="true">
              <component :is="attachment.icon" :size="26" />
              <img v-if="attachmentPreviewUrls.has(attachment.id)" class="attachment-preview-image" :src="attachmentPreviewUrls.get(attachment.id)" alt="" @error="hideBrokenThumbnail">
            </span>
            <a class="attachment-link" href="#" @click.prevent="openTaskAttachment(attachment.id)">{{ attachment.originalName }}</a>
          </div>
          <Button class="task-row-icon-button" title="Delete attachment" aria-label="Delete attachment" severity="danger" text @click="requestAttachmentRemoval(attachment)">
            <Trash2 :size="16" />
          </Button>
        </li>
      </ul>
      <Button class="detail-delete-button" label="Delete task" severity="danger" @click="taskRemovalFailed = false; taskPendingRemoval = true" />
    </div>
    <TextEditDialog v-model="editedLinkNote" :visible="editingLink !== null" header="Note about this link" placeholder="Note" :can-update="editingLink !== null" :can-delete="Boolean(editingLink?.note)" @update:visible="!$event && closeLinkNote()" @update="saveLinkNote()" @delete="notePendingRemoval = true" />
    <Dialog :visible="notePendingRemoval" modal header="Delete note" :style="{ width: 'min(420px, 92vw)' }" @update:visible="notePendingRemoval = $event">
      <p>Delete this note?</p>
      <div class="dialog-actions">
        <Button label="Confirm" severity="danger" @click="saveLinkNote(null)" />
      </div>
    </Dialog>
    <Dialog :visible="tomorrowSavePending" modal header="Confirm due date" :style="{ width: 'min(420px, 92vw)' }" @update:visible="tomorrowSavePending = $event">
      <p>Set due date to tomorrow and save?</p>
      <div class="dialog-actions">
        <Button label="Cancel" severity="secondary" text @click="tomorrowSavePending = false" />
        <Button label="Confirm" @click="saveTomorrow" />
      </div>
    </Dialog>
    <Dialog :visible="pendingItemRemoval !== null" modal :header="pendingItemRemoval?.type === 'link' ? 'Delete link' : 'Delete attachment'" :style="{ width: 'min(420px, 92vw)' }" @update:visible="pendingItemRemoval = $event ? pendingItemRemoval : null">
      <p v-if="pendingItemRemoval?.type === 'link'">Delete this link: &ldquo;{{ pendingItemRemoval.item.url }}&rdquo;?</p>
      <p v-else-if="pendingItemRemoval?.type === 'attachment'">Delete this attachment: &ldquo;{{ pendingItemRemoval.item.originalName }}&rdquo;?</p>
      <div class="dialog-actions">
        <Button label="Confirm" severity="danger" @click="confirmItemRemoval" />
      </div>
    </Dialog>
    <Dialog :visible="taskPendingRemoval" modal header="Delete task" :style="{ width: 'min(420px, 92vw)' }" :closable="!removingTask" :close-on-escape="!removingTask" @update:visible="taskPendingRemoval = $event">
      <p class="delete-task-message" v-if="task.title.trim()">This task will be deleted: &ldquo;{{ task.title }}&rdquo;.</p>
      <p class="delete-task-message" v-else>This task will be deleted.</p>
      <p v-if="taskRemovalFailed" role="alert">{{ taskStorageErrorMessage }}</p>
      <div class="dialog-actions">
        <Button label="Confirm" severity="danger" :disabled="removingTask" @click="confirmRemove" />
      </div>
    </Dialog>
  </aside>
</template>
