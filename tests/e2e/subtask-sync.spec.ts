import { expect, test } from "@playwright/test";
import express from "express";
import request from "supertest";
import { openDatabase } from "../../apps/api/src/db/connection.js";
import { listSubtasks, listTasks } from "../../apps/api/src/db/repositories.js";
import { plannerRouter } from "../../apps/api/src/routes/planner.js";

test.use({ serviceWorkers: "block" });

test("waits for an offline-created parent to sync before sending its subtask", async ({ page }) => {
  const db = openDatabase(":memory:");
  const app = express().use(express.json()).use("/api/planner", plannerRouter(db));
  const api = request(app);
  const parentRequests: unknown[] = [];
  let childRequests = 0;
  const { promise: holdParent, resolve: releaseParent } = Promise.withResolvers<void>();

  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "onLine", { get: () => sessionStorage.getItem("test-offline") !== "true" });
    });
    await page.route("**/api/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/config") return await route.fulfill({ json: { appTitle: "Its Personal", authMode: "password" } });
      if (path === "/api/auth/unlock") return await route.fulfill({ json: { token: "e2e-token", idleTimeoutSeconds: 10800 } });
      if (path === "/api/auth/activity") return await route.fulfill({ json: { idleTimeoutSeconds: 10800 } });
      if (!path.startsWith("/api/planner/")) return await route.fulfill({ status: 404 });
      const method = route.request().method();
      if (method === "GET") {
        const response = await api.get(path);
        return await route.fulfill({ status: response.status, json: response.body });
      }
      const body = route.request().postDataJSON();
      if (path === "/api/planner/tasks") {
        parentRequests.push(body);
        // Hold the request before the API can insert the parent, not just its response.
        if (parentRequests.length === 1) await holdParent;
      } else if (path === "/api/planner/subtasks") {
        childRequests++;
      }
      const response = await api.post(path).send(body);
      await route.fulfill({ status: response.status, json: response.body });
    });

    const outboxCount = () => page.evaluate(() => new Promise<number>((resolve, reject) => {
      const open = indexedDB.open("its-personal-offline");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const transaction = db.transaction("operations", "readonly");
        const count = transaction.objectStore("operations").count();
        transaction.oncomplete = () => { db.close(); resolve(count.result); };
        transaction.onerror = () => { db.close(); reject(transaction.error); };
      };
    }));

    await page.goto("/unlock");
    await page.getByPlaceholder("Password").fill("test-only");
    await page.getByRole("button", { name: "Unlock" }).click();
    await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem("its-personal-last-snapshot")))).toBe(true);
    await page.evaluate(() => sessionStorage.setItem("test-offline", "true"));
    await page.getByLabel("Toggle add task form").click();
    await page.getByPlaceholder("New task").fill("Offline parent");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("dialog", { name: "Saved offline" }).getByRole("button", { name: "OK" }).click();
    await page.getByText("Offline parent", { exact: true }).click();
    await page.getByRole("button", { name: "Add subtask", exact: true }).click();
    await page.getByPlaceholder("New subtask").fill("Offline child");
    await page.getByRole("button", { name: "Add & Close" }).click();
    await expect(page.getByText("2 pending", { exact: true })).toBeVisible();
    expect(await outboxCount()).toBe(2);

    // Refresh requests a snapshot after the replay pass, including when the parent times out.
    const snapshot = page.waitForResponse("**/api/planner/snapshot");
    await page.evaluate(() => {
      sessionStorage.removeItem("test-offline");
      window.dispatchEvent(new Event("online"));
    });
    await snapshot;
    expect(parentRequests).toHaveLength(1);
    expect(childRequests).toBe(0);
    expect(listTasks(db)).toEqual([]);
    expect(await outboxCount()).toBe(2);

    releaseParent();
    await expect.poll(() => listTasks(db).length).toBe(1);
    await page.getByText("2 pending", { exact: true }).click();
    await page.getByRole("button", { name: "Retry now" }).click();
    await expect.poll(outboxCount).toBe(0);
    expect(parentRequests).toHaveLength(2);
    expect(parentRequests[1]).toEqual(parentRequests[0]);
    expect(childRequests).toBe(1);
    const tasks = listTasks(db);
    expect(tasks).toHaveLength(1);
    expect(listSubtasks(db)).toMatchObject([{ title: "Offline child", taskId: tasks[0]?.id }]);
    await page.reload();
    await expect(page.getByText("Offline parent", { exact: true })).toBeVisible();
    await expect(page.getByText("Offline child", { exact: true })).toBeVisible();
  } finally {
    releaseParent();
    await page.unrouteAll({ behavior: "wait" });
    db.close();
  }
});
