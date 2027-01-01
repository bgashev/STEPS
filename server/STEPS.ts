// VOOB (ранее STEPS) — серверная функция синхронизации (Supabase Edge Function) · v1.453 (заморозка PRO, отложенное удаление аккаунта)
import { createClient } from "npm:@supabase/supabase-js@2";

const APP_URL = "https://app.voob.kz/";
const BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const ADMIN_TG_ID = Number(Deno.env.get("ADMIN_TG_ID") ?? 0) || 0;
const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
function serverKey(): string {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  const single = Deno.env.get("SUPABASE_SECRET_KEY");
  if (single) return single;
  try {
    const all = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    return all.default ?? Object.values(all)[0] ?? "";
  } catch { return ""; }
}
const SB_KEY = serverKey();
const db = createClient(SB_URL, SB_KEY, { auth: { persistSession: false } });

const CODE_TTL_MIN = 10;
const INITDATA_MAX_AGE = 172800;
const MAX_ROWS = 3000;
const MAX_FRIENDS = 100;
const POKE_HOURS = 12;
const GIFT_ENERGY = 3;        // подарков в месяц на одного отправителя (без PRO)
const GIFT_ENERGY_PRO = 5;    // М1: с PRO — 5 в месяц, не безлимит
const GIFT_XP = 100;          // за первый подарок каждого вида
// v1.1309: премиум-подарки доступны всем и стоят 2 энергии; получатель берёт +200 вместо +100
const GIFT_XP_PRO = 200;
const PRO_GIFTS = new Set(["pr_diamond", "pr_goldbar", "pr_champagne", "pr_watch", "pr_perfume", "pr_orb", "pr_ring", "pr_plasma", "pr_hourglass", "pr_belt"]);
const giftXp = (kind: string) => (PRO_GIFTS.has(kind) ? GIFT_XP_PRO : GIFT_XP);
const giftCost = (kind: string) => (PRO_GIFTS.has(kind) ? 2 : 1);
const FEEDBACK_PER_DAY = 5;
// Виды подарков лежат в таблице gift_types (kind → эмодзи, название): новые добавляются без передеплоя
let _gt: Record<string, [string, string]> = {};
let _gtAt = 0;
async function giftTypes(): Promise<Record<string, [string, string]>> {
  if (Date.now() - _gtAt < 60000 && Object.keys(_gt).length) return _gt;
  const { data } = await db.from("gift_types").select("kind, emoji, title").order("sort");
  if (data?.length) { _gt = Object.fromEntries(data.map((r: any) => [r.kind, [r.emoji, r.title]])); _gtAt = Date.now(); }
  return _gt;
}
// анти-чит: одинаковые правила с клиентами
const AC = { minMin: 1, maxMin: 240, minSpeed: 0.5, maxSpeed: 20, maxIncline: 15, dayMin: 300, dayCount: 6, lateDays: 3 };
// v1.420: силовые — подходы × повторы (у планки подходы × секунды, у гантелей ещё вес); те же правила в клиентах
const STR: Record<string, { per: "reps" | "secs"; max: number; xp: number }> = {
  pushup: { per: "reps", max: 200, xp: 0.5 }, squat: { per: "reps", max: 300, xp: 0.35 },
  pullup: { per: "reps", max: 100, xp: 1.2 }, plank: { per: "secs", max: 900, xp: 1 / 6 },
  dumbbell: { per: "reps", max: 100, xp: 0.3 }, burpee: { per: "reps", max: 100, xp: 1.0 },
  barbell: { per: "reps", max: 100, xp: 0.35 }, abs: { per: "reps", max: 300, xp: 0.3 },   // v1.451
};
// v1.421: по времени — велосипед (скорость по желанию, до 45 км/ч) и растяжка/йога (без скорости)
const TIME: Record<string, { xp: number; maxSpeed: number }> = { bike: { xp: 0.9, maxSpeed: 45 }, yoga: { xp: 0.6, maxSpeed: 0 },
  jumprope: { xp: 1.1, maxSpeed: 0 }, stepper: { xp: 0.8, maxSpeed: 0 }, swim: { xp: 1.0, maxSpeed: 0 } };   // v1.451
const KG_ACTS = new Set(["dumbbell", "barbell"]);   // силовые с весом

/* ---------- v1.1062: свои активности ----------
   Определение — запись синка kind = 'cact' (id c<tg>_<n>), данные: { name, icon, color, tpl, inten, cat, def, arch }.
   Тренировка со своей активностью (w.act = id) считается по шаблону; очки со сниженным коэффициентом и дневным потолком. */
type CTpl = { per?: "reps" | "secs"; max: number; xp: number; kg?: boolean; time?: boolean };
const CACT_TPL: Record<string, CTpl> = {
  reps: { per: "reps", max: 100, xp: 0.25 },
  rw: { per: "reps", max: 100, xp: 0.25, kg: true },
  hold: { per: "secs", max: 600, xp: 0.125 },
  time: { time: true, max: 240, xp: 0.5 },
};
const CACT_DAY_XP = 60;                  // очков в день от своих активностей, не больше
const CACT_FREE = 1, CACT_PRO = 5;
const CACT_ICONS = new Set(("run steps bike swim jumprope stepper burpee dumbbell barbell kettle plate squat pushup pullup plank abs yoga sneaker " +
  "ball basketball volleyball tennis baseball rugby bowling racket shuttle hockey bow sword flag cone skateboard scooter helmet whistle " +
  "skate snowboard surf wave oar snow drop mountain leaf sun moon paw tent backpack compass fish bottle route " +
  "punchbag kick dance lotus stopwatch watch apple shaker heart pulse flame bolt target trophy medal sparkle hourglass note").split(" "));
const CACT_CATS = new Set(["Кардио", "Силовые", "Гибкость"]);
const CACT_BAD = /(х[уy]й|пизд|еб[аыуо]н|ебат|бля[дт]|сук[аи]|муд[аи]к|гандон|fuck|shit|bitch|cunt|nigg|https?:|www\.|t\.me|@)/i;
const cactIdOk = (id: string, tgId?: number) => tgId ? id.startsWith(`c${tgId}_`) && /^c\d{4,12}_\d{1,6}$/.test(id) : /^c\d{4,12}_\d{1,6}$/.test(id);
const cactNameErr = (n: unknown) => {
  const t = typeof n === "string" ? n.trim() : "";
  if (t.length < 2 || t.length > 18) return "Название — от 2 до 18 символов";
  if (CACT_BAD.test(t)) return "Такое название нельзя использовать";
  return "";
};
// определение, очищенное до известных полей, либо null
function cactClean(d: any) {
  if (!d || typeof d !== "object" || cactNameErr(d.name) || !CACT_TPL[d.tpl] || !CACT_ICONS.has(d.icon)) return null;
  if (!(typeof d.color === "string" && (/^#[0-9a-fA-F]{6}$/.test(d.color) || /^hsl\(\d{1,3} 68% 72%\)$/.test(d.color)))) return null;
  const inten = Number(d.inten);
  if (!(inten === 0 || inten === 1 || inten === 2)) return null;
  const def = d.def && typeof d.def === "object" ? d.def : {};
  const num = (v: any, lo: number, hi: number, dflt: number) => { const x = Number(v); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : dflt; };
  return { name: String(d.name).trim(), icon: d.icon, color: d.color, tpl: d.tpl, inten,
    cat: CACT_CATS.has(d.cat) ? d.cat : "Силовые", arch: !!d.arch,
    def: { min: num(def.min, 1, 240, 30), sets: Math.round(num(def.sets, 1, 20, 3)), reps: Math.round(num(def.reps, 1, 100, 12)),
      kg: num(def.kg, 0, 150, 20), secs: Math.round(num(def.secs, 5, 600, 45)) } };
}
// карта «id активности → шаблон» из записей пользователя
function custFrom(recs: any[]): Record<string, CTpl> {
  const m: Record<string, CTpl> = {};
  for (const r of recs) if (r.kind === "cact" && !r.deleted) { const t = CACT_TPL[r.data?.tpl]; if (t && cactIdOk(String(r.id))) m[String(r.id)] = t; }
  return m;
}
// описания «как у STR / TIME» для обычных и своих активностей
const strDef = (act: string, cx: Record<string, CTpl>) => STR[act] ?? (cx[act]?.per ? { per: cx[act].per!, max: cx[act].max, xp: cx[act].xp } : undefined);
const timeDef = (act: string, cx: Record<string, CTpl>) => TIME[act] ?? (cx[act]?.time ? { xp: cx[act].xp, maxSpeed: 0 } : undefined);
const kgAct = (act: string, cx: Record<string, CTpl>) => KG_ACTS.has(act) || !!cx[act]?.kg;
// v1.421: подходы могут быть разными — список sl [12, 10, 8]; иначе sets × reps
function strTotal(w: any, cx: Record<string, CTpl> = {}) {
  const st = strDef(w.act, cx);
  if (!st) return 0;
  if (Array.isArray(w.sl) && w.sl.length) return w.sl.reduce((a: number, x: any) => a + (Number(x) || 0), 0);
  return (Number(w.sets) || 0) * (Number(st.per === "reps" ? w.reps : w.secs) || 0);
}
const MAX_SETS = 20;
const MAX_KG = 150;
const RESERVED = new Set(["admin", "voob", "steps", "support", "bgashev_admin", "god", "moderator", "system"]);

const enc = new TextEncoder();
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
const fail = (msg: string, status = 400) => json({ error: msg }, status);
const noSession = () => fail("Сессия недействительна — войди заново", 401);

const hex = (b: ArrayBuffer | Uint8Array) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

async function hmac(key: string | Uint8Array<ArrayBuffer>, msg: string): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey(
    "raw", typeof key === "string" ? enc.encode(key) : key,
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}
const sha256 = async (s: string) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));

function randomToken(bytes = 32): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function randomCode(len = 12): string {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const b = crypto.getRandomValues(new Uint8Array(len));
  return [...b].map((x) => A[x % A.length]).join("");
}
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
const webhookSecret = async () => (await sha256("steps-webhook:" + BOT_TOKEN)).slice(0, 48);

async function tg(method: string, payload: Record<string, unknown>) {
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
  });
  return await r.json();
}

type TgUser = { id: number; first_name?: string; username?: string };

async function upsertUser(u: TgUser) {
  await db.from("users").upsert({
    tg_id: u.id, first_name: u.first_name ?? null, username: u.username ?? null,
    last_seen: new Date().toISOString(),
  }, { onConflict: "tg_id" });
}
async function createSession(tgId: number, device: string) {
  const token = randomToken();
  const { error } = await db.from("sessions").insert({ token_hash: await sha256(token), tg_id: tgId, device });
  if (error) throw error;
  return token;
}
async function sessionUser(token: unknown): Promise<number | null> {
  if (typeof token !== "string" || token.length < 20) return null;
  const h = await sha256(token);
  const { data } = await db.from("sessions").select("tg_id").eq("token_hash", h).maybeSingle();
  if (!data) return null;
  db.from("sessions").update({ last_seen: new Date().toISOString() }).eq("token_hash", h).then(() => {});
  return data.tg_id as number;
}
async function userInfo(tgId: number) {
  const { data } = await db.from("users").select("tg_id, first_name, username, handle").eq("tg_id", tgId).maybeSingle();
  return data ?? { tg_id: tgId };
}

async function verifyInitData(initData: string): Promise<TgUser | null> {
  const p = new URLSearchParams(initData);
  const hash = p.get("hash");
  if (!hash) return null;
  p.delete("hash");
  const check = [...p.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = await hmac("WebAppData", BOT_TOKEN);
  if (!safeEqual(hex(await hmac(secret, check)), hash)) return null;
  const authDate = Number(p.get("auth_date") ?? 0);
  if (!authDate || Date.now() / 1000 - authDate > INITDATA_MAX_AGE) return null;
  try { const u = JSON.parse(p.get("user") ?? "null"); return u && u.id ? u : null; } catch { return null; }
}

const DAY = 86400000;
const dnum = (iso: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
  return m ? Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3]) / DAY) : null;
};
const fmtCode = (c: string) => c.slice(0, 4) + "-" + c.slice(4);
const normCode = (c: unknown) => String(c ?? "").toUpperCase().replace(/STEPS/g, "").replace(/[^A-Z0-9]/g, "");
const openBtnMk = () => ({ inline_keyboard: [[{ text: "Открыть VOOB", web_app: { url: APP_URL } }]] });
const HANDLE_RE = /^[A-Za-z][A-Za-z0-9_]{2,19}$/;
const normHandle = (h: unknown) => String(h ?? "").trim().replace(/^@+/, "");

async function myCode(tgId: number): Promise<string> {
  const { data } = await db.from("users").select("friend_code").eq("tg_id", tgId).maybeSingle();
  if (data?.friend_code) return data.friend_code;
  for (let i = 0; i < 6; i++) {
    const code = randomCode(8);
    const { error } = await db.from("users").update({ friend_code: code }).eq("tg_id", tgId);
    if (!error) return code;
  }
  throw new Error("friend_code");
}
let _botName = "";
async function botName() {
  if (_botName) return _botName;
  const me = await tg("getMe", {});
  _botName = me?.result?.username ?? "voobkz_bot";
  return _botName;
}
const shareLink = async (handle: string) => `https://t.me/${await botName()}/VOOB?startapp=u_${handle}`;
const displayName = (u: any) => u?.first_name || (u?.handle ? "@" + u.handle : u?.username ? "@" + u.username : "Друг");

async function friendIds(id: number): Promise<number[]> {
  const { data } = await db.from("friends").select("b").eq("a", id);
  return (data ?? []).map((x: any) => x.b);
}
async function areFriends(a: number, b: number) {
  const { data } = await db.from("friends").select("a").eq("a", a).eq("b", b).maybeSingle();
  return !!data;
}
async function friendCount(id: number) {
  const { count } = await db.from("friends").select("a", { count: "exact", head: true }).eq("a", id);
  return count ?? 0;
}
async function makeFriends(a: number, b: number) {
  const { error } = await db.from("friends").upsert([{ a, b }, { a: b, b: a }], { onConflict: "a,b" });
  if (error) throw error;
  await db.from("friend_requests").delete().or(`and(from_id.eq.${a},to_id.eq.${b}),and(from_id.eq.${b},to_id.eq.${a})`);
}
function notify(to: number, text: string) {
  tg("sendMessage", { chat_id: to, text, reply_markup: openBtnMk() }).catch(() => {});
}

async function linkFriends(me: number, code: string) {
  const c = normCode(code);
  if (c.length < 6) return { status: "nocode" };
  const { data: owner } = await db.from("users").select("tg_id, first_name, username, handle").eq("friend_code", c).maybeSingle();
  if (!owner) return { status: "nocode" };
  if (owner.tg_id === me) return { status: "self", owner };
  if (await areFriends(me, owner.tg_id)) return { status: "already", owner };
  if ((await friendCount(me)) >= MAX_FRIENDS || (await friendCount(owner.tg_id)) >= MAX_FRIENDS) return { status: "limit", owner };
  await makeFriends(me, owner.tg_id);
  notify(owner.tg_id, `🎉 ${displayName(await userInfo(me))} теперь твой друг в VOOB!\n\nСмотри успехи друг друга в разделе «Друзья».`);
  return { status: "ok", owner };
}

/* ---------- PRO: подписка за Telegram Stars ---------- */
async function proPlans(onlyActive = true) {
  let q = db.from("pro_plans").select("plan, title, stars, days, first_bonus_days, active").order("sort");
  if (onlyActive) q = q.eq("active", true);
  const { data } = await q;
  return data ?? [];
}
/* ---------- М6: заморозка PRO ----------
   Пауза = until сдвигается на «сейчас», остаток хранится в frozen_left_ms.
   Так остальные функции (значки, лента, промокоды) сами считают человека не-PRO. */
const freezeDaysFor = (plan: string | null) => plan === "year" ? 30 : plan === "month" ? 7 : 0;
const SUB_COLS = "until, plan, bonus_used, frozen_at, frozen_until, frozen_left_ms, freeze_used_at";
async function doUnfreeze(tgId: number, row: any, auto: boolean) {
  const base = Math.max(row.until ? new Date(row.until).getTime() : 0, Date.now());
  const until = new Date(base + Math.max(0, Number(row.frozen_left_ms ?? 0))).toISOString();
  const upd = { until, frozen_at: null, frozen_until: null, frozen_left_ms: null, updated_at: new Date().toISOString() };
  await db.from("pro_subs").update(upd).eq("tg_id", tgId).not("frozen_at", "is", null);
  if (auto) tg("sendMessage", { chat_id: tgId, parse_mode: "HTML", reply_markup: openBtnMk(),
    text: `☀️ Пауза закончилась — всё в VOOB снова открыто. С возвращением!` }).catch(() => {});
  return { ...row, ...upd };
}
async function doFreeze(tgId: number, row: any) {
  const now = Date.now();
  const left = Math.max(0, new Date(row.until).getTime() - now);
  const to = new Date(now + freezeDaysFor(row.plan) * DAY).toISOString();
  await db.from("pro_subs").update({ until: new Date(now).toISOString(), frozen_at: new Date(now).toISOString(), frozen_until: to,
    frozen_left_ms: left, freeze_used_at: new Date(now).toISOString(), updated_at: new Date(now).toISOString() })
    .eq("tg_id", tgId).is("frozen_at", null);
  return to;
}
async function freezeUsed(tgId: number, usedAt: string | null) {
  if (!usedAt) return false;
  const { count } = await db.from("pro_payments").select("id", { count: "exact", head: true })
    .eq("tg_id", tgId).gt("created_at", usedAt).is("refunded_at", null);
  return !count;                                  // новая оплата открывает заморозку заново
}
const DELETE_GRACE_DAYS = 7;
async function isLocked(tgId: number) {            // заморозка PRO или удаление аккаунта в ожидании — только просмотр
  const [{ data: s }, { data: u }] = await Promise.all([db.from("pro_subs").select("frozen_at").eq("tg_id", tgId).maybeSingle(),
    db.from("users").select("delete_at").eq("tg_id", tgId).maybeSingle()]);
  return !!s?.frozen_at || !!u?.delete_at;
}
async function deactivatedSet(ids: number[]) {
  if (!ids.length) return new Set<number>();
  const { data } = await db.from("users").select("tg_id").in("tg_id", ids).not("delete_at", "is", null);
  return new Set<number>((data ?? []).map((x: any) => x.tg_id));
}
async function purgeDue() {                        // отложенное удаление: срок вышел — стираем окончательно
  const { data } = await db.from("users").select("tg_id").lt("delete_at", new Date().toISOString()).limit(20);
  for (const u of data ?? []) {
    const { error } = await db.rpc("delete_account", { p_tg: u.tg_id });
    if (error) { console.error(error); continue; }
    tg("sendMessage", { chat_id: u.tg_id, text: "Аккаунт VOOB удалён окончательно. Если захочешь вернуться — просто открой приложение, начнёшь с чистого листа. Спасибо, что был с нами 💛" }).catch(() => {});
  }
}
async function isFrozen(tgId: number) {
  const { data } = await db.from("pro_subs").select("frozen_at").eq("tg_id", tgId).maybeSingle();
  return !!data?.frozen_at;
}
async function proStatus(tgId: number) {
  let { data } = await db.from("pro_subs").select(SUB_COLS).eq("tg_id", tgId).maybeSingle();
  if (data?.frozen_at && data.frozen_until && new Date(data.frozen_until).getTime() <= Date.now()) data = await doUnfreeze(tgId, data, true);
  const frozen = !!data?.frozen_at;
  const until = data?.until ? new Date(data.until) : null;
  const active = !frozen && !!until && until.getTime() > Date.now();
  const plans = (await proPlans()).map((p: any) => ({ plan: p.plan, title: p.title, stars: p.stars, days: p.days,
    bonus_days: data?.bonus_used ? 0 : p.first_bonus_days }));
  const fd = freezeDaysFor(data?.plan ?? null);
  const canFreeze = active && fd > 0 && !(await freezeUsed(tgId, data?.freeze_used_at ?? null));
  const { data: du } = await db.from("users").select("delete_at").eq("tg_id", tgId).maybeSingle();
  const leftMs = frozen ? Number(data.frozen_left_ms ?? 0) : active ? until!.getTime() - Date.now() : 0;
  return { active, frozen, until: until ? until.toISOString() : null, plan: data?.plan ?? null,
    days_left: Math.ceil(leftMs / DAY), plans, del_at: du?.delete_at ?? null,
    frozen_until: frozen ? data.frozen_until : null, freeze_days: fd, can_freeze: canFreeze,
    freeze_used: !!data?.freeze_used_at && !canFreeze && !frozen && fd > 0 };
}
const fmtRu = (iso: string) => { const d = new Date(iso); return `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${d.getUTCFullYear()}`; };

async function routeProStatus(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  return json(await proStatus(me));
}

async function routeProInvoice(body: any) {
  return fail("Покупок в VOOB больше нет — всё открыто бесплатно", 410);   // v1.1285
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const plan = String(body?.plan ?? "");
  const p = (await proPlans()).find((x: any) => x.plan === plan);
  if (!p) return fail("Неизвестный тариф");
  if (await isLocked(me)) return fail("Оплата недоступна, пока подписка заморожена или аккаунт ждёт удаления", 423);
  const to = Number(body?.for ?? 0);
  if (to) {                                                  // v1.429: PRO в подарок другу
    if (to === me || !(await areFriends(me, to))) return fail("Дарить можно только друзьям", 403);
    const fu = await userInfo(to) as any;
    const r = await tg("createInvoiceLink", {
      title: `PRO в подарок · ${p.days} дн.`.slice(0, 32),
      description: `VOOB PRO для ${displayName(fu)} на ${p.days} дн. Друг получит подарок «VOOB PRO» и все возможности подписки.`.slice(0, 255),
      payload: `pro:${plan}:${me}:${to}`, provider_token: "", currency: "XTR", prices: [{ label: p.title, amount: p.stars }],
    });
    if (!r?.ok) return fail("Не удалось создать счёт: " + (r?.description ?? "Telegram"), 502);
    return json({ link: r.result, plan, stars: p.stars, days: p.days, for: to });
  }
  const st = await proStatus(me);
  const bonus = st.plans.find((x: any) => x.plan === plan)?.bonus_days ?? 0;
  const desc = `PRO на ${p.days} дн.` + (bonus ? ` + ${bonus} дн. в подарок за первую подписку` : "") +
    ". Расширенная статистика, рамки, фоны, значки и другое.";
  const r = await tg("createInvoiceLink", {
    title: p.title, description: desc.slice(0, 255), payload: `pro:${plan}:${me}`,
    provider_token: "", currency: "XTR", prices: [{ label: p.title, amount: p.stars }],
  });
  if (!r?.ok) return fail("Не удалось создать счёт: " + (r?.description ?? "Telegram"), 502);
  return json({ link: r.result, plan, stars: p.stars, days: p.days, bonus_days: bonus });
}

// ---------- Магазин: рамки и фоны за ⭐ навсегда
const SHOP_RE = /^[a-z0-9]{3,16}$/;
async function shopPrices(): Promise<Record<string, number>> {
  const { data } = await db.from("shop_prices").select("kind, stars");
  const o: Record<string, number> = {};
  for (const r of data ?? []) o[(r as any).kind] = Number((r as any).stars);
  return o;
}
// есть ли у человека предмет (комплект считается, если есть и рамка, и фон)
// v1.883: PRO-игры за ⭐ навсегда: «game» — одна игра, «games» — все сразу (item = all)
const SHOP_GAMES = new Set(["tile", "slice", "memo", "aim", "jump", "dart", "bike", "spk", "zig", "road", "snake", "dunk", "hit"]);
async function shopHas(tg: number, kind: string, item: string) {
  if (kind === "game" || kind === "games") {
    const { data: g } = await db.from("shop_owned").select("kind, item").eq("tg_id", tg).in("kind", ["game", "games"]).is("refunded_at", null);
    return (g ?? []).some((r: any) => r.kind === "games" || (kind === "game" && r.item === item));
  }
  const { data } = await db.from("shop_owned").select("kind").eq("tg_id", tg).eq("item", item).is("refunded_at", null);
  const k = new Set((data ?? []).map((r: any) => r.kind));
  return kind === "kit" ? k.has("kit") || (k.has("frame") && k.has("bg")) : k.has(kind) || k.has("kit");
}
async function routeShopStatus(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const [pr, { data }] = await Promise.all([shopPrices(), db.from("shop_owned").select("kind, item").eq("tg_id", me).is("refunded_at", null)]);
  return json({ prices: pr, gifts: true, owned: (data ?? []).map((r: any) => `${r.kind}:${r.item}`) });
}
async function routeShopInvoice(body: any) {
  return fail("Покупок в VOOB больше нет — всё уже открыто бесплатно", 410);   // v1.1285
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const kind = String(body?.kind ?? ""); let item = String(body?.item ?? "");
  if (kind === "sfz") {                                      // v1.1073: запасная заморозка серии — покупается много раз, у каждой покупки свой код
    if (Number(body?.for ?? 0)) return fail("Заморозку нельзя подарить");
    if ((await sfzExtra(me)) >= SFZ_EXTRA_MAX) return fail(`Запас заморозок уже полный (${SFZ_EXTRA_MAX})`, 409);
    item = "z" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  }
  if (!["frame", "bg", "kit", "game", "games", "sfz"].includes(kind) || !SHOP_RE.test(item)) return fail("Неизвестный предмет");
  if (kind === "game" && !SHOP_GAMES.has(item)) return fail("Неизвестная игра");
  if (kind === "games" && item !== "all") return fail("Неизвестный предмет");
  if (await isLocked(me)) return fail("Оплата недоступна, пока подписка заморожена или аккаунт ждёт удаления", 423);
  const stars = (await shopPrices())[kind];
  if (!stars) return fail("Цена не задана", 500);
  const to = Number(body?.for ?? 0);                         // v1.792: подарок другу
  if (to) {
    if (to === me || !(await areFriends(me, to))) return fail("Дарить можно только друзьям", 403);
    if ((await deactivatedSet([to])).size) return fail("Пользователь недоступен", 404);
  }
  if (await shopHas(to || me, kind, item)) return fail(to ? "Это уже есть у друга" : "Это уже у тебя", 409);
  const what = kind === "frame" ? "Рамка для аватарки" : kind === "kit" ? "Комплект: рамка и фон" : kind === "game" ? "Игра в VOOB" : kind === "games" ? "Все PRO-игры VOOB" : kind === "sfz" ? "Заморозка серии" : "Фон профиля";
  const title = to ? (kind === "frame" ? "Подарок: рамка для друга" : kind === "kit" ? "Подарок: комплект" : kind === "game" ? "Подарок: игра для друга" : kind === "games" ? "Подарок: все PRO-игры" : "Подарок: фон для друга") : what;
  const fu = to ? await userInfo(to) as any : null;
  const r = await tg("createInvoiceLink", {
    title, description: (kind === "sfz" ? "Запасная заморозка: сама закроет один пропущенный день, и серия не прервётся. Копится в запасе." : to ? `${what}${kind === "game" || kind === "games" ? "" : " в VOOB"} для ${displayName(fu)}. Останется у друга навсегда.` : kind === "game" || kind === "games" ? `${what}: играй между подходами и в разделе «Игры». Остаётся у тебя навсегда, без подписки.` : `${what} в VOOB. Остаётся у тебя навсегда.`).slice(0, 255),
    payload: to ? `shop:${kind}:${item}:${me}:${to}` : `shop:${kind}:${item}:${me}`,
    provider_token: "", currency: "XTR", prices: [{ label: title, amount: stars }],
  });
  if (!r?.ok) return fail("Не удалось создать счёт: " + (r?.description ?? "Telegram"), 502);
  return json({ link: r.result, kind, item, stars, for: to || undefined });
}
// купленные рамки и фоны людей из списка: показываем то, что выбрано в настройках и куплено (PRO считает клиент и voob-extra)
async function routeShopLooks(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const ids = [...new Set((Array.isArray(body?.ids) ? body.ids : []).map(Number).filter((x: number) => x > 0))].slice(0, 300) as number[];
  if (!ids.length) return json({ bgs: {}, frs: {} });
  const [{ data: own }, { data: st }] = await Promise.all([
    db.from("shop_owned").select("tg_id, kind, item").in("tg_id", ids).is("refunded_at", null),
    db.from("records").select("tg_id, data, deleted").eq("kind", "meta").eq("id", "settings").in("tg_id", ids),
  ]);
  const have = new Set<string>();
  for (const r of own ?? []) {
    const o = r as any;
    if (o.kind === "kit") { have.add(`${o.tg_id}:frame:${o.item}`); have.add(`${o.tg_id}:bg:${o.item}`); } else have.add(`${o.tg_id}:${o.kind}:${o.item}`);
  }
  const bgs: Record<string, string> = {}, frs: Record<string, string> = {};
  for (const r of st ?? []) {
    const id = Number((r as any).tg_id), d = (r as any).deleted ? null : (r as any).data;
    if (typeof d?.bg === "string" && have.has(`${id}:bg:${d.bg}`)) bgs[id] = d.bg;
    if (typeof d?.frame === "string" && have.has(`${id}:frame:${d.frame}`)) frs[id] = d.frame;
  }
  return json({ bgs, frs });
}
function parseShopPayload(s: string) {
  const m = /^shop:(frame|bg|kit|game|games|sfz):([a-z0-9]{3,16}):(\d+)(?::(\d+))?$/.exec(s || "");
  return m ? { kind: m[1], item: m[2], tg: Number(m[3]), to: m[4] ? Number(m[4]) : 0 } : null;
}

function parseProPayload(s: string) {
  const m = /^pro:([a-z]+):(\d+)(?::(\d+))?$/.exec(s || "");
  return m ? { plan: m[1], tg: Number(m[2]), to: m[3] ? Number(m[3]) : 0 } : null;
}
async function onPreCheckout(q: any) {
  const sh = parseShopPayload(q.invoice_payload);
  if (sh) {
    const price = (await shopPrices())[sh.kind];
    const ok = !!price && sh.tg === q.from?.id && q.currency === "XTR" && q.total_amount === price && !(await isFrozen(sh.tg))
      && (!sh.to || (await areFriends(sh.tg, sh.to) && !(await shopHas(sh.to, sh.kind, sh.item)))) && (sh.to || !(await shopHas(sh.tg, sh.kind, sh.item)));
    await tg("answerPreCheckoutQuery", ok ? { pre_checkout_query_id: q.id, ok: true }
      : { pre_checkout_query_id: q.id, ok: false, error_message: "Счёт устарел — открой Магазин в VOOB ещё раз." });
    return;
  }
  const pl = parseProPayload(q.invoice_payload);
  const p = pl ? (await proPlans()).find((x: any) => x.plan === pl.plan) : null;
  const ok = !!(pl && p && pl.tg === q.from?.id && q.currency === "XTR" && q.total_amount === p.stars)
    && (!pl!.to || await areFriends(pl!.tg, pl!.to))
    && !(await isFrozen(pl!.tg)) && !(pl!.to && await isFrozen(pl!.to));
  await tg("answerPreCheckoutQuery", ok ? { pre_checkout_query_id: q.id, ok: true }
    : { pre_checkout_query_id: q.id, ok: false, error_message: "Счёт устарел — открой оплату в VOOB ещё раз." });
}
async function onPaid(msg: any) {
  const sp = msg.successful_payment;
  const sh = parseShopPayload(sp.invoice_payload);
  if (sh) {
    if (sp.currency !== "XTR" || sh.tg !== msg.from.id) {
      if (ADMIN_TG_ID) tg("sendMessage", { chat_id: ADMIN_TG_ID, text: `⚠️ Странный платёж (магазин): ${JSON.stringify(sp).slice(0, 900)}` }).catch(() => {});
      return;
    }
    await upsertUser(msg.from);
    const owner = sh.to || msg.from.id;
    const { data, error } = await db.rpc("shop_apply_payment", { p_tg: owner, p_kind: sh.kind, p_item: sh.item,
      p_charge: sp.telegram_payment_charge_id, p_stars: sp.total_amount });
    if (error) {
      console.error(error);
      if (ADMIN_TG_ID) tg("sendMessage", { chat_id: ADMIN_TG_ID, text: `❌ Покупка не записана (${msg.from.id} ${sh.kind}:${sh.item}): ${error.message}\ncharge: ${sp.telegram_payment_charge_id}` }).catch(() => {});
      await tg("sendMessage", { chat_id: msg.chat.id, text: "Оплата прошла, но предмет не успел появиться. Напиши /paysupport — разберёмся." });
      return;
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (row?.dup) return;
    const word = sh.kind === "frame" ? "Рамка" : sh.kind === "kit" ? "Комплект" : sh.kind === "game" ? "Игра" : sh.kind === "games" ? "Все игры" : "Фон";
    if (sh.kind === "sfz") {                                 // v1.1073: запасная заморозка серии
      await tg("sendMessage", { chat_id: msg.chat.id, text: "❄ Готово! Запасная заморозка в запасе. Пропустишь день — она сама спасёт серию.", reply_markup: openBtnMk() });
      if (ADMIN_TG_ID) tg("sendMessage", { chat_id: ADMIN_TG_ID, text: `❄ Заморозка серии · ${sp.total_amount}⭐\n(id ${msg.from.id})\ncharge: ${sp.telegram_payment_charge_id}` }).catch(() => {});
      return;
    }
    if (sh.to) {                                             // v1.792: подарок другу
      await db.from("shop_owned").update({ payer_id: msg.from.id }).eq("charge_id", sp.telegram_payment_charge_id);
      const fu = await userInfo(sh.to) as any, me = await userInfo(msg.from.id) as any;
      await tg("sendMessage", { chat_id: msg.chat.id, text: `🎁 Готово! ${displayName(fu)} получит подарок: ${word.toLowerCase()} в VOOB навсегда.\n\nСпасибо за щедрость 💛`, reply_markup: openBtnMk() });
      const acc = sh.kind === "frame" ? "рамку" : sh.kind === "kit" ? "комплект" : sh.kind === "game" ? "игру" : sh.kind === "games" ? "все PRO-игры" : "фон";
      notify(sh.to, `🎁 ${displayName(me)} дарит тебе ${acc} в VOOB!\n\n${sh.kind === "game" || sh.kind === "games" ? "Открой раздел «Игры» — подарок уже там." : "Открой Персонализацию, чтобы применить подарок."}`);
      if (ADMIN_TG_ID) tg("sendMessage", { chat_id: ADMIN_TG_ID, text: `🎁 Магазин-подарок · ${sh.kind}:${sh.item} · ${sp.total_amount}⭐\n${displayName(me)} (id ${msg.from.id}) → ${displayName(fu)} (id ${sh.to})\ncharge: ${sp.telegram_payment_charge_id}` }).catch(() => {});
      return;
    }
    await tg("sendMessage", { chat_id: msg.chat.id, text: `✨ Готово! ${word} теперь твой навсегда. Открой VOOB и примени.`, reply_markup: openBtnMk() });
    if (ADMIN_TG_ID) {
      const u = await userInfo(msg.from.id) as any;
      tg("sendMessage", { chat_id: ADMIN_TG_ID, text: `🛍 Магазин · ${sh.kind}:${sh.item} · ${sp.total_amount}⭐\n${displayName(u)} (id ${msg.from.id})\ncharge: ${sp.telegram_payment_charge_id}` }).catch(() => {});
    }
    return;
  }
  const pl = parseProPayload(sp.invoice_payload);
  if (!pl || sp.currency !== "XTR" || pl.tg !== msg.from.id) {
    if (ADMIN_TG_ID) tg("sendMessage", { chat_id: ADMIN_TG_ID, text: `⚠️ Странный платёж: ${JSON.stringify(sp).slice(0, 900)}` }).catch(() => {});
    return;
  }
  await upsertUser(msg.from);
  if (pl.to) {                                               // v1.429: PRO в подарок другу
    const { data: gd, error: ge } = await db.rpc("pro_apply_gift", { p_to: pl.to, p_from: msg.from.id, p_plan: pl.plan,
      p_charge: sp.telegram_payment_charge_id, p_stars: sp.total_amount });
    if (ge) {
      console.error(ge);
      if (ADMIN_TG_ID) tg("sendMessage", { chat_id: ADMIN_TG_ID, text: `❌ PRO-подарок не записан (${msg.from.id} → ${pl.to}): ${ge.message}\ncharge: ${sp.telegram_payment_charge_id}` }).catch(() => {});
      await tg("sendMessage", { chat_id: msg.chat.id, text: "Оплата прошла, но подарок не успел дойти. Напиши /paysupport — разберёмся." });
      return;
    }
    const gr = Array.isArray(gd) ? gd[0] : gd;
    if (gr?.dup) return;
    const fu = await userInfo(pl.to) as any, me = await userInfo(msg.from.id) as any;
    await tg("sendMessage", { chat_id: msg.chat.id, text: `🎁 Готово! ${displayName(fu)} получит VOOB PRO до ${fmtRu(gr.until)}.\n\nСпасибо за щедрость 💛`, reply_markup: openBtnMk() });
    notify(pl.to, `👑 ${displayName(me)} дарит тебе VOOB PRO!\n\nПодписка действует до ${fmtRu(gr.until)}. Открой VOOB, чтобы забрать подарок.`);
    if (ADMIN_TG_ID) tg("sendMessage", { chat_id: ADMIN_TG_ID, text: `🎁 PRO-подарок · ${pl.plan} · ${sp.total_amount}⭐\n${displayName(me)} (id ${msg.from.id}) → ${displayName(fu)} (id ${pl.to})\ncharge: ${sp.telegram_payment_charge_id}` }).catch(() => {});
    return;
  }
  const { data, error } = await db.rpc("pro_apply_payment", { p_tg: msg.from.id, p_plan: pl.plan,
    p_charge: sp.telegram_payment_charge_id, p_stars: sp.total_amount });
  if (error) {
    console.error(error);
    if (ADMIN_TG_ID) tg("sendMessage", { chat_id: ADMIN_TG_ID, text: `❌ Оплата не записана (${msg.from.id}): ${error.message}\ncharge: ${sp.telegram_payment_charge_id}` }).catch(() => {});
    await tg("sendMessage", { chat_id: msg.chat.id, text: "Оплата прошла, но PRO не успел включиться. Напиши /paysupport — разберёмся." });
    return;
  }
  const row = Array.isArray(data) ? data[0] : data;
  if (row?.dup) return;
  const bonus = row?.bonus ? `\n🎁 Плюс ${row.bonus} дн. в подарок за первую подписку.` : "";
  await tg("sendMessage", { chat_id: msg.chat.id,
    text: `👑 VOOB PRO включён!\n\nДействует до ${fmtRu(row.until)}.${bonus}\n\nСпасибо, что поддерживаешь VOOB 💛`, reply_markup: openBtnMk() });
  if (ADMIN_TG_ID) {
    const u = await userInfo(msg.from.id) as any;
    tg("sendMessage", { chat_id: ADMIN_TG_ID, text: `💰 PRO · ${pl.plan} · ${sp.total_amount}⭐\n${displayName(u)}${u.handle ? " @" + u.handle : ""} (id ${msg.from.id})\nдо ${fmtRu(row.until)}\ncharge: ${sp.telegram_payment_charge_id}` }).catch(() => {});
  }
}
// /refund <charge_id> — только админ: возвращает звёзды и отнимает оплаченные дни
async function adminRefund(chatId: number, charge: string) {
  const { data: so } = await db.from("shop_owned").select("*").eq("charge_id", charge).maybeSingle();
  if (so) {
    if (so.refunded_at) return tg("sendMessage", { chat_id: chatId, text: "Уже возвращён" });
    const rr = await tg("refundStarPayment", { user_id: so.payer_id ?? so.tg_id, telegram_payment_charge_id: charge });
    if (!rr?.ok) return tg("sendMessage", { chat_id: chatId, text: "Telegram: " + (rr?.description ?? "ошибка") });
    await db.from("shop_owned").update({ refunded_at: new Date().toISOString() }).eq("id", so.id);
    const rw = so.kind === "frame" ? "рамку" : so.kind === "kit" ? "комплект" : so.kind === "sfz" ? "заморозку серии" : "фон";
    notify(so.payer_id ?? so.tg_id, `↩️ Возврат ${so.stars}⭐ за ${rw} оформлен. Звёзды вернутся на баланс Telegram.`);
    if (so.payer_id && so.payer_id !== so.tg_id) notify(so.tg_id, `Подарок (${rw}) отозван: платёж был возвращён.`);
    return tg("sendMessage", { chat_id: chatId, text: `Возврат сделан: ${so.kind}:${so.item}, ${so.stars}⭐. Предмет отнят.` });
  }
  const { data: p } = await db.from("pro_payments").select("*").eq("charge_id", charge).maybeSingle();
  if (!p) return tg("sendMessage", { chat_id: chatId, text: "Платёж не найден" });
  if (p.refunded_at) return tg("sendMessage", { chat_id: chatId, text: "Уже возвращён" });
  const r = await tg("refundStarPayment", { user_id: p.payer_id ?? p.tg_id, telegram_payment_charge_id: charge });
  if (!r?.ok) return tg("sendMessage", { chat_id: chatId, text: "Telegram: " + (r?.description ?? "ошибка") });
  await db.from("pro_payments").update({ refunded_at: new Date().toISOString() }).eq("id", p.id);
  const { data: s } = await db.from("pro_subs").select("until").eq("tg_id", p.tg_id).maybeSingle();
  if (s?.until) {
    const nu = new Date(new Date(s.until).getTime() - (p.days + p.bonus_days) * DAY).toISOString();
    await db.from("pro_subs").update({ until: nu, updated_at: new Date().toISOString() }).eq("tg_id", p.tg_id);
  }
  notify(p.tg_id, `↩️ Возврат ${p.stars}⭐ за VOOB PRO оформлен.`);
  return tg("sendMessage", { chat_id: chatId, text: `Готово: возвращено ${p.stars}⭐, PRO уменьшен на ${p.days + p.bonus_days} дн.` });
}


/* ---------- Платежи и возвраты (v1.797) ---------- */
const REFUND_WINDOW_H = 48, REFUND_PRO_GAP_DAYS = 90, REFUND_YEAR_FLAG = 3;
const RF_REASONS: Record<string, string> = { nofx: "Оплата прошла, но не появилось или не работает", mistake: "Оплатил по ошибке", other: "Другое" };
async function ensureCallbacks() {
  try {
    const wi = await tg("getWebhookInfo", {});
    const have: string[] = wi?.result?.allowed_updates ?? [];
    if (wi?.result?.url && !have.includes("callback_query"))
      await tg("setWebhook", { url: wi.result.url, secret_token: await webhookSecret(), allowed_updates: ["message", "pre_checkout_query", "callback_query"] });
  } catch { /* не критично */ }
}
async function routePayments(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const [{ data: pp }, { data: sp }, { data: rq }] = await Promise.all([
    db.from("pro_payments").select("charge_id, plan, stars, days, bonus_days, created_at, refunded_at, tg_id, payer_id").or(`tg_id.eq.${me},payer_id.eq.${me}`).order("created_at", { ascending: false }).limit(60),
    db.from("shop_owned").select("charge_id, kind, item, stars, created_at, refunded_at, tg_id, payer_id").or(`tg_id.eq.${me},payer_id.eq.${me}`).order("created_at", { ascending: false }).limit(60),
    db.from("refund_requests").select("charge_id, status, created_at").eq("tg_id", me).order("created_at", { ascending: false }).limit(120),
  ]);
  const lastRq = new Map<string, string>();
  for (const r of rq ?? []) if (!lastRq.has((r as any).charge_id)) lastRq.set((r as any).charge_id, (r as any).status);
  const rows: any[] = [];
  const mk = (src: string, r: any, extra: any) => {
    const payer = r.payer_id ?? r.tg_id, mine = payer === me, age = Date.now() - new Date(r.created_at).getTime();
    const rs = lastRq.get(r.charge_id);
    const status = r.refunded_at ? "refunded" : rs === "pending" ? "pending" : rs === "rejected" ? "rejected" : "paid";
    rows.push({ src, charge: r.charge_id, stars: r.stars, at: r.created_at, status, mine, gift: r.tg_id !== payer ? (mine ? "sent" : "got") : null,
      in_window: age <= REFUND_WINDOW_H * 3600000, can: mine && status === "paid" || (mine && status === "rejected"), ...extra });
  };
  for (const r of pp ?? []) mk("pro", r, { plan: (r as any).plan, days: (r as any).days });
  for (const r of sp ?? []) mk("shop", r, { kind: (r as any).kind, item: (r as any).item });
  rows.sort((a, b) => (a.at < b.at ? 1 : -1));
  const spent = rows.filter((x) => x.mine && x.status !== "refunded").reduce((a, x) => a + (Number(x.stars) || 0), 0);
  return json({ items: rows, spent, window_h: REFUND_WINDOW_H, pro_until: (await proStatus(me)).active ? (await proStatus(me)).until : null });
}
async function routeRefundRequest(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const charge = String(body?.charge ?? ""), reason = String(body?.reason ?? ""), note = String(body?.note ?? "").trim().slice(0, 500);
  if (!RF_REASONS[reason] || !charge) return fail("Неверная заявка");
  const [{ data: pr }, { data: so }] = await Promise.all([
    db.from("pro_payments").select("*").eq("charge_id", charge).maybeSingle(),
    db.from("shop_owned").select("*").eq("charge_id", charge).maybeSingle(),
  ]);
  const rec: any = pr ?? so, src = pr ? "pro" : "shop";
  if (!rec) return fail("Платёж не найден", 404);
  const payer = rec.payer_id ?? rec.tg_id;
  if (payer !== me) return fail("Вернуть платёж может только тот, кто его оплатил", 403);
  if (rec.refunded_at) return json({ status: "done" });
  const { data: open } = await db.from("refund_requests").select("id").eq("charge_id", charge).eq("status", "pending").maybeSingle();
  if (open) return json({ status: "pending" });
  const flags: string[] = [];
  const failure = reason === "nofx";
  const ageH = (Date.now() - new Date(rec.created_at).getTime()) / 3600000;
  if (!failure) {
    if (ageH > REFUND_WINDOW_H) return json({ status: "late", hours: REFUND_WINDOW_H });
    if (src === "pro") {
      const since = new Date(Date.now() - REFUND_PRO_GAP_DAYS * DAY).toISOString();
      const { count } = await db.from("pro_payments").select("id", { count: "exact", head: true }).or(`tg_id.eq.${me},payer_id.eq.${me}`).not("refunded_at", "is", null).gte("refunded_at", since);
      if (count) return json({ status: "limit", days: REFUND_PRO_GAP_DAYS });
    }
    if (src === "shop" && rec.payer_id && rec.payer_id !== rec.tg_id) {
      const { data: st } = await db.from("records").select("data, deleted").eq("tg_id", rec.tg_id).eq("kind", "meta").eq("id", "settings").maybeSingle();
      const d: any = st && !st.deleted ? st.data : null;
      if (d && (d.frame === rec.item || d.bg === rec.item)) return json({ status: "applied" });
    }
  } else flags.push("сбой: сроки и лимиты не проверялись");
  flags.push(`с оплаты ${Math.round(ageH)} ч`);
  if (src === "shop" && rec.kind === "sfz" && (await sfzExtra(rec.tg_id)) === 0) flags.push("заморозка уже потрачена");
  if (src === "shop" && !rec.payer_id || (src === "shop" && rec.payer_id === rec.tg_id)) {
    const { data: st } = await db.from("records").select("data, deleted").eq("tg_id", rec.tg_id).eq("kind", "meta").eq("id", "settings").maybeSingle();
    const d: any = st && !st.deleted ? st.data : null;
    if (d && (d.frame === rec.item || d.bg === rec.item)) flags.push("предмет надет сейчас");
  }
  const yearAgo = new Date(Date.now() - 365 * DAY).toISOString();
  const [{ count: c1 }, { count: c2 }] = await Promise.all([
    db.from("pro_payments").select("id", { count: "exact", head: true }).or(`tg_id.eq.${me},payer_id.eq.${me}`).not("refunded_at", "is", null).gte("refunded_at", yearAgo),
    db.from("shop_owned").select("id", { count: "exact", head: true }).or(`tg_id.eq.${me},payer_id.eq.${me}`).not("refunded_at", "is", null).gte("refunded_at", yearAgo),
  ]);
  const had = (c1 ?? 0) + (c2 ?? 0);
  flags.push(`возвратов за год: ${had}` + (had >= REFUND_YEAR_FLAG ? " ⚠️ много" : ""));
  if (rec.payer_id && rec.payer_id !== rec.tg_id) flags.push("это подарок другу");
  const { data: ins, error } = await db.from("refund_requests").insert({ tg_id: me, charge_id: charge, src, reason, note: note || null, flags: flags.join(" · ") }).select("id").single();
  if (error) return fail("Не удалось отправить заявку", 500);
  if (ADMIN_TG_ID) {
    await ensureCallbacks();
    const u = await userInfo(me) as any;
    const what = src === "pro" ? `VOOB PRO · ${rec.plan}` : `${rec.kind}:${rec.item}`;
    await tg("sendMessage", { chat_id: ADMIN_TG_ID, text: `↩️ Заявка на возврат #${ins.id}\n${displayName(u)}${u.handle ? " @" + u.handle : ""} (id ${me})\n${what} · ${rec.stars}⭐\nПричина: ${RF_REASONS[reason]}${note ? "\n«" + note + "»" : ""}\n${flags.join(" · ")}\ncharge: ${charge}`,
      reply_markup: { inline_keyboard: [[{ text: `Вернуть ${rec.stars}⭐`, callback_data: `rf:ok:${ins.id}` }, { text: "Отклонить", callback_data: `rf:no:${ins.id}` }]] } }).catch(() => {});
  }
  return json({ status: "ok" });
}
async function onCallback(q: any) {
  const m = /^rf:(ok|no):(\d+)$/.exec(q.data || "");
  if (!m || !ADMIN_TG_ID || q.from?.id !== ADMIN_TG_ID) { await tg("answerCallbackQuery", { callback_query_id: q.id }); return; }
  const { data: r } = await db.from("refund_requests").select("*").eq("id", Number(m[2])).maybeSingle();
  if (!r || r.status !== "pending") { await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Уже обработано" }); return; }
  const chat = q.message?.chat?.id ?? ADMIN_TG_ID;
  if (m[1] === "ok") {
    await adminRefund(chat, r.charge_id);
    const { data: a } = await db.from("pro_payments").select("refunded_at").eq("charge_id", r.charge_id).maybeSingle();
    const { data: b } = await db.from("shop_owned").select("refunded_at").eq("charge_id", r.charge_id).maybeSingle();
    if (!(a?.refunded_at || b?.refunded_at)) { await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Telegram не вернул звёзды, смотри сообщение выше" }); return; }
    await db.from("refund_requests").update({ status: "approved", decided_at: new Date().toISOString() }).eq("id", r.id);
    await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Возвращено" });
  } else {
    await db.from("refund_requests").update({ status: "rejected", decided_at: new Date().toISOString() }).eq("id", r.id);
    notify(r.tg_id, "Заявку на возврат отклонили. Если это ошибка, напиши в «Идеи и жалобы».");
    await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Отклонено" });
  }
  if (q.message) await tg("editMessageReplyMarkup", { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text: m[1] === "ok" ? "Возвращено" : "Отклонено", callback_data: "rf:done" }]] } }).catch(() => {});
}

/* ---------- XP, уровни, анти-чит ---------- */
function workoutXp(w: any, cx: Record<string, CTpl> = {}) {
  const st = strDef(w.act, cx);
  if (st) {
    const total = strTotal(w, cx);
    const kgf = kgAct(w.act, cx) ? 1 + Math.min(MAX_KG, Math.max(0, Number(w.kg) || 0)) / 20 : 1;
    return total > 0 ? Math.max(3, Math.min(150, Math.round(total * st.xp * kgf))) : 0;
  }
  const m = Math.max(0, Math.min(AC.maxMin, Number(w.minutes) || 0));
  if (m < 1) return 0;
  const tm = timeDef(w.act, cx);
  if (tm) return Math.max(3, Math.min(150, Math.round(m * tm.xp)));
  const sp = Math.max(1, Number(w.speed) || 5), inc = Math.max(0, Number(w.incline) || 0);
  const f = Math.pow(sp / 5, 0.8) * (1 + inc * 0.06);
  return Math.max(3, Math.min(150, Math.round(m * f)));
}
// v1.410: 1→2 стоит 120, каждый следующий дороже с ускорением
const levelNeed = (lvl: number) => 120 + 40 * (lvl - 1) + 2 * (lvl - 1) * (lvl - 1);
function levelOf(xp: number) {
  let lvl = 1, x = Math.max(0, Math.round(xp)), need = levelNeed(1);
  while (x >= need && lvl < 999) { x -= need; lvl++; need = levelNeed(lvl); }
  return { level: lvl, xp: Math.round(xp), into: x, need };
}
// Поля тренировки в допустимых пределах; created (сек) не позже чем через 3 дня после даты
function fieldsOk(w: any, today: number, cx: Record<string, CTpl> = {}) {
  const d = dnum(w.date), m = Number(w.minutes), s = Number(w.speed), i = Number(w.incline ?? 0);
  if (d === null || d > today) return false;
  if (!(m >= AC.minMin && m <= AC.maxMin)) return false;
  const st = strDef(w.act, cx);
  if (st) {
    const n = Number(w.sets), v = Number(st.per === "reps" ? w.reps : w.secs), kg = Number(w.kg ?? 0);
    if (Array.isArray(w.sl)) {
      if (!(w.sl.length >= 1 && w.sl.length <= MAX_SETS && w.sl.length === n)) return false;
      if (!w.sl.every((x: any) => Number.isInteger(Number(x)) && Number(x) >= 1 && Number(x) <= st.max)) return false;
    } else if (!(Number.isInteger(n) && n >= 1 && n <= MAX_SETS && v >= 1 && v <= st.max)) return false;
    if (!(kg >= 0 && kg <= MAX_KG)) return false;
    if (Array.isArray(w.sk) && !(w.sk.length === n && w.sk.every((x: any) => Number(x) >= 0 && Number(x) <= MAX_KG))) return false;   // v1.755: вес по подходам
    const c0 = Number(w.created) || 0;
    return !(c0 > 0 && Math.floor(c0 * 1000 / DAY) - d > AC.lateDays);
  }
  const tm = timeDef(w.act, cx);
  if (tm) {
    if (!(s >= 0 && s <= tm.maxSpeed)) return false;
  } else {
    if (!(s >= AC.minSpeed && s <= AC.maxSpeed)) return false;
    if (!(i >= 0 && i <= AC.maxIncline)) return false;
  }
  const c = Number(w.created) || 0;
  if (c > 0 && Math.floor(c * 1000 / DAY) - d > AC.lateDays) return false;
  return true;
}
// Оставляет только честные тренировки: поля в пределах, не больше 6 и 300 минут в день
function honest(ws: any[], today: number, cx: Record<string, CTpl> = {}) {
  const ok = ws.filter((w) => fieldsOk(w, today, cx))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (Number(a.created) || 0) - (Number(b.created) || 0)));
  const per = new Map<string, { n: number; m: number }>();
  return ok.filter((w) => {
    const p = per.get(w.date) ?? { n: 0, m: 0 };
    const m = Number(w.minutes) || 0;
    if (p.n + 1 > AC.dayCount || p.m + m > AC.dayMin) return false;
    per.set(w.date, { n: p.n + 1, m: p.m + m });
    return true;
  });
}

function goalCycles(days: number[], perDay: Map<number, number>, today: number, cnt: number, len: number) {
  let S: number | null = null, count = 0, done = 0, run = 0, best = 0, last: number | null = null;
  for (const d of days) {
    if (d > today) break;
    if (S !== null && d > S + len - 1) { S = null; count = 0; run = 0; }
    if (S === null) { if (last !== null && d - last > len) run = 0; S = d; count = 0; }
    count += perDay.get(d) ?? 0;
    if (count >= cnt) { done++; run++; best = Math.max(best, run); last = d; S = null; count = 0; }
  }
  if (S !== null && today > S + len - 1) { S = null; count = 0; run = 0; }
  if (S === null && last !== null && today - last > len) run = 0;
  const doneToday = S === null && last === today;
  return {
    shown: doneToday ? cnt : count, target: cnt, days: len, done, best, run,
    done_today: doneToday, prev_ok: S === null && !doneToday && last !== null && today - last <= len,
    days_left: S !== null ? S + len - 1 - today + 1 : null,
  };
}

function cleanWorkouts(recs: any[], today: number) {
  const raw = recs.filter((r) => r.kind === "workout" && !r.deleted).map((r) => r.data || {});
  return honest(raw, today, custFrom(recs));
}
function statsOf(recs: any[], today: number, bonus = 0) {
  const ws = cleanWorkouts(recs, today);
  const st = recs.find((r) => r.kind === "meta" && r.id === "settings" && !r.deleted)?.data?.goal ?? {};
  const cnt = Math.max(1, Number(st.count) || 5), len = Math.max(1, Number(st.days) || 7);
  const per = new Map<number, number>();
  let wMin = 0, wN = 0, wKm = 0, last: any = null, xp = bonus;
  let mMin = 0, mN = 0, mKm = 0;
  const mKey = new Date(today * DAY).toISOString().slice(0, 7);
  const cx = custFrom(recs), cDay = new Map<string, number>();
  for (const w of ws) {
    const d = dnum(w.date)!;
    per.set(d, (per.get(d) ?? 0) + 1);
    let wx = workoutXp(w, cx);
    if (cx[w.act]) { const used = cDay.get(w.date) ?? 0, give = Math.max(0, Math.min(wx, CACT_DAY_XP - used)); cDay.set(w.date, used + give); wx = give; }   // потолок очков от своих активностей за день
    xp += wx;
    if (d > today - 7) { wMin += Number(w.minutes) || 0; wN++; wKm += (Number(w.speed) || 0) * (Number(w.minutes) || 0) / 60; }
    if (String(w.date).startsWith(mKey)) { mMin += Number(w.minutes) || 0; mN++; mKm += (Number(w.speed) || 0) * (Number(w.minutes) || 0) / 60; }
    if (!last || w.date > last.date || (w.date === last.date && (w.created ?? 0) > (last.created ?? 0))) last = w;
  }
  const days7 = [];
  for (let d = today - 6; d <= today; d++) days7.push(ws.filter((w) => dnum(w.date) === d).reduce((a, w) => a + (Number(w.minutes) || 0), 0));
  return {
    week: { minutes: Math.round(wMin), workouts: wN, km: Math.round(wKm * 10) / 10, days: days7 },
    month: { key: mKey, minutes: Math.round(mMin), workouts: mN, km: Math.round(mKm * 10) / 10 },
    goal: goalCycles([...per.keys()].sort((a, b) => a - b), per, today, cnt, len),
    last: last ? { date: last.date, minutes: Number(last.minutes) || 0 } : null,
    total: ws.length,
    level: levelOf(xp),
  };
}
const FRAMES = new Set(["classic"]);
function frameOf(recs: any[]) {
  const f = recs.find((r) => r.kind === "meta" && r.id === "settings" && !r.deleted)?.data?.frame;
  return typeof f === "string" && FRAMES.has(f) ? f : null;
}
// имя, иконка и цвет своих активностей, которые встретились у человека в недавнем и любимом (чтобы друзья видели их по-человечески)
function cactsFor(recs: any[], acts: string[]) {
  const out: Record<string, { n: string; i: string; c: string; t: string; m: number }> = {};
  for (const a of new Set(acts)) {
    if (!cactIdOk(String(a))) continue;
    const r = recs.find((x) => x.kind === "cact" && String(x.id) === a && !x.deleted);
    const c = r && cactClean(r.data);
    if (c) out[a] = { n: c.name, i: c.icon, c: c.color, t: c.tpl, m: c.inten };
  }
  return out;
}
function detailsOf(recs: any[], today: number) {
  const ws = cleanWorkouts(recs, today);
  const km = (w: any) => (Number(w.speed) || 0) * (Number(w.minutes) || 0) / 60;
  const pick = (f: (w: any) => number) => ws.length ? ws.reduce((a, b) => (f(b) > f(a) ? b : a)) : null;
  const lo = pick((w) => Number(w.minutes) || 0), fa = pick(km), fs = pick((w) => Number(w.speed) || 0), st = pick((w) => Number(w.incline) || 0);
  const months: { m: string; minutes: number }[] = [];
  const t = new Date(today * DAY);
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - i, 1));
    const key = d.toISOString().slice(0, 7);
    months.push({ m: key, minutes: Math.round(ws.filter((w) => String(w.date).startsWith(key)).reduce((a, w) => a + (Number(w.minutes) || 0), 0)) });
  }
  const recent = ws.slice().sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : (b.created ?? 0) - (a.created ?? 0))).slice(0, 5)
    .map((w) => ({ date: w.date, minutes: Number(w.minutes) || 0, speed: Number(w.speed) || 0, incline: Number(w.incline) || 0,
      act: w.act || "run", sets: Number(w.sets) || 0, reps: Number(w.reps) || 0, secs: Number(w.secs) || 0, kg: Number(w.kg) || 0,
      ...(typeof w.ex === "string" && w.ex.length < 24 ? { ex: w.ex } : {}),
      ...(Array.isArray(w.sl) ? { sl: w.sl.slice(0, MAX_SETS).map((x: any) => Number(x) || 0) } : {}),
      ...(Array.isArray(w.sk) ? { sk: w.sk.slice(0, MAX_SETS).map((x: any) => Math.min(MAX_KG, Math.max(0, Number(x) || 0))) } : {}) }));
  const daysSet = new Set(ws.map((w) => dnum(w.date)!));
  let bestRun = 0, cur = 0;
  for (const d of [...daysSet].sort((a, b) => a - b)) { cur = daysSet.has(d - 1) ? cur + 1 : 1; bestRun = Math.max(bestRun, cur); }
  const rec = (w: any, v: number) => (w ? { value: Math.round(v * 10) / 10, date: w.date } : null);
  // v1.700: любимые виды — три самых частых по числу тренировок
  const favN: Record<string, number> = {};
  for (const w of ws) { const k = typeof w.act === "string" && w.act.length < 20 ? w.act : "run"; favN[k] = (favN[k] || 0) + 1; }
  const fav = Object.entries(favN).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([act, n]) => ({ act, n }));
  const ach = recs.find((r) => r.kind === "meta" && r.id === "settings" && !r.deleted)?.data?.ach;
  return {
    ach: Array.isArray(ach) ? ach.filter((k: any) => typeof k === "string" && k.length < 24).slice(0, 60) : [],
    totals: { workouts: ws.length, minutes: Math.round(ws.reduce((a, w) => a + (Number(w.minutes) || 0), 0)),
      km: Math.round(ws.reduce((a, w) => a + km(w), 0) * 10) / 10, days: daysSet.size },
    records: { longest: rec(lo, Number(lo?.minutes) || 0), farthest: rec(fa, fa ? km(fa) : 0),
      fastest: rec(fs, Number(fs?.speed) || 0), steepest: rec(st, Number(st?.incline) || 0), best_days_row: bestRun },
    months, recent, fav,
    cacts: cactsFor(recs, [...recent.map((x: any) => x.act), ...fav.map((x: any) => x.act)]),
  };
}

async function loadRecs(ids: number[]): Promise<Map<number, any[]>> {
  const recs: any[] = [];
  if (!ids.length) return new Map();
  for (let from = 0; from < 100000; from += 1000) {
    const { data, error } = await db.from("records").select("tg_id, kind, id, data, deleted")
      .in("tg_id", ids).in("kind", ["workout", "meta", "cact"]).range(from, from + 999);
    if (error) throw error;
    recs.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  const by = new Map<number, any[]>();
  for (const r of recs) { if (!by.has(r.tg_id)) by.set(r.tg_id, []); by.get(r.tg_id)!.push(r); }
  return by;
}
async function usersMap(ids: number[]) {
  const { data } = ids.length ? await db.from("users").select("tg_id, first_name, username, handle, private").in("tg_id", ids) : { data: [] };
  return new Map<number, any>((data ?? []).map((u: any) => [u.tg_id, u]));
}

/* ---------- подарки ---------- */
// по каждому получателю: всего полученных и набор видов
async function giftStats(ids: number[]) {
  const GIFTS = await giftTypes();
  const m = new Map<number, { count: number; kinds: string[] }>();
  if (!ids.length) return m;
  const { data } = await db.from("gifts").select("to_id, kind").in("to_id", ids).not("claimed_at", "is", null);
  for (const g of data ?? []) {
    const s = m.get(g.to_id) ?? { count: 0, kinds: [] as string[] };
    s.count++;
    if (GIFTS[g.kind] && !s.kinds.includes(g.kind)) s.kinds.push(g.kind);
    m.set(g.to_id, s);
  }
  return m;
}
const giftBonus = (s?: { kinds: string[] }) => (s?.kinds ?? []).reduce((a, k) => a + giftXp(k), 0);
const monthStartIso = () => { const t = new Date(); return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1)).toISOString(); };
async function giftEnergy(me: number) {
  const { data: sent } = await db.from("gifts").select("kind").eq("from_id", me).neq("kind", "pro").gte("created_at", monthStartIso());
  const spent = (sent ?? []).reduce((a: number, g: any) => a + giftCost(g.kind), 0);
  const t = new Date();
  const reset = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
  const total = (me === ADMIN_TG_ID || (await proStatus(me)).active) ? GIFT_ENERGY_PRO : GIFT_ENERGY;
  return { left: Math.max(0, total - spent), total, reset };
}
async function myGifts(me: number) {
  const GIFTS = await giftTypes();
  const { data } = await db.from("gifts").select("id, from_id, kind, created_at, claimed_at").eq("to_id", me).order("id", { ascending: true });
  const ids = [...new Set((data ?? []).map((g: any) => g.from_id))];
  const us = await usersMap(ids as number[]);
  const row = (g: any) => ({ id: g.id, kind: GIFTS[g.kind] ? g.kind : "star", from_id: g.from_id, from_name: displayName(us.get(g.from_id)), at: g.created_at });
  const claimed = (data ?? []).filter((g: any) => g.claimed_at);
  const kinds = [...new Set(claimed.map((g: any) => g.kind).filter((k: string) => GIFTS[k]))];
  return { pending: (data ?? []).filter((g: any) => !g.claimed_at).map(row), claimed: claimed.map(row), kinds, xp: kinds.reduce((a: number, k: string) => a + giftXp(k), 0) };
}
const todayOf = (body: any) => dnum(String(body?.today ?? "")) ?? Math.floor(Date.now() / DAY);

async function routeFriends(body: any) {
  const GIFTS = await giftTypes();
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const today = todayOf(body);
  const [code, lr, ir, or, pr] = await Promise.all([myCode(me), db.from("friends").select("b, created_at").eq("a", me),
    db.from("friend_requests").select("from_id, created_at").eq("to_id", me), db.from("friend_requests").select("to_id").eq("from_id", me),
    db.from("friend_pokes").select("to_id, at").eq("from_id", me)]);
  const links = lr.data, inc = ir.data, out = or.data, pk = pr.data;
  const dead = await deactivatedSet([...new Set([...(links ?? []).map((l: any) => l.b), ...(inc ?? []).map((r: any) => r.from_id)])]);
  const ids = (links ?? []).map((l: any) => l.b).filter((id: number) => !dead.has(id));
  const incIds = (inc ?? []).map((r: any) => r.from_id).filter((id: number) => !dead.has(id));
  const all = [...new Set([me, ...ids, ...incIds])];
  const [users, by, gs] = await Promise.all([usersMap(all), loadRecs(all), giftStats(all)]);
  const card = (id: number) => {
    const u = users.get(id) ?? { tg_id: id };
    const g = gs.get(id);
    return { tg_id: id, name: displayName(u), username: u.username ?? null, handle: u.handle ?? null, private: !!u.private,
      frame: frameOf(by.get(id) ?? []), gifts: g?.count ?? 0, gift_kinds: g?.kinds ?? [], ...statsOf(by.get(id) ?? [], today, giftBonus(g)) };
  };
  const pokeWait = (id: number) => {
    const at = (pk ?? []).find((x: any) => x.to_id === id)?.at;
    if (!at) return 0;
    const left = POKE_HOURS * 3600000 - (Date.now() - new Date(at).getTime());
    return left > 0 ? Math.ceil(left / 3600000) : 0;
  };
  const friends = ids.map((id) => ({ ...card(id), since: (links ?? []).find((l: any) => l.b === id)?.created_at ?? null, poke_wait: pokeWait(id) }));
  const requests = incIds.map((id) => { const c = card(id); return { tg_id: id, name: c.name, username: c.username, handle: c.handle, level: c.level }; });
  const meCard = card(me);
  return json({ code: fmtCode(code), link: `https://t.me/${await botName()}?start=friend_${code}`,
    share: meCard.handle ? await shareLink(meCard.handle) : null, me: meCard,
    friends, requests, outgoing: (out ?? []).map((r: any) => r.to_id), my_gifts: await myGifts(me),
    gift_energy: await giftEnergy(me), gift_types: GIFTS });
}

async function routeFriendProfile(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const other = Number(body?.tg_id);
  if (!other) return fail("Нет друга");
  if (other !== me && (await deactivatedSet([other])).size) return fail("Пользователь не найден", 404);
  const today = todayOf(body);
  const [friendsOk, users, by, gsm, fc, theirs, mineArr, outR, incR] = await Promise.all([
    other === me ? Promise.resolve(true) : areFriends(me, other), usersMap([other]), loadRecs([other]), giftStats([other]),
    friendCount(other), friendIds(other), friendIds(me),
    db.from("friend_requests").select("to_id").eq("from_id", me), db.from("friend_requests").select("from_id").eq("to_id", me),
  ]);
  if (!friendsOk) return fail("Профиль доступен только друзьям", 403);
  const u = users.get(other) ?? { tg_id: other };
  const recs = by.get(other) ?? [];
  const g = gsm.get(other);
  const base = { tg_id: other, name: displayName(u), username: u.username ?? null, handle: u.handle ?? null, private: !!u.private,
    frame: frameOf(recs), gifts: g?.count ?? 0, gift_kinds: g?.kinds ?? [], ...statsOf(recs, today, giftBonus(g)) };
  if (u.private && other !== me) return json({ ...base, friends_count: fc, details: null, friends: null });
  const mine = new Set(mineArr);
  const outS = new Set((outR.data ?? []).map((r: any) => r.to_id)), incS = new Set((incR.data ?? []).map((r: any) => r.from_id));
  const [fu, fr, fgs] = await Promise.all([usersMap(theirs), loadRecs(theirs), giftStats(theirs)]);
  const list = theirs.map((id) => {
    const x = fu.get(id) ?? { tg_id: id };
    const xr = fr.get(id) ?? [];
    return { tg_id: id, name: displayName(x), username: x.username ?? null, handle: x.handle ?? null, frame: frameOf(xr),
      level: statsOf(xr, today, giftBonus(fgs.get(id))).level,
      state: id === me ? "me" : mine.has(id) ? "friend" : outS.has(id) ? "requested" : incS.has(id) ? "incoming" : "none" };
  }).sort((a, b) => (a.state === "me" ? -1 : b.state === "me" ? 1 : b.level.xp - a.level.xp));
  return json({ ...base, friends_count: fc, details: detailsOf(recs, today), friends: list });
}

// Публичная карточка по @username (из ссылки «Поделиться профилем»)
async function routePublicProfile(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const h = normHandle(body?.handle);
  if (!HANDLE_RE.test(h)) return json({ status: "notfound" });
  const { data: u } = await db.from("users").select("tg_id, first_name, username, handle, private").ilike("handle", h).maybeSingle();
  if (!u || (await deactivatedSet([u.tg_id])).size) return json({ status: "notfound" });
  const today = todayOf(body);
  const g = (await giftStats([u.tg_id])).get(u.tg_id);
  const pr = (await loadRecs([u.tg_id])).get(u.tg_id) ?? [];
  const st = statsOf(pr, today, giftBonus(g));
  let state = "none";
  if (u.tg_id === me) state = "me";
  else if (await areFriends(me, u.tg_id)) state = "friend";
  else {
    const { data: o } = await db.from("friend_requests").select("from_id").eq("from_id", me).eq("to_id", u.tg_id).maybeSingle();
    const { data: i } = await db.from("friend_requests").select("from_id").eq("from_id", u.tg_id).eq("to_id", me).maybeSingle();
    state = o ? "requested" : i ? "incoming" : "none";
  }
  return json({ status: "ok", tg_id: u.tg_id, name: displayName(u), handle: u.handle, private: !!u.private, state, frame: frameOf(pr),
    level: st.level, total: u.private ? null : st.total, gift_kinds: g?.kinds ?? [], friends_count: await friendCount(u.tg_id) });
}

async function routeHandle(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  if (body?.handle !== undefined) {
    const h = normHandle(body.handle);
    if (h === "") {
      await db.from("users").update({ handle: null }).eq("tg_id", me);
    } else {
      if (!HANDLE_RE.test(h)) return json({ status: "bad" });
      if (RESERVED.has(h.toLowerCase())) return json({ status: "taken" });
      const { data: other } = await db.from("users").select("tg_id").ilike("handle", h).maybeSingle();
      if (other && other.tg_id !== me) return json({ status: "taken" });
      const { error } = await db.from("users").update({ handle: h }).eq("tg_id", me);
      if (error) return json({ status: error.code === "23505" ? "taken" : "bad" });
    }
  }
  const u = await userInfo(me) as any;
  return json({ status: "ok", handle: u.handle ?? null, share: u.handle ? await shareLink(u.handle) : null });
}

async function routeFriendRequest(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const other = Number(body?.tg_id);
  if (!other || other === me) return json({ status: "self" });
  if (await areFriends(me, other)) return json({ status: "already" });
  const { data: target } = await db.from("users").select("handle").eq("tg_id", other).maybeSingle();
  if (!target || (await deactivatedSet([other])).size) return fail("Пользователь не найден", 404);
  // по ссылке «Поделиться профилем» можно постучаться к любому, у кого есть @username
  if (!target.handle) {
    const mine = await friendIds(me);
    const { data: common } = mine.length ? await db.from("friends").select("a").in("a", mine).eq("b", other) : { data: [] };
    if (!common?.length) return fail("Можно добавлять только друзей своих друзей", 403);
  }
  const { data: back } = await db.from("friend_requests").select("from_id").eq("from_id", other).eq("to_id", me).maybeSingle();
  const meU = await userInfo(me);
  if (back) {
    if ((await friendCount(me)) >= MAX_FRIENDS || (await friendCount(other)) >= MAX_FRIENDS) return json({ status: "limit" });
    await makeFriends(me, other);
    notify(other, `🎉 ${displayName(meU)} принял(а) заявку — теперь вы друзья в VOOB!`);
    return json({ status: "ok" });
  }
  await db.from("friend_requests").upsert({ from_id: me, to_id: other }, { onConflict: "from_id,to_id" });
  notify(other, `👋 ${displayName(meU)} хочет добавить тебя в друзья в VOOB.\n\nОткрой раздел «Друзья», чтобы принять или отклонить.`);
  return json({ status: "requested" });
}

async function routeFriendRespond(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const other = Number(body?.tg_id);
  const { data: req } = await db.from("friend_requests").select("from_id").eq("from_id", other).eq("to_id", me).maybeSingle();
  if (!req) return json({ status: "gone" });
  if (!body?.accept) {
    await db.from("friend_requests").delete().eq("from_id", other).eq("to_id", me);
    return json({ status: "declined" });
  }
  if ((await friendCount(me)) >= MAX_FRIENDS || (await friendCount(other)) >= MAX_FRIENDS) return json({ status: "limit" });
  await makeFriends(me, other);
  notify(other, `🎉 ${displayName(await userInfo(me))} принял(а) твою заявку — теперь вы друзья в VOOB!`);
  return json({ status: "ok" });
}

const POKE_TEXTS = [
  "⚡ {n} взбадривает тебя: самое время размяться!",
  "⚡ {n} напоминает: немного движения — и день удался.",
  "🔥 {n} уже в деле. Догоняй!",
  "😏 {n} заметил(а), что ты давно не заходил(а). Покажешь, на что способен?",
];
/* v1.861: рейтинг друзей в играх: клиент присылает свои рекорды (только растут), получает таблицу по игре */
async function routeGamesTop(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const bests = body?.bests && typeof body.bests === "object" ? body.bests : null;
  if (bests) {
    const rows = Object.entries(bests).filter(([k, v]) => /^[a-z0-9]{2,12}$/.test(k) && Number.isFinite(+v) && +v > 0 && +v < 1e6)
      .slice(0, 40).map(([k, v]) => ({ tg_id: me, game: k, best: Math.floor(+v), updated: new Date().toISOString() }));
    if (rows.length) {
      const { data: have } = await db.from("game_scores").select("game, best").eq("tg_id", me).in("game", rows.map((r) => r.game));
      const cur = new Map<string, number>((have ?? []).map((x: any) => [x.game, x.best]));
      const up = rows.filter((r) => r.best > (cur.get(r.game) ?? 0));
      if (up.length) await db.from("game_scores").upsert(up, { onConflict: "tg_id,game" });
    }
  }
  const played = String(body?.played ?? "");
  if (/^[a-z0-9]{2,12}$/.test(played)) {          // v1.878: +1 партия в игре
    const { data: row } = await db.from("game_scores").select("best, plays").eq("tg_id", me).eq("game", played).maybeSingle();
    const now = new Date().toISOString();
    if (row) await db.from("game_scores").update({ plays: ((row as any).plays ?? 0) + 1, last_played: now }).eq("tg_id", me).eq("game", played);
    else await db.from("game_scores").insert({ tg_id: me, game: played, best: 0, plays: 1, last_played: now, updated: now });
  }
  const game = String(body?.game ?? "");
  if (!/^[a-z0-9]{2,12}$/.test(game)) {
    if (bests) {                                   // v1.975: отдаём все свои рекорды, чтобы другое устройство (WEB) их подтянуло
      const { data: all } = await db.from("game_scores").select("game, best").eq("tg_id", me);
      const mine: Record<string, number> = {};
      for (const x of (all ?? []) as any[]) if (x.best > 0) mine[x.game] = x.best;
      return json({ ok: true, mine });
    }
    return json({ ok: true });
  }
  const dead = await deactivatedSet(await friendIds(me));
  const ids = [me, ...(await friendIds(me)).filter((id) => !dead.has(id))];
  const [sc, users] = await Promise.all([db.from("game_scores").select("tg_id, best").eq("game", game).in("tg_id", ids), usersMap(ids)]);
  const bm = new Map<number, number>((sc.data ?? []).map((x: any) => [x.tg_id, x.best]));
  const rows = ids.map((id) => ({ tg_id: id, name: displayName(users.get(id) ?? { tg_id: id }), best: bm.get(id) ?? 0, me: id === me }))
    .sort((a, b) => b.best - a.best || (a.me ? -1 : 0));
  return json({ game, rows });
}

async function routeFriendPoke(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const other = Number(body?.tg_id);
  if (!other || !(await areFriends(me, other))) return fail("Взбодрить можно только друзей", 403);
  const { data: last } = await db.from("friend_pokes").select("at").eq("from_id", me).eq("to_id", other).maybeSingle();
  if (last?.at) {
    const left = POKE_HOURS * 3600000 - (Date.now() - new Date(last.at).getTime());
    if (left > 0) return json({ status: "soon", hours: Math.ceil(left / 3600000) });
  }
  await db.from("friend_pokes").upsert({ from_id: me, to_id: other, at: new Date().toISOString() }, { onConflict: "from_id,to_id" });
  const name = displayName(await userInfo(me));
  const t = POKE_TEXTS[Math.floor(Math.random() * POKE_TEXTS.length)].replace("{n}", name);
  const r = await tg("sendMessage", { chat_id: other, text: t, reply_markup: openBtnMk() }).catch(() => null);
  return json({ status: r?.ok === false ? "undelivered" : "ok", hours: POKE_HOURS });
}

async function routeGiftSend(body: any) {
  const GIFTS = await giftTypes();
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const other = Number(body?.tg_id);
  const kind = String(body?.kind ?? "");
  if (!GIFTS[kind]) return fail("Неизвестный подарок");
  if (kind === "pro") return fail("PRO дарится через оплату звёздами", 400);
  if (!other || other === me || !(await areFriends(me, other))) return fail("Дарить можно только друзьям", 403);
  if ((await deactivatedSet([other])).size) return fail("Пользователь недоступен", 404);
  const en = await giftEnergy(me);
  if (en.left < giftCost(kind)) return json({ status: "energy", energy: en });
  const { error } = await db.from("gifts").insert({ from_id: me, to_id: other, kind });
  if (error) return fail("Ошибка записи: " + error.message, 500);
  const { data: had } = await db.from("gifts").select("id").eq("to_id", other).eq("kind", kind).not("claimed_at", "is", null).limit(1);
  const [emo, title] = GIFTS[kind];
  const bonus = had?.length ? "" : `\n\nЭто первый такой подарок — +${giftXp(kind)} очков к уровню!`;
  notify(other, `🎁 ${displayName(await userInfo(me))} дарит тебе ${emo} «${title}»!${bonus}\n\nОткрой VOOB, чтобы получить подарок.`);
  return json({ status: "ok", energy: await giftEnergy(me) });
}

async function routeGiftClaim(body: any) {
  const GIFTS = await giftTypes();
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const id = Number(body?.id);
  const { data: g } = await db.from("gifts").select("id, from_id, to_id, kind, claimed_at").eq("id", id).maybeSingle();
  if (!g || g.to_id !== me) return fail("Подарок не найден", 404);
  let first = false;
  if (!g.claimed_at) {
    const { data: had } = await db.from("gifts").select("id").eq("to_id", me).eq("kind", g.kind).not("claimed_at", "is", null).limit(1);
    first = !had?.length;
    await db.from("gifts").update({ claimed_at: new Date().toISOString() }).eq("id", id);
    const [emo, title] = GIFTS[g.kind] ?? GIFTS.star ?? ["🎁", "Подарок"];
    notify(g.from_id, `${emo} ${displayName(await userInfo(me))} получил(а) твой подарок «${title}». Приятно, правда?`);
  }
  return json({ status: "ok", first, xp: first ? giftXp(g.kind) : 0, gifts: await myGifts(me) });
}

/* ---------- жалобы и идеи ---------- */
const FB_TITLE: Record<string, string> = { idea: "💡 Идея", bug: "🐞 Ошибка", complaint: "😤 Жалоба", user: "🚩 Жалоба на пользователя" };
async function routeFeedback(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const type = String(body?.type ?? "");
  const text = String(body?.text ?? "").trim().slice(0, 1000);
  if (!FB_TITLE[type]) return fail("Неизвестный тип");
  if (text.length < 3) return json({ status: "short" });
  const target = type === "user" ? Number(body?.target_id) || null : null;
  if (type === "user" && !target) return fail("Нет пользователя");
  const { count } = await db.from("feedback").select("id", { count: "exact", head: true }).eq("from_id", me)
    .gte("created_at", new Date(Date.now() - DAY).toISOString());
  if ((count ?? 0) >= FEEDBACK_PER_DAY) return json({ status: "limit" });
  const app = String(body?.app ?? "").slice(0, 60);
  const { error } = await db.from("feedback").insert({ from_id: me, type, target_id: target, text, app });
  if (error) return fail("Ошибка записи: " + error.message, 500);
  if (ADMIN_TG_ID) {
    const u = await userInfo(me) as any;
    let who = `${displayName(u)}${u.handle ? " @" + u.handle : ""} (id ${me})`;
    let tgt = "";
    if (target) { const t = await userInfo(target) as any; tgt = `\nНа кого: ${displayName(t)}${t.handle ? " @" + t.handle : ""} (id ${target})`; }
    tg("sendMessage", { chat_id: ADMIN_TG_ID, text: `${FB_TITLE[type]} · VOOB\nОт: ${who}${tgt}\n${app}\n\n${text}` }).catch(() => {});
  }
  return json({ status: "ok" });
}

async function routeFriendPrivacy(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const upd: Record<string, boolean> = {};
  if (typeof body?.private === "boolean") upd.private = body.private;
  if (typeof body?.hide_feed === "boolean") upd.hide_feed = body.hide_feed;
  if (Object.keys(upd).length) await db.from("users").update(upd).eq("tg_id", me);
  const { data } = await db.from("users").select("private, hide_feed").eq("tg_id", me).maybeSingle();
  return json({ private: !!data?.private, hide_feed: !!data?.hide_feed });
}

async function routeFriendAdd(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const r = await linkFriends(me, body?.code);
  return json({ status: r.status, name: r.owner ? displayName(r.owner) : null });
}

async function routeFriendRemove(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const other = Number(body?.tg_id);
  if (!other) return fail("Нет друга");
  await db.from("friends").delete().or(`and(a.eq.${me},b.eq.${other}),and(a.eq.${other},b.eq.${me})`);
  return json({ ok: true });
}

async function canSeePhoto(me: number, other: number) {
  if (other === me || (await areFriends(me, other))) return true;
  const { data: u } = await db.from("users").select("handle").eq("tg_id", other).maybeSingle();
  if (u?.handle) return true;
  const mine = await friendIds(me);
  if (mine.length) {
    const { data } = await db.from("friends").select("a").in("a", mine).eq("b", other).limit(1);
    if (data?.length) return true;
  }
  const { data: rq } = await db.from("friend_requests").select("from_id").eq("from_id", other).eq("to_id", me).maybeSingle();
  return !!rq;
}

async function photoB64(userId: number, big: boolean) {
  const ph = await tg("getUserProfilePhotos", { user_id: userId, limit: 1 });
  const sizes: any[] = ph?.result?.photos?.[0] ?? [];
  if (!ph?.ok || !sizes.length) return { ok: false, reason: "no_photo" };
  const best = big ? sizes.reduce((a, b) => (Math.abs(b.width - 640) < Math.abs(a.width - 640) ? b : a))
    : (sizes.find((s) => s.width >= 150) ?? sizes[sizes.length - 1]);
  const f = await tg("getFile", { file_id: best.file_id });
  if (!f?.ok || !f.result?.file_path) return { ok: false, reason: "no_file" };
  const r = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${f.result.file_path}`);
  if (!r.ok) return { ok: false, reason: "download" };
  const buf = new Uint8Array(await r.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { ok: true, mime: "image/jpeg", width: best.width, b64: btoa(bin) };
}

async function routeFriendPhoto(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const other = Number(body?.tg_id);
  if (!(await canSeePhoto(me, other))) return fail("Нет доступа", 403);
  return json(await photoB64(other, !!body?.big));
}

async function routeSetup(req: Request) {
  if (!BOT_TOKEN) return new Response("Нет секрета TELEGRAM_BOT_TOKEN в Supabase", { status: 500 });
  const base = new URL(req.url);
  const slug = new URL(req.url).pathname.match(/\/(steps)(\/|$)/i)?.[1] ?? "steps";
  const url = `${SB_URL}/functions/v1/${slug}/bot`;
  const r = await tg("setWebhook", {
    url, secret_token: await webhookSecret(), allowed_updates: ["message", "pre_checkout_query", "callback_query"], drop_pending_updates: true,
  });
  await tg("setMyCommands", { commands: [
    { command: "start", description: "Открыть VOOB" },
    { command: "pro", description: "Что открыто в VOOB" },
    { command: "paysupport", description: "Помощь с оплатой" },
  ] });
  const me = await tg("getMe", {});
  const ok = r.ok ? "✅ Бот подключён (сообщения + оплата Stars)" : "❌ Ошибка: " + (r.description ?? "неизвестно");
  return new Response(`${ok}\nБот: @${me?.result?.username ?? "?"}\nWebhook: ${url}\n(${base.host})`,
    { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

async function routeBot(req: Request) {
  const got = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (!safeEqual(got, await webhookSecret())) return new Response("forbidden", { status: 403 });
  const upd = await req.json().catch(() => null);
  if (upd?.pre_checkout_query) { await onPreCheckout(upd.pre_checkout_query); return new Response("ok"); }
  if (upd?.callback_query) { await onCallback(upd.callback_query); return new Response("ok"); }
  const msg = upd?.message;
  if (!msg?.from || !msg.chat) return new Response("ok");
  if (msg.successful_payment) { await onPaid(msg); return new Response("ok"); }
  const text: string = msg.text ?? "";
  const openBtn = openBtnMk();

  if (/^\/pro(@\w+)?$/.test(text)) {
    await upsertUser(msg.from);
    // v1.1285: PRO бесплатно у всех — без тарифов и счетов
    await tg("sendMessage", { chat_id: msg.chat.id, text: "В VOOB всё открыто для всех, бесплатно и навсегда. Ничего покупать не нужно.", reply_markup: openBtn });
    return new Response("ok");
  }
  if (/^\/paysupport(@\w+)?$/.test(text)) {
    await tg("sendMessage", { chat_id: msg.chat.id, text: "Помощь с оплатой VOOB.\n\nСейчас всё в VOOB бесплатно, покупок нет. Вопрос по прежней оплате или возврату напиши на voob@ibvv.ru или через «Идеи и жалобы» в приложении.\n\nОферта: https://voob.kz/offer/" });
    return new Response("ok");
  }
  const rf = text.match(/^\/refund\s+(\S+)$/);
  if (rf && ADMIN_TG_ID && msg.from.id === ADMIN_TG_ID) { await adminRefund(msg.chat.id, rf[1]); return new Response("ok"); }

  const m = text.match(/^\/start\s+login_([A-Z0-9]{8,32})$/);
  if (m) {
    const code = m[1];
    const since = new Date(Date.now() - CODE_TTL_MIN * 60000).toISOString();
    const { data } = await db.from("login_codes").select("code, tg_id, created_at")
      .eq("code", code).gte("created_at", since).maybeSingle();
    if (!data || data.tg_id) {
      await tg("sendMessage", { chat_id: msg.chat.id, text: "Код входа устарел или уже использован. Нажми «Войти через Telegram» в программе ещё раз." });
      return new Response("ok");
    }
    await upsertUser(msg.from);
    await db.from("login_codes").update({ tg_id: msg.from.id, claimed_at: new Date().toISOString() }).eq("code", code);
    await tg("sendMessage", {
      chat_id: msg.chat.id,
      text: `✅ Готово, ${msg.from.first_name ?? "друг"}!\n\nВернись в VOOB на компьютере — синхронизация включится сама через пару секунд.`,
    });
    return new Response("ok");
  }

  const fm = text.match(/^\/start\s+friend_([A-Z0-9]{6,16})$/);
  if (fm) {
    await upsertUser(msg.from);
    const r = await linkFriends(msg.from.id, fm[1]);
    const who = r.owner ? displayName(r.owner) : "";
    const t = r.status === "ok" ? `✅ Готово! Теперь вы с ${who} друзья в VOOB.\n\nОткрой раздел «Друзья», чтобы смотреть успехи друг друга.`
      : r.status === "already" ? `Вы с ${who} уже друзья 🙂`
      : r.status === "self" ? "Это твоя собственная ссылка-приглашение 🙂 Отправь её другу."
      : r.status === "limit" ? "Слишком много друзей — максимум 100."
      : "Приглашение не найдено. Попроси друга прислать ссылку ещё раз.";
    await tg("sendMessage", { chat_id: msg.chat.id, text: t, reply_markup: openBtn });
    return new Response("ok");
  }

  if (text.startsWith("/start")) {
    await upsertUser(msg.from);
    await tg("sendMessage", {
      chat_id: msg.chat.id,
      text: `Привет, ${msg.from.first_name ?? "друг"} ⚡\n\nVOOB — трекер тренировок, в котором приятно жить.\nЗапиши первую тренировку!`,
      reply_markup: openBtn,
    });
    return new Response("ok");
  }

  await tg("sendMessage", { chat_id: msg.chat.id, text: "Я не умею болтать, зато умею открывать VOOB 🙂", reply_markup: openBtn });
  return new Response("ok");
}

async function routeWebApp(body: any) {
  const user = await verifyInitData(String(body?.initData ?? ""));
  if (!user) return fail("Подпись Telegram не прошла проверку", 401);
  await purgeDue().catch(() => {});
  await upsertUser(user);
  const token = await createSession(user.id, "miniapp");
  return json({ token, user: await userInfo(user.id) });
}

async function routeLoginStart() {
  await db.from("login_codes").delete().lt("created_at", new Date(Date.now() - 86400000).toISOString());
  const code = randomCode();
  const { error } = await db.from("login_codes").insert({ code });
  if (error) return fail("Не удалось создать код", 500);
  return json({ code, link: `https://t.me/${await botName()}?start=login_${code}`, expires_in: CODE_TTL_MIN * 60 });
}

async function routeLoginPoll(body: any) {
  const code = String(body?.code ?? "");
  if (!/^[A-Z0-9]{8,32}$/.test(code)) return fail("Неверный код");
  const since = new Date(Date.now() - CODE_TTL_MIN * 60000).toISOString();
  const { data } = await db.from("login_codes").select("tg_id, created_at").eq("code", code).maybeSingle();
  if (!data || data.created_at < since) return json({ status: "expired" });
  if (!data.tg_id) return json({ status: "pending" });
  await db.from("login_codes").delete().eq("code", code);
  const token = await createSession(data.tg_id, body?.client === "web" ? "web" : "desktop");   // v1.604: WEB-версия помечается отдельно от программы для Windows
  return json({ status: "ok", token, user: await userInfo(data.tg_id) });
}


/* ---------- v1.832: приветственная неделя, разрешение на сообщения, напоминания ---------- */
const TZ_MS = 5 * 3600 * 1000;   // Павлодар/Астана: UTC+5
const lday = (ms: number) => Math.floor((ms + TZ_MS) / DAY);
const WELCOME_KEEP = 9;          // награду дня можно забрать до 9-го дня с регистрации
const WELCOME: Record<number, { t: "gift" | "pro"; kind?: string; days?: number; title: string; sub: string }> = {
  1: { t: "gift", kind: "star", title: "Подарок от VOOB", sub: "Звезда в твою коллекцию" },
  2: { t: "pro", days: 1, title: "PRO на сутки", sub: "Все рамки и фоны открыты на 24 часа" },
  3: { t: "gift", kind: "dumbbell", title: "Золотая гантеля", sub: "Ещё один подарок в коллекцию" },
  7: { t: "pro", days: 3, title: "PRO на 3 дня", sub: "Финал недели — всё открыто" },
};
async function welcomeState(me: number) {
  const { data: u } = await db.from("users").select("created_at, notify_ok").eq("tg_id", me).maybeSingle();
  if (!u?.created_at) return { eligible: false, notify_ok: !!u?.notify_ok };
  const day = lday(Date.now()) - lday(new Date(u.created_at).getTime()) + 1;
  const { data: cl } = await db.from("welcome_claims").select("day").eq("tg_id", me);
  const got = new Set((cl ?? []).map((x: any) => x.day));
  const left = Object.keys(WELCOME).map(Number).some((d) => !got.has(d));
  return {
    eligible: day >= 1 && day <= WELCOME_KEEP && left, day: Math.max(1, day), notify_ok: !!u.notify_ok,
    days: Object.entries(WELCOME).map(([d, r]) => ({ day: +d, t: r.t, title: r.title, sub: r.sub, claimed: got.has(+d) })),
  };
}
async function routeWelcomeStatus(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  return json(await welcomeState(me));
}
async function routeWelcomeClaim(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const d = Number(body?.day), r = WELCOME[d];
  if (!r) return fail("Нет такой награды", 400);
  const st: any = await welcomeState(me);
  if (!st.eligible || d > st.day) return json({ status: "locked" });
  const { error: ce } = await db.from("welcome_claims").insert({ tg_id: me, day: d });
  if (ce) return json({ status: "done" });   // уже получено (первичный ключ)
  if (r.t === "gift") {
    const GIFTS = await giftTypes();
    if (!GIFTS[r.kind!]) { await db.from("welcome_claims").delete().eq("tg_id", me).eq("day", d); return fail("Подарок недоступен", 500); }
    const { error } = await db.from("gifts").insert({ from_id: ADMIN_TG_ID || me, to_id: me, kind: r.kind });
    if (error) { await db.from("welcome_claims").delete().eq("tg_id", me).eq("day", d); return fail("Не удалось выдать подарок", 500); }
    return json({ status: "ok", t: "gift", gifts: await myGifts(me) });
  }
  const { data: s } = await db.from("pro_subs").select("until, plan").eq("tg_id", me).maybeSingle();
  const base = s?.until && new Date(s.until).getTime() > Date.now() ? new Date(s.until).getTime() : Date.now();
  const until = new Date(base + r.days! * DAY).toISOString();
  const { error } = await db.from("pro_subs").upsert({ tg_id: me, until, plan: s?.plan ?? "welcome", updated_at: new Date().toISOString() }, { onConflict: "tg_id" });
  if (error) { await db.from("welcome_claims").delete().eq("tg_id", me).eq("day", d); return fail("Не удалось включить PRO", 500); }
  return json({ status: "ok", t: "pro", until, pro: await proStatus(me) });
}
/* №6: друг за награду. Пригласивший получает PRO, когда новичок (пришёл по дружбе в первые дни) сделал первую тренировку. Один новичок — одна награда; не больше REF_MAX друзей на человека. */
const REF_DAYS = 2, REF_MAX = 5, REF_WINDOW = 30 * DAY;
async function routeReferral(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const { data: mine } = await db.from("users").select("created_at").eq("tg_id", me).maybeSingle();
  const { data: done } = await db.from("referral_rewards").select("newbie").eq("inviter", me);
  const got = new Set((done ?? []).map((x: any) => Number(x.newbie)));
  const rewarded: any[] = [];
  let pending = 0;
  if (mine?.created_at && got.size < REF_MAX) {
    const { data: fr } = await db.from("friends").select("b, created_at").eq("a", me).limit(300);
    const ids = (fr ?? []).map((f: any) => Number(f.b)).filter((b: number) => !got.has(b));
    const { data: us } = ids.length ? await db.from("users").select("tg_id, first_name, created_at").in("tg_id", ids) : { data: [] };
    const fat: Record<number, number> = {}; (fr ?? []).forEach((f: any) => { fat[Number(f.b)] = new Date(f.created_at).getTime(); });
    for (const u of us ?? []) {
      if (got.size + rewarded.length >= REF_MAX) break;
      const uc = new Date(u.created_at).getTime(), mc = new Date(mine.created_at).getTime();
      if (!(uc > mc) || Date.now() - uc > REF_WINDOW || fat[u.tg_id] - uc > 3 * DAY) continue;   // только настоящие новички, добавленные сразу
      const { data: ws } = await db.from("records").select("id").eq("tg_id", u.tg_id).eq("kind", "workout").eq("deleted", false).limit(1);
      if (!ws?.length) { pending++; continue; }
      const { error: ie } = await db.from("referral_rewards").insert({ inviter: me, newbie: u.tg_id });
      if (ie) continue;   // уже выдано (первичный ключ) или гонка
      rewarded.push({ tg_id: u.tg_id, name: u.first_name || "Друг" });
    }
  }
  let until: string | null = null;
  if (rewarded.length) {
    const { data: s } = await db.from("pro_subs").select("until, plan").eq("tg_id", me).maybeSingle();
    const base = s?.until && new Date(s.until).getTime() > Date.now() ? new Date(s.until).getTime() : Date.now();
    until = new Date(base + rewarded.length * REF_DAYS * DAY).toISOString();
    const { error } = await db.from("pro_subs").upsert({ tg_id: me, until, plan: s?.plan ?? "welcome", updated_at: new Date().toISOString() }, { onConflict: "tg_id" });
    if (error) { for (const r of rewarded) await db.from("referral_rewards").delete().eq("newbie", r.tg_id); return fail("Не удалось выдать награду", 500); }
  }
  return json({ status: "ok", days: REF_DAYS, max: REF_MAX, earned: got.size + rewarded.length, pending, rewarded, until });
}
/* ---------- v1.1070: заморозка серии ----------
   Один пропущенный день (вчера) закрывается заморозкой: серия не рвётся, XP и тренировки не начисляются.
   Лимит в месяц: 1 у всех, 3 у PRO. Нужна серия минимум 2 дня до пропуска. Решает только сервер. */
const SFZ_FREE = 1, SFZ_PRO = 3, SFZ_EXTRA_MAX = 5;
// запас купленных заморозок = покупки минус потраченные (paid = true в streak_freezes)
async function sfzExtra(me: number) {
  const [{ count: bought }, { count: spent }] = await Promise.all([
    db.from("shop_owned").select("id", { count: "exact", head: true }).eq("tg_id", me).eq("kind", "sfz").is("refunded_at", null),
    db.from("streak_freezes").select("day", { count: "exact", head: true }).eq("tg_id", me).eq("paid", true),
  ]);
  return Math.max(0, (bought ?? 0) - (spent ?? 0));
}
const sfzMonth = (day: number) => { const d = new Date(day * DAY); return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / DAY); };
async function sfzProOn(me: number) {
  const { data: s } = await db.from("pro_subs").select("until, frozen_at").eq("tg_id", me).maybeSingle();
  return !!s && !s.frozen_at && !!s.until && new Date(s.until).getTime() > Date.now();
}
async function sfzWorkDays(me: number) {
  const { data: ws } = await db.from("records").select("data").eq("tg_id", me).eq("kind", "workout").eq("deleted", false).limit(2000);
  return new Set((ws ?? []).map((r: any) => dnum(r.data?.date)).filter((x: any) => x != null)) as Set<number>;
}
// Подтягивает состояние и, если вчера пропущен, а условия выполнены, ставит заморозку. applied/run — только если поставили сейчас.
async function sfzSync(me: number, workDays?: Set<number>) {
  const today = lday(Date.now()), y = today - 1;
  const days = workDays ?? await sfzWorkDays(me);
  const { data: rows } = await db.from("streak_freezes").select("day, seen, paid").eq("tg_id", me).order("day", { ascending: false }).limit(400);
  const frozen = new Set<number>((rows ?? []).map((r: any) => Number(r.day)));
  const free = new Set<number>((rows ?? []).filter((r: any) => !r.paid).map((r: any) => Number(r.day)));   // месячные (бесплатные) заморозки
  const allow = (await sfzProOn(me)) ? SFZ_PRO : SFZ_FREE;
  const usedIn = (m: number) => [...free].filter((d) => sfzMonth(d) === m).length;
  let extra = await sfzExtra(me);
  let applied: number | null = null, run = 0;
  if (!days.has(y) && !frozen.has(y) && days.size && (usedIn(sfzMonth(y)) < allow || extra > 0)) {
    for (let d = y - 1; days.has(d) || frozen.has(d); d--) if (days.has(d)) run++;
    if (run >= 2) {
      const paid = usedIn(sfzMonth(y)) >= allow;            // месячные кончились — тратим купленную
      const { error } = await db.from("streak_freezes").insert({ tg_id: me, day: y, paid });
      if (!error) { applied = y; frozen.add(y); if (paid) extra--; else free.add(y); }
    }
  }
  const fresh = (rows ?? []).filter((r: any) => !r.seen).map((r: any) => Number(r.day));
  if (applied != null) fresh.push(applied);
  return { days: [...frozen].filter((d) => d >= today - 120), left: Math.max(0, allow - usedIn(sfzMonth(today))), allow, extra: Math.max(0, extra), fresh, applied, run };
}
async function routeSfzStatus(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const r = await sfzSync(me);
  return json({ status: "ok", days: r.days, left: r.left, allow: r.allow, extra: r.extra, fresh: r.fresh, run: r.run });
}
async function routeSfzSeen(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  await db.from("streak_freezes").update({ seen: true }).eq("tg_id", me).eq("seen", false);
  return json({ status: "ok" });
}
async function routeNotifyAllow(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  await db.from("users").update({ notify_ok: !!body?.ok }).eq("tg_id", me);
  return json({ status: "ok" });
}

/* Напоминания: дёргается по расписанию (pg_cron → POST /cron/remind с заголовком x-cron-secret). Не чаще раза в 20 часов на человека, только 11:00–21:00 по Астане, максимум 3 «зова» новичку. */
const CRON_SECRET = Deno.env.get("CRON_SECRET") ?? "";
async function routeCronRemind(req: Request) {
  if (!CRON_SECRET || !safeEqual(req.headers.get("x-cron-secret") ?? "", CRON_SECRET)) return fail("Нет доступа", 403);
  const hour = new Date(Date.now() + TZ_MS).getUTCHours();
  if (hour < 11 || hour >= 21) return json({ status: "quiet" });
  const cool = new Date(Date.now() - 20 * 3600 * 1000).toISOString();
  const { data: us } = await db.from("users").select("tg_id, first_name, handle, created_at, remind_n, remind_at, notify_ok")
    .eq("notify_ok", true).or("blocked.is.null,blocked.eq.false").is("delete_at", null).order("created_at", { ascending: false }).limit(1000);   // remind_n ограничивает только тех, у кого нет ни одной тренировки
  let sent = 0;
  for (const u of us ?? []) {
    if (u.remind_at && u.remind_at > cool) continue;
    const age = Date.now() - new Date(u.created_at).getTime();
    const { data: ws } = await db.from("records").select("data").eq("tg_id", u.tg_id).eq("kind", "workout").eq("deleted", false).limit(400);
    const days = new Set((ws ?? []).map((r: any) => dnum(r.data?.date)).filter((x: any) => x != null));
    const today = lday(Date.now());
    if (hour >= 11 && !days.has(today - 1) && days.has(today - 2) && days.has(today - 3)) {   // вчера пропуск при живой серии — пробуем заморозку
      const sf = await sfzSync(u.tg_id, days);
      if (sf.applied != null) {
        const r2 = await tg("sendMessage", { chat_id: u.tg_id, text: `❄ ${u.first_name || "Привет"}, заморозка спасла твою серию: вчера без тренировки, но серия ${sf.run} дн. жива. Сегодня отметь тренировку.`, reply_markup: openBtnMk() });
        if (r2?.ok) sent++; else await db.from("users").update({ notify_ok: false }).eq("tg_id", u.tg_id);
        continue;
      }
    }
    let text = "";
    if (days.size === 0) {
      if (u.remind_n >= 3) continue;
      const need = [20 * 3600e3, 3 * DAY, 7 * DAY][u.remind_n];
      if (age >= need) text = [
        `👟 ${u.first_name || "Привет"}, твой первый шаг в VOOB — одно касание. Награда и достижение «Первый шаг» уже ждут.`,
        `🎁 В VOOB идёт неделя новичка: тебя ждёт награда дня. Загляни — это быстро.`,
        `✨ Последнее напоминание: отметь первую прогулку в VOOB — и получишь уровень, XP и достижение.`,
      ][u.remind_n];
    } else if (lday(new Date(u.created_at).getTime()) + 7 === today) {   // итог первой недели: один календарный день, cooldown не даёт повторить
      const week = (ws ?? []).filter((r: any) => { const d = dnum(r.data?.date); return d != null && d > today - 8; });
      const min = Math.round(week.reduce((a: number, r: any) => a + (Number(r.data?.minutes) || 0), 0));
      if (week.length) text = `📊 ${u.first_name || "Привет"}, твоя первая неделя в VOOB: тренировок ${week.length}, в движении ${min} мин. Открой «Итоги» и поделись с друзьями.`;
    } else if (!days.has(today) && days.has(today - 1) && hour >= 17) {
      let run = 0; for (let d = today - 1; days.has(d); d--) run++;
      const fresh = age < 14 * DAY;
      if (run >= 3) text = `🔥 Серия ${run} дн. подряд — сегодня ещё без тренировки. Отметь её, пока серия не прервалась.`;
      else if (fresh && run === 1) text = `👟 ${u.first_name || "Привет"}, вчера было начало. 10 минут прогулки сегодня, и это уже серия из 2 дней.`;
      else if (fresh && run === 2) text = `✨ Ещё одна тренировка сегодня, и у тебя серия из 3 дней.`;
    }
    if (!text) continue;
    const r = await tg("sendMessage", { chat_id: u.tg_id, text, reply_markup: openBtnMk() });
    if (r?.ok) { sent++; await db.from("users").update({ remind_at: new Date().toISOString(), remind_n: days.size === 0 ? u.remind_n + 1 : u.remind_n }).eq("tg_id", u.tg_id); }
    else await db.from("users").update({ notify_ok: false }).eq("tg_id", u.tg_id);   // бот заблокирован — больше не пишем
  }
  return json({ status: "ok", sent });
}

// v1.1062: проверка записей «своих активностей»: форма, id, название, лимит (1 бесплатно / 5 PRO; архивные не считаются)
async function vetCustom(tgId: number, rows: any[]) {
  let active = false;
  try { active = !!(await proStatus(tgId))?.active; } catch { active = false; }
  const limit = active ? CACT_PRO : CACT_FREE;
  const { data: ex } = await db.from("records").select("id, data, deleted").eq("tg_id", tgId).eq("kind", "cact").limit(200);
  const live = new Map<string, boolean>();                       // id → считается в лимите
  for (const r of ex ?? []) live.set(String(r.id), !r.deleted && !r.data?.arch);
  const out: any[] = [];
  for (const r of rows) {
    if (r?.kind !== "cact") { out.push(r); continue; }
    const id = String(r.id ?? "");
    if (!cactIdOk(id, tgId)) continue;
    if (r.deleted) { out.push(r); live.set(id, false); continue; }
    const c = cactClean(r.data);
    if (!c) continue;
    const was = live.get(id) === true, now = !c.arch;
    if (now && !was) {                                            // новая или возвращаемая из архива
      const n = [...live.values()].filter(Boolean).length;
      if (n >= limit) continue;
    }
    live.set(id, now);
    out.push({ ...r, data: c });
  }
  return out;
}

async function routeSync(body: any) {
  const tgId = await sessionUser(body?.token);
  if (!tgId) return noSession();
  const rows = Array.isArray(body?.rows) ? body.rows : [];
  if (rows.length > MAX_ROWS) return fail(`Слишком много записей за раз (максимум ${MAX_ROWS})`);
  let pushed = 0;
  purgeDue().catch(() => {});
  const frozenNow = await isLocked(tgId);          // М6: во время заморозки записи не принимаются
  let rowsOut = rows.filter((r: any) => r?.kind !== "habit" || (typeof r.id === "string" && /^h[a-z0-9]{2,24}$/.test(r.id) && JSON.stringify(r.data ?? {}).length < 60000));
  if (rowsOut.filter((r: any) => r?.kind === "habit").length > 200) rowsOut = rowsOut.filter((r: any) => r?.kind !== "habit");
  if (rows.some((r: any) => r?.kind === "cact") && !frozenNow) rowsOut = await vetCustom(tgId, rowsOut);
  if (rowsOut.length && !frozenNow) {
    const { data, error } = await db.rpc("sync_push", { p_tg: tgId, p_rows: rowsOut });
    if (error) return fail("Ошибка записи: " + error.message, 500);
    pushed = data ?? 0;
  }
  const since = Number(body?.since ?? 0) || 0;
  const out: any[] = [];
  let cursor = since;
  for (let i = 0; i < 20; i++) {
    const { data, error } = await db.from("records").select("kind, id, data, updated, deleted, rev")
      .eq("tg_id", tgId).gt("rev", cursor).order("rev", { ascending: true }).limit(1000);
    if (error) return fail("Ошибка чтения: " + error.message, 500);
    if (!data?.length) break;
    out.push(...data);
    cursor = data[data.length - 1].rev;
    if (data.length < 1000) break;
  }
  let gifts = null, pro = null;
  try { gifts = await myGifts(tgId); } catch { gifts = null; }
  try { pro = await proStatus(tgId); } catch { pro = null; }
  return json({ pushed, rows: out, rev: cursor, user: await userInfo(tgId), server_time: Date.now(), gifts, pro, frozen: frozenNow });
}

async function routeAvatar(body: any) {
  const tgId = await sessionUser(body?.token);
  if (!tgId) return noSession();
  return json(await photoB64(tgId, true));
}

const PIN_TTL_MIN = 10, PIN_TRIES = 5;
async function routePinStart(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const { data: old } = await db.from("pin_resets").select("created_at").eq("tg_id", me).maybeSingle();
  if (old && Date.now() - new Date(old.created_at).getTime() < 60000) return json({ status: "soon" });
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 10000;
  const code = String(n).padStart(4, "0");
  await db.from("pin_resets").upsert({ tg_id: me, code_hash: await sha256("pin:" + me + ":" + code), tries: 0,
    created_at: new Date().toISOString() }, { onConflict: "tg_id" });
  const r = await tg("sendMessage", { chat_id: me, parse_mode: "HTML",
    text: `🔑 Код для сброса PIN в VOOB на компьютере: <b>${code}</b>\n\nДействует ${PIN_TTL_MIN} минут. Если это не ты — просто проигнорируй сообщение.` }).catch(() => null);
  return json({ status: r?.ok ? "sent" : "undelivered", ttl: PIN_TTL_MIN * 60 });
}
async function routePinVerify(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const code = String(body?.code ?? "").trim();
  const { data: r } = await db.from("pin_resets").select("code_hash, tries, created_at").eq("tg_id", me).maybeSingle();
  if (!r || Date.now() - new Date(r.created_at).getTime() > PIN_TTL_MIN * 60000) return json({ status: "expired" });
  if (r.tries >= PIN_TRIES) return json({ status: "locked" });
  if (!/^\d{4}$/.test(code) || !safeEqual(await sha256("pin:" + me + ":" + code), r.code_hash)) {
    await db.from("pin_resets").update({ tries: r.tries + 1 }).eq("tg_id", me);
    return json({ status: r.tries + 1 >= PIN_TRIES ? "locked" : "wrong", left: PIN_TRIES - r.tries - 1 });
  }
  await db.from("pin_resets").delete().eq("tg_id", me);
  return json({ status: "ok" });
}

/* ---------- М6: коды из бота для заморозки / разморозки ---------- */
const ACT_TTL_MIN = 10, ACT_TRIES = 5;
async function routeFreezeStart(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const action = ["unfreeze", "delete"].includes(body?.action) ? body.action : "freeze";
  const st = await proStatus(me);
  if (action === "freeze" && !st.can_freeze) return fail(st.frozen ? "Подписка уже заморожена" : "Заморозка недоступна", 409);
  if (action === "unfreeze" && !st.frozen) return fail("Подписка не заморожена", 409);
  if (action === "delete" && st.del_at) return fail("Удаление уже запланировано", 409);
  const { data: old } = await db.from("action_codes").select("created_at").eq("tg_id", me).eq("action", action).maybeSingle();
  if (old && Date.now() - new Date(old.created_at).getTime() < 60000) return json({ status: "soon", ttl: ACT_TTL_MIN * 60 });
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 10000).padStart(4, "0");
  await db.from("action_codes").upsert({ tg_id: me, action, code_hash: await sha256(`act:${action}:${me}:${code}`), tries: 0,
    created_at: new Date().toISOString() }, { onConflict: "tg_id,action" });
  const text = action === "delete"
    ? `🗑 Код для удаления аккаунта VOOB: <b>${code}</b>\n\nАккаунт сразу отключится, а через ${DELETE_GRACE_DAYS} дней все тренировки, друзья, подарки и настройки будут удалены безвозвратно. До этого можно передумать и отменить удаление в приложении. Оплаченные звёзды не возвращаются автоматически.\n\nДействует ${ACT_TTL_MIN} минут. Если это не ты — не называй код никому и проигнорируй сообщение.`
    : action === "freeze"
    ? `❄️ Код для паузы VOOB: <b>${code}</b>\n\nПодписка встанет на паузу на ${st.freeze_days} дн., оставшиеся дни сохранятся. Пока идёт заморозка, данные в приложении можно только смотреть. Заморозка доступна один раз.\n\nДействует ${ACT_TTL_MIN} минут. Если это не ты — проигнорируй сообщение.`
    : `☀️ Код, чтобы снять паузу в VOOB: <b>${code}</b>\n\nПодписка продолжится с того места, где остановилась.\n\nДействует ${ACT_TTL_MIN} минут. Если это не ты — проигнорируй сообщение.`;
  const r = await tg("sendMessage", { chat_id: me, parse_mode: "HTML", text }).catch(() => null);
  return json({ status: r?.ok ? "sent" : "undelivered", ttl: ACT_TTL_MIN * 60 });
}
async function routeFreezeVerify(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const action = ["unfreeze", "delete"].includes(body?.action) ? body.action : "freeze";
  const code = String(body?.code ?? "").trim();
  const { data: r } = await db.from("action_codes").select("code_hash, tries, created_at").eq("tg_id", me).eq("action", action).maybeSingle();
  if (!r || Date.now() - new Date(r.created_at).getTime() > ACT_TTL_MIN * 60000) return json({ status: "expired" });
  if (r.tries >= ACT_TRIES) return json({ status: "locked" });
  if (!/^\d{4}$/.test(code) || !safeEqual(await sha256(`act:${action}:${me}:${code}`), r.code_hash)) {
    await db.from("action_codes").update({ tries: r.tries + 1 }).eq("tg_id", me).eq("action", action);
    return json({ status: r.tries + 1 >= ACT_TRIES ? "locked" : "wrong", left: ACT_TRIES - r.tries - 1 });
  }
  await db.from("action_codes").delete().eq("tg_id", me).eq("action", action);
  if (action === "delete") {
    const at = new Date(Date.now() + DELETE_GRACE_DAYS * DAY).toISOString();
    const { data: u } = await db.from("users").select("hide_feed, delete_at").eq("tg_id", me).maybeSingle();
    if (u?.delete_at) return fail("Удаление уже запланировано", 409);
    await db.from("users").update({ delete_at: at, hide_feed_prev: !!u?.hide_feed, hide_feed: true }).eq("tg_id", me);
    tg("sendMessage", { chat_id: me, parse_mode: "HTML", reply_markup: openBtnMk(),
      text: `🗑 Аккаунт VOOB отключён и будет удалён <b>${fmtRu(at)}</b>.\n\nДо этого дня можно передумать: открой приложение и нажми «Отменить удаление».` }).catch(() => {});
    return json({ status: "ok", scheduled: true, delete_at: at, pro: await proStatus(me) });
  }
  const { data: row } = await db.from("pro_subs").select(SUB_COLS).eq("tg_id", me).maybeSingle();
  const st = await proStatus(me);
  if (action === "freeze") {
    if (!row || !st.can_freeze) return fail("Заморозка недоступна", 409);
    const to = await doFreeze(me, row);
    tg("sendMessage", { chat_id: me, parse_mode: "HTML", reply_markup: openBtnMk(),
      text: `❄️ VOOB на паузе до <b>${fmtRu(to)}</b>. Оставшиеся дни сохранены. Разморозить раньше можно в приложении.` }).catch(() => {});
  } else {
    if (!row?.frozen_at) return fail("Подписка не заморожена", 409);
    const u = await doUnfreeze(me, row, false);
    tg("sendMessage", { chat_id: me, parse_mode: "HTML", reply_markup: openBtnMk(),
      text: `☀️ Пауза снята — всё в VOOB снова открыто.` }).catch(() => {});
  }
  return json({ status: "ok", pro: await proStatus(me) });
}

async function routeAccountRestore(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const { data: u } = await db.from("users").select("delete_at, hide_feed_prev").eq("tg_id", me).maybeSingle();
  if (!u?.delete_at) return json({ status: "none", pro: await proStatus(me) });
  await db.from("users").update({ delete_at: null, hide_feed: !!u.hide_feed_prev, hide_feed_prev: null }).eq("tg_id", me);
  tg("sendMessage", { chat_id: me, reply_markup: openBtnMk(), text: "✅ Удаление отменено — аккаунт VOOB снова активен. С возвращением!" }).catch(() => {});
  return json({ status: "ok", pro: await proStatus(me) });
}

const FROZEN_BLOCK = new Set(["/friends/add", "/friends/remove", "/friends/request", "/friends/respond", "/friends/privacy",
  "/friends/poke", "/gifts/send", "/gifts/claim", "/profile/handle"]);

async function routeLogout(body: any) {
  if (typeof body?.token === "string") await db.from("sessions").delete().eq("token_hash", await sha256(body.token));
  return json({ ok: true });
}

/* ---------- v1.988: игры по сети (приглашение друга, комната, Крестики-нолики) ---------- */
const NET_POP_S = 60, NET_TTL_S = 600, NET_ONLINE_S = 25, NET_GAMES = new Set(["ttt", "hl", "chk", "che", "golf", "sea", "bil", "arc", "stk", "dk", "k5", "un"]);
const STK_KINDS = 8;
const arcWind = () => ({ v: +(0.2 + Math.random() * 2.8).toFixed(1), d: Math.random() < 0.5 ? -1 : 1 });
/* v1.1101: поле 3×3 (3 в ряд), 4×4 (4 в ряд), 5×5 (4 в ряд) */
const tttSize = (n: unknown) => { const v = Number(n); return v === 4 || v === 5 ? v : 3; };
const tttWL = (n: number) => (n === 3 ? 3 : 4);
const tttLinesCache: Record<number, number[][]> = {};
const tttLinesOf = (n: number) => tttLinesCache[n] ??= (() => {
  const w = tttWL(n), L: number[][] = [];
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) for (const [dr, dc] of [[0, 1], [1, 0], [1, 1], [1, -1]]) {
    const er = r + dr * (w - 1), ec = c + dc * (w - 1);
    if (er < 0 || er >= n || ec < 0 || ec >= n) continue;
    L.push(Array.from({ length: w }, (_, k) => (r + dr * k) * n + c + dc * k));
  }
  return L;
})();
const tttResult = (b: string[], n = 3) => { for (const l of tttLinesOf(n)) { const v = b[l[0]]; if (v && l.every((i) => b[i] === v)) return v; } return b.every((x) => x) ? "d" : ""; };
const tttInit = (x: number, n = 3) => ({ board: Array(n * n).fill(""), turn: "X", x, win: "", n });
const netIso = (agoS: number) => new Date(Date.now() - agoS * 1000).toISOString();
/* ---- шахматы: сервер считает все ходы, шах, мат, пат, ничьи ---- */
const CH_KN = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]], CH_KG = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
const CH_DG = [[-1, -1], [-1, 1], [1, -1], [1, 1]], CH_ST = [[-1, 0], [1, 0], [0, -1], [0, 1]];
const chCol = (p: string) => (p === "" ? "" : p === p.toUpperCase() ? "w" : "b");
function chAttacked(b: string[], sq: number, by: string): boolean {
  const r = sq >> 3, c = sq & 7, P = (x: string) => (by === "w" ? x.toUpperCase() : x.toLowerCase());
  const pr = by === "w" ? r + 1 : r - 1;
  if (pr >= 0 && pr < 8) for (const dc of [-1, 1]) { const cc = c + dc; if (cc >= 0 && cc < 8 && b[pr * 8 + cc] === P("p")) return true; }
  for (const [dr, dc] of CH_KN) { const rr = r + dr, cc = c + dc; if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && b[rr * 8 + cc] === P("n")) return true; }
  for (const [dr, dc] of CH_KG) { const rr = r + dr, cc = c + dc; if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && b[rr * 8 + cc] === P("k")) return true; }
  for (const [dirs, a, z] of [[CH_DG, "b", "q"], [CH_ST, "r", "q"]] as [number[][], string, string][]) for (const [dr, dc] of dirs) {
    let rr = r + dr, cc = c + dc;
    while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) { const x = b[rr * 8 + cc]; if (x) { if (x === P(a) || x === P(z)) return true; break; } rr += dr; cc += dc; }
  }
  return false;
}
const chKing = (b: string[], col: string) => b.indexOf(col === "w" ? "K" : "k");
/* псевдо-легальные ходы: [from, to, prom, flag]  flag: 1=длинный ход пешки, 2=взятие на проходе, 3=рокировка короткая, 4=длинная */
function chPseudo(st: any): number[][] {
  const b: string[] = st.b, col: string = st.turn, out: number[][] = [], opp = col === "w" ? "b" : "w";
  for (let i = 0; i < 64; i++) {
    const p = b[i]; if (!p || chCol(p) !== col) continue;
    const t = p.toLowerCase(), r = i >> 3, c = i & 7;
    if (t === "p") {
      const d = col === "w" ? -1 : 1, start = col === "w" ? 6 : 1, last = col === "w" ? 0 : 7, r1 = r + d;
      if (r1 < 0 || r1 > 7) continue;
      const add = (to: number, fl: number) => { if ((to >> 3) === last) for (const q of [1, 2, 3, 4]) out.push([i, to, q, fl]); else out.push([i, to, 0, fl]); };
      if (!b[r1 * 8 + c]) { add(r1 * 8 + c, 0); if (r === start && !b[(r + 2 * d) * 8 + c]) out.push([i, (r + 2 * d) * 8 + c, 0, 1]); }
      for (const dc of [-1, 1]) {
        const cc = c + dc; if (cc < 0 || cc > 7) continue; const to = r1 * 8 + cc;
        if (b[to] && chCol(b[to]) === opp) add(to, 0); else if (to === st.ep && !b[to]) out.push([i, to, 0, 2]);
      }
    } else if (t === "n" || t === "k") {
      for (const [dr, dc] of t === "n" ? CH_KN : CH_KG) { const rr = r + dr, cc = c + dc; if (rr < 0 || rr > 7 || cc < 0 || cc > 7) continue; const to = rr * 8 + cc; if (chCol(b[to]) !== col) out.push([i, to, 0, 0]); }
      if (t === "k") {
        const home = col === "w" ? 60 : 4, rk = String(st.castle || "");
        if (i === home && !chAttacked(b, i, opp)) {
          const ks = col === "w" ? "K" : "k", qs = col === "w" ? "Q" : "q", R = col === "w" ? "R" : "r";
          if (rk.includes(ks) && b[home + 3] === R && !b[home + 1] && !b[home + 2] && !chAttacked(b, home + 1, opp) && !chAttacked(b, home + 2, opp)) out.push([i, home + 2, 0, 3]);
          if (rk.includes(qs) && b[home - 4] === R && !b[home - 1] && !b[home - 2] && !b[home - 3] && !chAttacked(b, home - 1, opp) && !chAttacked(b, home - 2, opp)) out.push([i, home - 2, 0, 4]);
        }
      }
    } else {
      const dirs = t === "b" ? CH_DG : t === "r" ? CH_ST : CH_DG.concat(CH_ST);
      for (const [dr, dc] of dirs) { let rr = r + dr, cc = c + dc; while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) { const to = rr * 8 + cc, x = b[to]; if (x) { if (chCol(x) !== col) out.push([i, to, 0, 0]); break; } out.push([i, to, 0, 0]); rr += dr; cc += dc; } }
    }
  }
  return out;
}
/* ход на доске; возвращает новую позицию (без истории) */
function chMake(st: any, m: number[]): any {
  const b: string[] = st.b.slice(), [f, t, pr, fl] = m, p = b[f], col = chCol(p), tt = p.toLowerCase(), cap = fl === 2 ? b[t + (col === "w" ? 8 : -8)] : b[t];
  b[t] = p; b[f] = "";
  if (fl === 2) b[t + (col === "w" ? 8 : -8)] = "";
  if (pr) b[t] = (col === "w" ? "QRBN" : "qrbn")[pr - 1];
  if (fl === 3) { b[t - 1] = b[t + 1]; b[t + 1] = ""; } else if (fl === 4) { b[t + 1] = b[t - 2]; b[t - 2] = ""; }
  let cs = String(st.castle || "");
  const strip = (s: string) => { for (const ch of s) cs = cs.replace(ch, ""); };
  if (tt === "k") strip(col === "w" ? "KQ" : "kq");
  for (const sq of [f, t]) { if (sq === 63) strip("K"); else if (sq === 56) strip("Q"); else if (sq === 7) strip("k"); else if (sq === 0) strip("q"); }
  return { b, turn: col === "w" ? "b" : "w", castle: cs, ep: fl === 1 ? (f + t) >> 1 : -1, half: tt === "p" || cap ? 0 : (st.half ?? 0) + 1, cap: cap || "" };
}
function chLegalList(st: any): number[][] {
  const col: string = st.turn, opp = col === "w" ? "b" : "w", out: number[][] = [];
  for (const m of chPseudo(st)) { const n = chMake(st, m), k = chKing(n.b, col); if (k >= 0 && !chAttacked(n.b, k, opp)) out.push(m); }
  return out;
}
function chLegalMap(list: number[][]): Record<string, number[]> {
  const o: Record<string, number[]> = {};
  for (const m of list) { const a = o[m[0]] ?? (o[m[0]] = []); if (!a.includes(m[1])) a.push(m[1]); }
  return o;
}
const chKey = (s: any) => s.b.map((x: string) => x || ".").join("") + s.turn + s.castle + (s.ep >= 0 ? s.ep : "-");
function chInsufficient(b: string[]): boolean {
  const ps = b.filter((x) => x && x.toLowerCase() !== "k");
  if (!ps.length) return true;
  if (ps.some((x) => "pqrPQR".includes(x))) return false;
  if (ps.length === 1) return true;
  if (ps.every((x) => x.toLowerCase() === "b")) { const sq = b.map((x, i) => (x && x.toLowerCase() === "b" ? ((i >> 3) + (i & 7)) & 1 : -1)).filter((x) => x >= 0); return sq.every((x) => x === sq[0]); }
  return false;
}
function chInit(first: number): any {
  const back = "rnbqkbnr", b: string[] = Array(64).fill("");
  for (let c = 0; c < 8; c++) { b[c] = back[c]; b[8 + c] = "p"; b[48 + c] = "P"; b[56 + c] = back[c].toUpperCase(); }
  const st: any = { b, turn: "w", white: first, castle: "KQkq", ep: -1, half: 0, n: 0, win: "", last: null, check: false };
  st.rep = { [chKey(st)]: 1 }; st.legal = chLegalMap(chLegalList(st));
  return st;
}
/* применяет ход игрока; null — ход нелегален */
function chPlay(st: any, from: number, to: number, prom: number, me: number): any {
  const col = st.white === me ? "w" : "b";
  if (st.turn !== col || st.win) return null;
  const list = chLegalList(st), want = prom >= 1 && prom <= 4 ? prom : 1;
  const m = list.find((x) => x[0] === from && x[1] === to && (x[2] === 0 || x[2] === want));
  if (!m) return null;
  const n = chMake(st, m), opp = n.turn, ln = chLegalList(n), k = chKing(n.b, opp), check = k >= 0 && chAttacked(n.b, k, col);
  const ns: any = { ...st, b: n.b, turn: opp, castle: n.castle, ep: n.ep, half: n.half, n: (st.n ?? 0) + 1, check };
  const rep: Record<string, number> = n.half === 0 ? {} : { ...(st.rep ?? {}) }, key = chKey(ns); rep[key] = (rep[key] ?? 0) + 1; ns.rep = rep;
  let win = "", why = "";
  if (!ln.length) { if (check) { win = me as any; why = "mate"; } else { win = "d"; why = "stalemate"; } }
  else if (chInsufficient(n.b)) { win = "d"; why = "material"; }
  else if (rep[key] >= 3) { win = "d"; why = "repeat"; }
  else if (n.half >= 100) { win = "d"; why = "fifty"; }
  ns.win = win; ns.why = why; ns.legal = win ? {} : chLegalMap(ln);
  ns.last = { from, to, by: me, cap: n.cap, prom: m[2] ? "QRBN"[m[2] - 1] : "", fl: m[3] };
  return ns;
}

/* ---- шашки (русские): сервер считает все допустимые ходы ---- */
function chkLegal(b: string[], col: string): number[][] {
  const opp = col === "w" ? "b" : "w", D = [[-1, -1], [-1, 1], [1, -1], [1, 1]], promo = col === "w" ? 0 : 7;
  const inb = (r: number, c: number) => r >= 0 && r < 8 && c >= 0 && c < 8;
  const isOpp = (p: string) => p !== "" && p.toLowerCase() === opp;
  const caps = (pos: number, king: boolean, taken: Set<number>, board: string[]): number[][] => {
    const out: number[][] = [], r0 = Math.floor(pos / 8), c0 = pos % 8;
    for (const [dr, dc] of D) {
      let r = r0 + dr, c = c0 + dc;
      if (king) while (inb(r, c) && board[r * 8 + c] === "") { r += dr; c += dc; }
      if (!inb(r, c)) continue;
      const k = r * 8 + c;
      if (!isOpp(board[k]) || taken.has(k)) continue;
      let lr = r + dr, lc = c + dc;
      const res: { path: number[]; more: boolean }[] = [];
      while (inb(lr, lc) && board[lr * 8 + lc] === "") {
        const L = lr * 8 + lc, t2 = new Set(taken); t2.add(k);
        const sub = caps(L, king || Math.floor(L / 8) === promo, t2, board);
        if (sub.length) sub.forEach((s) => res.push({ path: [pos, ...s], more: true })); else res.push({ path: [pos, L], more: false });
        if (!king) break;
        lr += dr; lc += dc;
      }
      const any = res.some((x) => x.more);
      res.filter((x) => !any || x.more).forEach((x) => out.push(x.path));
    }
    return out;
  };
  const all: number[][] = [];
  for (let p = 0; p < 64; p++) {
    const v = b[p];
    if (!v || v.toLowerCase() !== col) continue;
    const bd = b.slice(); bd[p] = "";
    all.push(...caps(p, v !== v.toLowerCase(), new Set(), bd));
  }
  if (all.length) return all;
  const fwd = col === "w" ? -1 : 1;
  for (let p = 0; p < 64; p++) {
    const v = b[p];
    if (!v || v.toLowerCase() !== col) continue;
    const king = v !== v.toLowerCase(), r0 = Math.floor(p / 8), c0 = p % 8;
    for (const [dr, dc] of D) {
      if (!king && dr !== fwd) continue;
      let r = r0 + dr, c = c0 + dc;
      while (inb(r, c) && b[r * 8 + c] === "") { all.push([p, r * 8 + c]); if (!king) break; r += dr; c += dc; }
    }
  }
  return all;
}
function chkApply(b: string[], path: number[], col: string) {
  const nb = b.slice(), piece = nb[path[0]], took: number[] = [];
  nb[path[0]] = "";
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i], z = path[i + 1];
    const dr = Math.sign(Math.floor(z / 8) - Math.floor(a / 8)), dc = Math.sign((z % 8) - (a % 8));
    let r = Math.floor(a / 8) + dr, c = (a % 8) + dc;
    while (r * 8 + c !== z) { if (nb[r * 8 + c]) took.push(r * 8 + c); r += dr; c += dc; }
  }
  took.forEach((k) => nb[k] = "");
  const last = col === "w" ? 0 : 7;
  let p = piece;
  if (p === p.toLowerCase() && path.some((s) => Math.floor(s / 8) === last)) p = p.toUpperCase();
  nb[path[path.length - 1]] = p;
  return { nb, took, man: piece === piece.toLowerCase() };
}


const SEA_LENS = [4, 3, 2, 2, 1, 1];
function seaCells(sh: number[]): number[] { const [r, c, n, h] = sh, o: number[] = []; for (let k = 0; k < n; k++) o.push(h ? r * 8 + c + k : (r + k) * 8 + c); return o; }
function seaValid(ships: unknown): number[][] | null {
  if (!Array.isArray(ships) || ships.length !== SEA_LENS.length) return null;
  const sh = ships.map((x: any) => (Array.isArray(x) ? x.map(Number) : []));
  if (JSON.stringify(sh.map((x) => x[2]).sort((a, b) => b - a)) !== JSON.stringify(SEA_LENS)) return null;
  const occ = new Map<number, number>();
  for (let k = 0; k < sh.length; k++) {
    const [r, c, n, h] = sh[k];
    if (![r, c, n].every(Number.isInteger) || (h !== 0 && h !== 1) || r < 0 || c < 0 || (h ? c + n > 8 || r > 7 : r + n > 8 || c > 7)) return null;
    for (const i of seaCells(sh[k])) { if (occ.has(i)) return null; occ.set(i, k); }
  }
  for (const [i, k] of occ) for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
    const r = (i >> 3) + dr, c = (i & 7) + dc; if (r < 0 || r > 7 || c < 0 || c > 7) continue;
    const j = occ.get(r * 8 + c); if (j !== undefined && j !== k) return null;
  }
  return sh;
}
const BIL_RACK: [number, number][] = [[150, 380], [150, 110], [158.25, 124.3], [166.5, 138.6], [141.75, 124.3], [133.5, 138.6], [150, 152.9], [150, 138.6]];
/* ---------- Дурак (v1.1102): правила общие с клиентом ---------- */
const dkS = (c: any) => Math.floor(c / 9), dkR = (c: any) => c % 9;
const dkBeats = (a: any, d: any, tr: any) => { const sa = dkS(a), sd = dkS(d); return sa === sd ? dkR(d) > dkR(a) : sd === tr && sa !== tr; };
function dkNew(first: any, rnd: any): any {
  const deck: any = Array.from({ length: 36 }, (_: any, i: any) => i);
  for (let i = 35; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)), t = deck[i]; deck[i] = deck[j]; deck[j] = t; }
  const h: any = [[], []];
  for (let k = 0; k < 6; k++) { h[0].push(deck.pop()); h[1].push(deck.pop()); }
  const tc = deck[0];
  return { deck, tc, tr: dkS(tc), h, tb: [], at: first, ph: "a", tk: false, lim: Math.min(6, h[1 - first].length), win: "", bt: [], n: 0, last: "" };
}
const dkWho = (st: any) => (st.win ? -1 : st.ph === "a" ? st.at : 1 - st.at);
const dkUn = (st: any) => st.tb.findIndex((p: any) => p[1] < 0);
function dkAtkOK(st: any, c: any): boolean {
  if (st.win || st.ph !== "a" || st.tb.length >= st.lim) return false;
  if (!st.tb.length) return true;
  if (!st.tk && st.h[1 - st.at].length === 0) return false;
  return st.tb.some((p: any) => dkR(p[0]) === dkR(c) || (p[1] >= 0 && dkR(p[1]) === dkR(c)));
}
function dkDefOK(st: any, c: any): boolean {
  if (st.win || st.ph !== "d") return false;
  const i = dkUn(st);
  return i >= 0 && dkBeats(st.tb[i][0], c, st.tr);
}
function dkClose(st: any) {
  const df = 1 - st.at, all: any = [];
  for (const p of st.tb) { all.push(p[0]); if (p[1] >= 0) all.push(p[1]); }
  if (st.tk) { for (const c of all) st.h[df].push(c); } else { for (const c of all) st.bt.push(c); }
  st.tb = []; st.last = st.tk ? "take" : "bito"; st.n++;
  for (const s of [st.at, df]) while (st.h[s].length < 6 && st.deck.length) st.h[s].push(st.deck.pop());
  if (!st.tk) st.at = df;
  st.tk = false; st.ph = "a"; st.lim = Math.min(6, st.h[1 - st.at].length);
  if (!st.deck.length) {
    const e0 = !st.h[0].length, e1 = !st.h[1].length;
    if (e0 && e1) st.win = "d"; else if (e0) st.win = "0"; else if (e1) st.win = "1";
  }
  if (st.win) st.ph = "x";
}
function dkAuto(st: any) {
  for (let g = 0; g < 6 && !st.win; g++) {
    if (st.ph === "d") { if (!st.h[1 - st.at].length) { st.tk = true; st.ph = "a"; continue; } break; }
    if (st.ph !== "a" || !st.tb.length) break;
    const can = st.tb.length < st.lim && (st.tk || st.h[1 - st.at].length > 0) && st.h[st.at].some((c: any) => dkAtkOK(st, c));
    if (can) break;
    dkClose(st);
  }
}
function dkMove(st: any, seat: any, m: any, c: any): boolean {
  if (st.win || (seat !== 0 && seat !== 1)) return false;
  const h = st.h[seat];
  if (m === "atk") {
    if (seat !== st.at || !h.includes(c) || !dkAtkOK(st, c)) return false;
    h.splice(h.indexOf(c), 1); st.tb.push([c, -1]); st.ph = st.tk ? "a" : "d";
  } else if (m === "def") {
    if (seat !== 1 - st.at || !h.includes(c) || !dkDefOK(st, c)) return false;
    const i = dkUn(st); h.splice(h.indexOf(c), 1); st.tb[i][1] = c; st.ph = "a";
  } else if (m === "take") {
    if (seat !== 1 - st.at || st.ph !== "d") return false;
    st.tk = true; st.ph = "a";
  } else if (m === "end") {
    if (seat !== st.at || st.ph !== "a" || !st.tb.length) return false;
    dkClose(st);
  } else return false;
  dkAuto(st);
  return true;
}
function dkMask(room: any, me: number) {
  const st = room.state, dk = st?.dk, seat = Array.isArray(st?.p) ? st.p.indexOf(me) : -1;
  if (!dk || seat < 0) return room;
  const done = room.status === "done";
  return { ...room, state: { ...st, dk: { ...dk, deck: dk.deck.map(() => null), bt: dk.bt.map(() => null), h: dk.h.map((hh: any, i: number) => (i === seat || done ? hh : hh.map(() => null))) } } };
}
/* ---------- 105 («Сто одно» с порогом 105): колоду и руки хранит сервер ---------- */
const kS = (c: any) => Math.floor(c / 9), kR = (c: any) => c % 9, KP = [6, 7, 8, 9, 10, 2, 3, 4, 11];
function kShuf(a: any, rnd: any): any { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)), t = a[i]; a[i] = a[j]; a[j] = t; } return a; }
function kNew(first: any, rnd: any, sc: any, rd: any) {
  const deck: any = kShuf(Array.from({ length: 36 }, (_: any, i: any) => i), rnd), h: any = [[], []];
  for (let k = 0; k < 5; k++) { h[0].push(deck.pop()); h[1].push(deck.pop()); }
  let i = deck.length - 1; while (i >= 0 && (kR(deck[i]) === 0 || kR(deck[i]) === 1 || kR(deck[i]) === 6 || kR(deck[i]) === 8)) i--;
  const top = i >= 0 ? deck.splice(i, 1)[0] : deck.pop();
  return { deck, disc: [top], h, at: first, suit: kS(top), pen: 0, drew: false, sc: sc || [0, 0], rd: rd || 1, rr: null, win: "", lm: null, n: 0 };
}
const kTop = (st: any) => st.disc[st.disc.length - 1];
function kOk(st: any, c: any) {
  if (st.pen > 0) return kR(c) === 1;
  if (kR(c) === 6) return true;
  return kS(c) === st.suit || kR(c) === kR(kTop(st));
}
function kDraw(st: any, seat: any, rnd: any) {
  if (!st.deck.length && st.disc.length > 1) { const top = st.disc.pop(); st.deck = kShuf(st.disc.splice(0), rnd); st.disc.push(top); }
  if (!st.deck.length) return -1;
  const c = st.deck.pop(); st.h[seat].push(c); return c;
}
function kEnd(st: any, w: any, rnd: any) {
  const o = 1 - w, pts = st.h[o].reduce((s: any, c: any) => s + KP[kR(c)], 0), sc = st.sc.slice();
  sc[o] += pts; let reset = false; if (sc[o] === 105) { sc[o] = 0; reset = true; }
  st.rr = { n: st.rd, w, pts, h: [st.h[0].slice(), st.h[1].slice()], sc: sc.slice(), reset }; st.sc = sc;
  if (sc[o] > 105) { st.win = String(w); return; }
  const nw = kNew(o, rnd, sc, st.rd + 1);
  st.deck = nw.deck; st.disc = nw.disc; st.h = nw.h; st.at = o; st.suit = nw.suit; st.pen = 0; st.drew = false; st.rd = nw.rd;
}
function kMove(st: any, seat: any, m: any, c: any, s: any, rnd: any) {
  if (st.win || st.at !== seat || (seat !== 0 && seat !== 1)) return false;
  const o = 1 - seat, h = st.h[seat], lm: any = { s: seat, k: m, c: -1, q: -1, d: 0, n: 0 };
  if (m === "play") {
    if (!h.includes(c) || !kOk(st, c)) return false;
    h.splice(h.indexOf(c), 1); st.disc.push(c); const r = kR(c); lm.c = c;
    st.suit = r === 6 && s >= 0 && s <= 3 ? s : kS(c); lm.q = st.suit; st.drew = false;
    if (!h.length) { st.n++; lm.n = st.n; st.lm = lm; kEnd(st, seat, rnd); return true; }
    if (r === 0) { kDraw(st, o, rnd); lm.d = 1; }
    else if (r !== 8) { if (r === 1) st.pen += 2; st.at = o; }
  } else if (m === "draw") {
    if (st.drew) return false;
    if (st.pen > 0) { let d = 0; for (let i = 0; i < st.pen; i++) if (kDraw(st, seat, rnd) >= 0) d++; lm.d = d; st.pen = 0; st.at = o; }
    else { const x = kDraw(st, seat, rnd); lm.d = x >= 0 ? 1 : 0; if (x >= 0 && kOk(st, x)) st.drew = true; else st.at = o; }
  } else if (m === "pass") {
    if (!st.drew) return false; st.drew = false; st.at = o;
  } else return false;
  st.n++; lm.n = st.n; st.lm = lm; return true;
}

function k5Mask(room: any, me: number) {
  const st = room.state, k5 = st?.k5, seat = Array.isArray(st?.p) ? st.p.indexOf(me) : -1;
  if (!k5 || seat < 0) return room;
  return { ...room, state: { ...st, k5: { ...k5, deck: k5.deck.map(() => null), h: k5.h.map((hh: any, i: number) => (i === seat ? hh : hh.map(() => null))) } } };
}
/* ---------- Уно! (BETA) ---------- */
const uC = (id: any) => (id < 100 ? Math.floor(id / 25) : 4);
const uR = (id: any) => { if (id >= 104) return 14; if (id >= 100) return 13; const k = id % 25; return k === 0 ? 0 : k <= 18 ? 1 + ((k - 1) >> 1) : 10 + ((k - 19) >> 1); };
function uShuf(a: any, rnd: any) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)), t = a[i]; a[i] = a[j]; a[j] = t; } return a; }
function uNew(first: any, rnd: any) {
  const deck: any = uShuf(Array.from({ length: 108 }, (_, i) => i), rnd), h: any = [[], []];
  for (let k = 0; k < 7; k++) { h[0].push(deck.pop()); h[1].push(deck.pop()); }
  let i = deck.length - 1; while (i >= 0 && uR(deck[i]) > 9) i--;
  const top: any = deck.splice(i, 1)[0];
  return { deck, disc: [top], h, at: first, col: uC(top), drew: false, win: "", lm: null, n: 0, lack: [[0, 0, 0, 0], [0, 0, 0, 0]] };
}
const uTop = (st: any) => st.disc[st.disc.length - 1];
function uOk(st: any, c: any) { const r = uR(c); if (r >= 13) return true; const t = uTop(st); return uC(c) === st.col || (uR(t) < 13 && uR(t) === r); }
function uDraw(st: any, seat: any, rnd: any) {
  if (!st.deck.length && st.disc.length > 1) { const top = st.disc.pop(); st.deck = uShuf(st.disc.splice(0), rnd); st.disc.push(top); }
  if (!st.deck.length) return -1;
  const c = st.deck.pop(); st.h[seat].push(c); return c;
}
function uMove(st: any, seat: any, m: any, c: any, s: any, rnd: any) {
  if (st.win || st.at !== seat || (seat !== 0 && seat !== 1)) return false;
  const o = 1 - seat, h = st.h[seat], lm = { s: seat, k: m, c: -1, q: -1, d: 0, n: 0, u: 0 };
  if (m === "play") {
    if (!h.includes(c) || !uOk(st, c)) return false;
    h.splice(h.indexOf(c), 1); st.disc.push(c); const r = uR(c); lm.c = c;
    if (r >= 13) { if (!(s >= 0 && s <= 3)) { const n = [0, 0, 0, 0]; h.forEach((x: any) => { if (uC(x) < 4) n[uC(x)]++; }); s = n.indexOf(Math.max(...n)); } st.col = s; } else { st.col = uC(c); st.lack[seat][st.col] = 0; }
    lm.q = st.col; st.drew = false;
    if (!h.length) { st.n++; lm.n = st.n; st.lm = lm; st.win = String(seat); return true; }
    if (h.length === 1) lm.u = 1;
    if (r === 10 || r === 11) { /* пропуск/реверс: на двоих ходишь снова */ }
    else if (r === 12) { let d = 0; for (let i = 0; i < 2; i++) if (uDraw(st, o, rnd) >= 0) d++; lm.d = d; st.lack[o] = [0, 0, 0, 0]; }
    else if (r === 14) { let d = 0; for (let i = 0; i < 4; i++) if (uDraw(st, o, rnd) >= 0) d++; lm.d = d; st.lack[o] = [0, 0, 0, 0]; }
    else st.at = o;
  } else if (m === "draw") {
    if (st.drew) return false;
    const x = uDraw(st, seat, rnd); lm.d = x >= 0 ? 1 : 0;
    if (x >= 0 && uOk(st, x)) st.drew = true; else { if (x >= 0) st.lack[seat][st.col] = 1; st.at = o; }
  } else if (m === "pass") {
    if (!st.drew) return false; st.drew = false; st.at = o;
  } else return false;
  st.n++; lm.n = st.n; st.lm = lm; return true;
}

function unMask(room: any, me: number) {
  const st = room.state, un = st?.un, seat = Array.isArray(st?.p) ? st.p.indexOf(me) : -1;
  if (!un || seat < 0) return room;
  return { ...room, state: { ...st, un: { ...un, deck: un.deck.map(() => null), h: un.h.map((hh: any, i: number) => (i === seat ? hh : hh.map(() => null))) } } };
}
function netView(room: any, me: number) {
  if (room?.game === "dk") return dkMask(room, me);
  if (room?.game === "k5") return k5Mask(room, me);
  if (room?.game === "un") return unMask(room, me);
  const f = room?.state?.fleets;
  if (!f || room.status === "done") return room;
  return { ...room, state: { ...room.state, fleets: { [me]: f[me] } } };
}
function netInit(game: string, host: number, guest: number, first: number, size = 3): any {
  let st: any;
  if (game === "hl") st = { cur: 1 + Math.floor(Math.random() * 13), turn: first, p: [host, guest], s: [0, 0], goal: 7, last: null, win: "" };
  else if (game === "chk") {
    const b: string[] = Array(64).fill("");
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) if ((r + c) % 2 === 1) { if (r < 3) b[r * 8 + c] = "b"; else if (r > 4) b[r * 8 + c] = "w"; }
    st = { b, turn: "w", white: first, win: "", q: 0, last: null, legal: chkLegal(b, "w") };
  } else if (game === "che") st = chInit(first);
  else if (game === "golf") st = { hole: 0, holes: 10, turn: first, p: [host, guest], ball: {}, str: {}, done: {}, tot: {}, last: null, win: "" };
  else if (game === "sea") st = { phase: "place", turn: first, p: [host, guest], fleets: {}, ready: {}, shots: { [host]: {}, [guest]: {} }, sunk: { [host]: [], [guest]: [] }, last: null, win: "" };
  else if (game === "arc") st = { p: [host, guest], turn: first, tc: 0, rounds: 2, per: 3, shot: 0, s: { [host]: 0, [guest]: 0 }, arrows: [], wind: arcWind(), log: [], last: null, win: "" };
  else if (game === "dk") { const dk = dkNew(first === host ? 0 : 1, Math.random); st = { p: [host, guest], dk, turn: [host, guest][dkWho(dk)], win: "" }; }
  else if (game === "un") { const un = uNew(first === host ? 0 : 1, Math.random); st = { p: [host, guest], un, turn: [host, guest][un.at], win: "" }; }
  else if (game === "k5") { const k5 = kNew(first === host ? 0 : 1, Math.random, [0, 0], 1); st = { p: [host, guest], k5, turn: [host, guest][k5.at], win: "" }; }
  else if (game === "stk") st = { p: [host, guest], turn: first, k: Math.floor(Math.random() * STK_KINDS), objs: [], tc: 0, last: null, win: "", loser: 0 };
  else if (game === "bil") st = { turn: first, p: [host, guest], balls: BIL_RACK.map((b) => [b[0], b[1]]), last: null, win: "", foul: false };
  else st = tttInit(first, tttSize(size));
  st.first = first;
  return st;
}
async function netEdit(inv: any, text: string) {
  if (inv?.tg_msg_id) await tg("editMessageText", { chat_id: inv.to_id, message_id: inv.tg_msg_id, text, reply_markup: { inline_keyboard: [] } }).catch(() => {});
}
async function netRoomOf(id: unknown, me: number) {
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) return null;
  const { data } = await db.from("net_rooms").select("*").eq("id", id).maybeSingle();
  return data && (data.host_id === me || data.guest_id === me) ? data : null;
}
async function netSave(room: any, patch: Record<string, unknown>) {
  const { data } = await db.from("net_rooms").update({ ...patch, rev: room.rev + 1, updated_at: new Date().toISOString() })
    .eq("id", room.id).eq("rev", room.rev).select("*").maybeSingle();
  return data;
}
async function routeNetPoll(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const seen = () => db.from("net_presence").upsert({ tg_id: me, seen: new Date().toISOString() }, { onConflict: "tg_id" });
  const out: any = {};
  /* все запросы к базе — параллельно (раньше шли по очереди) */
  let [, inc, og, room]: any[] = await Promise.all([
    seen(),
    db.from("net_invites").select("id, from_id, created_at").eq("to_id", me).eq("status", "pending")
      .gt("created_at", netIso(NET_TTL_S)).order("id", { ascending: false }).limit(3),
    db.from("net_invites").select("id, to_id, status, room_id, created_at").eq("from_id", me)
      .gt("created_at", netIso(NET_TTL_S)).order("id", { ascending: false }).limit(1),
    body?.room ? netRoomOf(body.room, me) : Promise.resolve(null),
  ]);
  out.invites = (inc?.data ?? []).map((i: any) => ({ id: i.id, from: i.from_id, age: Math.floor((Date.now() - new Date(i.created_at).getTime()) / 1000) }));
  out.out = og?.data?.[0] ?? null;
  if (body?.room) {
    /* long-poll: клиент в комнате шлёт lp=1 — держим запрос до смены хода (до ~12 с), проверяя комнату каждые 250 мс */
    if (body?.lp && room && Number(body?.rev) === room.rev && room.status !== "closed") {
      const t0 = Date.now(); let n = 0;
      while (Number(body?.rev) === room.rev && Date.now() - t0 < 12000) {
        await new Promise((r) => setTimeout(r, 250));
        if (++n % 16 === 0) await seen();   /* раз в ~4 с продлеваем своё присутствие */
        room = await netRoomOf(body.room, me);
        if (!room) break;
      }
    }
    if (!room) out.room = { gone: true };
    else {
      const peer = room.host_id === me ? room.guest_id : room.host_id;
      const { data: pr } = await db.from("net_presence").select("seen").eq("tg_id", peer).maybeSingle();
      out.peer_s = pr?.seen ? Math.floor((Date.now() - new Date(pr.seen).getTime()) / 1000) : 999;
      out.room = Number(body?.rev) === room.rev ? { id: room.id, same: true } : netView(room, me);
    }
  }
  return json(out);
}
async function routeNetOnline(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const ids = (Array.isArray(body?.ids) ? body.ids : []).map(Number).filter((x: number) => x > 0).slice(0, 200);
  /* v1.1096: сам факт опроса = «я в VOOB» (друзья видят это и показывают плашку) */
  if (body?.beat) await db.from("net_presence").upsert({ tg_id: me, seen: new Date().toISOString() }, { onConflict: "tg_id" });
  if (!ids.length) return json({ online: [] });
  const { data: fr } = await db.from("friends").select("b").eq("a", me).in("b", ids);
  const ok = (fr ?? []).map((x: any) => x.b);
  const { data } = ok.length ? await db.from("net_presence").select("tg_id").in("tg_id", ok).gt("seen", netIso(NET_ONLINE_S)) : { data: [] };
  return json({ online: (data ?? []).map((x: any) => x.tg_id) });
}
async function routeNetInvite(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const other = Number(body?.tg_id);
  if (!other || other === me || !(await areFriends(me, other))) return fail("Звать можно только друзей", 403);
  if ((await deactivatedSet([other])).size) return fail("Пользователь недоступен", 404);
  const { data: last } = await db.from("net_invites").select("created_at").eq("from_id", me).eq("to_id", other).order("id", { ascending: false }).limit(1);
  if (last?.[0] && Date.now() - new Date(last[0].created_at).getTime() < 30000) return json({ status: "soon" });
  const { data: old } = await db.from("net_invites").select("*").eq("from_id", me).eq("status", "pending");
  for (const o of old ?? []) { await db.from("net_invites").update({ status: "cancelled" }).eq("id", o.id); await netEdit(o, "Приглашение отменено"); }
  const { data: inv, error } = await db.from("net_invites").insert({ from_id: me, to_id: other }).select("id").single();
  if (error || !inv) return fail("Не получилось пригласить", 500);
  const { data: pr } = await db.from("net_presence").select("seen").eq("tg_id", other).maybeSingle();
  const online = !!pr?.seen && Date.now() - new Date(pr.seen).getTime() < NET_ONLINE_S * 1000;
  const name = displayName(await userInfo(me));
  const r = await tg("sendMessage", { chat_id: other, text: `🎮 ${name} зовёт тебя сыграть в VOOB по сети`, disable_notification: online,
    reply_markup: { inline_keyboard: [[{ text: "Принять", url: `https://t.me/${await botName()}/VOOB?startapp=n_${inv.id}` }]] } }).catch(() => null);
  if (r?.ok && r.result?.message_id) await db.from("net_invites").update({ tg_msg_id: r.result.message_id }).eq("id", inv.id);
  return json({ status: "ok", id: inv.id, online, popup_s: NET_POP_S });
}
async function routeNetRespond(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const { data: inv } = await db.from("net_invites").select("*").eq("id", Number(body?.id)).eq("to_id", me).maybeSingle();
  if (!inv) return fail("Приглашение не найдено", 404);
  if (inv.status !== "pending") return json({ status: inv.status });
  if (Date.now() - new Date(inv.created_at).getTime() > NET_TTL_S * 1000) {
    await db.from("net_invites").update({ status: "expired" }).eq("id", inv.id);
    await netEdit(inv, "Приглашение истекло");
    return json({ status: "expired" });
  }
  if (!body?.accept) {
    await db.from("net_invites").update({ status: "declined" }).eq("id", inv.id);
    await netEdit(inv, "Ты отклонил приглашение");
    return json({ status: "declined" });
  }
  const { data: room, error } = await db.from("net_rooms").insert({ host_id: inv.from_id, guest_id: me }).select("*").single();
  if (error || !room) return fail("Не получилось создать комнату", 500);
  await db.from("net_invites").update({ status: "accepted", room_id: room.id }).eq("id", inv.id);
  await netEdit(inv, "Принято ✅ Вы в одной комнате");
  return json({ status: "ok", room });
}
async function routeNetCancel(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const { data: inv } = await db.from("net_invites").select("*").eq("id", Number(body?.id)).eq("from_id", me).eq("status", "pending").maybeSingle();
  if (inv) { await db.from("net_invites").update({ status: "cancelled" }).eq("id", inv.id); await netEdit(inv, "Приглашение отменено"); }
  return json({ ok: true });
}
async function routeNetAct(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const room = await netRoomOf(body?.room, me);
  if (!room) return fail("Комната закрыта", 404);
  const host = room.host_id === me, act = String(body?.act ?? "");
  if (room.status === "closed") return json({ room });
  let next: any = null;
  if (act === "leave") next = await netSave(room, { status: "closed" });
  else if (act === "game" && host && room.status === "lobby" && NET_GAMES.has(String(body?.game))) next = await netSave(room, { game: String(body.game), guest_ready: false });
  else if (act === "size" && host && room.status === "lobby") next = await netSave(room, { state: { ...(room.state ?? {}), n: tttSize(body?.n) } });
  else if (act === "ready" && !host && room.status === "lobby") next = await netSave(room, { guest_ready: !room.guest_ready });
  else if (act === "start" && host && room.status === "lobby" && room.game && room.guest_ready) next = await netSave(room, { status: "playing", state: netInit(room.game, room.host_id, room.guest_id, room.host_id, tttSize(room.state?.n)) });
  else if (act === "tolobby" && host && room.status === "done") next = await netSave(room, { status: "lobby", game: null, guest_ready: false, state: {} });
  else if (act === "rematch" && room.status === "done") next = await netSave(room, { status: "playing", state: netInit(room.game, room.host_id, room.guest_id, (room.state?.first ?? room.state?.x) === room.host_id ? room.guest_id : room.host_id, tttSize(room.state?.n)) });
  else if (room.status === "playing" && room.game === "hl" && act === "guess") {
    const st = room.state, dir = String(body?.dir);
    if (st.turn === me && (dir === "hi" || dir === "lo")) {
      let nx = 1 + Math.floor(Math.random() * 13);
      while (nx === st.cur) nx = 1 + Math.floor(Math.random() * 13);
      const ok = (dir === "hi") === (nx > st.cur), idx = me === st.p[0] ? 0 : 1, s2 = st.s.slice();
      if (ok) s2[idx]++;
      const other = idx === 0 ? st.p[1] : st.p[0], win = s2[idx] >= st.goal ? me : "";
      next = await netSave(room, { status: win ? "done" : "playing", state: { ...st, cur: nx, s: s2, turn: ok ? me : other, last: { prev: st.cur, next: nx, dir, ok, by: me }, win } });
    }
  }
  else if (room.status === "playing" && room.game === "chk" && act === "move") {
    const st = room.state, col = st.white === me ? "w" : "b", path = Array.isArray(body?.path) ? body.path.map(Number) : [];
    const key = JSON.stringify(path);
    if (st.turn === col && (st.legal ?? []).some((m: number[]) => JSON.stringify(m) === key)) {
      const { nb, took, man } = chkApply(st.b, path, col), nxt = col === "w" ? "b" : "w", legal = chkLegal(nb, nxt);
      const q = took.length || man ? 0 : (st.q ?? 0) + 1;
      const win = !legal.length ? me : q >= 60 ? "d" : "";
      next = await netSave(room, { status: win ? "done" : "playing", state: { ...st, b: nb, turn: nxt, legal: win ? [] : legal, q, last: { path, took, by: me }, win } });
    }
  }
  else if (room.status === "playing" && room.game === "che" && act === "move") {
    const ns = chPlay(room.state, Number(body?.from), Number(body?.to), Number(body?.prom) || 0, me);
    if (ns) next = await netSave(room, { status: ns.win ? "done" : "playing", state: ns });
  }
  else if (room.status === "playing" && room.game === "che" && act === "resign") {
    const st = room.state, other = me === room.host_id ? room.guest_id : room.host_id;
    if (!st.win) next = await netSave(room, { status: "done", state: { ...st, win: other, why: "resign", legal: {} } });
  }
  else if (room.status === "playing" && room.game === "golf" && act === "shot") {
    const st = room.state, num = (v: unknown, lim: number) => Math.max(-lim, Math.min(lim, Number(v) || 0));
    if (st.turn === me && !st.done?.[me]) {
      const other = me === st.p[0] ? st.p[1] : st.p[0], sunk = !!body?.sunk;
      const x = num(body?.x, 400), y = num(body?.y, 600);
      const str = { ...st.str, [me]: (st.str?.[me] ?? 0) + 1 }, ball = { ...st.ball, [me]: [x, y] }, done: any = { ...st.done };
      if (sunk || str[me] >= 7) done[me] = true;
      const last = { by: me, hole: st.hole, x0: num(body?.x0, 400), y0: num(body?.y0, 600), vx: num(body?.vx, 3000), vy: num(body?.vy, 3000), x, y, sunk, n: room.rev + 1 };
      let hole = st.hole, tot = { ...st.tot }, turn: number = done[other] ? me : other, status = "playing", win: any = "", nball: any = ball, nstr: any = str, ndone: any = done;
      if (done[st.p[0]] && done[st.p[1]]) {
        for (const pid of st.p) tot[pid] = (tot[pid] ?? 0) + (str[pid] ?? 0);
        if (hole + 1 >= st.holes) { status = "done"; turn = me; win = tot[st.p[0]] === tot[st.p[1]] ? "d" : tot[st.p[0]] < tot[st.p[1]] ? st.p[0] : st.p[1]; }
        else { hole++; nball = {}; nstr = {}; ndone = {}; turn = st.p[hole % 2]; }
      }
      next = await netSave(room, { status, state: { ...st, hole, tot, ball: nball, str: nstr, done: ndone, turn, last, win } });
    }
  }
  else if (room.status === "playing" && room.game === "arc" && act === "shot") {
    const st = room.state, other = me === st.p[0] ? st.p[1] : st.p[0];
    if (st.turn === me && !st.win) {
      const cl = (v: unknown) => Math.max(-1.8, Math.min(1.8, Number(v) || 0));
      const x = +cl(body?.x).toFixed(3), y = +cl(body?.y).toFixed(3), d = Math.hypot(x, y);
      const sc = d >= 1 ? 0 : Math.max(1, 10 - Math.floor(d * 10));
      const shot = st.shot + 1, s = { ...st.s, [me]: (st.s?.[me] ?? 0) + sc };
      const entry = { by: me, x, y, sc, w: st.wind, t: st.tc, n: room.rev + 1 };
      const log = [...(st.log ?? []), entry].slice(-16);
      let arrows: any[] = [...(st.arrows ?? []), { by: me, x, y, sc }], turn: number = me, nshot = shot, tc = st.tc, status = "playing", win: any = "";
      if (shot >= st.per) {
        tc++; nshot = 0; arrows = []; turn = other;
        if (tc >= st.rounds * 2) { status = "done"; turn = me; win = s[st.p[0]] === s[st.p[1]] ? "d" : s[st.p[0]] > s[st.p[1]] ? st.p[0] : st.p[1]; }
      }
      next = await netSave(room, { status, state: { ...st, s, arrows, shot: nshot, tc, turn, wind: arcWind(), log, last: entry, win } });
    }
  }
  else if (room.status === "playing" && room.game === "stk" && act === "drop") {
    const st = room.state, other = me === st.p[0] ? st.p[1] : st.p[0], n = (st.objs ?? []).length, P: any[] = Array.isArray(body?.poses) ? body.poses : [];
    const cl = (v: unknown, lo: number, hi: number) => Math.max(lo, Math.min(hi, Number(v) || 0));
    if (st.turn === me && !st.win && P.length === n + 1 && n < 24) {
      const poses = P.map((o: any, i: number) => ({ k: i < n ? st.objs[i].k : st.k, x: +cl(o?.x, -300, 660).toFixed(1), y: +cl(o?.y, -300, 1000).toFixed(1), a: +cl(o?.a, -60, 60).toFixed(3) }));
      const fell = poses.some((o: any) => o.y > 500 || o.x < 20 || o.x > 340);
      const fr: any[] = Array.isArray(body?.tr?.f) ? body.tr.f.slice(0, 60) : [];
      const f2 = fr.map((a: any) => (Array.isArray(a) ? a.slice(0, (n + 1) * 3).map((v: unknown) => Math.round(cl(v, -30000, 100000))) : []));
      let status = "playing", win: any = "", loser = 0;
      if (fell) { status = "done"; win = other; loser = me; } else if (n + 1 >= 24) { status = "done"; win = "d"; }
      next = await netSave(room, { status, state: { ...st, objs: poses, turn: other, k: Math.floor(Math.random() * STK_KINDS), tc: st.tc + 1, last: { by: me, n: room.rev + 1, k: st.k, tr: { f: f2 } }, win, loser } });
    }
  }
  else if (room.status === "playing" && room.game === "dk" && act === "dk") {
    const st = room.state, seat = st.p.indexOf(me), m = String(body?.m ?? ""), c = Number(body?.c);
    if (seat >= 0 && st.dk && dkWho(st.dk) === seat && dkMove(st.dk, seat, m, c)) {
      const w = st.dk.win, win = w === "" ? "" : w === "d" ? "d" : st.p[Number(w)];
      next = await netSave(room, { status: win ? "done" : "playing", state: { ...st, turn: win ? 0 : st.p[dkWho(st.dk)], win } });
    }
  }
  else if (room.status === "playing" && room.game === "un" && act === "un") {
    const st = room.state, seat = st.p.indexOf(me), m = String(body?.m ?? ""), c = Number(body?.c), su = Number(body?.s);
    if (seat >= 0 && st.un && st.un.at === seat && uMove(st.un, seat, m, Number.isFinite(c) ? c : -1, Number.isFinite(su) ? su : -1, Math.random)) {
      const w = st.un.win, win = w === "" ? "" : st.p[Number(w)];
      next = await netSave(room, { status: win ? "done" : "playing", state: { ...st, turn: win ? 0 : st.p[st.un.at], win } });
    }
  }
  else if (room.status === "playing" && room.game === "k5" && act === "k5") {
    const st = room.state, seat = st.p.indexOf(me), m = String(body?.m ?? ""), c = Number(body?.c), su = Number(body?.s);
    if (seat >= 0 && st.k5 && st.k5.at === seat && kMove(st.k5, seat, m, Number.isFinite(c) ? c : -1, Number.isFinite(su) ? su : -1, Math.random)) {
      const w = st.k5.win, win = w === "" ? "" : st.p[Number(w)];
      next = await netSave(room, { status: win ? "done" : "playing", state: { ...st, turn: win ? 0 : st.p[st.k5.at], win } });
    }
  }
  else if (room.status === "playing" && room.game === "sea" && act === "fleet") {
    const st = room.state, sh = seaValid(body?.ships);
    if (st.phase === "place" && sh && !st.ready?.[me]) {
      const fleets = { ...st.fleets, [me]: sh }, ready = { ...st.ready, [me]: true }, both = ready[st.p[0]] && ready[st.p[1]];
      next = await netSave(room, { state: { ...st, fleets, ready, phase: both ? "war" : "place" } });
    }
  }
  else if (room.status === "playing" && room.game === "sea" && act === "shot") {
    const st = room.state, i = Number(body?.i), other = me === st.p[0] ? st.p[1] : st.p[0];
    if (st.phase === "war" && st.turn === me && Number.isInteger(i) && i >= 0 && i < 64 && !st.shots[me]?.[i]) {
      const fleet: number[][] = st.fleets[other], shots = { ...st.shots, [me]: { ...st.shots[me] } }, mine = shots[me];
      const ship = fleet.find((x) => seaCells(x).includes(i));
      mine[i] = ship ? 2 : 1;
      let res = ship ? "hit" : "miss"; const sunk = { ...st.sunk, [other]: st.sunk[other].slice() };
      if (ship && seaCells(ship).every((c) => mine[c] === 2)) {
        res = "sunk"; sunk[other].push(ship);
        for (const c of seaCells(ship)) for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
          const r = (c >> 3) + dr, cc = (c & 7) + dc; if (r >= 0 && r < 8 && cc >= 0 && cc < 8 && !mine[r * 8 + cc]) mine[r * 8 + cc] = 1;
        }
      }
      const win = sunk[other].length >= SEA_LENS.length ? me : "";
      next = await netSave(room, { status: win ? "done" : "playing", state: { ...st, shots, sunk, turn: ship ? me : other, last: { by: me, i, res, n: room.rev + 1 }, win } });
    }
  }
  else if (room.status === "playing" && room.game === "bil" && act === "shot") {
    const st = room.state, other = me === st.p[0] ? st.p[1] : st.p[0], num = (v: unknown, lim: number) => Math.max(-lim, Math.min(lim, Number(v) || 0));
    const nb: any[] = Array.isArray(body?.b) ? body.b : [], pot: number[] = (Array.isArray(body?.pot) ? body.pot : []).map(Number);
    const okPot = pot.every((k, j) => Number.isInteger(k) && k >= 0 && k < 8 && st.balls[k] && pot.indexOf(k) === j);
    const okB = nb.length === 8 && nb.every((x, k) => !!x === !!(st.balls[k] && !pot.includes(k)));
    if (st.turn === me && !st.win && okPot && okB) {
      const balls = nb.map((x, k) => (x ? [num(x[0], 300), num(x[1], 480)] : null));
      const mineIdx = me === st.p[0] ? [1, 2, 3] : [4, 5, 6], foul = pot.includes(0), potMine = pot.some((k) => mineIdx.includes(k));
      const clearedBefore = mineIdx.every((k) => !st.balls[k]);
      if (foul) { const spots: [number, number][] = [[150, 380], [150, 330], [110, 380], [190, 380], [150, 430]]; balls[0] = spots.find((sp) => balls.every((b, k) => k === 0 || !b || Math.hypot(b[0] - sp[0], b[1] - sp[1]) > 17)) ?? spots[0]; }
      let win: any = "";
      if (pot.includes(7)) win = !foul && clearedBefore ? me : other;
      const last = { by: me, vx: num(body?.vx, 3000), vy: num(body?.vy, 3000), b0: st.balls, pot, foul, n: room.rev + 1 };
      next = await netSave(room, { status: win ? "done" : "playing", state: { ...st, balls, turn: !foul && potMine && !win ? me : other, last, win, foul } });
    }
  }
  else if (act === "move" && room.status === "playing" && room.game === "ttt") {
    const st = room.state, i = Number(body?.i), mine = st.x === me ? "X" : "O";
    const n = tttSize(st.n);
    if (Number.isInteger(i) && i >= 0 && i < n * n && st.turn === mine && !st.board[i]) {
      const board = st.board.slice(); board[i] = mine;
      const win = tttResult(board, n);
      next = await netSave(room, { status: win ? "done" : "playing", state: { ...st, board, win, turn: mine === "X" ? "O" : "X" } });
    }
  }
  return json({ room: netView(next ?? (await netRoomOf(body?.room, me)), me) });
}

/* ---------- Привычки: напоминания от бота ---------- */
async function routeHabitsRemind(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const today = lday(Date.now()), seen = new Set<string>(), rows: any[] = [];
  for (const it of (Array.isArray(body?.items) ? body.items : []).slice(0, 40)) {
    const hid = String(it?.id ?? "").slice(0, 40), mins = Math.floor(Number(it?.m));
    if (!hid || seen.has(hid) || !(mins >= 0 && mins < 1440)) continue;
    seen.add(hid); rows.push({ hid, title: String(it?.t ?? "").trim().slice(0, 40) || "Привычка", emoji: String(it?.e ?? "✅").slice(0, 8) || "✅", mins, done: !!it?.d });
  }
  const { data: old } = await db.from("habit_reminders").select("hid, mins, sent_day").eq("tg_id", me);
  const om = new Map<string, any>((old ?? []).map((o: any) => [o.hid, o]));
  if (rows.length) {
    const up = rows.map((r) => { const o = om.get(r.hid); return { tg_id: me, hid: r.hid, title: r.title, emoji: r.emoji, mins: r.mins, done_day: r.done ? today : null,
      sent_day: o && o.mins === r.mins ? o.sent_day : null, updated_at: new Date().toISOString() }; });
    const { error } = await db.from("habit_reminders").upsert(up, { onConflict: "tg_id,hid" });
    if (error) return fail("Не получилось сохранить напоминания", 500);
  }
  const drop = (old ?? []).map((o: any) => o.hid).filter((h: string) => !seen.has(h) && (body?.v === 2 || !h.startsWith("_")));   // «_» — вода и вес: старое приложение о них не знает
  if (drop.length) await db.from("habit_reminders").delete().eq("tg_id", me).in("hid", drop);
  return json({ status: "ok", n: rows.length });
}
async function routeCronHabits(req: Request) {
  if (!CRON_SECRET || !safeEqual(req.headers.get("x-cron-secret") ?? "", CRON_SECRET)) return fail("Нет доступа", 403);
  const now = Date.now(), today = lday(now), nowMin = Math.floor(((now + TZ_MS) % DAY) / 60000);
  const { data } = await db.from("habit_reminders").select("tg_id, hid, title, emoji, done_day, sent_day").lte("mins", nowMin).gte("mins", Math.max(0, nowMin - 90)).limit(600);
  const due = (data ?? []).filter((r: any) => r.sent_day !== today && r.done_day !== today);
  const by = new Map<number, any[]>(); for (const r of due) { if (!by.has(r.tg_id)) by.set(r.tg_id, []); by.get(r.tg_id)!.push(r); }
  if (!by.size) return json({ status: "none" });
  const { data: us } = await db.from("users").select("tg_id").in("tg_id", [...by.keys()]).eq("notify_ok", true).or("blocked.is.null,blocked.eq.false").is("delete_at", null);
  const ok = new Set((us ?? []).map((u: any) => u.tg_id));
  let sent = 0;
  for (const [id, list] of by) {
    if (!ok.has(id)) { await db.from("habit_reminders").update({ sent_day: today }).eq("tg_id", id).in("hid", list.map((x: any) => x.hid)); continue; }
    const own = list.filter((x: any) => String(x.hid).startsWith("_")), hab = list.filter((x: any) => !String(x.hid).startsWith("_"));   // «_» — вода и вес из «Приложений»
    const parts = [...new Set(own.map((x: any) => `${x.emoji} ${x.title}`))];
    if (hab.length) parts.push(hab.length === 1 ? `⏰ ${hab[0].emoji} «${hab[0].title}» — пора отметить. Серия ждёт` : `⏰ Пора отметить привычки:\n${hab.slice(0, 6).map((x: any) => `${x.emoji} ${x.title}`).join("\n")}`);
    const text = parts.join("\n\n");
    const r = await tg("sendMessage", { chat_id: id, text, reply_markup: openBtnMk() }).catch(() => null);
    if (r?.ok) { sent++; await db.from("habit_reminders").update({ sent_day: today }).eq("tg_id", id).in("hid", list.map((x: any) => x.hid)); }
    else await db.from("users").update({ notify_ok: false }).eq("tg_id", id);
  }
  return json({ status: "ok", sent });
}

/* ---------- Привычки: споры (режим «Дуэль») ---------- */
const dayLabel = (day: number) => new Date(day * DAY).toLocaleDateString("ru-RU", { day: "numeric", month: "long", timeZone: "UTC" });
const duelDaysOk = (n: number) => Number.isInteger(n) && n >= 3 && n <= 365;   // v1.1095: срок спора свободный (7 / 14 / 30 или свой)
async function duelNames(ids: number[]) {
  const { data } = ids.length ? await db.from("users").select("tg_id, first_name, username, handle").in("tg_id", ids) : { data: [] };
  const m = new Map<number, any>(); for (const u of data ?? []) m.set(u.tg_id, u); return m;
}
// v1.1165: подсчёт по плану. Чит-день считается выполненным. d — каждый день, w — N раз в неделю, wd — дни недели, ev — раз в K дней
const wdOf = (n: number) => (n + 3) % 7;
const cleanWd = (a: any) => [...new Set((Array.isArray(a) ? a : []).map((x: any) => Math.floor(Number(x))).filter((x: number) => x >= 0 && x <= 6))].sort().slice(0, 3) as number[];
// чит-день: отмечен вручную или (режим «по дням недели») день недели входит в набор игрока
function duelOk(d: any, rows: any[], wds: number[] | null) {
  const set = new Set(rows.filter((x: any) => x.cheat || x.v >= d.goal).map((x: any) => x.day));
  if (d.cheat_mode === "wd" && wds?.length && d.starts_on != null) for (let n = d.starts_on; n <= d.ends_on; n++) if (wds.includes(wdOf(n))) set.add(n);
  return set;
}
function duelScore(d: any, rows: any[], cwd: number[] | null = null) {
  const ok = duelOk(d, rows, cwd);
  const t = d.sch_t ?? "d";
  if (t === "w") {
    const q = Math.max(1, Math.min(7, d.sch_n || 3)); let done = 0, plan = 0;
    for (let w = d.starts_on - wdOf(d.starts_on); w <= d.ends_on; w += 7) {
      const a = Math.max(w, d.starts_on), b = Math.min(w + 6, d.ends_on), quota = Math.min(q, b - a + 1); let c = 0;
      for (let n = a; n <= b; n++) if (ok.has(n)) c++;
      plan += quota; done += Math.min(c, quota);
    }
    return { done, plan };
  }
  const k = Math.max(2, Math.min(7, d.sch_k || 2)), wds: number[] = d.sch_d ?? [], pl: number[] = [];
  for (let n = d.starts_on; n <= d.ends_on; n++) if (t === "wd" ? wds.includes(wdOf(n)) : t === "ev" ? (n - d.starts_on) % k === 0 : true) pl.push(n);
  return { done: pl.filter((n) => ok.has(n)).length, plan: pl.length };
}
async function duelFinish(d: any) {
  const today = lday(Date.now());
  if (d.status === "pending" && Date.now() - new Date(d.created_at).getTime() > 7 * DAY) {
    await db.from("habit_duels").update({ status: "cancelled" }).eq("id", d.id).eq("status", "pending"); return { ...d, status: "cancelled" };
  }
  if (d.status !== "active" || today <= d.ends_on) return d;
  const { data: lg } = await db.from("habit_duel_logs").select("tg_id, day, v, cheat").eq("duel_id", d.id).gte("day", d.starts_on).lte("day", d.ends_on);
  const sc = (id: number) => duelScore(d, (lg ?? []).filter((x: any) => x.tg_id === id), id === d.from_id ? d.from_wd : d.to_wd);
  const sv = d.kind === "survive", tm = d.kind === "team", a = sv ? 0 : sc(d.from_id).done, b = sv ? 0 : sc(d.to_id).done, need = Math.ceil(sc(d.from_id).plan * 0.7), draw = tm ? (a >= need && b >= need) : a === b;
  const { data: upd } = await db.from("habit_duels").update({ status: "done", ended_at: new Date().toISOString(), draw, winner: (draw || tm) ? null : (a > b ? d.from_id : d.to_id) })
    .eq("id", d.id).eq("status", "active").select("*").maybeSingle();
  if (!upd) return d;
  const st = d.stake ? `\n🎯 Ставка: ${d.stake}` : "";
  for (const [me, mine, theirs] of [[d.from_id, a, b], [d.to_id, b, a]] as [number, number, number][]) {
    const head = tm ? (draw ? "🤝 Цель достигнута вместе" : "😬 Команда не дотянула до цели") : draw ? (sv ? "🤝 Оба продержались" : "🤝 Ничья") : (upd.winner === me ? "🏆 Ты победил" : "Спор окончен — победил соперник");
    notify(me, `${head} · «${d.title}»${sv ? "" : tm ? `\nТы: ${mine}, друг: ${theirs} из ${need} ${d.sch_t === "w" ? "отметок" : "дн."}` : `\n${mine} : ${theirs}`}${st}`);
  }
  return upd;
}
function duelItem(d: any, me: number, lg: any[], names: Map<number, any>, rq?: any) {
  const peer = d.from_id === me ? d.to_id : d.from_id, today = lday(Date.now());
  const mine = lg.filter((x) => x.duel_id === d.id && x.tg_id === me), theirs = lg.filter((x) => x.duel_id === d.id && x.tg_id === peer);
  const days = (arr: any[]) => arr.filter((x) => x.v >= d.goal || x.cheat).map((x) => x.day), cheats = (arr: any[]) => arr.filter((x) => x.cheat).map((x) => x.day);
  const myWd = d.from_id === me ? d.from_wd : d.to_wd, peerWd = d.from_id === me ? d.to_wd : d.from_wd, sm = duelScore(d, mine, myWd), sp = duelScore(d, theirs, peerWd);
  const autoWd = (wds: number[] | null) => { const r: number[] = []; if (d.cheat_mode === "wd" && wds?.length && d.starts_on != null) for (let n = d.starts_on; n <= d.ends_on; n++) if (wds.includes(wdOf(n))) r.push(n); return r; };
  return { id: d.id, kind: d.kind ?? "duel", need: Math.ceil(sm.plan * 0.7), plan: sm.plan, my_done: sm.done, peer_done: sp.done, my_cheats: [...new Set([...cheats(mine), ...autoWd(myWd)])].sort(), peer_cheats: [...new Set([...cheats(theirs), ...autoWd(peerWd)])].sort(), cheat_w: d.cheat_w ?? 0, cheat_mode: d.cheat_mode ?? "q", my_cheat_wd: myWd ?? [], peer_cheat_wd: peerWd ?? [],
    sch: { t: d.sch_t ?? "d", n: d.sch_n ?? null, d: d.sch_d ?? null, k: d.sch_k ?? null }, started_at: d.started_at ? new Date(d.started_at).getTime() : null, ended_at: d.ended_at ? new Date(d.ended_at).getTime() : null, mine: d.from_id === me, peer, peer_name: displayName(names.get(peer) ?? { tg_id: peer }), title: d.title, emoji: d.emoji, goal: d.goal, days: d.days, stake: d.stake,
    status: d.status, starts_on: d.starts_on, ends_on: d.ends_on, start_day: d.start_day ?? null, today, winner: d.winner, draw: d.draw, my_days: days(mine), peer_days: days(theirs),
    my_today: mine.find((x) => x.day === today)?.v ?? 0, peer_today: theirs.find((x) => x.day === today)?.v ?? 0,
    req: rq ? { id: rq.id, kind: rq.kind, days: rq.days, stake: rq.stake, title: rq.title ?? null, start_day: rq.start_day ?? null, mine: rq.from_id === me, at: new Date(rq.created_at).getTime() } : null };
}
const REQ_TTL = 48 * 3600e3;   // v1.1204: запрос на изменение/удаление живёт 48 часов
async function duelReqs(ids: number[]) {
  const m = new Map<number, any>(); if (!ids.length) return m;
  const { data } = await db.from("habit_duel_requests").select("*").in("duel_id", ids).eq("status", "pending");
  for (const r of data ?? []) {
    if (Date.now() - new Date(r.created_at).getTime() > REQ_TTL) { await db.from("habit_duel_requests").update({ status: "expired", resolved_at: new Date().toISOString() }).eq("id", r.id).eq("status", "pending"); continue; }
    m.set(r.duel_id, r);
  }
  return m;
}
async function routeDuelList(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const { data } = await db.from("habit_duels").select("*").or(`from_id.eq.${me},to_id.eq.${me}`).order("id", { ascending: false }).limit(30);
  const rows: any[] = [];
  for (const d of data ?? []) rows.push(await duelFinish(d));
  const keep = rows.filter((d) => d.status === "pending" || d.status === "active" || (d.status === "done" && Date.now() - new Date(d.ended_at ?? d.created_at).getTime() < 14 * DAY));
  const ids = keep.map((d) => d.id);
  const { data: lg } = ids.length ? await db.from("habit_duel_logs").select("duel_id, tg_id, day, v, cheat").in("duel_id", ids) : { data: [] };
  const names = await duelNames([...new Set(keep.map((d) => (d.from_id === me ? d.to_id : d.from_id)))]);
  const rqs = await duelReqs(ids);
  return json({ duels: keep.map((d) => duelItem(d, me, lg ?? [], names, rqs.get(d.id))) });
}
async function routeDuelGet(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const { data: d0 } = await db.from("habit_duels").select("*").eq("id", Number(body?.id)).maybeSingle();
  if (!d0 || (d0.from_id !== me && d0.to_id !== me)) return fail("Спор не найден", 404);
  const d = await duelFinish(d0);
  const { data: lg } = await db.from("habit_duel_logs").select("duel_id, tg_id, day, v, cheat").eq("duel_id", d.id);
  const { data: ev } = await db.from("habit_duel_events").select("tg_id, kind, created_at").eq("duel_id", d.id).order("id", { ascending: false }).limit(15);
  const names = await duelNames([d.from_id, d.to_id]);
  const rqs = await duelReqs([d.id]);
  return json({ duel: duelItem(d, me, lg ?? [], names, rqs.get(d.id)), events: (ev ?? []).map((e: any) => ({ mine: e.tg_id === me, kind: e.kind, at: e.created_at })) });
}
async function routeDuelCreate(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const to = Number(body?.to), title = String(body?.title ?? "").trim().slice(0, 40), emoji = String(body?.emoji ?? "✅").slice(0, 8) || "✅";
  const kind = body?.kind === "survive" ? "survive" : body?.kind === "team" ? "team" : "duel", goal = kind === "survive" ? 1 : Math.max(1, Math.min(20, Math.floor(Number(body?.goal) || 1))), days = Number(body?.days), stake = String(body?.stake ?? "").trim().slice(0, 60);
  const startIn = Math.max(0, Math.min(60, Math.floor(Number(body?.start_in) || 0))), startDay = startIn ? lday(Date.now()) + startIn : null;   // v1.1162: дата старта вперёд (до 60 дней)
  const schT = ["w", "wd", "ev"].includes(body?.sch_t) && kind !== "survive" ? body.sch_t : "d";
  const schN = schT === "w" ? Math.max(1, Math.min(7, Math.floor(Number(body?.sch_n) || 3))) : null, schK = schT === "ev" ? Math.max(2, Math.min(7, Math.floor(Number(body?.sch_k) || 2))) : null;
  const schD = schT === "wd" ? [...new Set((Array.isArray(body?.sch_d) ? body.sch_d : []).map((x: any) => Math.floor(Number(x))).filter((x: number) => x >= 0 && x <= 6))].sort() : null;
  if (schT === "wd" && !schD?.length) return fail("Выбери дни недели");
  const cheatMode = body?.cheat_mode === "wd" ? "wd" : "q", fromWd = cheatMode === "wd" ? cleanWd(body?.cheat_wd) : null;
  if (cheatMode === "wd" && !fromWd?.length) return fail("Выбери чит-дни недели");
  const cheatW = cheatMode === "wd" ? 3 : Math.max(0, Math.min(3, Math.floor(Number(body?.cheat_w) || 0)));
  if (!title) return fail("Назови привычку");
  if (!duelDaysOk(days)) return fail("Выбери срок спора");
  if (!to || to === me || !(await areFriends(me, to))) return fail("Вызов можно бросить только другу", 403);
  if ((await deactivatedSet([to])).size) return fail("Пользователь недоступен", 404);
  const { count } = await db.from("habit_duels").select("id", { count: "exact", head: true }).or(`from_id.eq.${me},to_id.eq.${me}`).in("status", ["pending", "active"]);
  if ((count ?? 0) >= 5) return fail("Слишком много споров сразу — заверши один из них", 429);
  const { data: dup } = await db.from("habit_duels").select("id").eq("title", title).in("status", ["pending", "active"])
    .or(`and(from_id.eq.${me},to_id.eq.${to}),and(from_id.eq.${to},to_id.eq.${me})`).limit(1);
  if (dup?.length) return fail("Такой спор с этим другом уже идёт", 409);
  const { data: d, error } = await db.from("habit_duels").insert({ from_id: me, to_id: to, title, emoji, goal, days, stake, kind, sch_t: schT, sch_n: schN, sch_d: schD, sch_k: schK, cheat_w: cheatW, cheat_mode: cheatMode, from_wd: fromWd, ...(startDay ? { start_day: startDay } : {}) }).select("*").single();
  if (error || !d) return fail("Не получилось создать спор", 500);
  const name = displayName(await userInfo(me));
  const r = await tg("sendMessage", { chat_id: to, text: `${kind === "survive" ? "🧗" : kind === "team" ? "🤝" : "⚔️"} ${name} ${kind === "team" ? "зовёт тебя в команду" : "бросает тебе вызов" + (kind === "survive" ? " на выживание" : "")}: «${title}» — ${days} дн.${startDay ? `, старт ${dayLabel(startDay)}` : ""}${schT === "w" ? `\n📅 ${schN} раз в неделю` : schT === "wd" ? "\n📅 По дням недели" : schT === "ev" ? `\n📅 Раз в ${schK} дн.` : ""}${cheatMode === "wd" ? "\n🍕 Чит-дни по дням недели: у каждого свои" : cheatW ? `\n🍕 Чит-дни: ${cheatW} в неделю` : ""}${stake ? `\n🎯 Ставка: ${stake}` : ""}`,
    reply_markup: { inline_keyboard: [[{ text: "Открыть спор", url: `https://t.me/${await botName()}/VOOB?startapp=d_${d.id}` }]] } }).catch(() => null);
  if (r?.ok && r.result?.message_id) await db.from("habit_duels").update({ tg_msg_id: r.result.message_id }).eq("id", d.id);
  return json({ status: "ok", id: d.id });
}
async function routeDuelRespond(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const { data: d } = await db.from("habit_duels").select("*").eq("id", Number(body?.id)).eq("to_id", me).maybeSingle();
  if (!d) return fail("Спор не найден", 404);
  if (d.status !== "pending") return json({ status: d.status });
  const name = displayName(await userInfo(me));
  if (body?.accept) {
    const t0 = lday(Date.now()), s = Math.max(t0, Number(d.start_day) || 0), e = s + d.days - 1;   // v1.1162: старт не раньше выбранной даты; если друг ответил позже — со дня ответа
    const { data: upd } = await db.from("habit_duels").update({ status: "active", starts_on: s, ends_on: e, ...(d.cheat_mode === "wd" ? { to_wd: cleanWd(body?.cheat_wd) } : {}), started_at: s > t0 ? new Date(s * DAY - TZ_MS).toISOString() : new Date().toISOString() }).eq("id", d.id).eq("status", "pending").select("*").maybeSingle();
    if (!upd) return json({ status: "gone" });
    notify(d.from_id, `⚔️ ${name} принял вызов «${d.title}». ${s > t0 ? `Спор начнётся ${dayLabel(s)}` : "Спор начался"} — ${d.days} дн.`);
    return json({ status: "active" });
  }
  await db.from("habit_duels").update({ status: "declined" }).eq("id", d.id).eq("status", "pending");
  notify(d.from_id, `${name} отклонил вызов «${d.title}»`);
  return json({ status: "declined" });
}
async function routeDuelCancel(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  await db.from("habit_duels").update({ status: "cancelled" }).eq("id", Number(body?.id)).eq("from_id", me).eq("status", "pending");
  return json({ status: "ok" });
}
async function routeDuelLog(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const { data: d0 } = await db.from("habit_duels").select("*").eq("id", Number(body?.id)).maybeSingle();
  if (!d0 || (d0.from_id !== me && d0.to_id !== me)) return fail("Спор не найден", 404);
  const d = await duelFinish(d0);
  if (d.status !== "active") return json({ status: d.status });
  if (d.kind === "survive") return json({ status: "na" });
  const today = lday(Date.now()), day = today - (Number(body?.back) === 1 ? 1 : 0), v = Math.max(0, Math.min(99, Math.floor(Number(body?.v) || 0)));
  if (day < d.starts_on || day > d.ends_on) return fail("Этот день вне спора", 400);
  const { data: prev } = await db.from("habit_duel_logs").select("v").eq("duel_id", d.id).eq("tg_id", me).eq("day", day).maybeSingle();
  await db.from("habit_duel_logs").upsert({ duel_id: d.id, tg_id: me, day, v, updated_at: new Date().toISOString() }, { onConflict: "duel_id,tg_id,day" });
  if (v >= d.goal && (prev?.v ?? 0) < d.goal && day === today) await db.from("habit_duel_events").insert({ duel_id: d.id, tg_id: me, kind: "done" });
  return json({ status: "ok" });
}
async function routeDuelCheat(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const { data: d0 } = await db.from("habit_duels").select("*").eq("id", Number(body?.id)).maybeSingle();
  if (!d0 || (d0.from_id !== me && d0.to_id !== me)) return fail("Спор не найден", 404);
  const d = await duelFinish(d0);
  if (d.status !== "active") return json({ status: d.status });
  if (d.cheat_mode === "wd") return fail("Чит-дни в этом споре — по дням недели, они засчитываются сами", 400);
  if (!(d.cheat_w > 0)) return fail("В этом споре нет чит-дней", 400);
  const today = lday(Date.now()), day = Math.floor(Number(body?.day)), on = !!body?.on;
  if (!Number.isFinite(day) || day < Math.max(today, d.starts_on) || day > d.ends_on) return fail("Чит-день можно взять с сегодняшнего дня до конца спора", 400);
  const w0 = day - wdOf(day);
  const { data: wk } = await db.from("habit_duel_logs").select("day, cheat").eq("duel_id", d.id).eq("tg_id", me).eq("cheat", true).gte("day", w0).lte("day", w0 + 6);
  const used = (wk ?? []).filter((x: any) => x.day !== day).length;
  if (on && used >= d.cheat_w) return fail(`На этой неделе чит-дни закончились (${d.cheat_w})`, 409);
  const { data: ex } = await db.from("habit_duel_logs").select("v").eq("duel_id", d.id).eq("tg_id", me).eq("day", day).maybeSingle();
  if (ex) await db.from("habit_duel_logs").update({ cheat: on, updated_at: new Date().toISOString() }).eq("duel_id", d.id).eq("tg_id", me).eq("day", day);
  else if (on) await db.from("habit_duel_logs").insert({ duel_id: d.id, tg_id: me, day, v: 0, cheat: true, updated_at: new Date().toISOString() });
  if (on) await db.from("habit_duel_events").insert({ duel_id: d.id, tg_id: me, kind: "cheat" });
  return json({ status: "ok" });
}
async function routeDuelSlip(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const { data: d0 } = await db.from("habit_duels").select("*").eq("id", Number(body?.id)).maybeSingle();
  if (!d0 || (d0.from_id !== me && d0.to_id !== me)) return fail("Спор не найден", 404);
  const d = await duelFinish(d0);
  if (d.status !== "active" || d.kind !== "survive") return json({ status: d.status });
  if (lday(Date.now()) < d.starts_on) return fail("Спор ещё не начался", 400);
  const peer = d.from_id === me ? d.to_id : d.from_id;
  { const { data: ch } = await db.from("habit_duel_logs").select("cheat").eq("duel_id", d.id).eq("tg_id", me).eq("day", lday(Date.now())).maybeSingle(); if (ch?.cheat) return json({ status: "cheat" }); if (d.cheat_mode === "wd" && (d.from_id === me ? d.from_wd : d.to_wd)?.includes(wdOf(lday(Date.now())))) return json({ status: "cheat" }); }
  const { data: upd } = await db.from("habit_duels").update({ status: "done", winner: peer, draw: false, ended_at: new Date().toISOString() }).eq("id", d.id).eq("status", "active").select("id").maybeSingle();
  if (!upd) return json({ status: "gone" });
  await db.from("habit_duel_events").insert({ duel_id: d.id, tg_id: me, kind: "slip" });
  const st = d.stake ? `\n🎯 Ставка: ${d.stake}` : "";
  notify(peer, `🏆 ${displayName(await userInfo(me))} сорвался — ты победил в споре «${d.title}»${st}`);
  notify(me, `Срыв засчитан. Спор «${d.title}» окончен${st}`);
  return json({ status: "done" });
}
async function routeDuelReq(body: any) {   // v1.1204: предложить изменить или удалить спор (нужно согласие второго участника)
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const { data: d0 } = await db.from("habit_duels").select("*").eq("id", Number(body?.id)).maybeSingle();
  if (!d0 || (d0.from_id !== me && d0.to_id !== me)) return fail("Спор не найден", 404);
  const d = await duelFinish(d0);
  if (d.status !== "active") return fail("Спор уже не идёт", 409);
  const kind = body?.kind === "delete" ? "delete" : "edit", today = lday(Date.now());
  let days: number | null = null, stake: string | null = null, title: string | null = null, start: number | null = null;
  if (kind === "edit") {
    days = Math.floor(Number(body?.days)); stake = String(body?.stake ?? "").trim().slice(0, 60);
    if (!duelDaysOk(days)) return fail("Выбери срок спора");
    title = String(body?.title ?? d.title).trim().slice(0, 40);   // v1.1237: название и дата старта
    start = body?.start_day == null ? Number(d.starts_on) : Math.floor(Number(body.start_day));
    if (!title) return fail("Назови привычку");
    if (!Number.isInteger(start) || start < Math.min(d.starts_on, today) || start > today + 60) return fail("Выбери дату старта", 400);
    if (start + days - 1 < today) return fail("Срок не может закончиться раньше сегодняшнего дня", 400);
    if (days === d.days && stake === (d.stake ?? "") && title === d.title && start === d.starts_on) return fail("Ничего не изменилось", 400);
  }
  const old = await duelReqs([d.id]);
  if (old.get(d.id)) return fail("Запрос уже ждёт ответа", 409);
  const { data: r, error } = await db.from("habit_duel_requests").insert({ duel_id: d.id, from_id: me, kind, days, stake, title, start_day: start }).select("*").maybeSingle();
  if (error || !r) return fail("Не получилось отправить запрос", 500);
  const peer = d.from_id === me ? d.to_id : d.from_id, name = displayName(await userInfo(me));
  const diff = kind === "delete" ? "" : [title !== d.title ? `название «${title}»` : "", start !== d.starts_on ? `старт ${dayLabel(start!)}` : "", start! + days! - 1 !== d.ends_on ? `финиш ${dayLabel(start! + days! - 1)}` : "", days !== d.days ? `срок ${d.days} → ${days} дн.` : "", stake !== (d.stake ?? "") ? (stake ? `ставка: ${stake}` : "без ставки") : ""].filter(Boolean).join(", ");
  const text = kind === "delete" ? `🗑 ${name} предлагает удалить спор «${d.title}»` : `✏️ ${name} предлагает изменить спор «${d.title}»: ${diff}`;
  await tg("sendMessage", { chat_id: peer, text: `${text}\nНужно твоё согласие.`, reply_markup: { inline_keyboard: [[{ text: "Открыть спор", url: `https://t.me/${await botName()}/VOOB?startapp=d_${d.id}` }]] } }).catch(() => null);
  return json({ status: "ok", id: r.id });
}
async function routeDuelReqResp(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const { data: r } = await db.from("habit_duel_requests").select("*").eq("id", Number(body?.id)).maybeSingle();
  if (!r) return fail("Запрос не найден", 404);
  const { data: d } = await db.from("habit_duels").select("*").eq("id", r.duel_id).maybeSingle();
  if (!d || (d.from_id !== me && d.to_id !== me) || r.from_id === me) return fail("Запрос не найден", 404);
  if (r.status !== "pending") return json({ status: r.status });
  if (Date.now() - new Date(r.created_at).getTime() > REQ_TTL) { await db.from("habit_duel_requests").update({ status: "expired", resolved_at: new Date().toISOString() }).eq("id", r.id).eq("status", "pending"); return json({ status: "expired" }); }
  const name = displayName(await userInfo(me)), st = body?.accept ? "accepted" : "declined";
  const { data: upd } = await db.from("habit_duel_requests").update({ status: st, resolved_at: new Date().toISOString() }).eq("id", r.id).eq("status", "pending").select("id").maybeSingle();
  if (!upd) return json({ status: "gone" });
  if (!body?.accept) { notify(r.from_id, `${name} не согласился(ась) на ${r.kind === "delete" ? "удаление" : "изменение"} спора «${d.title}»`); return json({ status: "declined" }); }
  if (d.status !== "active") return json({ status: "gone" });
  if (r.kind === "delete") {
    await db.from("habit_duels").update({ status: "cancelled", ended_at: new Date().toISOString() }).eq("id", d.id).eq("status", "active");
    notify(r.from_id, `🗑 ${name} согласился(ась): спор «${d.title}» удалён`);
    return json({ status: "deleted" });
  }
  const days = Number(r.days), start = Number(r.start_day ?? d.starts_on), ends = start + days - 1, title = r.title || d.title, t0 = lday(Date.now());
  if (ends < t0) return json({ status: "expired" });
  const moved = start !== d.starts_on ? { starts_on: start, start_day: start, started_at: start === t0 ? new Date().toISOString() : new Date(start * DAY - TZ_MS).toISOString() } : {};
  await db.from("habit_duels").update({ days, ends_on: ends, title, stake: r.stake ?? d.stake, ...moved }).eq("id", d.id).eq("status", "active");
  notify(r.from_id, `✏️ ${name} согласился(ась): спор «${title}» изменён (${dayLabel(start)} – ${dayLabel(ends)}, ${days} дн.${r.stake ? `, ставка: ${r.stake}` : ""})`);
  return json({ status: "edited" });
}
async function routeDuelReqCancel(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  await db.from("habit_duel_requests").update({ status: "cancelled", resolved_at: new Date().toISOString() }).eq("id", Number(body?.id)).eq("from_id", me).eq("status", "pending");
  return json({ status: "ok" });
}
async function routeDuelNudge(body: any) {
  const me = await sessionUser(body?.token);
  if (!me) return noSession();
  const { data: d } = await db.from("habit_duels").select("*").eq("id", Number(body?.id)).maybeSingle();
  if (!d || (d.from_id !== me && d.to_id !== me) || d.status !== "active") return fail("Спор не найден", 404);
  const { data: last } = await db.from("habit_duel_events").select("created_at").eq("duel_id", d.id).eq("tg_id", me).eq("kind", "nudge").order("id", { ascending: false }).limit(1);
  if (last?.[0] && Date.now() - new Date(last[0].created_at).getTime() < 6 * 3600e3) return json({ status: "wait" });
  await db.from("habit_duel_events").insert({ duel_id: d.id, tg_id: me, kind: "nudge" });
  const peer = d.from_id === me ? d.to_id : d.from_id;
  notify(peer, `👋 ${displayName(await userInfo(me))} подталкивает тебя в споре «${d.title}»`);
  return json({ status: "ok" });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const path = new URL(req.url).pathname.replace(/\/+$/, "");
  const m = path.match(/\/steps(\/.*)?$/i);
  const route = (m?.[1] ?? "/").toLowerCase();
  try {
    if (route === "/setup" && req.method === "GET") return await routeSetup(req);
    if (route === "/bot" && req.method === "POST") return await routeBot(req);
    if (req.method !== "POST") return json({ app: "VOOB sync", version: "1.453", pro: true, ok: true });
    const body = await req.json().catch(() => ({}));
    if (FROZEN_BLOCK.has(route)) {                       // М6: пока подписка заморожена — только просмотр
      const who = await sessionUser(body?.token);
      if (who && await isLocked(who)) return fail("Аккаунт на паузе — изменения временно недоступны", 423);
    }
    switch (route) {
      case "/tg-webapp": return await routeWebApp(body);
      case "/login/start": return await routeLoginStart();
      case "/login/poll": return await routeLoginPoll(body);
      case "/welcome/status": return await routeWelcomeStatus(body);
      case "/welcome/claim": return await routeWelcomeClaim(body);
      case "/notify/allow": return await routeNotifyAllow(body);
      case "/referral": return await routeReferral(body);
      case "/sfz/status": return await routeSfzStatus(body);
      case "/sfz/seen": return await routeSfzSeen(body);
      case "/cron/remind": return await routeCronRemind(req);
      case "/cron/habits": return await routeCronHabits(req);
      case "/habits/remind": return await routeHabitsRemind(body);
      case "/sync": return await routeSync(body);
      case "/logout": return await routeLogout(body);
      case "/avatar": return await routeAvatar(body);
      case "/friends": return await routeFriends(body);
      case "/friends/add": return await routeFriendAdd(body);
      case "/friends/remove": return await routeFriendRemove(body);
      case "/friends/photo": return await routeFriendPhoto(body);
      case "/friends/profile": return await routeFriendProfile(body);
      case "/friends/request": return await routeFriendRequest(body);
      case "/friends/respond": return await routeFriendRespond(body);
      case "/friends/privacy": return await routeFriendPrivacy(body);
      case "/friends/poke": return await routeFriendPoke(body);
      case "/games/top": return await routeGamesTop(body);
      case "/net/poll": return await routeNetPoll(body);
      case "/net/online": return await routeNetOnline(body);
      case "/net/invite": return await routeNetInvite(body);
      case "/net/respond": return await routeNetRespond(body);
      case "/net/cancel": return await routeNetCancel(body);
      case "/net/act": return await routeNetAct(body);
      case "/duel/list": return await routeDuelList(body);
      case "/duel/get": return await routeDuelGet(body);
      case "/duel/create": return await routeDuelCreate(body);
      case "/duel/respond": return await routeDuelRespond(body);
      case "/duel/cancel": return await routeDuelCancel(body);
      case "/duel/log": return await routeDuelLog(body);
      case "/duel/nudge": return await routeDuelNudge(body);
      case "/duel/slip": return await routeDuelSlip(body);
      case "/duel/cheat": return await routeDuelCheat(body);
      case "/duel/req": return await routeDuelReq(body);
      case "/duel/reqresp": return await routeDuelReqResp(body);
      case "/duel/reqcancel": return await routeDuelReqCancel(body);
      case "/gifts/send": return await routeGiftSend(body);
      case "/gifts/claim": return await routeGiftClaim(body);
      case "/profile/handle": return await routeHandle(body);
      case "/profile/public": return await routePublicProfile(body);
      case "/feedback": return await routeFeedback(body);
      case "/pro/status": return await routeProStatus(body);
      case "/pin/reset/start": return await routePinStart(body);
      case "/pin/reset/verify": return await routePinVerify(body);
      case "/pro/invoice": return await routeProInvoice(body);
      case "/shop/status": return await routeShopStatus(body);
      case "/shop/invoice": return await routeShopInvoice(body);
      case "/shop/looks": return await routeShopLooks(body);
      case "/payments": return await routePayments(body);
      case "/refund/request": return await routeRefundRequest(body);
      case "/pro/freeze/start": return await routeFreezeStart(body);
      case "/pro/freeze/verify": return await routeFreezeVerify(body);
      case "/account/restore": return await routeAccountRestore(body);
    }
    return fail("Неизвестный маршрут " + route, 404);
  } catch (e) {
    console.error(e);
    return fail("Внутренняя ошибка сервера", 500);
  }
});
