import type { Db } from "./connection.js";

export function migrate(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      parent_id TEXT,
      due_date TEXT NOT NULL,
      recurrence_date TEXT,
      completed_at TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      subtasks_collapsed INTEGER NOT NULL DEFAULT 0,
      tag_id TEXT,
      notes TEXT NOT NULL DEFAULT '',
      recurrence_json TEXT NOT NULL DEFAULT '{"type":"none"}',
      sort_order REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_due_date ON tasks(due_date);
    CREATE INDEX IF NOT EXISTS idx_tasks_parent_id ON tasks(parent_id);

    CREATE TABLE IF NOT EXISTS subtasks (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      title TEXT NOT NULL,
      completed_at TEXT,
      sort_order REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      FOREIGN KEY(task_id) REFERENCES tasks(id)
    );
    CREATE INDEX IF NOT EXISTS idx_subtasks_task_id ON subtasks(task_id);

    CREATE TABLE IF NOT EXISTS task_tags (
      task_id TEXT NOT NULL,
      tag_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(task_id, tag_id),
      FOREIGN KEY(task_id) REFERENCES tasks(id),
      FOREIGN KEY(tag_id) REFERENCES tags(id)
    );
    CREATE INDEX IF NOT EXISTS idx_task_tags_tag_id ON task_tags(tag_id);

    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      content_style TEXT NOT NULL,
      items_json TEXT NOT NULL DEFAULT '[]',
      pinned INTEGER NOT NULL DEFAULT 0,
      sort_order REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_notes_deleted_at ON notes(deleted_at);

    CREATE TABLE IF NOT EXISTS note_tags (
      note_id TEXT NOT NULL,
      tag_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(note_id, tag_id),
      FOREIGN KEY(note_id) REFERENCES notes(id),
      FOREIGN KEY(tag_id) REFERENCES tags(id)
    );
    CREATE INDEX IF NOT EXISTS idx_note_tags_tag_id ON note_tags(tag_id);

    CREATE TABLE IF NOT EXISTS tags (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT,
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );

    CREATE TABLE IF NOT EXISTS links (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      url TEXT NOT NULL,
      label TEXT,
      created_at TEXT NOT NULL,
      deleted_at TEXT,
      FOREIGN KEY(task_id) REFERENCES tasks(id)
    );
    CREATE INDEX IF NOT EXISTS idx_links_task_id ON links(task_id);

    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      checksum TEXT NOT NULL,
      created_at TEXT NOT NULL,
      deleted_at TEXT,
      FOREIGN KEY(task_id) REFERENCES tasks(id)
    );
    CREATE INDEX IF NOT EXISTS idx_attachments_task_id ON attachments(task_id);

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      password_fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      invalidated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_last_seen_at ON sessions(last_seen_at);

    CREATE TABLE IF NOT EXISTS processed_operations (
      operation_id TEXT PRIMARY KEY,
      status_code INTEGER NOT NULL,
      response_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS trackers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      active_from_month TEXT NOT NULL,
      retired_from_month TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tracker_marks (
      tracker_id TEXT NOT NULL,
      date TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(tracker_id, date),
      FOREIGN KEY(tracker_id) REFERENCES trackers(id)
    );
    CREATE INDEX IF NOT EXISTS idx_tracker_marks_date ON tracker_marks(date);

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );
  `);
  const linkColumns = db.prepare("PRAGMA table_info(links)").all() as { name: string }[];
  if (!linkColumns.some((column) => column.name === "note")) db.exec("ALTER TABLE links ADD COLUMN note TEXT");
  const taskColumns = db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
  if (!taskColumns.some((column) => column.name === "subtasks_collapsed")) {
    db.prepare("ALTER TABLE tasks ADD COLUMN subtasks_collapsed INTEGER NOT NULL DEFAULT 0").run();
  }
  if (!taskColumns.some((column) => column.name === "recurrence_date")) {
    db.prepare("ALTER TABLE tasks ADD COLUMN recurrence_date TEXT").run();
    db.prepare("UPDATE tasks SET recurrence_date = due_date WHERE recurrence_json NOT LIKE '%\"type\":\"none\"%'").run();
  }
}
