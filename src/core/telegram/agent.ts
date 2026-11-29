import { StateGraph, MessagesAnnotation, START, END } from "@langchain/langgraph";
import { ToolNode } from "@langchain/langgraph/prebuilt";
import { ChatOpenAI } from "@langchain/openai";
import { tool } from "@langchain/core/tools";
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import { z } from "zod";
import type { DailyLog } from "@/db/entities";
import { env } from "@/lib/env";
import { addDaysISO, formatDayLabel, formatLongDate, todayISO } from "@/lib/dates";
import { formatMoney } from "@/lib/utils";
import { getFreeModels } from "../ai/client";
import { currentCheckinDate } from "../checkin";
import { listDreams } from "../dreams";
import {
  appendDraft,
  finalizeDraft,
  getDay,
  latestRawLog,
  moveDay,
  pendingCheckin,
} from "../logs";
import { getProfile } from "../profile";
import {
  DEFAULT_PROVIDER_ORDER,
  getAiSettings,
  normalizeProviderOrder,
  providerKeys,
  type Provider,
} from "../settings";
import { getStreak, getTotalPoints, scoreRange } from "../scores";
import { savingsRollup } from "../savings";
import { loadThread, saveThread, setThreadTarget, type ThreadMessage } from "./thread";

export type AgentResult = {
  reply: string;
  appended?: { date: string; snapshot: string };
  finalized?: { date: string; log: DailyLog };
  used: string[];
};

const WEEKDAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

const DESCRIPTIONS: Record<string, string> = {
  get_day: "Read the log, score and activities for one date. Use for questions.",
  get_recent: "Scores and streak for the last N days.",
  get_dreams: "List active dreams with priority and progress.",
  get_savings: "North Star savings rollup.",
  get_open_checkin: "The current open check-in: date, question, draft length.",
  append_update:
    "Append a chunk of the user's daily update to the draft. Does NOT score. Use for anything they did, including forgotten items.",
  finalize_day:
    "Score the accumulated draft. Only when the user explicitly says done / score it / that's it.",
  move_day:
    'Move a mis-dated log to another date, e.g. "this was for Saturday, not Sunday".',
  set_target_date: "Remember which date the next chunks belong to.",
};

const SCHEMAS = {
  get_day: z.object({ date: z.string().optional() }),
  get_recent: z.object({ days: z.number().optional() }),
  get_dreams: z.object({}),
  get_savings: z.object({}),
  get_open_checkin: z.object({}),
  append_update: z.object({ text: z.string(), date: z.string().optional() }),
  finalize_day: z.object({ date: z.string().optional() }),
  move_day: z.object({ to: z.string(), from: z.string().optional() }),
  set_target_date: z.object({ date: z.string() }),
};

function normalizeDate(input: string | undefined, today: string): string | undefined {
  if (!input) return undefined;
  const value = input.trim().toLowerCase();
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  if (value === "today") return today;
  if (value === "yesterday" || value === "last night") return addDaysISO(today, -1);
  const weekday = WEEKDAYS.indexOf(value);
  if (weekday >= 0) {
    const todayDow = new Date(`${today}T12:00:00Z`).getUTCDay();
    const diff = (todayDow - weekday + 7) % 7;
    return addDaysISO(today, -diff);
  }
  const parsed = new Date(value);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return undefined;
}

function activityLine(text: string, relevance: string, days: number): string {
  const icon = relevance === "on_track" ? "🟢" : relevance === "waste" ? "🔴" : "🟡";
  return `${icon} ${text}${days > 0 ? ` (+${days}d)` : ""}`;
}

function messageText(message: BaseMessage): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : (part as { text?: string }).text ?? ""))
      .join("");
  }
  return "";
}

type ProviderConfig = {
  baseURL: string;
  model: string;
  headers?: Record<string, string>;
};

async function providerConfig(
  provider: Provider,
  selected: string | null,
): Promise<ProviderConfig> {
  if (provider === "groq") {
    return { baseURL: "https://api.groq.com/openai/v1", model: "openai/gpt-oss-120b" };
  }
  if (provider === "openrouter") {
    const free = await getFreeModels().catch(() => []);
    return {
      baseURL: "https://openrouter.ai/api/v1",
      model: selected || free[0]?.id || "meta-llama/llama-3.3-70b-instruct:free",
      headers: {
        "HTTP-Referer": env().APP_URL,
        "X-Title": "Life OS",
      },
    };
  }
  if (provider === "grok") {
    return { baseURL: "https://api.x.ai/v1", model: "grok-3-mini" };
  }
  return { baseURL: "https://api.deepseek.com", model: "deepseek-chat" };
}

type ToolCtx = {
  chatId: string;
  today: string;
  checkinDate: string;
  state: {
    target: string | null;
    appended?: AgentResult["appended"];
    finalized?: AgentResult["finalized"];
    allowFinalize: boolean;
  };
};

export async function runTelegramAgent(chatId: string, userText: string): Promise<AgentResult> {
  const profile = await getProfile();
  const checkinDate = await currentCheckinDate();
  const thread = await loadThread(chatId);
  const today = todayISO(profile.timezone);

  const [pending, day, yesterdayDay, dreams, streak, points, rollup, recent] =
    await Promise.all([
      pendingCheckin(checkinDate),
      getDay(checkinDate),
      getDay(addDaysISO(today, -1)),
      listDreams({ status: "active" }),
      getStreak(),
      getTotalPoints(),
      savingsRollup(),
      scoreRange(addDaysISO(today, -7), today),
    ]);

  const state: ToolCtx["state"] = {
    target: thread.target_date ?? checkinDate,
    allowFinalize: /\b(done|score it|score this|that'?s it|that'?s all|finished|submit|save)\b/i.test(
      userText,
    ),
  };
  const ctx: ToolCtx = { chatId, today, checkinDate, state };
  const used: string[] = [];

  const tools = Object.entries(SCHEMAS).map(([name, schema]) =>
    tool(
      async (input) => {
        used.push(name);
        try {
          const result = await runTool(name, input as Record<string, unknown>, ctx);
          return JSON.stringify(result).slice(0, 6000);
        } catch (err) {
          return JSON.stringify({
            error: err instanceof Error ? err.message : "tool failed",
          });
        }
      },
      { name, description: DESCRIPTIONS[name], schema },
    ),
  );

  const draftPreview = day.log.raw_input?.trim().slice(-600) ?? "";
  const system = `You are Life OS, a private accountability assistant in Telegram for one person.
You are not a form. You can chat, answer questions, accept updates, and correct mistakes.

Current date: ${formatLongDate(today)} (${today}).
Open check-in: ${checkinDate} — "${pending.question}"
Draft for ${checkinDate}: ${draftPreview ? `"${draftPreview}"` : "(empty)"}
Preferred target for new chunks: ${state.target}
Streak: ${streak.current} days · Points: ${points}
North Star: ${profile.north_star_label || profile.currency} · saved ${formatMoney(rollup.saved, rollup.currency, { compact: true })} of ${formatMoney(rollup.target, rollup.currency, { compact: true })}
Dreams: ${dreams
    .slice(0, 12)
    .map((d) => `${d.title} (${d.priority}, ${d.progress}%)`)
    .join(" · ")}
Recent scores: ${recent.map((s) => `${s.day}: ${s.score}`).join(" · ") || "none"}
Yesterday (${addDaysISO(today, -1)}): score ${
    yesterdayDay.log.answered ? yesterdayDay.log.score : "—"
  }

Rules — follow exactly:
1. Not every message is an update. Questions, corrections, greetings and chit-chat never write data.
2. Update: call append_update with the activity text. Do not score. Multi-part updates: append each part and reply briefly.
3. Only call finalize_day when the user explicitly says done / score it / that's it. A silence timer scores otherwise.
4. Correction ("this was for Saturday", "not Sunday", "I was talking about Saturday"): call move_day if data was already logged, or set_target_date. Never append the correction sentence as an activity.
5. Question ("what was my Saturday?", "score?", "dreams?", "how did I do?"): use the read tools and answer. Never write.
6. Chit-chat: reply like a human, no tools.
7. Be concise: max 5 short lines. Dates, never day counters. No fluff, no motivational paragraphs.
7b. Format scores exactly as "Sat Nov 28 — 73/100". Never mix points into a score line. Points are a separate number.
8. If ambiguous, ask one short question instead of writing.
9. Meta messages about the bot or process ("Sunday update yet to come", "this is not an update", frustration, "I was talking about Saturday") are never activities. No writes.
10. If the user explicitly says "today", pass today's date (${today}) to append_update even if the open check-in is yesterday.
Use ISO dates (YYYY-MM-DD) in tool arguments.`;

  const history = thread.messages.map((m: ThreadMessage) =>
    m.role === "user" ? new HumanMessage(m.content) : new AIMessage(m.content),
  );

  const settings = await getAiSettings();
  const keys = await providerKeys();
  const order = normalizeProviderOrder(settings?.provider_order).filter((p) => keys[p]);
  if (order.length === 0) {
    order.push(...DEFAULT_PROVIDER_ORDER.filter((p) => keys[p]));
  }

  let reply = "";
  let lastError = "AI unavailable";

  for (const provider of order) {
    try {
      const cfg = await providerConfig(provider, settings?.selected_model ?? null);
      const llm = new ChatOpenAI({
        apiKey: keys[provider],
        model: cfg.model,
        temperature: 0.3,
        configuration: {
          baseURL: cfg.baseURL,
          ...(cfg.headers ? { defaultHeaders: cfg.headers } : {}),
        },
      });

      const modelWithTools = llm.bindTools(tools);

      const agentNode = async (graphState: typeof MessagesAnnotation.State) => {
        const response = await modelWithTools.invoke([
          new SystemMessage(system),
          ...graphState.messages,
        ]);
        return { messages: [response] };
      };

      const graph = new StateGraph(MessagesAnnotation)
        .addNode("agent", agentNode)
        .addNode("tools", new ToolNode(tools))
        .addEdge(START, "agent")
        .addConditionalEdges("agent", (graphState) => {
          const last = graphState.messages[graphState.messages.length - 1];
          const calls = (last as AIMessage | undefined)?.tool_calls;
          return calls && calls.length > 0 ? "tools" : END;
        })
        .addEdge("tools", "agent")
        .compile();

      const result = await graph.invoke(
        { messages: [...history, new HumanMessage(userText)] },
        { recursionLimit: 6 },
      );
      const last = result.messages[result.messages.length - 1];
      reply = messageText(last).trim();
      break;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  if (!reply) {
    if (lastError !== "AI unavailable") console.error("[telegram:graph]", lastError);
    reply = state.finalized
      ? "Scored."
      : state.appended
        ? "Noted. Send the rest, or say done."
        : "I couldn't process that. Try again.";
  }

  await saveThread(chatId, {
    messages: [
      ...thread.messages,
      { role: "user", content: userText },
      { role: "assistant", content: reply },
    ],
    target_date: state.target,
  });

  return { reply, appended: state.appended, finalized: state.finalized, used };
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolCtx,
): Promise<unknown> {
  const { state, today, checkinDate } = ctx;
  const dateArg = normalizeDate(
    typeof args.date === "string" ? args.date : undefined,
    today,
  );

  switch (name) {
    case "get_day": {
      const date = dateArg ?? state.target ?? checkinDate;
      const data = await getDay(date);
      return {
        date,
        answered: data.log.answered,
        score: data.log.answered ? data.log.score : null,
        raw: data.log.raw_input?.slice(0, 600) ?? "",
        bullets: data.log.summary_bullets ?? [],
        activities: (data.activities ?? []).slice(0, 8).map((a) =>
          activityLine(a.text, a.relevance, Number(a.time_cost_days ?? 0)),
        ),
        next: data.log.next_action ?? null,
      };
    }
    case "get_recent": {
      const days = Math.min(14, Math.max(1, Number(args.days) || 7));
      const scores = await scoreRange(addDaysISO(today, -days), today);
      const s = await getStreak();
      return {
        days,
        scores: scores.map((row) => `${formatDayLabel(row.day)} — ${row.score}/100`),
        streak: s.current,
        points: await getTotalPoints(),
      };
    }
    case "get_dreams": {
      const list = await listDreams({ status: "active" });
      return list.map((d) => ({
        title: d.title,
        priority: d.priority,
        progress: d.progress,
        target: d.target_date,
      }));
    }
    case "get_savings":
      return savingsRollup();
    case "get_open_checkin": {
      const data = await getDay(checkinDate);
      return {
        date: checkinDate,
        question: (await pendingCheckin(checkinDate)).question,
        draft: data.log.raw_input?.slice(0, 600) ?? "",
        answered: data.log.answered,
      };
    }
    case "append_update": {
      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!text) return { error: "empty text" };
      const target = dateArg ?? state.target ?? checkinDate;
      const { log, first } = await appendDraft({
        date: target,
        text,
        input_kind: "telegram",
      });
      state.target = target;
      state.appended = { date: target, snapshot: log.raw_input ?? "" };
      await setThreadTarget(ctx.chatId, target);
      return { ok: true, date: target, first, chars: log.raw_input?.length ?? 0 };
    }
    case "finalize_day": {
      if (!state.allowFinalize) {
        return { error: "User did not say done. Leave the draft open." };
      }
      const target = dateArg ?? state.target ?? checkinDate;
      const result = await finalizeDraft(target);
      if (!result) return { error: "Nothing to score for that date." };
      state.finalized = { date: target, log: result.log };
      state.target = null;
      await setThreadTarget(ctx.chatId, null);
      return {
        ok: true,
        date: target,
        score: result.log.score,
        bullets: result.log.summary_bullets,
        next: result.log.next_action,
      };
    }
    case "move_day": {
      const to = normalizeDate(
        typeof args.to === "string" ? args.to : undefined,
        today,
      );
      if (!to) return { error: "Target date required." };
      const from =
        normalizeDate(typeof args.from === "string" ? args.from : undefined, today) ??
        (await latestRawLog())?.log_date ??
        state.target;
      if (!from) return { error: "No recent log to move." };
      const moved = await moveDay(from, to);
      state.target = to;
      await setThreadTarget(ctx.chatId, to);
      if (moved) {
        state.appended = { date: to, snapshot: moved.raw_input ?? "" };
      }
      return { ok: Boolean(moved), from, to };
    }
    case "set_target_date": {
      if (!dateArg) return { error: "Date required." };
      state.target = dateArg;
      await setThreadTarget(ctx.chatId, dateArg);
      return { ok: true, date: dateArg };
    }
    default:
      return { error: `Unknown tool ${name}` };
  }
}
