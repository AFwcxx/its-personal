import { describe, expect, it } from "vitest";
import request from "supertest";
import { openDatabase } from "../src/db/connection.js";
import { migrate } from "../src/db/schema.js";
import { createServer } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { issueSession } from "../src/auth/session.js";

describe("link notes", () => {
  it("preserves legacy links and persists, replays, and clears notes without deleting links", async () => {
    const db = openDatabase(":memory:");
    db.exec("ALTER TABLE links DROP COLUMN note");
    db.exec("INSERT INTO tasks (id,title,due_date,created_at,updated_at) VALUES ('task','Task','2026-09-08','now','now')");
    db.exec("INSERT INTO links (id,task_id,url,label,created_at) VALUES ('link','task','https://example.com','Label','now')");
    migrate(db);
    expect(db.prepare("SELECT note FROM links").get()).toEqual({ note: null });
    const config = loadConfig({ APP_PASSWORD: "secret", SESSION_SECRET: "test-secret-with-enough-length", DATABASE_PATH: ":memory:", ATTACHMENT_DIR: "./attachments-test" });
    const server = createServer(config, db);
    const auth = { authorization: `Bearer ${issueSession(config, db, "test").token}` };
    await request(server).patch("/api/planner/links/link").send({ note: "private" }).expect(401);
    const update = () => request(server).patch("/api/planner/links/link").set(auth);
    await update().send({ note: 42 }).expect(400);
    await update().send({ note: "Saved", operationId: "save" }).expect(200);
    await update().send({ note: "Ignored replay", operationId: "save" }).expect(200).expect((res) => expect(res.body.note).toBe("Saved"));
    await update().send({ note: null }).expect(200);
    expect(db.prepare("SELECT note, label, deleted_at FROM links").get()).toEqual({ note: null, label: "Label", deleted_at: null });
    await request(server).post("/api/planner/links").set(auth).send({ taskId: "task", url: "https://example.org", note: "Queued create" }).expect(201).expect((res) => expect(res.body.note).toBe("Queued create"));
    await request(server).delete("/api/planner/links/link").set(auth).expect(204);
    await update().send({ note: "No resurrection" }).expect(404);
    db.close();
  });
});
