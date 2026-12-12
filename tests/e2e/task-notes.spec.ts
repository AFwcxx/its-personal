import { expect, test } from "@playwright/test";
import type { Task } from "../../packages/shared/src/index.js";

test.use({ serviceWorkers: "block" });

for (const createOffline of [false, true]) {
  test(`keeps the latest committed note after an offline reload on ${createOffline ? "a new" : "an existing"} task`, async ({ page }) => {
    const title = "Task with a long note";
    const today = "2026-05-25";
    const originalNotes = "Synthetic test text. ".repeat(1600);
    const latest = `${originalNotes}abc`;
    const task = (id: string, notes: string): Task => ({
      id, title, notes, dueDate: today, parentId: null, recurrenceDate: null, completedAt: null,
      pinned: false, subtasksCollapsed: false, tagId: null, tagIds: [], recurrence: { type: "none" },
      order: 1000, createdAt: `${today}T12:00:00.000Z`, updatedAt: `${today}T12:00:00.000Z`, deletedAt: null
    });
    let serverTask = createOffline ? undefined : task("existing-task", originalNotes);
    let offline = false;
    let writes = 0;
    let version = 0;
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "onLine", { get: () => sessionStorage.getItem("test-offline") !== "true" });
    });
    await page.route("**/api/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/config") return await route.fulfill({ json: { appTitle: "Its Personal", authMode: "password" } });
      if (path === "/api/auth/unlock") return await route.fulfill({ json: { token: "e2e-token", idleTimeoutSeconds: 10800 } });
      if (path === "/api/auth/activity") return await route.fulfill({ json: { idleTimeoutSeconds: 10800 } });
      if (path.startsWith("/api/planner/tasks")) {
        writes++;
        if (offline) return await route.abort("internetdisconnected");
        const body = route.request().postDataJSON();
        serverTask = task(serverTask?.id ?? body.id, body.notes);
        version++;
        return await route.fulfill({ status: createOffline ? 201 : 200, json: serverTask });
      }
      if (offline) return await route.abort("internetdisconnected");
      if (path === "/api/planner/changes") return await route.fulfill({ json: { version } });
      if (path === "/api/planner/snapshot") {
        return await route.fulfill({ json: { tasks: serverTask ? [serverTask] : [], subtasks: [], tags: [], links: [], attachments: [], today, changeVersion: version } });
      }
      await route.fulfill({ status: 404 });
    });

    const cachedNote = () => page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("its-personal-offline");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        return await new Promise<unknown>((resolve, reject) => {
          const transaction = db.transaction("operations", "readonly");
          const request = transaction.objectStore("operations").getAll();
          transaction.oncomplete = () => resolve(request.result.map((row) => ({ method: row.method, notes: row.body.notes })));
          transaction.onerror = () => reject(transaction.error);
        });
      } finally {
        db.close();
      }
    });
    const dismissOfflineDialog = () => page.getByRole("dialog", { name: "Saved offline" }).getByRole("button", { name: "OK" }).click();

    await page.goto("/unlock");
    await page.getByPlaceholder("Password").fill("test-only");
    await page.getByRole("button", { name: "Unlock" }).click();
    await expect(page.getByRole("heading", { name: "Planner" })).toBeVisible();
    await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem("its-personal-last-snapshot")))).toBe(true);
    offline = true;
    await page.evaluate(() => {
      sessionStorage.setItem("test-offline", "true");
      window.dispatchEvent(new Event("offline"));
    });
    if (createOffline) {
      await page.getByLabel("Toggle add task form").click();
      await page.getByPlaceholder("New task").fill(title);
      await page.getByRole("button", { name: "Add", exact: true }).click();
      await dismissOfflineDialog();
    }
    await page.getByText(title, { exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Notes", exact: true });
    await editor.evaluate((element, texts) => {
      for (const text of texts) {
        (element as HTMLTextAreaElement).value = text;
        element.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }, [`${originalNotes}a`, `${originalNotes}ab`, latest]);
    await expect.poll(cachedNote).toEqual([{ method: createOffline ? "POST" : "PATCH", notes: latest }]);
    expect(writes).toBe(0);

    let persisted = latest;
    if (!createOffline) {
      await dismissOfflineDialog();
      const earlier = `${latest} B`;
      const newer = `${latest} C`;
      await editor.evaluate((element, [earlier, newer]) => {
        const put = IDBObjectStore.prototype.put;
        const remaining = new Set([earlier, newer]);
        IDBObjectStore.prototype.put = function (value, key) {
          if (this.name === "operations" && remaining.delete(value.body?.notes)) {
            if (!remaining.size) {
              IDBObjectStore.prototype.put = put;
              document.documentElement.dataset.rejectedNoteWrites = "2";
            }
            throw new DOMException("Synthetic storage failure", "QuotaExceededError");
          }
          return put.call(this, value, key);
        };
        for (const text of [earlier, newer]) {
          (element as HTMLTextAreaElement).value = text;
          element.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }, [earlier, newer] as const);
      await expect(page.locator("html")).toHaveAttribute("data-rejected-note-writes", "2");
      await expect(page.getByRole("alert")).toContainText("Could not save the task on this device");
      await expect(editor).toHaveValue(newer);
      await expect.poll(cachedNote).toEqual([{ method: "PATCH", notes: latest }]);
      await expect(page.getByRole("dialog", { name: "Saved offline" })).toBeHidden();
      await page.locator(".detail").getByRole("button", { name: "Close", exact: true }).click();
      await expect(editor).toBeHidden();
      await page.getByText(title, { exact: true }).click();
      await expect(editor).toHaveValue(newer);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect.poll(cachedNote).toEqual([{ method: "PATCH", notes: newer }]);
      await expect(page.getByRole("alert")).toHaveCount(0);
      persisted = newer;
    }

    await page.reload();
    await page.getByText(title, { exact: true }).click();
    await expect(editor).toHaveValue(persisted);
    expect(writes).toBe(0);
    offline = false;
    await page.evaluate(() => {
      sessionStorage.removeItem("test-offline");
      window.dispatchEvent(new Event("online"));
    });
    await expect.poll(() => serverTask?.notes).toBe(persisted);
    await expect.poll(cachedNote).toEqual([]);
    expect(writes).toBe(1);
    await page.reload();
    await page.getByText(title, { exact: true }).click();
    await expect(editor).toHaveValue(persisted);
  });
}
