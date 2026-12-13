// Smena (пересменка) and cash boxes: who took the guest's money (Airbnb, Booking, bank, Igor, Vania, a maid...),
// expenses paid from a box, money handed from one box to another, shifts that open and close with a handover.
import { sb, serve, q, HttpError, needAdmin, isDay, str, num, esc, addDays, todayMd, notifyAdmins, TOKEN, type Member } from "./core.ts";

const CUR = ["MDL", "EUR", "USD"];
const CHANNELS = ["airbnb", "booking", "direct", "other"];
const SIGN: Record<string, string> = { MDL: "L", EUR: "€", USD: "$" };
const fmt = (n: number, c: string) => Math.round(n).toLocaleString("ru-RU") + " " + (SIGN[c] || c);

async function boxes(withInactive = false) {
  let b = sb.from("cashboxes").select("id, name, kind, member_id, active, sort, color").order("sort").order("id");
  if (!withInactive) b = b.eq("active", true);
  const list = await q<any[]>(b);
  const bal = await q<any[]>(sb.rpc("box_balances"));
  for (const x of list) x.bal = Object.fromEntries(bal.filter((r) => r.box_id === x.id).map((r) => [r.currency, Number(r.bal)]));
  return list;
}
// every admin and maid has a box of their own, made the first time it is needed
async function ensureMemberBoxes() {
  const ms = await q<any[]>(sb.from("members").select("id, name, role, active").in("role", ["admin", "maid"]));
  const have = new Set((await q<any[]>(sb.from("cashboxes").select("member_id").not("member_id", "is", null))).map((x) => x.member_id));
  const free = await q<any[]>(sb.from("cashboxes").select("id, name").eq("kind", "person").is("member_id", null));
  const first = (n: string) => String(n || "").trim().split(/\s+/)[0].toLowerCase();
  for (const m of ms.filter((m) => !have.has(m.id) && m.active !== false)) {
    const hit = free.find((b) => first(b.name) === first(m.name));
    if (hit) { await sb.from("cashboxes").update({ member_id: m.id }).eq("id", hit.id); free.splice(free.indexOf(hit), 1); }
    else await sb.from("cashboxes").insert({ name: String(m.name || "?").split(" ")[0], kind: "person", member_id: m.id, sort: 10 });
  }
}
async function myBox(me: Member) {
  await ensureMemberBoxes();
  const { data } = await sb.from("cashboxes").select("id, name").eq("member_id", me.id).maybeSingle();
  if (!data) throw new HttpError(400, "Nu ai casă");
  return data;
}
async function openShift() {
  const { data } = await sb.from("shifts").select("id, box_id, date_from, note, created_at, cashboxes(name)").eq("closed", false).maybeSingle();
  return data;
}
const ROW = "id, kind, day, booking_id, apartment_id, channel, method, box_id, to_box, host_box, amount, currency, category, note, shift_id, created_at, bookings(guest, begin_date, end_date, rc_apartment), apartments(name, address)";
function totals(rows: any[]) {
  const t: any = { in: {}, out: {}, byBox: {} };
  for (const r of rows) {
    if (r.kind === "move") continue;
    const k = r.kind === "in" ? "in" : "out";
    t[k][r.currency] = (t[k][r.currency] || 0) + Number(r.amount);
    const bb = (t.byBox[r.box_id] ||= {});
    bb[r.currency] = (bb[r.currency] || 0) + (r.kind === "in" ? 1 : -1) * Number(r.amount);
  }
  return t;
}
// stays that arrive during the shift and have no money recorded yet
async function toCollect(from: string) {
  const to = addDays(todayMd(), 1);
  const bks = await q<any[]>(sb.from("bookings").select("id, apartment_id, rc_apartment, begin_date, end_date, guest, amount, currency, source")
    .eq("status", "active").gte("begin_date", from).lte("begin_date", to).order("begin_date"));
  if (!bks.length) return [];
  const paid = new Set((await q<any[]>(sb.from("money").select("booking_id").in("booking_id", bks.map((b) => b.id)))).map((x) => x.booking_id));
  return bks.filter((b) => !paid.has(b.id));
}

function clean(p: any) {
  const kind = ["in", "out", "move"].includes(p.kind) ? p.kind : "in";
  const amount = Math.abs(num(p.amount));
  if (!(amount > 0)) throw new HttpError(400, "Pune suma");
  const v: any = {
    kind, amount, currency: CUR.includes(p.currency) ? p.currency : "MDL",
    day: isDay(p.day) ? p.day : todayMd(), box_id: Number(p.box_id) || null,
    channel: kind === "in" && CHANNELS.includes(p.channel) ? p.channel : "",
    category: kind === "out" ? str(p.category, 60) : "", note: str(p.note, 300),
    apartment_id: p.apartment_id || null, booking_id: kind === "in" && p.booking_id ? Number(p.booking_id) : null,
    to_box: kind === "move" ? Number(p.to_box) || null : null, host_box: kind === "in" ? Number(p.host_box) || null : null, updated_at: new Date().toISOString(),
  };
  if (kind === "in") {
    // Airbnb pays on its site in EUR or USD; a card is paid in EUR; cash in any currency
    v.method = v.channel === "airbnb" ? "airbnb" : p.method === "card" ? "card" : "cash";
    if (v.method === "airbnb" && v.currency === "MDL") v.currency = "EUR";
    if (v.method === "card") v.currency = "EUR";
  } else v.method = "";
  if (!v.box_id) throw new HttpError(400, "Alege cine a luat banii");
  if (kind === "move" && (!v.to_box || v.to_box === v.box_id)) throw new HttpError(400, "Alege cui se dau banii");
  return v;
}
// only the person on shift changes the shift's money (as in Rentwill)
async function mustHoldShift(me: Member, rowShift?: number | null) {
  const sh: any = await openShift();
  if (!sh) throw new HttpError(400, "Nu e smenă deschisă");
  const { data: bx } = await sb.from("cashboxes").select("member_id, name").eq("id", sh.box_id).maybeSingle();
  if (!bx || bx.member_id !== me.id) throw new HttpError(403, `Acum e smena lui ${bx?.name ?? "?"} — doar el poate schimba banii`);
  if (rowShift !== undefined && rowShift !== sh.id) throw new HttpError(403, "Smena aceea e închisă");
  return sh;
}
// a stay taken in the shift that RealtyCalendar does not know about goes into the calendar too
async function walkIn(p: any) {
  const b = p.new_booking;
  if (!b || !p.apartment_id || !isDay(b.begin_date)) return null;
  const nights = Math.max(1, Math.min(60, Math.floor(num(b.nights)) || 1));
  const end = addDays(b.begin_date, nights);
  const row = await q<any>(sb.from("bookings").insert({ rc_id: "smena-" + crypto.randomUUID(), apartment_id: p.apartment_id, begin_date: b.begin_date, end_date: end, guest: str(b.guest, 100), source: "smena", status: "active" }).select("id").single());
  await sb.from("cleanings").insert({ day: end, apartment_id: p.apartment_id, booking_id: row.id, note: "Check-out" });
  return row.id as number;
}

serve(async (action, p, { me }) => {
  const maid = me.role === "maid";
  switch (action) {
    case "load": {
      if (maid) {
        const box = await myBox(me);
        const bal = await q<any[]>(sb.rpc("box_balances"));
        const rows = await q<any[]>(sb.from("money").select(ROW).or(`box_id.eq.${box.id},to_box.eq.${box.id}`).order("day", { ascending: false }).order("id", { ascending: false }).limit(60));
        return { mine: { ...box, bal: Object.fromEntries(bal.filter((r) => r.box_id === box.id).map((r) => [r.currency, Number(r.bal)])) }, rows };
      }
      await ensureMemberBoxes();
      const shift = await openShift();
      const from = shift?.date_from ?? addDays(todayMd(), -1);
      const rows = shift ? await q<any[]>(sb.from("money").select(ROW).eq("shift_id", shift.id).order("day", { ascending: false }).order("id", { ascending: false })) : [];
      const past = await q<any[]>(sb.from("shifts").select("id, box_id, date_from, date_to, closed, verified, note, cashboxes(name)").eq("closed", true).order("date_to", { ascending: false }).limit(12));
      const apts = await q<any[]>(sb.from("apartments").select("id, name, address").order("name"));
      const rates = { EUR: Number((await sb.from("settings").select("value").eq("key", "rate_eur").maybeSingle()).data?.value) || 19.5, USD: Number((await sb.from("settings").select("value").eq("key", "rate_usd").maybeSingle()).data?.value) || 17.8 };
      return { boxes: await boxes(), shift, rows, totals: totals(rows), collect: await toCollect(from), past, apts, rates };
    }
    case "busy": { // apartments with a guest staying that night (a check-out that day leaves it free)
      const d = isDay(p.day) ? p.day : todayMd();
      const rows = await q<any[]>(sb.from("bookings").select("apartment_id").eq("status", "active").not("apartment_id", "is", null).lte("begin_date", d).gt("end_date", d));
      return [...new Set(rows.map((r) => r.apartment_id))];
    }
    case "paid": {
      const ids = (Array.isArray(p.ids) ? p.ids : []).map(Number).filter(Boolean).slice(0, 2000);
      if (!ids.length) return {};
      const out: Record<string, any> = {};
      for (const r of await q<any[]>(sb.rpc("booking_paid", { ids }))) (out[r.booking_id] ||= {})[r.currency] = Number(r.total);
      const hosts: Record<string, number> = {};
      for (const r of await q<any[]>(sb.rpc("booking_hosts", { ids }))) if (r.host) hosts[r.booking_id] = r.host;
      return { paid: out, hosts };
    }
    case "booking": {
      return await q(sb.from("money").select(ROW).eq("booking_id", Number(p.id)).order("id"));
    }
    case "box": {
      if (maid) { const b = await myBox(me); if (b.id !== Number(p.id)) throw new HttpError(403, "Doar casa ta"); }
      const id = Number(p.id);
      const rows = await q<any[]>(sb.from("money").select(ROW).or(`box_id.eq.${id},to_box.eq.${id}`).order("day", { ascending: false }).order("id", { ascending: false }).limit(200));
      return { rows };
    }
    case "maid.add": { // a cleaner without Telegram: just a name, a phone and how we pay her
      needAdmin(me);
      const name = str(p.name, 80);
      if (!name) throw new HttpError(400, "Pune numele");
      const P = p.pay ?? {};
      const pay: Record<string, unknown> = { type: ["shift", "apt", "hour", "fixed"].includes(P.type) ? P.type : "apt" };
      for (const k of ["salary", "full", "limit", "over", "apt", "gen", "hour", "fixed"]) if (P[k] !== undefined && P[k] !== "") pay[k] = num(P[k]);
      const m = await q<any>(sb.from("members").insert({ name, role: "maid", phone: str(p.phone, 40), pay, active: true }).select("id").single());
      return { id: m.id };
    }
    case "rates": {
      needAdmin(me);
      for (const [k, key] of [["EUR", "rate_eur"], ["USD", "rate_usd"]]) if (num(p[k]) > 0) await sb.from("settings").upsert({ key, value: String(num(p[k])) });
      return { ok: true };
    }
    case "box.save": {
      needAdmin(me);
      const v: any = { name: str(p.name, 40), kind: ["person", "platform", "bank"].includes(p.kind) ? p.kind : "person" };
      if (!v.name) throw new HttpError(400, "Pune numele");
      if (p.active === false) v.active = false;
      if (typeof p.color === "string" && /^(#[0-9a-fA-F]{6})?$/.test(p.color)) v.color = p.color;
      if (p.id) await q(sb.from("cashboxes").update(v).eq("id", Number(p.id)));
      else await q(sb.from("cashboxes").insert({ ...v, sort: v.kind === "person" ? 10 : 5 }));
      return { ok: true };
    }
    case "add": {
      needAdmin(me); // only managers record who took the money, also for a cleaner
      const sh = await mustHoldShift(me);
      const v = clean(p);
      if (!v.booking_id && v.kind === "in") v.booking_id = await walkIn(p);
      return await q<any>(sb.from("money").insert({ ...v, shift_id: sh?.id ?? null, created_by: me.id }).select(ROW).single());
    }
    case "update": {
      needAdmin(me);
      const { data: old } = await sb.from("money").select("shift_id").eq("id", Number(p.id)).maybeSingle();
      await mustHoldShift(me, old?.shift_id ?? null);
      const v = clean(p);
      delete v.booking_id;
      return await q(sb.from("money").update(v).eq("id", Number(p.id)).select(ROW).single());
    }
    case "delete": {
      needAdmin(me);
      const { data: old } = await sb.from("money").select("shift_id").eq("id", Number(p.id)).maybeSingle();
      await mustHoldShift(me, old?.shift_id ?? null);
      await q(sb.from("money").delete().eq("id", Number(p.id)));
      return { ok: true };
    }
    case "shift.start": {
      needAdmin(me);
      if (await openShift()) throw new HttpError(400, "Este deja o smenă deschisă");
      const box_id = Number(p.box_id);
      if (!box_id) throw new HttpError(400, "Alege cine e de smenă");
      return await q(sb.from("shifts").insert({ box_id, date_from: isDay(p.date_from) ? p.date_from : todayMd(), created_by: me.id }).select("id").single());
    }
    case "shift.edit": { // the person may have started earlier than the day the shift was opened in the app
      needAdmin(me);
      const sh = await mustHoldShift(me);
      const v: any = {};
      if (isDay(p.date_from)) v.date_from = p.date_from;
      if (p.box_id) v.box_id = Number(p.box_id);
      await q(sb.from("shifts").update(v).eq("id", sh.id));
      // money recorded since the new start belongs to this shift
      if (v.date_from) await sb.from("money").update({ shift_id: sh.id }).is("shift_id", null).gte("day", v.date_from);
      return { ok: true };
    }
    case "occupied": { // every unit with a guest staying that night, for the picture
      const d = isDay(p.day) ? p.day : todayMd();
      const rows = await q<any[]>(sb.from("bookings").select("id, apartment_id, begin_date, end_date, guest, source, apartments(name, group_id, tags)")
        .eq("status", "active").not("apartment_id", "is", null).lte("begin_date", d).gt("end_date", d).order("begin_date"));
      const ids = rows.map((r) => r.id);
      const paid: Record<string, any> = {}, hosts: Record<string, number> = {};
      if (ids.length) {
        for (const r of await q<any[]>(sb.rpc("booking_paid", { ids }))) (paid[r.booking_id] ||= {})[r.currency] = Number(r.total);
        for (const r of await q<any[]>(sb.rpc("booking_hosts", { ids }))) if (r.host) hosts[r.booking_id] = r.host;
      }
      const leaving = await q<any[]>(sb.from("bookings").select("apartment_id").eq("status", "active").eq("end_date", d).not("apartment_id", "is", null));
      return { day: d, rows, paid, hosts, leaving: leaving.map((r) => r.apartment_id) };
    }
    case "photo.send": { // the picture goes to the person's own chat with the bot, ready to forward
      const m = /^data:image\/(png|jpeg);base64,(.+)$/.exec(String(p.data ?? ""));
      if (!m || !me.tg_id) throw new HttpError(400, "bad_image");
      const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
      if (bytes.length > 9 * 1024 * 1024) throw new HttpError(400, "bad_image");
      const fd = new FormData();
      fd.append("chat_id", String(me.tg_id));
      fd.append("caption", str(p.caption, 900));
      fd.append(m[1] === "png" ? "document" : "photo", new Blob([bytes], { type: "image/" + m[1] }), "cazate." + (m[1] === "png" ? "png" : "jpg"));
      const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${m[1] === "png" ? "sendDocument" : "sendPhoto"}`, { method: "POST", body: fd });
      const j = await r.json().catch(() => ({}));
      if (!j.ok) throw new HttpError(400, "need_start");
      return { ok: true };
    }
    case "shift.close": {
      needAdmin(me);
      const sh = await mustHoldShift(me);
      const today = isDay(p.date_to) && p.date_to >= sh.date_from ? p.date_to : todayMd();
      const rows = await q<any[]>(sb.from("money").select("kind, amount, currency, box_id").eq("shift_id", sh.id));
      const t = totals(rows);
      const next = Number(p.next_box) || 0;
      const W = {
        ro: { t: "Smena închisă", in: "Încasat", out: "Cheltuit", to: "Predat lui" },
        ru: { t: "Смена закрыта", in: "Получено", out: "Потрачено", to: "Передано" },
        en: { t: "Shift closed", in: "Received", out: "Spent", to: "Handed to" },
      };
      const sum = (o: any) => CUR.filter((c) => o[c]).map((c) => fmt(o[c], c)).join(" + ") || "0";
      const head = `${esc((sh as any).cashboxes?.name || "")} · ${sh.date_from.slice(8, 10)}.${sh.date_from.slice(5, 7)}–${today.slice(8, 10)}.${today.slice(5, 7)}`;
      let handed = "";
      if (next && next !== sh.box_id) { // the shift person's cash goes to the next one
        const bal = (await q<any[]>(sb.rpc("box_balances"))).filter((r) => r.box_id === sh.box_id && Number(r.bal) > 0);
        if (bal.length) {
          await q(sb.from("money").insert(bal.map((r) => ({ kind: "move", day: today, box_id: sh.box_id, to_box: next, amount: Number(r.bal), currency: r.currency, note: "predare smenă", shift_id: sh.id, created_by: me.id }))));
          const nb = await q<any>(sb.from("cashboxes").select("name").eq("id", next).single());
          handed = `${esc(nb.name)}: ${bal.map((r) => fmt(Number(r.bal), r.currency)).join(" + ")}`;
        }
      }
      const note = str(p.note, 500);
      await q(sb.from("shifts").update({ closed: true, closed_at: new Date().toISOString(), date_to: today, note }).eq("id", sh.id));
      if (next) await q(sb.from("shifts").insert({ box_id: next, date_from: today, created_by: me.id }));
      await notifyAdmins((l) => [`🔁 <b>${W[l].t}</b> · ${head}`, `${W[l].in}: ${sum(t.in)}`, `${W[l].out}: ${sum(t.out)}`, handed ? `${W[l].to} ${handed}` : "", note ? esc(note) : ""].filter(Boolean).join("\n"));
      return { ok: true };
    }
    case "shift": {
      const id = Number(p.id);
      const sh = await q<any>(sb.from("shifts").select("id, box_id, date_from, date_to, closed, note, cashboxes(name)").eq("id", id).single());
      const rows = await q<any[]>(sb.from("money").select(ROW).eq("shift_id", id).order("day", { ascending: false }).order("id", { ascending: false }));
      return { shift: sh, rows, totals: totals(rows) };
    }
    case "shift.reopen": {
      needAdmin(me);
      if (await openShift()) throw new HttpError(400, "Închide întâi smena curentă");
      await q(sb.from("shifts").update({ closed: false, date_to: null, closed_at: null }).eq("id", Number(p.id)));
      return { ok: true };
    }
    default: throw new HttpError(400, "Acțiune necunoscută");
  }
});
