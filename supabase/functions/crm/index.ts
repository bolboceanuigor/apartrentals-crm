// ApartRentals CRM — Telegram bot webhook + Mini App API
import { createClient } from "npm:@supabase/supabase-js@2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const sb = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const TOKEN = Deno.env.get("BOT_TOKEN") ?? "";
const APP_URL = Deno.env.get("APP_URL") ?? "https://bolboceanuigor.github.io/apartrentals-crm/";
const HOOK_URL = `${SB_URL}/functions/v1/crm/webhook`;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, authorization, apikey, x-client-info",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...CORS, "content-type": "application/json; charset=utf-8" } });

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// ---------- crypto ----------
const enc = new TextEncoder();
async function hmac(key: Uint8Array, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
async function sha256hex(s: string) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s))));
}
async function hookSecret() {
  return (await sha256hex("apartrentals-hook:" + TOKEN)).slice(0, 48);
}
function safeEq(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// Validates Telegram Mini App initData; returns the Telegram user.
async function checkInitData(initData: string) {
  if (!TOKEN) throw new HttpError(500, "BOT_TOKEN lipsește pe server");
  if (!initData) throw new HttpError(401, "Deschide aplicația din Telegram");
  const p = new URLSearchParams(initData);
  const hash = p.get("hash") ?? "";
  p.delete("hash");
  const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = await hmac(enc.encode("WebAppData"), TOKEN);
  const calc = hex(await hmac(secret, dcs));
  if (!safeEq(calc, hash)) throw new HttpError(401, "Semnătură Telegram invalidă");
  const authDate = Number(p.get("auth_date") ?? 0);
  if (!authDate || Date.now() / 1000 - authDate > 7 * 86400) throw new HttpError(401, "Sesiune expirată — redeschide aplicația");
  const user = JSON.parse(p.get("user") ?? "null");
  if (!user?.id) throw new HttpError(401, "Utilizator lipsă");
  return user as TgUser;
}

type TgUser = { id: number; first_name?: string; last_name?: string; username?: string };
type Member = { id: number; tg_id: number | null; username: string | null; name: string; role: string; started: boolean };

// ---------- telegram ----------
async function tg(method: string, body: Record<string, unknown>) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({ ok: false, description: "bad response" }));
  if (!j.ok) console.error("tg", method, j.description);
  return j;
}
const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const fullName = (u: TgUser) => [u.first_name, u.last_name].filter(Boolean).join(" ").trim();

function dayRu(day: string) {
  return new Intl.DateTimeFormat("ru-RU", { weekday: "short", day: "numeric", month: "long", timeZone: "UTC" })
    .format(new Date(day + "T12:00:00Z"));
}
function dayRo(day: string) {
  return new Intl.DateTimeFormat("ro-RO", { weekday: "short", day: "numeric", month: "long", timeZone: "UTC" })
    .format(new Date(day + "T12:00:00Z"));
}

// ---------- members ----------
async function resolveMember(u: TgUser): Promise<Member | null> {
  const { data: byId } = await sb.from("members").select("*").eq("tg_id", u.id).maybeSingle();
  if (byId) return byId as Member;
  const uname = (u.username ?? "").toLowerCase();
  if (uname) {
    const { data: invited } = await sb.from("members").select("*").eq("username", uname).is("tg_id", null).maybeSingle();
    if (invited) {
      const { data } = await sb.from("members")
        .update({ tg_id: u.id, name: invited.name || fullName(u) })
        .eq("id", invited.id).select("*").single();
      return data as Member;
    }
  }
  // Bootstrap: the very first person becomes admin.
  const { count } = await sb.from("members").select("id", { count: "exact", head: true }).eq("role", "admin");
  if (!count) {
    const { data } = await sb.from("members")
      .insert({ tg_id: u.id, username: uname || null, name: fullName(u), role: "admin" })
      .select("*").single();
    return data as Member;
  }
  return null;
}

async function notifyAdmins(text: string, exceptTg?: number) {
  const { data } = await sb.from("members").select("tg_id").eq("role", "admin").eq("started", true).not("tg_id", "is", null);
  for (const a of data ?? []) {
    if (a.tg_id === exceptTg) continue;
    await tg("sendMessage", { chat_id: a.tg_id, text, parse_mode: "HTML" });
  }
}

function aptLineRu(a: any) {
  const parts = [];
  if (a.entrance) parts.push(`подъезд ${esc(a.entrance)}`);
  if (a.floor) parts.push(`эт. ${esc(a.floor)}`);
  if (a.apt) parts.push(`кв. ${esc(a.apt)}`);
  return parts.join(", ");
}

// ---------- helpers ----------
const str = (v: unknown, max = 300) => String(v ?? "").trim().slice(0, max);
function cleanTags(v: unknown): string[] {
  const arr = Array.isArray(v) ? v : String(v ?? "").split(",");
  const out: string[] = [];
  for (const t of arr) {
    const s = String(t).replace(/^#+/, "").trim().slice(0, 40);
    if (s && !out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  return out.slice(0, 20);
}
const isDay = (d: unknown) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d);
function needAdmin(m: Member) {
  if (m.role !== "admin") throw new HttpError(403, "Doar adminii pot face asta");
}
async function q<T>(p: PromiseLike<{ data: T; error: any }>): Promise<T> {
  const { data, error } = await p;
  if (error) throw new HttpError(400, error.message);
  return data;
}

// ---------- sending cleaning lists ----------
async function sendLists(day: string, onlyMaid?: number) {
  let query = sb.from("cleanings")
    .select("id, time, note, status, maid_id, apartments(name, address, entrance, floor, apt, door_code, keys), members(id, tg_id, name, started)")
    .eq("day", day).not("maid_id", "is", null);
  if (onlyMaid) query = query.eq("maid_id", onlyMaid);
  const rows = await q<any[]>(query);
  const byMaid = new Map<number, any[]>();
  for (const r of rows) {
    if (!byMaid.has(r.maid_id)) byMaid.set(r.maid_id, []);
    byMaid.get(r.maid_id)!.push(r);
  }
  const sent: string[] = [];
  const failed: { name: string; reason: string }[] = [];
  for (const [maidId, jobs] of byMaid) {
    const maid = jobs[0].members;
    if (!maid?.tg_id || !maid.started) {
      failed.push({ name: maid?.name ?? "?", reason: "nu a apăsat Start în bot" });
      continue;
    }
    jobs.sort((a, b) => (a.time || "99").localeCompare(b.time || "99"));
    const lines = [`Здравствуйте, ${esc(maid.name.split(" ")[0])}! Список на <b>${esc(dayRu(day))}</b> — ${jobs.length} кв.:`, ""];
    const kb: any[] = [[{ text: "✅ Принято", callback_data: `acc:${day}:${maidId}` }]];
    jobs.forEach((j, i) => {
      const a = j.apartments ?? {};
      lines.push(`<b>${i + 1}. ${esc(j.time || "—")}</b> — ${esc(a.address)}`);
      const loc = aptLineRu(a);
      if (loc) lines.push(loc);
      if (a.door_code) lines.push(`код: <b>${esc(a.door_code)}</b>`);
      if (a.keys) lines.push(`ключи: ${esc(a.keys)}`);
      if (j.note) lines.push(`<i>${esc(j.note)}</i>`);
      lines.push("");
      kb.push([
        { text: `✔️ ${i + 1} готово`, callback_data: `done:${j.id}` },
        { text: `⚠️ ${i + 1} проблема`, callback_data: `prob:${j.id}` },
      ]);
    });
    const r = await tg("sendMessage", {
      chat_id: maid.tg_id, text: lines.join("\n").trim(), parse_mode: "HTML",
      reply_markup: { inline_keyboard: kb },
    });
    if (!r.ok) {
      failed.push({ name: maid.name, reason: r.description ?? "eroare Telegram" });
      continue;
    }
    const ids = jobs.filter((j) => j.status !== "done").map((j) => j.id);
    if (ids.length) await sb.from("cleanings").update({ status: "sent", sent_at: new Date().toISOString() }).in("id", ids);
    sent.push(maid.name);
  }
  return { sent, failed };
}

// ---------- API ----------
async function handleApi(req: Request) {
  const body = await req.json().catch(() => ({}));
  const user = await checkInitData(String(body.initData ?? ""));
  const me = await resolveMember(user);
  if (!me) throw new HttpError(403, `Nu ai acces. Cere unui admin să te adauge${user.username ? ` (@${user.username})` : ""}.`);
  const p = body.payload ?? {};

  switch (body.action) {
    case "load": {
      const apartments = await q(sb.from("apartments").select("*").order("name"));
      const members = await q(sb.from("members").select("id, username, name, role, started, tg_id").order("id"));
      return {
        me: { id: me.id, name: me.name, role: me.role },
        apartments,
        members: (members as any[]).map(({ tg_id, ...m }) => ({ ...m, linked: !!tg_id })),
      };
    }
    case "apt.save": {
      needAdmin(me);
      const row = {
        name: str(p.name, 80), address: str(p.address, 200), entrance: str(p.entrance, 20), floor: str(p.floor, 20),
        apt: str(p.apt, 20), door_code: str(p.door_code, 80), wifi_name: str(p.wifi_name, 80), wifi_pass: str(p.wifi_pass, 80),
        keys: str(p.keys, 200), note: str(p.note, 2000), tags: cleanTags(p.tags), updated_at: new Date().toISOString(),
      };
      if (!row.address) throw new HttpError(400, "Adresa e obligatorie");
      const res = p.id
        ? await q(sb.from("apartments").update(row).eq("id", p.id).select("*").single())
        : await q(sb.from("apartments").insert(row).select("*").single());
      return { apartment: res };
    }
    case "apt.delete": {
      needAdmin(me);
      await q(sb.from("apartments").delete().eq("id", p.id));
      return { ok: true };
    }
    case "apt.share": {
      const a: any = await q(sb.from("apartments").select("*").eq("id", p.id).single());
      const lines = [`<b>${esc(a.name || a.address)}</b>`, esc(a.address)];
      const loc = aptLineRu(a);
      if (loc) lines.push(loc);
      if (a.door_code) lines.push(`код: <b>${esc(a.door_code)}</b>`);
      if (a.wifi_name || a.wifi_pass) lines.push(`Wi-Fi: ${esc(a.wifi_name)} / <code>${esc(a.wifi_pass)}</code>`);
      if (a.keys) lines.push(`ключи: ${esc(a.keys)}`);
      if (a.note) lines.push(`<i>${esc(a.note)}</i>`);
      const r = await tg("sendMessage", { chat_id: user.id, text: lines.join("\n"), parse_mode: "HTML" });
      if (!r.ok) throw new HttpError(400, "Nu pot trimite: apasă întâi Start în bot");
      return { ok: true };
    }
    case "member.invite": {
      needAdmin(me);
      const username = str(p.username, 64).replace(/^@/, "").toLowerCase();
      if (!/^[a-z0-9_]{4,32}$/.test(username)) throw new HttpError(400, "Username Telegram invalid");
      const role = p.role === "admin" ? "admin" : "viewer";
      const m = await q(sb.from("members").insert({ username, name: str(p.name, 80) || username, role }).select("*").single());
      return { member: m };
    }
    case "member.update": {
      needAdmin(me);
      const patch: Record<string, unknown> = {};
      if (p.role === "admin" || p.role === "viewer") {
        if (p.id === me.id && p.role !== "admin") throw new HttpError(400, "Nu îți poți lua singur drepturile de admin");
        patch.role = p.role;
      }
      if (typeof p.name === "string" && p.name.trim()) patch.name = str(p.name, 80);
      await q(sb.from("members").update(patch).eq("id", p.id));
      return { ok: true };
    }
    case "member.remove": {
      needAdmin(me);
      if (p.id === me.id) throw new HttpError(400, "Nu te poți șterge singur");
      await q(sb.from("members").delete().eq("id", p.id));
      return { ok: true };
    }
    case "cl.list": {
      if (!isDay(p.day)) throw new HttpError(400, "Dată invalidă");
      const rows = await q(sb.from("cleanings").select("*").eq("day", p.day).order("time"));
      return { cleanings: rows };
    }
    case "cl.save": {
      needAdmin(me);
      if (!isDay(p.day)) throw new HttpError(400, "Dată invalidă");
      if (!p.apartment_id) throw new HttpError(400, "Alege apartamentul");
      const row: Record<string, unknown> = {
        day: p.day, time: str(p.time, 5), apartment_id: p.apartment_id,
        maid_id: p.maid_id ? Number(p.maid_id) : null, note: str(p.note, 300),
      };
      const res = p.id
        ? await q(sb.from("cleanings").update(row).eq("id", p.id).select("*").single())
        : await q(sb.from("cleanings").insert(row).select("*").single());
      return { cleaning: res };
    }
    case "cl.delete": {
      needAdmin(me);
      await q(sb.from("cleanings").delete().eq("id", p.id));
      return { ok: true };
    }
    case "cl.send": {
      needAdmin(me);
      if (!isDay(p.day)) throw new HttpError(400, "Dată invalidă");
      return await sendLists(p.day, p.maid_id ? Number(p.maid_id) : undefined);
    }
    default:
      throw new HttpError(400, "Acțiune necunoscută");
  }
}

// ---------- webhook ----------
async function handleUpdate(upd: any) {
  if (upd.callback_query) {
    const cq = upd.callback_query;
    const { data: m } = await sb.from("members").select("*").eq("tg_id", cq.from.id).maybeSingle();
    const answer = (text: string) => tg("answerCallbackQuery", { callback_query_id: cq.id, text });
    if (!m) return answer("Нет доступа");
    const [kind, a, b] = String(cq.data ?? "").split(":");
    if (kind === "acc") {
      if (Number(b) !== m.id && m.role !== "admin") return answer("Это не ваш список");
      await sb.from("cleanings").update({ status: "accepted" }).eq("day", a).eq("maid_id", Number(b)).eq("status", "sent");
      await answer("Принято ✅");
      await notifyAdmins(`✅ <b>${esc(m.name)}</b> a confirmat lista pentru ${esc(dayRo(a))}`, cq.from.id);
      return;
    }
    if (kind === "done" || kind === "prob") {
      const { data: c } = await sb.from("cleanings").select("id, maid_id, apartments(address, apt)").eq("id", a).maybeSingle();
      if (!c) return answer("Уборка не найдена");
      if (c.maid_id !== m.id && m.role !== "admin") return answer("Это не ваша уборка");
      const ap: any = c.apartments ?? {};
      const where = `${esc(ap.address)}${ap.apt ? `, ap. ${esc(ap.apt)}` : ""}`;
      if (kind === "done") {
        await sb.from("cleanings").update({ status: "done", done_at: new Date().toISOString() }).eq("id", a);
        await answer("Отмечено: готово ✔️");
        await notifyAdmins(`✔️ <b>${esc(m.name)}</b>: ${where} — curățenie gata`, cq.from.id);
      } else {
        await sb.from("cleanings").update({ status: "problem" }).eq("id", a);
        await sb.from("settings").upsert({ key: `await:${cq.from.id}`, value: a });
        await answer("Опишите проблему");
        await tg("sendMessage", { chat_id: cq.from.id, text: "Опишите проблему одним сообщением — я передам менеджеру." });
        await notifyAdmins(`⚠️ <b>${esc(m.name)}</b>: problemă la ${where}`, cq.from.id);
      }
      return;
    }
    return answer("");
  }

  const msg = upd.message;
  if (!msg || msg.chat?.type !== "private" || !msg.from) return;
  const u: TgUser = msg.from;
  const text: string = msg.text ?? "";

  if (!text.startsWith("/start")) {
    const key = `await:${u.id}`;
    const { data: w } = await sb.from("settings").select("value").eq("key", key).maybeSingle();
    if (w) {
      await sb.from("settings").delete().eq("key", key);
      const { data: m } = await sb.from("members").select("name").eq("tg_id", u.id).maybeSingle();
      const { data: c } = await sb.from("cleanings").select("apartments(address, apt)").eq("id", w.value).maybeSingle();
      const ap: any = c?.apartments ?? {};
      await notifyAdmins(`⚠️ <b>${esc(m?.name ?? fullName(u))}</b> despre ${esc(ap.address ?? "")}${ap.apt ? `, ap. ${esc(ap.apt)}` : ""}:\n${esc(text || "[fără text]")}`, u.id);
      await tg("sendMessage", { chat_id: u.id, text: "Спасибо, передал менеджеру." });
      return;
    }
  }

  const m = await resolveMember(u);
  if (!m) {
    await tg("sendMessage", {
      chat_id: u.id,
      text: `Nu ai acces încă. Cere unui admin să te adauge${u.username ? ` ca @${u.username}` : ""}.\nНет доступа. Попросите администратора добавить вас${u.username ? ` (@${u.username})` : ""}.`,
    });
    return;
  }
  await sb.from("members").update({ started: true, name: m.name || fullName(u) }).eq("id", m.id);
  const welcome = m.role === "admin"
    ? `Salut, ${m.name || fullName(u)}! Ești admin în ApartRentals CRM.`
    : `Здравствуйте, ${m.name || fullName(u)}! Сюда будут приходить списки уборок.`;
  await tg("sendMessage", {
    chat_id: u.id, text: welcome,
    reply_markup: { inline_keyboard: [[{ text: "Deschide CRM", web_app: { url: APP_URL } }]] },
  });
}

async function setup() {
  const secret = await hookSecret();
  return {
    webhook: await tg("setWebhook", {
      url: HOOK_URL, secret_token: secret, allowed_updates: ["message", "callback_query"], drop_pending_updates: true,
    }),
    menu: await tg("setChatMenuButton", { menu_button: { type: "web_app", text: "CRM", web_app: { url: APP_URL } } }),
    commands: await tg("setMyCommands", { commands: [{ command: "start", description: "Deschide CRM / Открыть" }] }),
    description: await tg("setMyDescription", { description: "ApartRentals CRM — apartamente, curățenii și echipă." }),
    me: await tg("getMe", {}),
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const path = new URL(req.url).pathname;
  try {
    if (path.endsWith("/webhook")) {
      const got = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
      if (!TOKEN || !safeEq(got, await hookSecret())) return new Response("forbidden", { status: 403 });
      const upd = await req.json();
      try { await handleUpdate(upd); } catch (e) { console.error("update", e); }
      return new Response("ok");
    }
    if (path.endsWith("/setup")) {
      if (!TOKEN) return json({ ok: false, error: "BOT_TOKEN lipsește" }, 500);
      return json(await setup());
    }
    if (path.endsWith("/health")) return json({ ok: true, token: !!TOKEN });
    if (req.method === "POST") return json(await handleApi(req));
    return json({ ok: true, service: "apartrentals-crm" });
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: "Eroare de server" }, 500);
  }
});
