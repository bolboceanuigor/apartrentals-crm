// Shared helpers for the ApartRentals edge functions (copied into each function on deploy).
import { createClient } from "npm:@supabase/supabase-js@2";

export const SB_URL = Deno.env.get("SUPABASE_URL")!;
export const sb = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
export const TOKEN = Deno.env.get("BOT_TOKEN") ?? "";

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, authorization, apikey, x-client-info",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
export const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...CORS, "content-type": "application/json; charset=utf-8" } });

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const enc = new TextEncoder();
async function hmac(key: Uint8Array, data: string) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
export function safeEq(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export type Member = { id: number; tg_id: number | null; username: string | null; name: string; role: string; started: boolean; pay: any; cycle_start: string | null; on_days: number; off_days: number; phone: string; active: boolean };

// Telegram Mini App initData -> member of the team (or 401/403).
export async function auth(initData: string) {
  if (!TOKEN) throw new HttpError(500, "BOT_TOKEN lipsește pe server");
  if (!initData) throw new HttpError(401, "Deschide aplicația din Telegram");
  const p = new URLSearchParams(initData);
  const hash = p.get("hash") ?? "";
  p.delete("hash");
  const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = await hmac(enc.encode("WebAppData"), TOKEN);
  if (!safeEq(hex(await hmac(secret, dcs)), hash)) throw new HttpError(401, "Semnătură Telegram invalidă");
  const authDate = Number(p.get("auth_date") ?? 0);
  if (!authDate || Date.now() / 1000 - authDate > 7 * 86400) throw new HttpError(401, "Sesiune expirată — redeschide aplicația");
  const user = JSON.parse(p.get("user") ?? "null");
  if (!user?.id) throw new HttpError(401, "Utilizator lipsă");
  const { data: me } = await sb.from("members").select("*").eq("tg_id", user.id).maybeSingle();
  if (!me) throw new HttpError(403, "Nu ai acces.");
  return { user, me: me as Member };
}

export async function tg(method: string, body: Record<string, unknown>) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({ ok: false, description: "bad response" }));
  if (!j.ok) console.error("tg", method, j.description);
  return j;
}
export type Lang = "ro" | "ru" | "en";
export async function notifyAdmins(text: string | ((l: Lang) => string), exceptTg?: number) {
  const { data } = await sb.from("members").select("tg_id, lang").eq("role", "admin").eq("started", true).not("tg_id", "is", null);
  for (const a of data ?? []) if (a.tg_id !== exceptTg) {
    const l: Lang = ["ro", "ru", "en"].includes(a.lang) ? a.lang : "ro";
    await tg("sendMessage", { chat_id: a.tg_id, text: typeof text === "function" ? text(l) : text, parse_mode: "HTML" });
  }
}

export const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const str = (v: unknown, max = 300) => String(v ?? "").trim().slice(0, max);
export const num = (v: unknown) => { const n = Number(String(v ?? "").replace(",", ".")); return Number.isFinite(n) ? n : 0; };
export const isDay = (d: unknown) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d);
export const dayNum = (d: string) => Math.round(Date.parse(d + "T00:00:00Z") / 86400000);
export const addDays = (d: string, n: number) => new Date((dayNum(d) + n) * 86400000).toISOString().slice(0, 10);
export const todayMd = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Chisinau" }).format(new Date());
export function needAdmin(m: Member) { if (m.role !== "admin") throw new HttpError(403, "Doar adminii pot face asta"); }
export async function q<T>(p: PromiseLike<{ data: T; error: any }>): Promise<T> {
  const { data, error } = await p;
  if (error) throw new HttpError(400, error.message);
  return data;
}
export async function setting<T>(key: string, def: T): Promise<T> {
  const { data } = await sb.from("settings").select("value").eq("key", key).maybeSingle();
  if (!data) return def;
  try { return JSON.parse(data.value) as T; } catch { return data.value as unknown as T; }
}

// Standard entry point: POST {initData, action, payload} -> handler(action, payload, ctx)
export function serve(handler: (action: string, p: any, ctx: { me: Member; user: any; req: Request }) => Promise<unknown>,
  extra?: (req: Request, path: string) => Promise<Response | null>) {
  Deno.serve(async (req) => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
    try {
      if (extra) { const r = await extra(req, new URL(req.url).pathname); if (r) return r; }
      if (req.method !== "POST") return json({ ok: true });
      const body = await req.json().catch(() => ({}));
      const { me, user } = await auth(String(body.initData ?? ""));
      if (["ro", "ru", "en"].includes(body.lang) && (me as any).lang !== body.lang) { await sb.from("members").update({ lang: body.lang }).eq("id", me.id); (me as any).lang = body.lang; }
      return json(await handler(String(body.action ?? ""), body.payload ?? {}, { me, user, req }));
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: "Eroare de server" }, 500);
    }
  });
}
