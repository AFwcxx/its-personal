import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Attachment, Task, TaskLink } from "@its-personal/shared";
import SubtaskCreateDialog from "../components/SubtaskCreateDialog.vue";
import TaskDetailPanel from "../components/TaskDetailPanel.vue";
import TextEditDialog from "../components/TextEditDialog.vue";
import { deleteAttachment, loadAttachmentUrl, plannerApi, uploadAttachment } from "../services/api.js";
import { usePlannerStore } from "../stores/planner.js";

const baseTask: Task = {
  id: "task-1",
  title: "Today",
  parentId: null,
  dueDate: "2026-05-21",
  recurrenceDate: null,
  completedAt: null,
  pinned: false,
  subtasksCollapsed: false,
  tagId: null,
  tagIds: [],
  notes: "",
  recurrence: { type: "none" },
  order: 1000,
  createdAt: "2026-05-21T00:00:00.000Z",
  updatedAt: "2026-05-21T00:00:00.000Z",
  deletedAt: null
};

vi.mock("../services/api.js", () => ({
  deleteAttachment: vi.fn(async () => undefined),
  loadAttachmentUrl: vi.fn(async (id: string) => `blob:${id}`),
  openAttachment: vi.fn(),
  uploadAttachment: vi.fn(),
  plannerApi: {
    createLink: vi.fn(),
    createSubtask: vi.fn(async () => ({
      id: "subtask-1",
      taskId: baseTask.id,
      title: "Use coupon",
      completedAt: null,
      order: 1000,
      createdAt: "2026-05-21T00:00:00.000Z",
      updatedAt: "2026-05-21T00:00:00.000Z",
      deletedAt: null
    })),
    deleteLink: vi.fn(async () => undefined),
    deleteTask: vi.fn(async () => undefined),
    updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => ({ ...baseTask, ...patch }))
  }
}));

describe("TaskDetailPanel recurrence", () => {
  it("edits and clears a link note without deleting its destination, and discards dismissed drafts", async () => {
    setActivePinia(createPinia());
    const planner = usePlannerStore();
    planner.tasks = [baseTask];
    planner.selectedTaskId = baseTask.id;
    planner.links = [{ id: "link", taskId: baseTask.id, url: "https://example.com", label: null, note: null, createdAt: baseTask.createdAt, deletedAt: null }];
    planner.updateLink = vi.fn(async (id, patch) => { Object.assign(planner.links.find((link) => link.id === id)!, patch); });
    const wrapper = mount(TaskDetailPanel, { global: { stubs: {
      Button: { props: ["label", "disabled"], template: "<button :disabled='disabled'><slot />{{ label }}</button>" },
      Dialog: { props: ["visible", "header"], template: "<section v-if='visible' :aria-label='header'><slot /></section>" },
      Textarea: { props: ["modelValue"], emits: ["update:modelValue"], template: "<textarea :value='modelValue' @input='$emit(\"update:modelValue\", $event.target.value)' />" },
      FileUpload: true, InputText: true, MultiSelect: true, Select: true
    } } });
    await wrapper.get(".link-note-button").trigger("click");
    const editor = wrapper.getComponent(TextEditDialog);
    expect(editor.props("header")).toBe("Note about this link");
    await editor.get("textarea").setValue("Remember this");
    await editor.findAll("button")[1]!.trigger("click");
    await flushPromises();
    await wrapper.get(".link-note-button").trigger("click");
    expect(editor.get("textarea").element.value).toBe("Remember this");
    await editor.get("textarea").setValue("Unsaved");
    editor.vm.$emit("update:visible", false);
    await wrapper.vm.$nextTick();
    await wrapper.get(".link-note-button").trigger("click");
    expect(editor.get("textarea").element.value).toBe("Remember this");
    await editor.get('[aria-label="Delete"]').trigger("click");
    await wrapper.get('section[aria-label="Delete note"] button').trigger("click");
    await flushPromises();
    expect(planner.links[0]).toMatchObject({ note: null, url: "https://example.com", deletedAt: null });
    await wrapper.get(".link-note-button").trigger("click");
    planner.selectedTaskId = null;
    await wrapper.vm.$nextTick();
    expect(wrapper.find("textarea").exists()).toBe(false);
    wrapper.unmount();
  });
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it("saves a custom every-N-days recurrence from the detail editor", async () => {
    const planner = usePlannerStore();
    planner.tasks = [baseTask];
    planner.selectedTaskId = baseTask.id;

    const wrapper = mount(TaskDetailPanel, {
      global: {
        stubs: {
          Button: { props: ["label"], template: "<button><slot />{{ label }}</button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          FileUpload: { template: "<div />" },
          InputText: { props: ["modelValue"], template: "<input :value='modelValue' />" },
          MultiSelect: { props: ["modelValue"], template: "<div />" },
          Select: { name: "Select", inheritAttrs: false, props: ["modelValue"], emits: ["update:modelValue"], template: "<div />" },
          Textarea: { props: ["modelValue"], template: "<textarea :value='modelValue' />" }
        }
      }
    });

    await wrapper.findComponent({ name: "Select" }).vm.$emit("update:modelValue", "every_n_days");

    expect(plannerApi.updateTask).toHaveBeenCalledWith(baseTask.id, {
      recurrence: { type: "every_n_days", intervalDays: 1, ends: { type: "eternity" } }
    });
  });

  it("preserves interval and end date while switching recurrence types", async () => {
    const recurringTask: Task = {
      ...baseTask,
      recurrence: { type: "every_n_days", intervalDays: 10, ends: { type: "date", date: "2026-06-30" } }
    };
    vi.mocked(plannerApi.updateTask).mockImplementation(async (_id: string, patch: Partial<Task>) => ({ ...recurringTask, ...patch }));
    const planner = usePlannerStore();
    planner.tasks = [recurringTask];
    planner.selectedTaskId = recurringTask.id;

    const wrapper = mount(TaskDetailPanel, {
      global: {
        stubs: {
          Button: { props: ["label"], template: "<button><slot />{{ label }}</button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          FileUpload: { template: "<div />" },
          InputText: { props: ["modelValue"], template: "<input :value='modelValue' />" },
          MultiSelect: { props: ["modelValue"], template: "<div />" },
          Select: { name: "Select", inheritAttrs: false, props: ["modelValue"], emits: ["update:modelValue"], template: "<div />" },
          Textarea: { props: ["modelValue"], template: "<textarea :value='modelValue' />" }
        }
      }
    });

    const recurrenceSelect = wrapper.findComponent({ name: "Select" });
    await recurrenceSelect.vm.$emit("update:modelValue", "weekly");
    await flushPromises();
    await recurrenceSelect.vm.$emit("update:modelValue", "none");
    await flushPromises();
    await recurrenceSelect.vm.$emit("update:modelValue", "every_n_days");
    await flushPromises();

    expect(plannerApi.updateTask).toHaveBeenLastCalledWith(baseTask.id, {
      recurrence: { type: "every_n_days", intervalDays: 10, ends: { type: "date", date: "2026-06-30" } }
    });
  });

  it("applies due and recurrence date edits on save, then closes the detail panel", async () => {
    const planner = usePlannerStore();
    const recurringTask: Task = { ...baseTask, recurrenceDate: "2026-05-21", recurrence: { type: "monthly", ends: { type: "eternity" } } };
    planner.tasks = [recurringTask];
    planner.selectedTaskId = baseTask.id;

    const wrapper = mount(TaskDetailPanel, {
      global: {
        stubs: {
          Button: { props: ["label"], emits: ["click"], template: "<button type='button' @click='$emit(\"click\")'><slot />{{ label }}</button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          FileUpload: { template: "<div />" },
          InputText: { name: "InputText", props: ["modelValue", "type"], emits: ["update:modelValue"], template: "<input :type='type' :value='modelValue' @input='$emit(\"update:modelValue\", $event.target.value)' />" },
          MultiSelect: { props: ["modelValue"], template: "<div />" },
          Select: { name: "Select", inheritAttrs: false, props: ["modelValue"], emits: ["update:modelValue"], template: "<div />" },
          Textarea: { props: ["modelValue"], template: "<textarea :value='modelValue' />" }
        }
      }
    });

    const dateInputs = wrapper.findAllComponents({ name: "InputText" }).filter((input) => input.props("type") === "date");
    expect(dateInputs).toHaveLength(2);

    await dateInputs[0]!.vm.$emit("update:modelValue", "2026-05-22");
    await dateInputs[1]!.vm.$emit("update:modelValue", "2026-05-20");
    await flushPromises();

    expect(plannerApi.updateTask).not.toHaveBeenCalled();
    expect(planner.selectedTask?.dueDate).toBe("2026-05-21");

    const saveButton = wrapper.findAll("button").find((button) => button.text() === "Save");
    expect(saveButton).toBeTruthy();

    await saveButton!.trigger("click");
    await flushPromises();

    expect(plannerApi.updateTask).toHaveBeenCalledWith(baseTask.id, { title: "Today", dueDate: "2026-05-22", recurrenceDate: "2026-05-20", notes: "" });
    expect(planner.tasks.find((task) => task.id === baseTask.id)?.dueDate).toBe("2026-05-22");
    expect(planner.selectedTaskId).toBeNull();
  });

  it.each([
    ["today", "2026-05-21"],
    ["overdue", "2026-05-20"]
  ])("sets tomorrow and saves a %s task without confirmation", async (_label, taskDueDate) => {
    const planner = usePlannerStore();
    planner.currentDate = "2026-05-21";
    planner.tasks = [{ ...baseTask, dueDate: taskDueDate }];
    planner.selectedTaskId = baseTask.id;

    const wrapper = mount(TaskDetailPanel, {
      global: {
        stubs: {
          Button: { props: ["label"], emits: ["click"], template: "<button type='button' @click='$emit(\"click\")'><slot />{{ label }}</button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          FileUpload: { template: "<div />" },
          InputText: { props: ["modelValue"], template: "<input :value='modelValue' />" },
          MultiSelect: { props: ["modelValue"], template: "<div />" },
          Select: { name: "Select", inheritAttrs: false, props: ["modelValue"], emits: ["update:modelValue"], template: "<div />" },
          Textarea: { props: ["modelValue"], template: "<textarea :value='modelValue' />" }
        }
      }
    });

    await wrapper.findAll("button").find((button) => button.text() === "Set tmrw + save")!.trigger("click");
    await flushPromises();

    expect(wrapper.text()).not.toContain("Set due date to tomorrow and save?");
    expect(plannerApi.updateTask).toHaveBeenCalledWith(baseTask.id, { title: "Today", dueDate: "2026-05-22", recurrenceDate: null, notes: "" });
    expect(planner.selectedTaskId).toBeNull();
  });

  it("confirms before moving a future task to tomorrow", async () => {
    const planner = usePlannerStore();
    planner.currentDate = "2026-05-21";
    planner.tasks = [{ ...baseTask, dueDate: "2026-05-23" }];
    planner.selectedTaskId = baseTask.id;

    const wrapper = mount(TaskDetailPanel, {
      global: {
        stubs: {
          Button: { props: ["label"], emits: ["click"], template: "<button type='button' @click='$emit(\"click\")'><slot />{{ label }}</button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          FileUpload: { template: "<div />" },
          InputText: { props: ["modelValue"], template: "<input :value='modelValue' />" },
          MultiSelect: { props: ["modelValue"], template: "<div />" },
          Select: { name: "Select", inheritAttrs: false, props: ["modelValue"], emits: ["update:modelValue"], template: "<div />" },
          Textarea: { props: ["modelValue"], template: "<textarea :value='modelValue' />" }
        }
      }
    });

    const tomorrowButton = wrapper.findAll("button").find((button) => button.text() === "Set tmrw + save")!;
    await tomorrowButton.trigger("click");

    expect(wrapper.text()).toContain("Set due date to tomorrow and save?");
    expect(plannerApi.updateTask).not.toHaveBeenCalled();

    await wrapper.findAll("button").find((button) => button.text() === "Cancel")!.trigger("click");
    expect(plannerApi.updateTask).not.toHaveBeenCalled();
    expect(planner.selectedTaskId).toBe(baseTask.id);

    await tomorrowButton.trigger("click");
    await wrapper.findAll("button").find((button) => button.text() === "Confirm")!.trigger("click");
    await flushPromises();

    expect(plannerApi.updateTask).toHaveBeenCalledWith(baseTask.id, { title: "Today", dueDate: "2026-05-22", recurrenceDate: null, notes: "" });
    expect(planner.selectedTaskId).toBeNull();
  });

  it("hides the tomorrow action until an edited due date is restored", async () => {
    const planner = usePlannerStore();
    planner.tasks = [baseTask];
    planner.selectedTaskId = baseTask.id;

    const wrapper = mount(TaskDetailPanel, {
      global: {
        stubs: {
          Button: { props: ["label"], template: "<button><slot />{{ label }}</button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          FileUpload: { template: "<div />" },
          InputText: { props: ["modelValue"], emits: ["update:modelValue"], template: "<input :value='modelValue' @input='$emit(\"update:modelValue\", $event.target.value)' />" },
          MultiSelect: { props: ["modelValue"], template: "<div />" },
          Select: { name: "Select", inheritAttrs: false, props: ["modelValue"], emits: ["update:modelValue"], template: "<div />" },
          Textarea: { props: ["modelValue"], template: "<textarea :value='modelValue' />" }
        }
      }
    });

    const dueDateInput = wrapper.find("input");
    expect(wrapper.text()).toContain("Set tmrw + save");

    await dueDateInput.setValue("2026-05-22");
    expect(wrapper.text()).not.toContain("Set tmrw + save");

    await dueDateInput.setValue(baseTask.dueDate);
    expect(wrapper.text()).toContain("Set tmrw + save");
  });

  it("hides the tomorrow action when recurrence locks the due date", () => {
    const planner = usePlannerStore();
    planner.tasks = [{ ...baseTask, recurrence: { type: "weekly", ends: { type: "date", date: "2026-06-01" } } }];
    planner.selectedTaskId = baseTask.id;

    const wrapper = mount(TaskDetailPanel, {
      global: {
        stubs: {
          Button: { props: ["label"], template: "<button><slot />{{ label }}</button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          FileUpload: { template: "<div />" },
          InputText: { props: ["modelValue"], template: "<input :value='modelValue' />" },
          MultiSelect: { props: ["modelValue"], template: "<div />" },
          Select: { name: "Select", inheritAttrs: false, props: ["modelValue"], emits: ["update:modelValue"], template: "<div />" },
          Textarea: { props: ["modelValue"], template: "<textarea :value='modelValue' />" }
        }
      }
    });

    expect(wrapper.text()).not.toContain("Set tmrw + save");
  });

  it("persists note edits immediately for pending tasks without requesting an immediate send", async () => {
    const planner = usePlannerStore();
    planner.tasks = [baseTask];
    planner.selectedTaskId = baseTask.id;
    planner.pendingEntityStates = { [baseTask.id]: "pending" };
    planner.updateTask = vi.fn(async (_id: string, patch: Partial<Task>) => ({ ...baseTask, ...patch }));

    const wrapper = mount(TaskDetailPanel, {
      global: {
        stubs: {
          Button: { props: ["label"], template: "<button><slot />{{ label }}</button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          FileUpload: { template: "<div />" },
          InputText: { props: ["modelValue"], template: "<input :value='modelValue' />" },
          MultiSelect: { props: ["modelValue"], template: "<div />" },
          Select: { name: "Select", inheritAttrs: false, props: ["modelValue"], emits: ["update:modelValue"], template: "<div />" },
          Textarea: { props: ["modelValue"], emits: ["update:modelValue"], template: "<textarea :value='modelValue' @input='$emit(\"update:modelValue\", $event.target.value)' />" }
        }
      }
    });

    await wrapper.findAll("textarea")[1]!.setValue("Keep this note");

    expect(planner.updateTask).toHaveBeenCalledWith(baseTask.id, { notes: "Keep this note" }, true);
    wrapper.unmount();
  });

  it("does not overwrite active note edits when the same task refreshes with older notes", async () => {
    const planner = usePlannerStore();
    planner.tasks = [baseTask];
    planner.selectedTaskId = baseTask.id;

    const wrapper = mount(TaskDetailPanel, {
      global: {
        stubs: {
          Button: { props: ["label"], template: "<button><slot />{{ label }}</button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          FileUpload: { template: "<div />" },
          InputText: { props: ["modelValue"], template: "<input :value='modelValue' />" },
          MultiSelect: { props: ["modelValue"], template: "<div />" },
          Select: { name: "Select", inheritAttrs: false, props: ["modelValue"], emits: ["update:modelValue"], template: "<div />" },
          Textarea: { props: ["modelValue"], emits: ["update:modelValue"], template: "<textarea :value='modelValue' @input='$emit(\"update:modelValue\", $event.target.value)' />" }
        }
      }
    });

    await wrapper.findAll("textarea")[1]!.setValue("Keep words");
    planner.tasks = [{ ...baseTask, notes: "Keep deleted words", updatedAt: "2026-05-21T00:00:01.000Z" }];
    await flushPromises();

    expect((wrapper.findAll("textarea")[1]!.element as HTMLTextAreaElement).value).toBe("Keep words");
  });

  it("keeps the confirmation, selected task, and note draft after a rejected delete", async () => {
    const planner = usePlannerStore();
    planner.tasks = [baseTask];
    planner.selectedTaskId = baseTask.id;
    vi.spyOn(planner, "deleteTask").mockResolvedValueOnce(false);

    const wrapper = mount(TaskDetailPanel, {
      global: {
        stubs: {
          Button: { props: ["label"], emits: ["click"], template: "<button type='button' @click='$emit(\"click\")'><slot />{{ label }}</button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          FileUpload: { template: "<div />" },
          InputText: { props: ["modelValue"], template: "<input :value='modelValue' />" },
          MultiSelect: { props: ["modelValue"], template: "<div />" },
          Select: { name: "Select", inheritAttrs: false, props: ["modelValue"], emits: ["update:modelValue"], template: "<div />" },
          Textarea: { props: ["modelValue"], emits: ["update:modelValue"], template: "<textarea :value='modelValue' @input='$emit(\"update:modelValue\", $event.target.value)' />" }
        }
      }
    });

    await wrapper.get("textarea.notes-textarea").setValue("Recover this draft");
    const deleteButton = wrapper.findAll("button").find((button) => button.text() === "Delete task");
    expect(deleteButton).toBeTruthy();

    await deleteButton!.trigger("click");

    expect(plannerApi.deleteTask).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("This task will be deleted: “Today”.");

    const confirmButton = wrapper.findAll("button").find((button) => button.text() === "Confirm");
    expect(confirmButton).toBeTruthy();

    await confirmButton!.trigger("click");
    await flushPromises();
    expect(plannerApi.deleteTask).not.toHaveBeenCalled();
    expect(planner.selectedTaskId).toBe(baseTask.id);
    expect(planner.tasks[0]?.deletedAt).toBeNull();
    expect(wrapper.get("section [role='alert']").text()).toContain("Could not save the task on this device");
    window.dispatchEvent(new Event("offline"));
    await flushPromises();
    expect(plannerApi.updateTask).toHaveBeenCalledWith(baseTask.id, { notes: "Recover this draft" });

    await confirmButton!.trigger("click");
    await flushPromises();
    expect(plannerApi.deleteTask).toHaveBeenCalledTimes(1);
    expect(plannerApi.deleteTask).toHaveBeenCalledWith(baseTask.id);
    expect(planner.selectedTaskId).toBeNull();
  });

  it("asks for confirmation with the item value before deleting links and attachments", async () => {
    const planner = usePlannerStore();
    planner.tasks = [baseTask];
    planner.selectedTaskId = baseTask.id;
    planner.links = [{
      id: "link-1",
      taskId: baseTask.id,
      url: "https://example.com/invoice",
      label: null,
      note: null,
      createdAt: "2026-05-21T00:00:00.000Z",
      deletedAt: null
    }];
    planner.attachments = [{
      id: "attachment-1",
      taskId: baseTask.id,
      originalName: "receipt.pdf",
      storedName: "stored-receipt.pdf",
      mimeType: "application/pdf",
      size: 123,
      checksum: "checksum",
      createdAt: "2026-05-21T00:00:00.000Z",
      deletedAt: null
    }];

    const wrapper = mount(TaskDetailPanel, {
      global: {
        stubs: {
          Button: { props: ["label"], emits: ["click"], template: "<button type='button' @click='$emit(\"click\")'><slot />{{ label }}</button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          FileUpload: { template: "<div />" },
          InputText: { props: ["modelValue"], template: "<input :value='modelValue' />" },
          MultiSelect: { props: ["modelValue"], template: "<div />" },
          Select: { name: "Select", inheritAttrs: false, props: ["modelValue"], emits: ["update:modelValue"], template: "<div />" },
          Textarea: { props: ["modelValue"], template: "<textarea :value='modelValue' />" }
        }
      }
    });

    await wrapper.find("button[aria-label='Delete link']").trigger("click");

    expect(plannerApi.deleteLink).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("Delete this link: “https://example.com/invoice”?");

    let confirmButton = wrapper.findAll("button").find((button) => button.text() === "Confirm");
    expect(confirmButton).toBeTruthy();

    await confirmButton!.trigger("click");
    await flushPromises();

    expect(plannerApi.deleteLink).toHaveBeenCalledWith("link-1");
    expect(planner.links[0]?.deletedAt).not.toBeNull();

    await wrapper.find("button[aria-label='Delete attachment']").trigger("click");

    expect(deleteAttachment).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("Delete this attachment: “receipt.pdf”?");

    confirmButton = wrapper.findAll("button").find((button) => button.text() === "Confirm");
    expect(confirmButton).toBeTruthy();

    await confirmButton!.trigger("click");
    await flushPromises();

    expect(deleteAttachment).toHaveBeenCalledWith("attachment-1");
    expect(planner.attachments[0]?.deletedAt).not.toBeNull();
  });

  it("shows link previews, image thumbnails, and fallback MIME icons", async () => {
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { revokeObjectURL }));
    const planner = usePlannerStore();
    planner.tasks = [baseTask];
    planner.selectedTaskId = baseTask.id;
    planner.links = [
      ["watch", "https://www.youtube.com/watch?v=video-one"],
      ["short", "https://youtu.be/video-two"],
      ["site", "https://example.com/page"],
      ["invalid", "not a URL"]
    ].map(([id, url]) => ({ id, taskId: baseTask.id, url, label: null, createdAt: "2026-05-21T00:00:00.000Z", deletedAt: null })) as TaskLink[];
    planner.attachments = [
      ["image", "image/png"],
      ["video", "video/mp4"],
      ["archive", "application/zip"],
      ["unknown", "application/octet-stream"]
    ].map(([id, mimeType]) => ({ id, taskId: baseTask.id, originalName: id, storedName: id, mimeType, size: 1, checksum: id, createdAt: "2026-05-21T00:00:00.000Z", deletedAt: null })) as Attachment[];
    const wrapper = mount(TaskDetailPanel, {
      global: {
        stubs: {
          Button: { props: ["label"], template: "<button><slot />{{ label }}</button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          FileUpload: { template: "<div />" },
          InputText: { props: ["modelValue"], template: "<input :value='modelValue' />" },
          MultiSelect: { props: ["modelValue"], template: "<div />" },
          Select: { name: "Select", inheritAttrs: false, props: ["modelValue"], emits: ["update:modelValue"], template: "<div />" },
          Textarea: { props: ["modelValue"], template: "<textarea :value='modelValue' />" }
        }
      }
    });
    await flushPromises();

    expect(wrapper.findAll(".link-preview-image").map((image) => image.attributes("src"))).toEqual([
      "https://i.ytimg.com/vi/video-one/default.jpg",
      "https://i.ytimg.com/vi/video-two/default.jpg",
      "https://example.com/favicon.ico"
    ]);
    await wrapper.find(".link-preview-image").trigger("error");
    expect((wrapper.find(".link-preview-image").element as HTMLImageElement).hidden).toBe(true);
    expect(wrapper.findAll(".detail-linked-item")[3]!.find(".link-preview-image").exists()).toBe(false);
    const imageThumbnail = wrapper.find(".attachment-preview-image");
    expect(loadAttachmentUrl).toHaveBeenCalledWith("image");
    expect(imageThumbnail.attributes("src")).toBe("blob:image");
    expect(wrapper.find(".attachment-type-icon .lucide-file-video").exists()).toBe(true);
    expect(wrapper.find(".attachment-type-icon .lucide-file-archive").exists()).toBe(true);
    expect(wrapper.find(".attachment-type-icon .lucide-file").exists()).toBe(true);
    await imageThumbnail.trigger("error");
    expect((imageThumbnail.element as HTMLImageElement).hidden).toBe(true);

    wrapper.unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:image");
    vi.unstubAllGlobals();
  });

  describe("attachment preview lifetime", () => {
    const load = vi.mocked(loadAttachmentUrl);
    const revoke = vi.fn();
    let wrapper: VueWrapper | undefined;

    function image(id: string, taskId = baseTask.id): Attachment {
      return { id, taskId, originalName: `${id}.png`, storedName: id, mimeType: "image/png", size: 1, checksum: id, createdAt: baseTask.createdAt, deletedAt: null };
    }

    function openPanel(attachments: Attachment[], tasks = [baseTask]) {
      const planner = usePlannerStore();
      planner.tasks = tasks;
      planner.attachments = attachments;
      planner.selectedTaskId = baseTask.id;
      const panel = mount(TaskDetailPanel, { shallow: true });
      wrapper = panel;
      return { planner, sources: () => panel.findAll(".attachment-preview-image").map((img) => img.attributes("src")) };
    }

    function deferPreview() {
      let resolve!: (url: string) => void;
      let reject!: (error: Error) => void;
      load.mockReturnValueOnce(new Promise((done, fail) => {
        resolve = done;
        reject = fail;
      }));
      return { resolve, reject };
    }

    beforeEach(() => {
      const NativeURL = URL;
      vi.stubGlobal("URL", class extends NativeURL { static revokeObjectURL = revoke; });
      let serial = 0;
      load.mockImplementation(async (id) => `blob:${id}-${++serial}`);
    });

    afterEach(() => {
      wrapper?.unmount();
      wrapper = undefined;
      load.mockReset().mockImplementation(async (id) => `blob:${id}`);
      vi.unstubAllGlobals();
    });

    it("keeps settled previews when a note edit is followed by an equivalent snapshot", async () => {
      const { planner, sources } = openPanel([image("a"), image("b")]);
      await flushPromises();
      const initial = sources();
      expect(initial).toEqual(["blob:a-1", "blob:b-2"]);

      planner.tasks[0] = { ...baseTask, notes: "Updated note" };
      await nextTick();
      expect(load.mock.calls).toEqual([["a"], ["b"]]);
      planner.apply({
        tasks: planner.tasks.map((task) => ({ ...task })),
        attachments: planner.attachments.map((attachment) => ({ ...attachment })),
        subtasks: [], tags: [], links: []
      });
      await flushPromises();

      expect(load.mock.calls).toEqual([["a"], ["b"]]);
      expect(revoke).not.toHaveBeenCalled();
      expect(sources()).toEqual(initial);
    });

    it("preserves ready and pending previews when attachments are reordered", async () => {
      load.mockResolvedValueOnce("blob:a");
      const pending = deferPreview();
      const { planner, sources } = openPanel([image("a"), image("b")]);
      await flushPromises();
      expect(sources()).toEqual(["blob:a"]);

      planner.attachments = [image("b"), image("a")];
      await nextTick();
      expect(load.mock.calls).toEqual([["a"], ["b"]]);
      expect(revoke).not.toHaveBeenCalled();
      expect(sources()).toEqual(["blob:a"]);

      pending.resolve("blob:b");
      await flushPromises();
      expect(sources()).toEqual(["blob:b", "blob:a"]);
    });

    it("loads only an added image and revokes only a removed image", async () => {
      const { planner, sources } = openPanel([image("a"), image("b")]);
      await flushPromises();
      const pending = deferPreview();
      planner.attachments.push(image("c"), { ...image("pdf"), mimeType: "application/pdf" });
      await nextTick();
      expect(load.mock.calls).toEqual([["a"], ["b"], ["c"]]);
      expect(revoke).not.toHaveBeenCalled();
      expect(sources()).toEqual(["blob:a-1", "blob:b-2"]);

      pending.resolve("blob:c");
      await flushPromises();
      expect(sources()).toEqual(["blob:a-1", "blob:b-2", "blob:c"]);
      planner.attachments[1]!.deletedAt = baseTask.createdAt;
      await nextTick();
      expect(load.mock.calls).toEqual([["a"], ["b"], ["c"]]);
      expect(revoke.mock.calls).toEqual([["blob:b-2"]]);
      expect(sources()).toEqual(["blob:a-1", "blob:c"]);
    });

    it.each(["switch", "close", "unmount"])("cleans up ready and late URLs on %s", async (action) => {
      load.mockResolvedValueOnce("blob:a");
      const pending = deferPreview();
      const nextTask = { ...baseTask, id: "task-2" };
      const { planner, sources } = openPanel([image("a"), image("b"), image("c", nextTask.id)], [baseTask, nextTask]);
      await flushPromises();
      expect(sources()).toEqual(["blob:a"]);

      if (action === "unmount") {
        wrapper!.unmount();
        wrapper = undefined;
      } else {
        planner.selectedTaskId = action === "switch" ? nextTask.id : null;
      }
      await flushPromises();
      expect(revoke.mock.calls).toEqual([["blob:a"]]);

      pending.resolve("blob:b");
      await flushPromises();
      expect(revoke.mock.calls).toEqual([["blob:a"], ["blob:b"]]);
      if (action !== "unmount") expect(sources()).toEqual(action === "switch" ? ["blob:c-1"] : []);
    });

    it.each(["old", "new"])("keeps only the new preview after re-adding an image when the %s load finishes first", async (first) => {
      const oldRequest = deferPreview();
      const newRequest = deferPreview();
      const { planner, sources } = openPanel([image("a")]);
      planner.attachments = [];
      await nextTick();
      planner.attachments = [image("a")];
      await nextTick();
      expect(load.mock.calls).toEqual([["a"], ["a"]]);

      if (first === "old") oldRequest.resolve("blob:stale-a");
      else newRequest.resolve("blob:new-a");
      await flushPromises();
      expect(sources()).toEqual(first === "old" ? [] : ["blob:new-a"]);

      if (first === "old") newRequest.resolve("blob:new-a");
      else oldRequest.resolve("blob:stale-a");
      await flushPromises();
      expect(sources()).toEqual(["blob:new-a"]);
      expect(revoke.mock.calls).toEqual([["blob:stale-a"]]);
    });

    it("retains the file-type icon after a failure and retries only that image on refresh", async () => {
      const pending = deferPreview();
      const { planner, sources } = openPanel([image("a"), image("b")]);
      pending.reject(new Error("Preview unavailable"));
      await flushPromises();
      expect(sources()).toEqual(["blob:b-1"]);
      expect(wrapper!.findAll(".attachment-type-icon").map((item) => item.find(".attachment-preview-image").exists())).toEqual([false, true]);

      planner.attachments = [image("a"), image("b")];
      await flushPromises();
      expect(load.mock.calls).toEqual([["a"], ["b"], ["a"]]);
      expect(revoke).not.toHaveBeenCalled();
      expect(sources()).toEqual(["blob:a-2", "blob:b-1"]);
    });
  });

  it("shows a loader and prevents another attachment upload while one is pending", async () => {
    const planner = usePlannerStore();
    planner.tasks = [baseTask];
    planner.selectedTaskId = baseTask.id;
    let finishUpload!: (attachment: typeof planner.attachments[number]) => void;
    vi.mocked(uploadAttachment).mockReturnValueOnce(new Promise((resolve) => {
      finishUpload = resolve;
    }));

    const wrapper = mount(TaskDetailPanel, {
      global: {
        stubs: {
          Button: { props: ["label"], template: "<button><slot />{{ label }}</button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          FileUpload: { name: "FileUpload", props: ["chooseLabel", "chooseButtonProps", "disabled"], template: "<button :disabled='disabled'>{{ chooseLabel }}</button>" },
          InputText: { props: ["modelValue"], template: "<input :value='modelValue' />" },
          MultiSelect: { props: ["modelValue"], template: "<div />" },
          Select: { name: "Select", inheritAttrs: false, props: ["modelValue"], emits: ["update:modelValue"], template: "<div />" },
          Textarea: { props: ["modelValue"], template: "<textarea :value='modelValue' />" }
        }
      }
    });
    const fileUpload = wrapper.findComponent({ name: "FileUpload" });
    const file = new File(["receipt"], "receipt.pdf", { type: "application/pdf" });

    await fileUpload.vm.$emit("select", { files: [file] });

    expect(fileUpload.props("chooseLabel")).toBe("Uploading…");
    expect(fileUpload.props("chooseButtonProps")).toEqual({ loading: true });
    expect(fileUpload.props("disabled")).toBe(true);

    await fileUpload.vm.$emit("select", { files: [file] });
    expect(uploadAttachment).toHaveBeenCalledTimes(1);

    finishUpload({
      id: "attachment-1",
      taskId: baseTask.id,
      originalName: file.name,
      storedName: "stored-receipt.pdf",
      mimeType: file.type,
      size: file.size,
      checksum: "checksum",
      createdAt: "2026-05-21T00:00:00.000Z",
      deletedAt: null
    });
    await flushPromises();

    expect(fileUpload.props("chooseLabel")).toBe("Choose File");
    expect(fileUpload.props("disabled")).toBe(false);
    expect(planner.attachments).toHaveLength(1);

    vi.mocked(uploadAttachment).mockRejectedValueOnce(new Error("Upload failed"));
    await expect((wrapper.vm as unknown as { addFile: (event: { files: File[] }) => Promise<void> }).addFile({ files: [new File(["receipt"], "receipt.pdf")] })).rejects.toThrow("Upload failed");

    expect(fileUpload.props("chooseLabel")).toBe("Choose File");
    expect(fileUpload.props("disabled")).toBe(false);
  });

  it("opens the subtask dialog and closes the task detail menu", async () => {
    const planner = usePlannerStore();
    planner.tasks = [baseTask];
    planner.selectedTaskId = baseTask.id;

    const wrapper = mount(TaskDetailPanel, {
      global: {
        stubs: {
          Button: { props: ["label"], emits: ["click"], template: "<button type='button' @click='$emit(\"click\")'><slot />{{ label }}</button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          FileUpload: { template: "<div />" },
          InputText: { props: ["modelValue", "placeholder"], emits: ["update:modelValue"], template: "<input :placeholder='placeholder' :value='modelValue' @input='$emit(\"update:modelValue\", $event.target.value)' />" },
          MultiSelect: { props: ["modelValue"], template: "<div />" },
          Select: { name: "Select", inheritAttrs: false, props: ["modelValue"], emits: ["update:modelValue"], template: "<div />" },
          Textarea: { props: ["modelValue"], template: "<textarea :value='modelValue' />" }
        }
      }
    });

    const openButton = wrapper.findAll("button").find((button) => button.text() === "Add subtask");
    await openButton!.trigger("click");

    expect(planner.subtaskDialogTaskId).toBe(baseTask.id);
    expect(planner.selectedTaskId).toBeNull();
  });

  it("adds a subtask from the app-level dialog without reopening the task detail menu", async () => {
    const planner = usePlannerStore();
    planner.tasks = [baseTask];
    planner.selectedTaskId = null;
    planner.subtaskDialogTaskId = baseTask.id;

    const wrapper = mount(SubtaskCreateDialog, {
      attachTo: document.body,
      global: {
        stubs: {
          Button: { props: ["label"], emits: ["click"], template: "<button type='button' @click='$emit(\"click\")'><slot />{{ label }}</button>" },
          Dialog: { props: ["visible"], template: "<section v-if='visible'><slot /></section>" },
          Textarea: { props: ["modelValue", "placeholder"], emits: ["update:modelValue"], template: "<textarea :placeholder='placeholder' :value='modelValue' @input='$emit(\"update:modelValue\", $event.target.value)' />" }
        }
      }
    });

    await wrapper.find("textarea[placeholder='New subtask']").setValue("Use coupon");

    const addButton = wrapper.findAll("button").find((button) => button.text() === "Add");
    await addButton!.trigger("click");
    await flushPromises();

    expect(plannerApi.createSubtask).toHaveBeenCalledWith({ taskId: baseTask.id, title: "Use coupon", order: 1000 });
    expect(planner.selectedTaskId).toBeNull();
    expect(planner.subtaskDialogTaskId).toBe(baseTask.id);
    expect(document.activeElement).toBe(wrapper.find("textarea[placeholder='New subtask']").element);

    wrapper.unmount();
  });
});
