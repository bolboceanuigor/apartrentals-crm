// Cleanings, Rentwill-style: 3/3 duty schedule, pay per maid, sent lists with deep-clean rotation,
// checklists, repairs, monthly pay ledger.
import { sb, serve, q, HttpError, needAdmin, isDay, str, num, esc, addDays, dayNum, todayMd, tg, notifyAdmins, setting, type Member } from "./core.ts";

type Pay = { type: string; salary: number; full: number; limit: number; over: number; apt: number; gen: number; hour: number; fixed: number };
const payOf = (m: any): Pay => {
  const p = m?.pay ?? {};
  const v = (k: string, d: number) => (p[k] === undefined || p[k] === null || p[k] === "" ? d : Number(p[k]) || 0);
  return { type: p.type || "shift", salary: v("salary", 8500), full: v("full", 15) || 15, limit: v("limit", 5), over: v("over", 150), apt: v("apt", 150), gen: v("gen", 300), hour: v("hour", 0), fixed: v("fixed", 0) };
};
// Money for one day of work, from the cleanings she finished that day (same rules as Rentwill).
function dayMoney(m: any, rows: any[]) {
  const P = payOf(m), n = rows.length, nGen = rows.filter((r) => r.kind === "general").length;
  if (P.type === "shift") { if (!n) return 0; return P.salary / P.full + Math.max(0, n - P.limit) * P.over; }
  if (P.type === "apt") return (n - nGen) * P.apt + nGen * P.gen;
  if (P.type === "hour") return rows.reduce((a, r) => a + (Number(r.hours) || 0), 0) * P.hour;
  return 0; // fixed: counted per month
}
function onCycle(m: any, d: string) {
  if (!m.cycle_start) return false;
  const len = (m.on_days || 3) + (m.off_days || 3);
  return (((dayNum(d) - dayNum(m.cycle_start)) % len) + len) % len < (m.on_days || 3);
}
async function maids() {
  return await q<any[]>(sb.from("members").select("id, name, username, tg_id, started, role, pay, cycle_start, on_days, off_days, phone, active").eq("role", "maid").eq("active", true).order("id"));
}
async function dutyFor(day: string, list: any[]) {
  const { data: ov } = await sb.from("duty").select("member_id, working").eq("day", day);
  const o = new Map((ov ?? []).map((r: any) => [r.member_id, r.working]));
  return list.map((m) => ({ ...m, on: o.has(m.id) ? !!o.get(m.id) : onCycle(m, day), override: o.has(m.id) }));
}

// ---- checklist & deep-clean rotation ----
async function checklist() {
  return await setting<any[]>("checklist", []);
}
async function lastChecks() {
  const { data } = await sb.from("checks").select("apartment_id, item, day");
  const last: Record<string, string> = {};
  for (const r of data ?? []) { const k = r.apartment_id + "|" + r.item; if (!last[k] || last[k] < r.day) last[k] = r.day; }
  return last;
}
function deepPlan(apts: string[], d: string, cl: any[], last: Record<string, string>, n: number) {
  const jit = (k: string) => { let h = 0; for (const ch of k) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return (h % 1000) / 10000; };
  const cand: any[] = [];
  for (const a of new Set(apts)) for (const c of cl) if (c.every > 0) {
    const l = last[a + "|" + c.id]; const age = l ? dayNum(d) - dayNum(l) : null;
    const ratio = (age == null ? 3 : age / c.every) + jit(a + c.id + d);
    if (ratio >= 0.6) cand.push({ a, id: c.id, text: c.text, age: age ?? 9999, ratio });
  }
  cand.sort((x, y) => y.ratio - x.ratio || y.age - x.age);
  const out: Record<string, any[]> = {}, per: Record<string, number> = {}; let k = 0;
  for (const x of cand) { if (k >= n) break; if ((per[x.a] || 0) >= 2) continue; (out[x.a] ||= []).push({ id: x.id, text: x.text }); per[x.a] = (per[x.a] || 0) + 1; k++; }
  return out;
}

const addH = (hm: string, h: number) => { const [x, y] = hm.split(":").map(Number); const m = Math.min(23 * 60 + 59, x * 60 + (y || 0) + h * 60); return String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0"); };
const dayRu = (d: string) => new Intl.DateTimeFormat("ru-RU", { weekday: "short", day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(d + "T12:00:00Z"));

// Unassigned cleanings of the day go to the maids on duty, balanced, up to their norm.
async function autoAssign(day: string) {
  const ds = (await dutyFor(day, await maids())).filter((m) => m.on);
  if (!ds.length) return 0;
  const rows = await q<any[]>(sb.from("cleanings").select("id, maid_id").eq("day", day).neq("status", "done"));
  const load = new Map(ds.map((m) => [m.id, rows.filter((r) => r.maid_id === m.id).length]));
  let n = 0;
  for (const r of rows.filter((r) => !r.maid_id)) {
    const pick = [...load.entries()].sort((a, b) => a[1] - b[1])[0];
    await sb.from("cleanings").update({ maid_id: pick[0] }).eq("id", r.id);
    load.set(pick[0], pick[1] + 1); n++;
  }
  return n;
}
// Missing times: first 10:00, then one hour after the previous one.
async function fillTimes(day: string, maidId: number) {
  const rows = await q<any[]>(sb.from("cleanings").select("id, time").eq("day", day).eq("maid_id", maidId).order("created_at"));
  const ord = [...rows.filter((r) => r.time).sort((a, b) => a.time.localeCompare(b.time)), ...rows.filter((r) => !r.time)];
  let prev = "";
  for (const r of ord) { if (!r.time) { r.time = prev ? addH(prev, 1) : "10:00"; await sb.from("cleanings").update({ time: r.time }).eq("id", r.id); } prev = r.time; }
}

async function sendList(day: string, maidId: number) {
  const { data: m } = await sb.from("members").select("*").eq("id", maidId).maybeSingle();
  if (!m) return { ok: false, name: "?", reason: "nu există" };
  if (!m.tg_id || !m.started) return { ok: false, name: m.name, reason: "nu a apăsat Start în bot" };
  await fillTimes(day, maidId);
  const jobs = await q<any[]>(sb.from("cleanings").select("id, time, note, status, kind, apartment_id, apartments(name, address, entrance, floor, apt, door_code, keys, safe_code)").eq("day", day).eq("maid_id", maidId));
  jobs.sort((a, b) => (a.time || "99").localeCompare(b.time || "99"));
  const deepN = Number(await setting("deep_per_day", 3)) || 3;
  const plan = deepPlan(jobs.filter((j) => j.kind === "clean").map((j) => j.apartment_id), day, await checklist(), await lastChecks(), deepN);
  const lines = [`Здравствуйте, ${esc(m.name.split(" ")[0])}! Список на <b>${esc(dayRu(day))}</b> — ${jobs.length} кв.:`, ""];
  const kb: any[] = [[{ text: "✅ Принято", callback_data: `acc:${day}:${maidId}` }]];
  jobs.forEach((j, i) => {
    const a = j.apartments ?? {};
    lines.push(`<b>${i + 1}. ${esc(j.time || "—")}</b> — ${esc(a.address || a.name)}${j.kind === "general" ? " <b>(генеральная)</b>" : ""}`);
    const loc = [a.entrance && `подъезд ${esc(a.entrance)}`, a.floor && `эт. ${esc(a.floor)}`, a.apt && `кв. ${esc(a.apt)}`].filter(Boolean).join(", ");
    if (loc) lines.push(loc);
    if (a.door_code) lines.push(`код: <b>${esc(a.door_code)}</b>`);
    if (a.safe_code) lines.push(`сейф: <b>${esc(a.safe_code)}</b>`);
    if (a.keys) lines.push(`ключи: ${esc(a.keys)}`);
    if (j.note) lines.push(`<i>${esc(j.note)}</i>`);
    for (const c of plan[j.apartment_id] ?? []) lines.push(`🧽 ${esc(c.text)}`);
    lines.push("");
    kb.push([{ text: `✔️ ${i + 1} готово`, callback_data: `done:${j.id}` }, { text: `⚠️ ${i + 1} проблема`, callback_data: `prob:${j.id}` }]);
  });
  if (!jobs.length) lines.push("Уборок нет.");
  const r = await tg("sendMessage", { chat_id: m.tg_id, text: lines.join("\n").trim(), parse_mode: "HTML", reply_markup: { inline_keyboard: kb } });
  if (!r.ok) return { ok: false, name: m.name, reason: r.description ?? "eroare Telegram" };
  const ids = jobs.filter((j) => j.status === "planned").map((j) => j.id);
  if (ids.length) await sb.from("cleanings").update({ status: "sent", sent_at: new Date().toISOString() }).in("id", ids);
  return { ok: true, name: m.name };
}

async function monthReport(ym: string) {
  const from = ym + "-01", to = addDays(new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 1)).toISOString().slice(0, 10), -1);
  const ms = await q<any[]>(sb.from("members").select("id, name, role, pay, active").eq("role", "maid").order("id"));
  const done = await q<any[]>(sb.from("cleanings").select("maid_id, day, kind, hours").eq("status", "done").lte("day", to).not("maid_id", "is", null));
  const pays = await q<any[]>(sb.from("payouts").select("member_id, day, amount, note, id").lte("day", to).order("day"));
  const earnUntil = (m: any, until: string, since?: string) => {
    const by = new Map<string, any[]>();
    for (const r of done) if (r.maid_id === m.id && r.day <= until && (!since || r.day >= since)) { if (!by.has(r.day)) by.set(r.day, []); by.get(r.day)!.push(r); }
    let s = 0; for (const rows of by.values()) s += dayMoney(m, rows);
    return { sum: s, days: by.size, n: [...by.values()].reduce((a, x) => a + x.length, 0) };
  };
  return ms.filter((m) => m.active || done.some((r) => r.maid_id === m.id && r.day >= from)).map((m) => {
    const P = payOf(m);
    const month = earnUntil(m, to, from);
    const fixedMonth = P.type === "fixed" ? P.fixed : 0;
    const allEarn = earnUntil(m, to).sum + fixedMonth; // fixed counted for this month only (simple)
    const paidMonth = pays.filter((p) => p.member_id === m.id && p.day >= from).reduce((a, p) => a + Number(p.amount), 0);
    const paidAll = pays.filter((p) => p.member_id === m.id).reduce((a, p) => a + Number(p.amount), 0);
    return { id: m.id, name: m.name, type: P.type, days: month.days, cleanings: month.n, earned: Math.round(month.sum + fixedMonth), paid: Math.round(paidMonth), balance: Math.round(allEarn - paidAll),
      payouts: pays.filter((p) => p.member_id === m.id && p.day >= from) };
  });
}

serve(async (action, p, { me }) => {
  switch (action) {
    case "day": {
      if (!isDay(p.day)) throw new HttpError(400, "Dată invalidă");
      const ds = await dutyFor(p.day, await maids());
      const done = await q<any[]>(sb.from("cleanings").select("maid_id, kind, hours").eq("day", p.day).eq("status", "done"));
      const repairs = await q<any[]>(sb.from("repairs").select("*").eq("status", "todo").order("created_at", { ascending: false }));
      // deep-clean items for that day's check-outs, as the maids will get them in their lists
      const cl = await checklist(), last = await lastChecks(), deepN = Number(await setting("deep_per_day", 3)) || 3;
      const dayRows = await q<any[]>(sb.from("cleanings").select("apartment_id, kind").eq("day", p.day));
      const plan = deepPlan(dayRows.filter((r) => r.kind === "clean").map((r) => r.apartment_id), p.day, cl, last, deepN);
      const allApts = await q<any[]>(sb.from("apartments").select("id"));
      const stale = allApts.filter((a) => cl.some((c) => c.every > 0 && (!last[a.id + "|" + c.id] || dayNum(p.day) - dayNum(last[a.id + "|" + c.id]) >= c.every))).length;
      let due: any[] = [], payLog: any[] = [];
      if (me.role === "admin") {
        const ym = p.day.slice(0, 7);
        due = (await monthReport(ym)).map((r) => ({ id: r.id, name: r.name, balance: r.balance, earned: r.earned }));
        payLog = await q<any[]>(sb.from("payouts").select("id, member_id, day, amount, note, members(name)").gte("day", ym + "-01").order("day", { ascending: false }));
      }
      return {
        plan, stale, due, payLog,
        maids: ds.map((m) => ({ id: m.id, name: m.name, username: m.username, started: m.started, on: m.on, override: m.override, pay: payOf(m), cycle_start: m.cycle_start, phone: m.phone,
          money: me.role === "admin" ? Math.round(dayMoney(m, done.filter((r) => r.maid_id === m.id))) : undefined })),
        repairs,
      };
    }
    case "duty": {
      needAdmin(me);
      if (!isDay(p.day)) throw new HttpError(400, "Dată invalidă");
      await q(sb.from("duty").upsert({ day: p.day, member_id: Number(p.member_id), working: !!p.working }));
      return { ok: true };
    }
    case "maid.save": {
      needAdmin(me);
      const P = p.pay ?? {};
      const pay: Record<string, unknown> = { type: ["shift", "apt", "hour", "fixed"].includes(P.type) ? P.type : "shift" };
      for (const k of ["salary", "full", "limit", "over", "apt", "gen", "hour", "fixed"]) if (P[k] !== undefined && P[k] !== "") pay[k] = num(P[k]);
      await q(sb.from("members").update({
        pay, cycle_start: isDay(p.cycle_start) ? p.cycle_start : null, phone: str(p.phone, 40),
        ...(p.active === false ? { active: false } : {}), ...(p.name ? { name: str(p.name, 80) } : {}),
      }).eq("id", Number(p.id)));
      return { ok: true };
    }
    case "assign": {
      needAdmin(me);
      if (!isDay(p.day)) throw new HttpError(400, "Dată invalidă");
      return { assigned: await autoAssign(p.day) };
    }
    case "send": {
      needAdmin(me);
      if (!isDay(p.day)) throw new HttpError(400, "Dată invalidă");
      await autoAssign(p.day);
      const ids = p.maid_id ? [Number(p.maid_id)] : [...new Set((await q<any[]>(sb.from("cleanings").select("maid_id").eq("day", p.day).not("maid_id", "is", null))).map((r) => r.maid_id))];
      const res = []; for (const id of ids) res.push(await sendList(p.day, id));
      return { sent: res.filter((r) => r.ok).map((r) => r.name), failed: res.filter((r) => !r.ok).map((r) => ({ name: r.name, reason: r.reason })) };
    }
    case "kind": {
      needAdmin(me);
      await q(sb.from("cleanings").update({ kind: p.kind === "general" ? "general" : "clean" }).eq("id", p.id));
      return { ok: true };
    }
    case "mine": {
      // the maid's own week: yesterday .. +6 days, only lists already sent to her
      const today = todayMd(), from = addDays(today, -1), to = addDays(today, 6);
      const rows = await q<any[]>(sb.from("cleanings").select("id, day, time, note, status, kind, hours, apartment_id, apartments(name, address, entrance, floor, apt, door_code, keys, safe_code)")
        .eq("maid_id", me.id).gte("day", from).lte("day", to).neq("status", "planned").order("day").order("time"));
      const cl = await checklist(), last = await lastChecks(), deepN = Number(await setting("deep_per_day", 3)) || 3;
      const always = cl.filter((c) => !c.every).map((c) => ({ id: c.id, text: c.text }));
      const byDay = new Map<string, any[]>();
      for (const r of rows) { if (!byDay.has(r.day)) byDay.set(r.day, []); byDay.get(r.day)!.push(r); }
      const days = [...byDay.entries()].map(([d, items]) => {
        const plan = deepPlan(items.filter((i) => i.kind === "clean").map((i) => i.apartment_id), d, cl, last, deepN);
        return { day: d, items: items.map((i) => ({ ...i, checklist: i.kind === "general" ? cl.map((c) => ({ id: c.id, text: c.text })) : [...always, ...(plan[i.apartment_id] ?? [])] })) };
      });
      const ds = await dutyFor(today, [me]);
      return { days, on_today: ds[0]?.on ?? false };
    }
    case "done": {
      const { data: c } = await sb.from("cleanings").select("id, maid_id, day, apartment_id, apartments(name)").eq("id", p.id).maybeSingle();
      if (!c) throw new HttpError(404, "Nu există");
      if (c.maid_id !== me.id && me.role !== "admin") throw new HttpError(403, "Nu e curățenia ta");
      await q(sb.from("cleanings").update({ status: "done", done_at: new Date().toISOString(), ...(p.hours ? { hours: num(p.hours) } : {}) }).eq("id", c.id));
      const items = Array.isArray(p.checks) ? p.checks.slice(0, 30).map((x: unknown) => str(x, 20)) : [];
      if (items.length) await sb.from("checks").upsert(items.map((item: string) => ({ apartment_id: c.apartment_id, item, day: c.day, member_id: me.id })));
      if (me.role !== "admin") await notifyAdmins((l) => `✔️ <b>${esc(me.name)}</b>: ${esc((c as any).apartments?.name ?? "")} — ${l === "ru" ? "уборка готова" : l === "en" ? "cleaning done" : "curățenie gata"}`, me.tg_id ?? undefined);
      return { ok: true };
    }
    case "time": {
      needAdmin(me);
      if (!/^\d{2}:\d{2}$/.test(String(p.time ?? ""))) throw new HttpError(400, "Dată invalidă");
      await q(sb.from("cleanings").update({ time: p.time }).eq("id", p.id));
      return { ok: true };
    }
    case "reassign": {
      needAdmin(me);
      await q(sb.from("cleanings").update({ maid_id: p.maid_id ? Number(p.maid_id) : null, status: "planned" }).eq("id", p.id).neq("status", "done"));
      return { ok: true };
    }
    case "undone": {
      needAdmin(me);
      await q(sb.from("cleanings").update({ status: "sent", done_at: null }).eq("id", p.id));
      return { ok: true };
    }
    case "repairs": {
      return { repairs: await q(sb.from("repairs").select("*").order("status", { ascending: false }).order("created_at", { ascending: false }).limit(100)) };
    }
    case "repair.add": {
      if (!p.apartment_id || !str(p.note)) throw new HttpError(400, "Alege apartamentul și scrie problema");
      const r: any = await q(sb.from("repairs").insert({ apartment_id: p.apartment_id, note: str(p.note, 1000), reported_by: me.name }).select("*, apartments(name)").single());
      await notifyAdmins((l) => `🛠 ${l === "ru" ? "Новый ремонт" : l === "en" ? "New repair" : "Reparație nouă"} — <b>${esc(r.apartments?.name ?? "")}</b>\n${esc(r.note)}\n<i>${esc(me.name)}</i>`, me.tg_id ?? undefined);
      return { repair: r };
    }
    case "repair.done": {
      needAdmin(me);
      await q(sb.from("repairs").update(p.reopen ? { status: "todo", done_at: null } : { status: "done", done_at: new Date().toISOString(), cost: num(p.cost) }).eq("id", p.id));
      return { ok: true };
    }
    case "repair.delete": {
      needAdmin(me);
      await q(sb.from("repairs").delete().eq("id", p.id));
      return { ok: true };
    }
    case "month": {
      needAdmin(me);
      const ym = /^\d{4}-\d{2}$/.test(p.ym) ? p.ym : todayMd().slice(0, 7);
      return { ym, rows: await monthReport(ym) };
    }
    case "payout": {
      needAdmin(me);
      if (!num(p.amount)) throw new HttpError(400, "Suma lipsește");
      await q(sb.from("payouts").insert({ member_id: Number(p.member_id), day: isDay(p.day) ? p.day : todayMd(), amount: num(p.amount), note: str(p.note, 200) }));
      return { ok: true };
    }
    case "payout.delete": {
      needAdmin(me);
      await q(sb.from("payouts").delete().eq("id", p.id));
      return { ok: true };
    }
    case "checklist": {
      return { items: await checklist(), deep_per_day: Number(await setting("deep_per_day", 3)) || 3 };
    }
    case "checklist.save": {
      needAdmin(me);
      const items = (Array.isArray(p.items) ? p.items : []).slice(0, 40).map((c: any, i: number) => ({ id: str(c.id, 20) || "c" + (Date.now() + i), text: str(c.text, 200), every: Math.max(0, Math.floor(num(c.every))) })).filter((c: any) => c.text);
      await sb.from("settings").upsert({ key: "checklist", value: JSON.stringify(items) });
      if (p.deep_per_day !== undefined) await sb.from("settings").upsert({ key: "deep_per_day", value: String(Math.max(0, Math.min(10, Math.floor(num(p.deep_per_day))))) });
      return { ok: true };
    }
    default:
      throw new HttpError(400, "Acțiune necunoscută");
  }
});

export type { Member };
