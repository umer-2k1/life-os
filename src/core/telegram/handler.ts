import { after } from "next/server";
import { getDataSource } from "@/db/data-source";
import { TelegramLink, type DailyLog } from "@/db/entities";
import { env } from "@/lib/env";
import { formatLongDate, todayISO } from "@/lib/dates";
import { getStreak } from "../scores";
import { appendDraft, finalizeDraft, getDay, isNonUpdate, markAsked, pendingCheckin } from "../logs";
import { currentCheckinDate } from "../checkin";
import { listDreams } from "../dreams";
import { downloadFile, sendMessage, sendTyping, transcribeAudio } from "./api";
import { runTelegramAgent } from "./agent";
import { setThreadTarget } from "./thread";

type Update = {
  message?: {
    message_id: number;
    chat: { id: number; username?: string; first_name?: string };
    text?: string;
    voice?: { file_id: string; duration: number };
    audio?: { file_id: string };
  };
};

const HELP = `Life OS — talk to me
Send what you did — one message or several. I collect it and score once, when you say "done" or after a pause.
Ask anything: "what was my Saturday?" · "score?" · "dreams" · "savings"

Commands
/today · open check-in
/ask · send the reminder now
/score · latest score
/dreams · list dreams
/help · this list`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function linkChat(chatId: string, username?: string): Promise<void> {
  const ds = await getDataSource();
  const repo = ds.getRepository(TelegramLink);
  const existing = await repo.findOneBy({ chat_id: chatId });
  if (existing) return;
  const anyLink = await repo.findOne({ where: {} });
  if (anyLink) return; // single owner already linked
  await repo.save(
    repo.create({ user_id: env().OWNER_USER_ID, chat_id: chatId, username: username ?? null }),
  );
}

async function isLinked(chatId: string): Promise<boolean> {
  const ds = await getDataSource();
  const row = await ds.getRepository(TelegramLink).findOneBy({ chat_id: chatId });
  return Boolean(row);
}

export function recapText(log: DailyLog, streak: number): string {
  const lines: string[] = [];
  lines.push(`Logged ${formatLongDate(log.log_date)} · Score ${log.score}/100 · 🔥 ${streak}-day`);
  for (const b of (log.summary_bullets ?? []).slice(0, 5)) lines.push(b);
  if (log.trajectory_note) lines.push(`— ${log.trajectory_note}`);
  if (log.next_action) lines.push(`Next: ${log.next_action}`);
  return lines.join("\n");
}

/**
 * Score the draft once the user stops typing. Runs after the webhook response,
 * so the bot never sends a score for each chunk.
 */
function scheduleFinalize(chatId: string, date: string, snapshot: string): void {
  try {
    after(async () => {
      await sleep(15_000);
      try {
        const day = await getDay(date);
        if (day.log.answered) return;
        if ((day.log.raw_input ?? "") !== snapshot) return; // newer chunk arrived
        await sendTyping(chatId);
        const result = await finalizeDraft(date);
        if (!result) return;
        const streak = await getStreak();
        await sendMessage(chatId, recapText(result.log, streak.current));
        await setThreadTarget(chatId, null);
      } catch (err) {
        console.error("[telegram] debounce score failed:", err);
        await sendMessage(chatId, "Saved. Scoring failed — say done to retry.");
      }
    });
  } catch (err) {
    console.warn("[telegram] debounce unavailable:", err);
  }
}

export async function handleUpdate(update: Update): Promise<void> {
  const message = update.message;
  if (!message) return;
  const chatId = String(message.chat.id);
  const username = message.chat.username;

  if (!(await isLinked(chatId))) {
    if (message.text?.startsWith("/start")) {
      await linkChat(chatId, username);
      await sendMessage(
        chatId,
        "Linked. This chat is now your Life OS.\n\nTalk normally. Send your update in one or many messages; say done when finished.\n\n" +
          HELP,
      );
      return;
    }
    await sendMessage(chatId, "Not linked. Send /start first.");
    return;
  }

  const text = message.text?.trim();
  if (text?.startsWith("/")) {
    await handleCommand(chatId, text);
    return;
  }

  let raw = text ?? "";
  const isVoice = Boolean(message.voice || message.audio);
  const kind: "voice" | "telegram" = isVoice ? "voice" : "telegram";

  try {
    if (isVoice) {
      await sendMessage(chatId, "Transcribing…");
      const fileId = message.voice?.file_id ?? message.audio!.file_id;
      const { buffer, filename } = await downloadFile(fileId);
      raw = await transcribeAudio(buffer, filename);
    }
    if (!raw) {
      await sendMessage(chatId, "Nothing to save. Send voice or text.");
      return;
    }

    await sendTyping(chatId);
    const result = await runTelegramAgent(chatId, raw);

    if (result.finalized) {
      const streak = await getStreak();
      await sendMessage(chatId, recapText(result.finalized.log, streak.current));
      return;
    }

    if (result.reply) {
      await sendMessage(chatId, result.reply);
    }

    if (result.appended) {
      scheduleFinalize(chatId, result.appended.date, result.appended.snapshot);
    }
  } catch (err) {
    console.error("[telegram]", err);
    if (isVoice && !raw) {
      await sendMessage(
        chatId,
        "I couldn't transcribe that voice note. Send the same update as text.",
      );
      return;
    }
    await fallback(chatId, raw, kind);
  }
}

/** If the agent is unavailable, never score every message: save to the draft. */
async function fallback(
  chatId: string,
  raw: string,
  kind: "voice" | "telegram",
): Promise<void> {
  if (!raw) {
    await sendMessage(chatId, "AI is unavailable right now. Try again in a minute.");
    return;
  }
  if (isNonUpdate(raw)) {
    await sendMessage(chatId, "AI is unavailable right now. Try again in a minute.");
    return;
  }
  if (/\b(done|score it|that'?s it|finished)\b/i.test(raw)) {
    const date = await currentCheckinDate();
    const result = await finalizeDraft(date);
    if (result) {
      const streak = await getStreak();
      await sendMessage(chatId, recapText(result.log, streak.current));
    } else {
      await sendMessage(chatId, "Nothing saved for that day yet.");
    }
    return;
  }
  if (/^(what|how|show|tell|list|score|status|when|where|who|why|did i|do i|can you)\b/i.test(raw)) {
    await sendMessage(chatId, "AI is unavailable right now. I can still save updates — send them and say done.");
    return;
  }
  const date = await currentCheckinDate();
  const { log } = await appendDraft({ date, text: raw, input_kind: kind });
  await sendMessage(chatId, `Saved to ${formatLongDate(date)}. Say done to score.`);
  scheduleFinalize(chatId, date, log.raw_input ?? "");
}

async function handleCommand(chatId: string, text: string): Promise<void> {
  const command = text.split(/\s+/)[0].toLowerCase();
  if (command === "/start") {
    await sendMessage(chatId, "Already linked. Talk normally — send an update or ask a question.");
    return;
  }
  if (command === "/help") {
    await sendMessage(chatId, HELP);
    return;
  }
  if (command === "/today") {
    const pending = await pendingCheckin(await currentCheckinDate());
    await sendMessage(
      chatId,
      pending.open
        ? `${pending.question}\n\nStreak: ${pending.streak} days.`
        : `Already logged for ${formatLongDate(pending.date)}. Score ${pending.score ?? "—"}.`,
    );
    return;
  }
  if (command === "/ask") {
    const date = await currentCheckinDate();
    const pending = await pendingCheckin(date);
    if (!pending.open) {
      await sendMessage(chatId, `Already logged for ${formatLongDate(date)}.`);
    } else {
      await sendMessage(chatId, `${pending.question}\n\nStreak: ${pending.streak} days.`);
      await markAsked(date);
    }
    return;
  }
  if (command === "/score") {
    const date = await currentCheckinDate();
    const day = await getDay(date);
    if (!day.log.answered) {
      await sendMessage(chatId, `No score yet for ${formatLongDate(date)}.`);
    } else {
      await sendMessage(chatId, recapText(day.log, (await getStreak()).current));
    }
    return;
  }
  if (command === "/dreams") {
    const dreams = await listDreams({ status: "active" });
    const lines = dreams.map((d) => `${d.glyph ?? "◆"} ${d.title} · ${d.progress}%`);
    await sendMessage(chatId, lines.join("\n") || "No dreams yet.");
    return;
  }
  await sendMessage(chatId, HELP);
}

export async function sendDailyAsk(chatId: string, question: string): Promise<void> {
  await sendMessage(chatId, question);
}

export function currentDate(): string {
  return todayISO(env().TIMEZONE);
}
