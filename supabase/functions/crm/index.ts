// ApartRentals CRM — Telegram bot webhook + Mini App API
import { createClient } from "npm:@supabase/supabase-js@2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const sb = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const TOKEN = Deno.env.get("BOT_TOKEN") ?? "";
const APP_URL = Deno.env.get("APP_URL") ?? "https://bolboceanuigor.github.io/apartrentals-crm/";
const HOOK_URL = `${SB_URL}/functions/v1/crm/webhook`;
// The app URL carries a version so Telegram loads fresh HTML after each update.
async function appUrl() {
  const { data } = await sb.from("settings").select("value").eq("key", "app_v").maybeSingle();
  return data ? `${APP_URL}?v=${encodeURIComponent(data.value)}` : APP_URL;
}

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

type TgUser = { id: number; first_name?: string; last_name?: string; username?: string; language_code?: string };

type Lang = "ro" | "ru" | "en";
const langOf = (c?: string): Lang => (c?.startsWith("ru") || c?.startsWith("uk") ? "ru" : c?.startsWith("ro") ? "ro" : c ? "en" : "ro");
const BT: Record<Lang, Record<string, any>> = {
  ro: {
    mediaStart: (n: string) => `Trimite-mi acum pozele, video-urile și textul pentru <b>${esc(n)}</b> — poți da Forward la postarea din canal.\nCând termini, scrie /gata.`,
    mediaSaved: (n: number) => `✅ Salvat. Total fișiere: ${n}. Mai trimite sau scrie /gata.`,
    mediaDone: "Gata, instrucțiunile sunt salvate în fișa apartamentului.",
    adminWelcome: (n: string) => `Salut, ${n}! Ești admin în ApartRentals CRM.`,
    open: "Deschide CRM",
  },
  ru: {
    mediaStart: (n: string) => `Пришлите сейчас фото, видео и текст для <b>${esc(n)}</b> — можно переслать пост из канала.\nКогда закончите, напишите /gata.`,
    mediaSaved: (n: number) => `✅ Сохранено. Всего файлов: ${n}. Пришлите ещё или напишите /gata.`,
    mediaDone: "Готово, инструкции сохранены в карточке квартиры.",
    adminWelcome: (n: string) => `Здравствуйте, ${n}! Вы администратор ApartRentals CRM.`,
    open: "Открыть CRM",
  },
  en: {
    mediaStart: (n: string) => `Send me the photos, videos and text for <b>${esc(n)}</b> now — you can forward the channel post.\nWhen done, type /gata.`,
    mediaSaved: (n: number) => `✅ Saved. Total files: ${n}. Send more or type /gata.`,
    mediaDone: "Done, the instructions are saved to the apartment card.",
    adminWelcome: (n: string) => `Hi, ${n}! You are an admin in ApartRentals CRM.`,
    open: "Open CRM",
  },
};

// Extract a storable media item from a Telegram message.
function mediaItem(msg: any) {
  const base = { mid: msg.message_id, caption: msg.caption ?? "", caption_entities: msg.caption_entities ?? [] };
  if (msg.photo?.length) return { type: "photo", file_id: msg.photo[msg.photo.length - 1].file_id, ...base };
  if (msg.video) return { type: "video", file_id: msg.video.file_id, ...base };
  if (msg.animation) return { type: "animation", file_id: msg.animation.file_id, ...base };
  if (msg.document) return { type: "document", file_id: msg.document.file_id, ...base };
  if (msg.voice) return { type: "voice", file_id: msg.voice.file_id, ...base };
  if (msg.video_note) return { type: "video_note", file_id: msg.video_note.file_id, mid: msg.message_id };
  if (msg.text && !msg.text.startsWith("/")) return { type: "text", text: msg.text, entities: msg.entities ?? [], mid: msg.message_id };
  return null;
}

// Re-send stored media to a chat; photos/videos are grouped into albums of up to 10.
async function sendMedia(chatId: number, items: any[]) {
  const list = [...items].sort((a, b) => (a.mid ?? 0) - (b.mid ?? 0));
  let ok = true;
  let album: any[] = [];
  const flush = async () => {
    if (!album.length) return;
    if (album.length === 1) {
      const it = album[0];
      const r = await tg(it.type === "photo" ? "sendPhoto" : "sendVideo", {
        chat_id: chatId, [it.type]: it.file_id, caption: it.caption || undefined, caption_entities: it.caption_entities?.length ? it.caption_entities : undefined,
      });
      ok = ok && r.ok;
    } else {
      const r = await tg("sendMediaGroup", {
        chat_id: chatId,
        media: album.map((it) => ({ type: it.type, media: it.file_id, caption: it.caption || undefined, caption_entities: it.caption_entities?.length ? it.caption_entities : undefined })),
      });
      ok = ok && r.ok;
    }
    album = [];
  };
  for (const it of list) {
    if (it.type === "photo" || it.type === "video") {
      album.push(it);
      if (album.length === 10) await flush();
      continue;
    }
    await flush();
    let r;
    if (it.type === "text") r = await tg("sendMessage", { chat_id: chatId, text: it.text, entities: it.entities?.length ? it.entities : undefined });
    else if (it.type === "video_note") r = await tg("sendVideoNote", { chat_id: chatId, video_note: it.file_id });
    else {
      const method = { animation: "sendAnimation", document: "sendDocument", voice: "sendVoice" }[it.type as string] ?? "sendDocument";
      r = await tg(method, { chat_id: chatId, [it.type]: it.file_id, caption: it.caption || undefined, caption_entities: it.caption_entities?.length ? it.caption_entities : undefined });
    }
    ok = ok && r.ok;
  }
  await flush();
  return ok;
}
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

// each admin gets the message in the language they use the app in
async function notifyAdmins(text: string | ((l: "ro" | "ru" | "en") => string), exceptTg?: number) {
  const { data } = await sb.from("members").select("tg_id, lang").eq("role", "admin").eq("started", true).not("tg_id", "is", null);
  for (const a of data ?? []) {
    if (a.tg_id === exceptTg) continue;
    const l = (["ro", "ru", "en"].includes(a.lang) ? a.lang : "ro") as "ro" | "ru" | "en";
    await tg("sendMessage", { chat_id: a.tg_id, text: typeof text === "function" ? text(l) : text, parse_mode: "HTML" });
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
    .select("id, time, note, status, maid_id, apartments(name, address, entrance, floor, apt, door_code, keys, safe_code), members(id, tg_id, name, started)")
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
      lines.push(`<b>${i + 1}. ${esc(j.time || "—")}</b> — ${esc(a.address || a.name)}`);
      const loc = aptLineRu(a);
      if (loc) lines.push(loc);
      if (a.door_code) lines.push(`код: <b>${esc(a.door_code)}</b>`);
      if (a.safe_code) lines.push(`сейф: <b>${esc(a.safe_code)}</b>`);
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
      const groups = await q(sb.from("groups").select("*").order("sort").order("id"));
      return {
        me: { id: me.id, name: me.name, role: me.role },
        groups,
        apartments: (apartments as any[]).map(({ media, ...a }) => ({ ...a, media_count: Array.isArray(media) ? media.length : 0 })),
        members: (members as any[]).map(({ tg_id, ...m }) => ({ ...m, linked: !!tg_id })),
      };
    }
    case "apt.save": {
      needAdmin(me);
      const row = {
        name: str(p.name, 80), address: str(p.address, 200), entrance: str(p.entrance, 20), floor: str(p.floor, 20),
        apt: str(p.apt, 20), door_code: str(p.door_code, 80), wifi_name: str(p.wifi_name, 80), wifi_pass: str(p.wifi_pass, 80),
        keys: str(p.keys, 200), note: str(p.note, 2000), tags: cleanTags(p.tags), updated_at: new Date().toISOString(),
        safe_code: str(p.safe_code, 80), price: Math.max(0, Number(p.price) || 0),
        group_id: p.group_id ? Number(p.group_id) : null,
      };
      if (!row.address && !row.name) throw new HttpError(400, "name_required");
      const res: any = p.id
        ? await q(sb.from("apartments").update(row).eq("id", p.id).select("*").single())
        : await q(sb.from("apartments").insert(row).select("*").single());
      const { media, ...rest } = res;
      return { apartment: { ...rest, media_count: Array.isArray(media) ? media.length : 0 } };
    }
    case "group.save": {
      needAdmin(me);
      const name = str(p.name, 60);
      if (!name) throw new HttpError(400, "name_required");
      const res = p.id
        ? await q(sb.from("groups").update({ name }).eq("id", p.id).select("*").single())
        : await q(sb.from("groups").insert({ name, sort: 50 }).select("*").single());
      return { group: res };
    }
    case "group.delete": {
      needAdmin(me);
      await q(sb.from("groups").delete().eq("id", p.id));
      return { ok: true };
    }
    case "group.photo": {
      needAdmin(me);
      const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(String(p.data ?? ""));
      if (!m) throw new HttpError(400, "bad_image");
      const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
      if (bytes.length > 3 * 1024 * 1024) throw new HttpError(400, "bad_image");
      const ext = m[1].split("/")[1].replace("jpeg", "jpg");
      const path = `group-${Number(p.id)}-${Date.now()}.${ext}`;
      const up = await sb.storage.from("covers").upload(path, bytes, { contentType: m[1], upsert: true });
      if (up.error) throw new HttpError(400, up.error.message);
      const url = sb.storage.from("covers").getPublicUrl(path).data.publicUrl;
      const g = await q(sb.from("groups").update({ photo_url: url }).eq("id", p.id).select("*").single());
      return { group: g };
    }
    case "apt.media.start": {
      needAdmin(me);
      const a: any = await q(sb.from("apartments").select("id, name, address").eq("id", p.id).single());
      await sb.from("settings").upsert({
        key: `media:${user.id}`, value: JSON.stringify({ apt: a.id, until: Date.now() + 30 * 60 * 1000 }),
      });
      const L = langOf(user.language_code);
      const r = await tg("sendMessage", { chat_id: user.id, text: BT[L].mediaStart(a.name || a.address), parse_mode: "HTML" });
      if (!r.ok) throw new HttpError(400, "need_start");
      return { ok: true };
    }
    case "apt.media.clear": {
      needAdmin(me);
      await q(sb.from("apartments").update({ media: [] }).eq("id", p.id));
      return { ok: true };
    }
    case "apt.media.send": {
      const a: any = await q(sb.from("apartments").select("media").eq("id", p.id).single());
      const items: any[] = Array.isArray(a.media) ? a.media : [];
      if (!items.length) throw new HttpError(400, "no_media");
      const ok = await sendMedia(user.id, items);
      if (!ok) throw new HttpError(400, "need_start");
      return { ok: true };
    }
    case "apt.delete": {
      needAdmin(me);
      await q(sb.from("apartments").delete().eq("id", p.id));
      return { ok: true };
    }
    case "apt.share": {
      const a: any = await q(sb.from("apartments").select("*").eq("id", p.id).single());
      const lines = [`<b>${esc(a.name || a.address)}</b>`];
      if (a.address && a.address !== a.name) lines.push(esc(a.address));
      const loc = aptLineRu(a);
      if (loc) lines.push(loc);
      if (a.door_code) lines.push(`код: <b>${esc(a.door_code)}</b>`);
      if (a.safe_code) lines.push(`сейф: <b>${esc(a.safe_code)}</b>`);
      if (a.wifi_name || a.wifi_pass) lines.push(`Wi-Fi: ${esc(a.wifi_name)} / <code>${esc(a.wifi_pass)}</code>`);
      if (a.keys) lines.push(`ключи: ${esc(a.keys)}`);
      if (a.note) lines.push(`<i>${esc(a.note)}</i>`);
      const r = await tg("sendMessage", { chat_id: user.id, text: lines.join("\n"), parse_mode: "HTML" });
      if (!r.ok) throw new HttpError(400, "need_start");
      return { ok: true };
    }
    case "member.invite": {
      needAdmin(me);
      const username = str(p.username, 64).replace(/^@/, "").toLowerCase();
      if (!/^[a-z0-9_]{4,32}$/.test(username)) throw new HttpError(400, "Username Telegram invalid");
      const role = ["admin", "viewer", "maid"].includes(p.role) ? p.role : "viewer";
      const m = await q(sb.from("members").insert({ username, name: str(p.name, 80) || username, role }).select("*").single());
      return { member: m };
    }
    case "member.update": {
      needAdmin(me);
      const patch: Record<string, unknown> = {};
      if (["admin", "viewer", "maid"].includes(p.role)) {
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
    case "bk.list": {
      if (me.role === "maid") throw new HttpError(403, "Doar adminii pot face asta");
      if (!isDay(p.from) || !isDay(p.to)) throw new HttpError(400, "Dată invalidă");
      const rows = await q(sb.from("bookings").select("id, apartment_id, rc_apartment, begin_date, end_date, guest, phone, amount, currency, status, source, url")
        .eq("status", "active").lte("begin_date", p.to).gte("end_date", p.from).order("begin_date"));
      return { bookings: rows };
    }
    case "rc.link": {
      needAdmin(me);
      const name = str(p.rc_apartment, 200);
      if (!name || !p.apartment_id) throw new HttpError(400, "Alege apartamentul");
      const { data: one } = await sb.from("bookings").select("raw").eq("rc_apartment", name).limit(1).maybeSingle();
      const rcAptId = String(pick(one?.raw, "data.booking.apartment.id", "data.booking.realty_id") ?? "");
      if (rcAptId) await sb.from("apartments").update({ rc_id: rcAptId }).eq("id", p.apartment_id);
      const linked = await q<any[]>(sb.from("bookings").update({ apartment_id: p.apartment_id }).eq("rc_apartment", name).is("apartment_id", null).select("id, apartment_id, end_date, status, guest"));
      for (const bk of linked ?? []) await syncCleaning(bk);
      return { ok: true };
    }
    case "rc.info": {
      needAdmin(me);
      const { data: sec } = await sb.from("settings").select("value").eq("key", "rc_secret").maybeSingle();
      const { count } = await sb.from("bookings").select("id", { count: "exact", head: true });
      const { data: last } = await sb.from("webhook_log").select("received_at").order("id", { ascending: false }).limit(1).maybeSingle();
      return { url: `${SB_URL}/functions/v1/crm/rc?s=${sec?.value ?? ""}`, bookings: count ?? 0, last: last?.received_at ?? null };
    }
    case "cl.list": {
      if (!isDay(p.day)) throw new HttpError(400, "Dată invalidă");
      let cq = sb.from("cleanings").select("*").eq("day", p.day).order("time");
      if (me.role === "maid") cq = cq.eq("maid_id", me.id);
      const rows = await q(cq);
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
      let sent = null;
      if (p.notify && row.maid_id) sent = await sendLists(p.day, row.maid_id as number);
      return { cleaning: res, sent };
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


// ---------- RealtyCalendar webhook ----------
const pick = (o: any, ...keys: string[]) => {
  for (const k of keys) {
    const v = k.split(".").reduce((x: any, p) => (x == null ? undefined : x[p]), o);
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
};
const toDay = (v: any) => {
  if (!v) return null;
  const m = /(\d{4})-(\d{2})-(\d{2})/.exec(String(v)) || /(\d{2})\.(\d{2})\.(\d{4})/.exec(String(v));
  if (!m) return null;
  return m[1].length === 4 ? `${m[1]}-${m[2]}-${m[3]}` : `${m[3]}-${m[2]}-${m[1]}`;
};
const norm = (x: string) => String(x || "").toLowerCase().replace(/\s+/g, " ").trim();
// Loose key: look-alike Latin letters to Cyrillic, no spaces or punctuation ("Tecuci2к" == "Tecuci 2к").
const HOMO: Record<string, string> = { a: "а", c: "с", e: "е", o: "о", p: "р", x: "х", k: "к", y: "у", m: "м", t: "т", h: "н", b: "в", i: "і", g: "г", d: "д", "ъ": "ь" };
const loose = (x: string) => String(x || "").toLowerCase().replace(/[a-zъ]/g, (ch) => HOMO[ch] ?? ch).replace(/[^\p{L}\p{N}]/gu, "");
const fmtD = (d: string | null) => (d ? `${d.slice(8, 10)}.${d.slice(5, 7)}` : "?");

// Every active booking gets one cleaning on its check-out day (like Rentwill); cancelled ones lose it.
async function syncCleaning(bk: any) {
  if (!bk?.id) return;
  const { data: ex } = await sb.from("cleanings").select("id, status, day").eq("booking_id", bk.id).maybeSingle();
  if (bk.status !== "active" || !bk.apartment_id || !bk.end_date) {
    if (ex && ex.status !== "done") await sb.from("cleanings").delete().eq("id", ex.id);
    return;
  }
  const note = "Check-out · " + (bk.guest || "rezervare");
  if (ex) {
    if (ex.status !== "done") await sb.from("cleanings").update({ day: bk.end_date, apartment_id: bk.apartment_id }).eq("id", ex.id);
  } else {
    await sb.from("cleanings").insert({ day: bk.end_date, apartment_id: bk.apartment_id, booking_id: bk.id, note });
  }
}

async function handleRc(body: any) {
  await sb.from("webhook_log").insert({ body });
  const action = String(pick(body, "action", "event", "type") ?? "");
  const data = body?.data ?? body;
  const b = pick(data, "booking") ?? data;
  const rcId = String(pick(b, "id", "booking_id", "uid") ?? "");
  if (!rcId) return;
  const apt = pick(b, "apartment") ?? {};
  const rcAptId = String(pick(b, "apartment_id", "apartment.id", "realty_id", "object_id") ?? "");
  const rcAptName = String(pick(b, "apartment.title", "apartment.name", "apartment_title", "apartment.short_title", "apartment.address", "object_title") ?? (typeof apt === "string" ? apt : ""));
  const client = pick(b, "client") ?? {};
  const guest = String(pick(b, "client.fio", "client.name", "client_name", "fio", "name", "guest_name") ?? "");
  const phone = String(pick(b, "client.phone", "phone", "client_phone") ?? "");
  const begin = toDay(pick(b, "begin_date", "arrival", "date_from", "check_in", "start_date"));
  const end = toDay(pick(b, "end_date", "departure", "date_to", "check_out", "end_date"));
  const amountRaw = pick(b, "amount", "price", "total", "sum", "full_price");
  const amount = amountRaw == null ? null : Number(String(amountRaw).replace(",", ".")) || null;
  const currency = String(pick(b, "currency", "currency_code") ?? "L");
  const source = String(pick(b, "source", "source_name", "channel", "platform") ?? "");
  const url = String(pick(data, "url") ?? pick(b, "url") ?? "");
  void client;

  // Match to one of our apartments: by remembered RC id, else by name.
  let aptRow: any = null;
  if (rcAptId) ({ data: aptRow } = await sb.from("apartments").select("id, name").eq("rc_id", rcAptId).maybeSingle());
  if (!aptRow && rcAptName) {
    const { data: all } = await sb.from("apartments").select("id, name, address");
    aptRow = (all ?? []).find((a: any) => norm(a.name) === norm(rcAptName) || (a.address && norm(a.address) === norm(rcAptName)))
      ?? (all ?? []).find((a: any) => loose(a.name) === loose(rcAptName)) ?? null;
    if (aptRow && rcAptId) await sb.from("apartments").update({ rc_id: rcAptId }).eq("id", aptRow.id);
  }
  // a unit added in RealtyCalendar appears in the CRM by itself (in "Altele"), with its first booking
  let created = false;
  if (!aptRow && rcAptName && !/^\d+$/.test(rcAptName)) {
    const { data: g } = await sb.from("groups").select("id").eq("name", "Altele").maybeSingle();
    const { data: last } = await sb.from("apartments").select("rc_sort").order("rc_sort", { ascending: false, nullsFirst: false }).limit(1).maybeSingle();
    const { data: na } = await sb.from("apartments").insert({ name: rcAptName.trim().slice(0, 80), rc_id: rcAptId || null, group_id: g?.id ?? null, rc_sort: (last?.rc_sort ?? 0) + 1, tags: /parking|парк/i.test(rcAptName) ? ["parcare"] : [] }).select("id, name").single();
    if (na) { aptRow = na; created = true; }
  }

  const status = /cancel/.test(action) || pick(b, "canceled_date") ? "cancelled"
    : /delete/.test(action) || b?.is_delete === true || pick(b, "deleted_date") ? "deleted" : "active";
  const { data: prev } = await sb.from("bookings").select("begin_date, end_date, status").eq("rc_id", rcId).maybeSingle();
  await sb.from("bookings").upsert({
    rc_id: rcId, apartment_id: aptRow?.id ?? null, rc_apartment: rcAptName || rcAptId, begin_date: begin, end_date: end,
    guest, phone, amount, currency, status, source, url, raw: body, updated_at: new Date().toISOString(),
  }, { onConflict: "rc_id" });
  const { data: saved } = await sb.from("bookings").select("id, apartment_id, end_date, status, guest").eq("rc_id", rcId).maybeSingle();
  await syncCleaning(saved);
  // stays copied by hand from screenshots give way to the real booking from RealtyCalendar
  if (aptRow && begin && end && status === "active") {
    const { data: old } = await sb.from("bookings").select("id").like("rc_id", "scr-%").eq("apartment_id", aptRow.id).lt("begin_date", end).gt("end_date", begin);
    for (const o of old ?? []) { await sb.from("cleanings").delete().eq("booking_id", o.id).neq("status", "done"); await sb.from("bookings").update({ status: "deleted" }).eq("id", o.id); }
  }

  const title = esc(aptRow?.name || rcAptName || rcAptId || "?");
  const nights = begin && end ? Math.round((Date.parse(end) - Date.parse(begin)) / 86400000) : null;
  // no price here: the real amount is only known when the manager records the check-in in the shift
  const kindK = status === "cancelled" ? "cancel" : status === "deleted" ? "del" : /create/.test(action) || !prev ? "new" : "mod";
  const W = {
    ro: { new: "🆕 Rezervare nouă", mod: "✏️ Rezervare modificată", cancel: "❌ Rezervare anulată", del: "🗑 Rezervare ștearsă", n: "nopți", before: "înainte", miss: "obiect negăsit în CRM" },
    ru: { new: "🆕 Новая бронь", mod: "✏️ Бронь изменена", cancel: "❌ Бронь отменена", del: "🗑 Бронь удалена", n: "ноч.", before: "было", miss: "объект не найден в CRM" },
    en: { new: "🆕 New booking", mod: "✏️ Booking changed", cancel: "❌ Booking cancelled", del: "🗑 Booking deleted", n: "nights", before: "before", miss: "unit not found in CRM" },
  };
  const moved = prev && status === "active" && (prev.begin_date !== begin || prev.end_date !== end);
  await notifyAdmins((l) => {
    const w = W[l];
    const lines = [`${w[kindK]} — <b>${title}</b>`, `📅 ${fmtD(begin)} → ${fmtD(end)}${nights ? ` (${nights} ${w.n})` : ""}`];
    if (moved) lines.push(`<i>${w.before}: ${fmtD(prev.begin_date)} → ${fmtD(prev.end_date)}</i>`);
    if (guest || phone) lines.push(`👤 ${esc(guest)}${phone ? ` · ${esc(phone)}` : ""}`);
    if (source) lines.push(`🔗 ${esc(source)}`);
    if (!aptRow) lines.push(`<i>(${w.miss}: „${esc(rcAptName || rcAptId)}”)</i>`);
    if (created) lines.push(`<i>${l === "ru" ? "➕ новый объект добавлен в CRM" : l === "en" ? "➕ new unit added to the CRM" : "➕ obiect nou adăugat în CRM"}</i>`);
    return lines.join("\n");
  });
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
      await notifyAdmins((l) => l === "ru" ? `✅ <b>${esc(m.name)}</b> подтвердила список на ${esc(a.slice(8, 10) + "." + a.slice(5, 7))}` : l === "en" ? `✅ <b>${esc(m.name)}</b> confirmed the list for ${esc(a.slice(8, 10) + "." + a.slice(5, 7))}` : `✅ <b>${esc(m.name)}</b> a confirmat lista pentru ${esc(dayRo(a))}`, cq.from.id);
      return;
    }
    if (kind === "done" || kind === "prob") {
      const { data: c } = await sb.from("cleanings").select("id, maid_id, apartments(name, address, apt)").eq("id", a).maybeSingle();
      if (!c) return answer("Уборка не найдена");
      if (c.maid_id !== m.id && m.role !== "admin") return answer("Это не ваша уборка");
      const ap: any = c.apartments ?? {};
      const where = `${esc(ap.address || ap.name)}${ap.apt ? `, ap. ${esc(ap.apt)}` : ""}`;
      if (kind === "done") {
        await sb.from("cleanings").update({ status: "done", done_at: new Date().toISOString() }).eq("id", a);
        await answer("Отмечено: готово ✔️");
        await notifyAdmins((l) => `✔️ <b>${esc(m.name)}</b>: ${where} — ${l === "ru" ? "уборка готова" : l === "en" ? "cleaning done" : "curățenie gata"}`, cq.from.id);
      } else {
        await sb.from("cleanings").update({ status: "problem" }).eq("id", a);
        await sb.from("settings").upsert({ key: `await:${cq.from.id}`, value: a });
        await answer("Опишите проблему");
        await tg("sendMessage", { chat_id: cq.from.id, text: "Опишите проблему одним сообщением — я передам менеджеру." });
        await notifyAdmins((l) => `⚠️ <b>${esc(m.name)}</b>: ${l === "ru" ? "проблема" : l === "en" ? "problem at" : "problemă la"} ${where}`, cq.from.id);
      }
      return;
    }
    return answer("");
  }

  const msg = upd.message;
  if (!msg || msg.chat?.type !== "private" || !msg.from) return;
  const u: TgUser = msg.from;
  const text: string = msg.text ?? "";
  const L = langOf(u.language_code);

  // Media session: admin is sending photos/videos/text for an apartment.
  {
    const key = `media:${u.id}`;
    const { data: ms } = await sb.from("settings").select("value").eq("key", key).maybeSingle();
    if (ms) {
      const s = JSON.parse(ms.value);
      if (Date.now() > s.until || text.startsWith("/gata") || text.startsWith("/done") || text.startsWith("/start")) {
        await sb.from("settings").delete().eq("key", key);
        if (!text.startsWith("/start")) {
          await tg("sendMessage", { chat_id: u.id, text: BT[L].mediaDone });
          if (Date.now() <= s.until) return;
        }
      } else {
        const item = mediaItem(msg);
        if (item) {
          const { data: total } = await sb.rpc("append_media", { p_apt: s.apt, p_item: item });
          let reply = true;
          if (msg.media_group_id) {
            const { error } = await sb.from("settings").insert({ key: `mg:${msg.media_group_id}`, value: "1" });
            reply = !error;
          }
          if (reply) await tg("sendMessage", { chat_id: u.id, text: BT[L].mediaSaved(total ?? 0), reply_to_message_id: msg.message_id });
          return;
        }
      }
    }
  }

  if (!text.startsWith("/start")) {
    const key = `await:${u.id}`;
    const { data: w } = await sb.from("settings").select("value").eq("key", key).maybeSingle();
    if (w) {
      await sb.from("settings").delete().eq("key", key);
      const { data: m } = await sb.from("members").select("name").eq("tg_id", u.id).maybeSingle();
      const { data: c } = await sb.from("cleanings").select("apartments(address, apt)").eq("id", w.value).maybeSingle();
      const ap: any = c?.apartments ?? {};
      await notifyAdmins((l) => `⚠️ <b>${esc(m?.name ?? fullName(u))}</b> ${l === "ru" ? "о" : l === "en" ? "about" : "despre"} ${esc(ap.address ?? "")}${ap.apt ? `, ap. ${esc(ap.apt)}` : ""}:\n${esc(text || (l === "ru" ? "[без текста]" : l === "en" ? "[no text]" : "[fără text]"))}`, u.id);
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
    ? BT[L].adminWelcome(m.name || fullName(u))
    : `Здравствуйте, ${m.name || fullName(u)}! Сюда будут приходить списки уборок.`;
  await tg("sendMessage", {
    chat_id: u.id, text: welcome,
    reply_markup: { inline_keyboard: [[{ text: BT[L].open, web_app: { url: await appUrl() } }]] },
  });
}

async function setup(v?: string | null) {
  if (v && /^[A-Za-z0-9._-]{1,20}$/.test(v)) await sb.from("settings").upsert({ key: "app_v", value: v });
  const url = await appUrl();
  const secret = await hookSecret();
  return {
    webhook: await tg("setWebhook", {
      url: HOOK_URL, secret_token: secret, allowed_updates: ["message", "callback_query"], drop_pending_updates: true,
    }),
    menu: await tg("setChatMenuButton", { menu_button: { type: "web_app", text: "CRM", web_app: { url } } }),
    url,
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
    if (path.endsWith("/rc")) {
      const { data: sec } = await sb.from("settings").select("value").eq("key", "rc_secret").maybeSingle();
      const got = new URL(req.url).searchParams.get("s") ?? "";
      if (!sec || !safeEq(got, sec.value)) return new Response("forbidden", { status: 403 });
      let body: any = null;
      const raw = await req.text();
      try { body = JSON.parse(raw); } catch { body = Object.fromEntries(new URLSearchParams(raw)); }
      try { await handleRc(body); } catch (e) { console.error("rc", e); }
      return json({ ok: true });
    }
    if (path.endsWith("/setup")) {
      if (!TOKEN) return json({ ok: false, error: "BOT_TOKEN lipsește" }, 500);
      return json(await setup(new URL(req.url).searchParams.get("v")));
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
