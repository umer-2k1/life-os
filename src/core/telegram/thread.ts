import { getDataSource } from "@/db/data-source";

export type ThreadMessage = { role: "user" | "assistant"; content: string };

export type Thread = {
  messages: ThreadMessage[];
  target_date: string | null;
};

let ensured = false;

/**
 * Conversation memory per chat. Created lazily so the feature can ship without a
 * migration; the table is additive and idempotent.
 */
async function ensureTable(): Promise<void> {
  if (ensured) return;
  const ds = await getDataSource();
  await ds.query(`
    CREATE TABLE IF NOT EXISTS telegram_threads (
      chat_id varchar PRIMARY KEY,
      messages jsonb NOT NULL DEFAULT '[]'::jsonb,
      target_date date,
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  ensured = true;
}

function toDateString(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === "string") return value.slice(0, 10);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return null;
}

export async function loadThread(chatId: string): Promise<Thread> {
  await ensureTable();
  const ds = await getDataSource();
  const rows = (await ds.query(
    "SELECT messages, target_date FROM telegram_threads WHERE chat_id = $1",
    [chatId],
  )) as Array<{ messages: ThreadMessage[]; target_date: unknown }>;
  const row = rows[0];
  if (!row) return { messages: [], target_date: null };
  const messages = Array.isArray(row.messages) ? row.messages : [];
  return { messages: messages.slice(-16), target_date: toDateString(row.target_date) };
}

export async function saveThread(chatId: string, thread: Thread): Promise<void> {
  await ensureTable();
  const ds = await getDataSource();
  await ds.query(
    `INSERT INTO telegram_threads (chat_id, messages, target_date, updated_at)
     VALUES ($1, $2::jsonb, $3, now())
     ON CONFLICT (chat_id) DO UPDATE
       SET messages = $2::jsonb, target_date = $3, updated_at = now()`,
    [chatId, JSON.stringify(thread.messages.slice(-16)), thread.target_date],
  );
}

export async function setThreadTarget(chatId: string, date: string | null): Promise<void> {
  const thread = await loadThread(chatId);
  await saveThread(chatId, { ...thread, target_date: date });
}
