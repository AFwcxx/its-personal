import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { router } from "../router.js";
import ManageTagsView from "../views/ManageTagsView.vue";
import { useSettingsStore } from "../stores/settings.js";
import { useSessionStore } from "../stores/session.js";

describe("Settings routes", () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    const session = useSessionStore();
    session.token = "token";
    session.lastActivityAt = Date.now();
    await router.replace("/planner");
  });

  afterEach(() => vi.unstubAllGlobals());

  it("exposes both Settings pages and preserves the old Tags link", () => {
    const paths = router.getRoutes().map((route) => route.path);

    expect(paths).toContain("/settings/tags");
    expect(paths).toContain("/settings/main-navi");
    expect(router.getRoutes().find((route) => route.path === "/tags")?.redirect).toBe("/settings/tags");
    expect(router.getRoutes().find((route) => route.path === "/settings/tags")?.components?.default).toBe(ManageTagsView);
  });

  it("loads and uses the first Main Navi item for the root route", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      orderedIds: ["schedule", "planner", "notes", "tracker", "all", "archive", "settings"]
    }), { status: 200 })));

    await router.push("/");

    expect(router.currentRoute.value.path).toBe("/schedule");
  });

  it("resolves a first-position Settings item to its default Tags page", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      orderedIds: ["settings", "planner", "notes", "schedule", "tracker", "all", "archive"]
    }), { status: 200 })));

    await router.push("/");

    expect(router.currentRoute.value.path).toBe("/settings/tags");
  });

  it("falls back to Planner when the navigation order cannot be loaded", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));

    await router.push("/");

    expect(router.currentRoute.value.path).toBe("/planner");
    expect(useSettingsStore().loadState).toBe("error");
  });
});
