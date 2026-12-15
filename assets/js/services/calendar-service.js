// ══════════════════════════════════════════════════════════════
// ปฏิทินงาน — กำหนดส่งงานเขียนแบบ + กิจกรรมที่ฝ่ายเขียนแบบเพิ่มเอง
//  - กิจกรรมเก็บใน List ตั้งค่า (AppSettings) 1 แถวต่อคน: Title = "CalAct:<email>", ค่า = JSON array
//    (ไม่ต้องสร้าง List/คอลัมน์ใหม่ · โหลดมาพร้อมข้อมูลหลักตอนเปิดเว็บ)
//  - visibility: "team" = ทุกคนเห็น (รวมผู้ส่งคำร้อง ดูอย่างเดียว) + นับเป็นภาระงาน · "private" = เห็นเฉพาะเจ้าของ (และผู้จัดการ)
//  - ผู้จัดการเพิ่ม/แก้ไขกิจกรรมให้คนในทีมได้
// ══════════════════════════════════════════════════════════════

import { STATUS } from "../../../config/schema.js";
import { getListItems, saveSetting } from "../sharepoint.js";
import { lists } from "../../../config/schema.js";
import { state } from "../state.js";
import { toDateKey } from "./due-date.js";
import { getDrawingTeamMembers } from "./team-service.js";

export const CAL_PREFIX = "CalAct:";
const MAX_KEEP = 400;          // เก็บกิจกรรมล่าสุดต่อคน (ค่าในช่องเดียวไม่ให้ยาวเกินไป)
export const HEAVY_HOURS = 3;  // กิจกรรมที่ทีมเห็น ≥ 3 ชม. หรือทั้งวัน → เวลาทำงานเขียนแบบเหลือครึ่งวัน

export const ACT_TYPES = [
  { key: "meeting", icon: "🤝", label: "ประชุม" },
  { key: "site", icon: "🏗️", label: "ลงหน้างาน" },
  { key: "training", icon: "📚", label: "อบรม" },
  { key: "other", icon: "📝", label: "งานอื่น" },
  { key: "personal", icon: "🔒", label: "ส่วนตัว" },
];
export const actType = (key) => ACT_TYPES.find((t) => t.key === key) || ACT_TYPES[3];

// สีตามประเภทงานเขียนแบบ (ใช้ทั้งปฏิทินเต็มและปฏิทินย่อ)
export const WORK_TYPES = [
  { key: "Proposal", label: "Proposal", color: "#A78BFA" },
  { key: "ขออนุญาต", label: "ขออนุญาตก่อสร้าง", color: "#F59E0B" },
  { key: "เขียนแบบก่อสร้าง", label: "เขียนแบบก่อสร้าง", color: "#38BDF8" },
  { key: "As-Built", label: "As-Built", color: "#F472B6" },
  { key: "", label: "อื่นๆ", color: "#2DD4BF" },
];
export const ACT_COLOR = "#94A3B8";
export const workTypeOf = (type) => {
  const t = String(type || "");
  return WORK_TYPES.find((w) => w.key && t.includes(w.key)) || WORK_TYPES[WORK_TYPES.length - 1];
};

const norm = (v) => String(v || "").trim().toLowerCase();
const keyOf = (email) => `${CAL_PREFIX}${norm(email)}`;
const me = () => norm(state.user?.email);
export const isManager = () => state.user?.role === "manager";
export const isDrawingStaff = () => ["manager", "designer"].includes(state.user?.role);

/** กิจกรรมทั้งหมดของคน (ดิบ) */
function rawActivities(email) {
  const raw = state.masterData?.settings?.[keyOf(email)];
  if (!raw) return [];
  try { const arr = JSON.parse(raw); return Array.isArray(arr) ? arr : []; } catch (_) { return []; }
}

/** กิจกรรมที่ผู้ใช้ปัจจุบันมองเห็นได้ของคนนั้น (ผู้ส่งคำร้องเห็นเฉพาะที่ทีมเห็น — ดูอย่างเดียว) */
export function activitiesOf(email) {
  const own = norm(email) === me();
  return rawActivities(email).filter((a) => a.visibility !== "private" || own || isManager());
}

/** กิจกรรมครอบคลุมวันนั้นหรือไม่ (รองรับหลายวัน) */
export const coversDay = (a, dateKey) => a.date && dateKey >= a.date && dateKey <= (a.endDate || a.date);

const hoursOf = (a) => {
  if (a.allDay || !a.start || !a.end) return 8;
  const [h1, m1] = a.start.split(":").map(Number); const [h2, m2] = a.end.split(":").map(Number);
  return Math.max(0, (h2 * 60 + m2 - h1 * 60 - m1) / 60);
};

/**
 * สัดส่วนเวลาทำงานเขียนแบบที่เหลือจากกิจกรรม (ใช้ในเกณฑ์ภาระงาน) — นับเฉพาะกิจกรรมที่ทีมเห็น
 * ทั้งวัน หรือรวม ≥ 3 ชม. → 0.5 (เหมือนลาครึ่งวัน) · ไม่ถึง → 1
 */
export function activityFactor(email, dateKey) {
  const acts = rawActivities(email).filter((a) => a.visibility !== "private" && coversDay(a, dateKey));
  if (!acts.length) return 1;
  const hours = acts.reduce((s, a) => s + hoursOf(a), 0);
  return acts.some((a) => a.allDay) || hours >= HEAVY_HOURS ? 0.5 : 1;
}

/** กิจกรรมที่ทีมเห็นในวันนั้น (สำหรับป้ายในหน้าต่างส่งคำร้อง) */
export const teamActivitiesOn = (email, dateKey) => rawActivities(email).filter((a) => a.visibility !== "private" && coversDay(a, dateKey));

/** แก้ไขได้หรือไม่: เจ้าของ หรือผู้จัดการ */
export const canEditFor = (email) => isDrawingStaff() && (norm(email) === me() || isManager());

let lastRefresh = 0;
/** ดึงค่าล่าสุดจาก AppSettings (เฉพาะกิจกรรม) — คืน true ถ้าเปลี่ยน */
export async function refreshActivities(force = false) {
  if (!force && Date.now() - lastRefresh < 30000) return false;
  lastRefresh = Date.now();
  const rows = await getListItems(lists.settings).catch(() => null);
  if (!rows) return false;
  const md = state.masterData || (state.masterData = {});
  const pick = (obj) => JSON.stringify(Object.entries(obj || {}).filter(([k]) => k.startsWith(CAL_PREFIX)).sort());
  const before = pick(md.settings);
  const next = { ...(md.settings || {}) };
  rows.forEach((r) => { if (r.Title) next[r.Title] = r.SettingValue ?? ""; });
  md.settings = next;
  return before !== pick(next);
}

const listeners = new Set();
export const onCalendarChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const emit = () => listeners.forEach((fn) => { try { fn(); } catch (_) { /* ignore */ } });

async function writeAll(email, arr) {
  const sorted = [...arr].sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, MAX_KEEP);
  const value = JSON.stringify(sorted);
  await saveSetting(keyOf(email), value);
  const md = state.masterData || (state.masterData = {});
  md.settings = { ...(md.settings || {}), [keyOf(email)]: value };
  emit();
}

/** เพิ่ม/แก้ไขกิจกรรม (มี id = แก้ไข) */
export async function saveActivity(email, activity) {
  if (!canEditFor(email)) throw new Error("ไม่มีสิทธิ์แก้ไขปฏิทินของบุคคลนี้");
  await refreshActivities(true); // กันเขียนทับรายการที่เพิ่งเพิ่มจากเครื่องอื่น
  const list = rawActivities(email);
  const now = new Date().toISOString();
  const rec = {
    ...activity,
    id: activity.id || `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    by: activity.by || state.user?.name || state.user?.email || "",
    at: activity.at || now,
    editedAt: activity.id ? now : undefined,
  };
  const idx = list.findIndex((a) => a.id === rec.id);
  if (idx >= 0) list[idx] = { ...list[idx], ...rec }; else list.push(rec);
  await writeAll(email, list);
  return rec;
}

export async function deleteActivity(email, id) {
  if (!canEditFor(email)) throw new Error("ไม่มีสิทธิ์แก้ไขปฏิทินของบุคคลนี้");
  await refreshActivities(true);
  await writeAll(email, rawActivities(email).filter((a) => a.id !== id));
}

// ── กำหนดส่งงานเขียนแบบ ──
const HIDE = new Set([STATUS.CANCELLED, STATUS.REJECTED].filter(Boolean));
const SENT = new Set([STATUS.MGR_REVIEW, STATUS.DELIVERED, STATUS.DONE].filter(Boolean));
const RETURNED = (r) => r.status === STATUS.MGR_REJECTED || (r.status === STATUS.WORKING && ["revise", "reject"].includes(String(r.reviewResult || "")));

/** สถานะในปฏิทิน: sent | late | returned | waiting | work */
export function dueState(r, todayKey = toDateKey(new Date())) {
  if (SENT.has(r.status)) return "sent";
  if (RETURNED(r)) return "returned";
  if (!r.assignedToEmail) return "waiting";
  if (toDateKey(r.dueDate) < todayKey) return "late";
  return "work";
}
export const DUE_STATE_LABEL = { sent: "ส่งแล้ว", late: "เกินกำหนด", returned: "🔁 ตีกลับแก้ไข", waiting: "รอรับงาน", work: "กำลังดำเนินการ" };

/**
 * รายการในปฏิทินของช่วงวันที่
 * @param {{ who: string, from: string, to: string }} opt who = email | "all"
 * @returns {Map<string, Array>} dateKey → [{kind:"due"|"act", ...}]
 */
export function calendarItems({ who, from, to }) {
  const map = new Map();
  const push = (key, item) => { if (!map.has(key)) map.set(key, []); map.get(key).push(item); };
  const all = who === "all";
  const today = toDateKey(new Date());
  (state.requests || []).forEach((r) => {
    if (HIDE.has(r.status) || !r.dueDate) return;
    if (!all && norm(r.assignedToEmail) !== norm(who)) return;
    const key = toDateKey(r.dueDate);
    if (key < from || key > to) return;
    push(key, { kind: "due", request: r, state: dueState(r, today), type: workTypeOf(r.requestType) });
  });
  const people = all ? getDrawingTeamMembers().map((m) => m.email) : [who];
  people.forEach((email) => {
    activitiesOf(email).forEach((a) => {
      const end = a.endDate || a.date;
      if (!a.date || end < from || a.date > to) return;
      const d = new Date(`${a.date < from ? from : a.date}T00:00:00`);
      const stop = end > to ? to : end;
      for (let k = toDateKey(d); k <= stop; d.setDate(d.getDate() + 1), k = toDateKey(d)) push(k, { kind: "act", activity: a, owner: norm(email) });
    });
  });
  // เรียง: กิจกรรมมีเวลาก่อน → กำหนดส่ง (ยังไม่ส่งก่อน)
  const rank = { returned: 0, late: 1, work: 2, waiting: 3, sent: 4 };
  map.forEach((items) => items.sort((a, b) => (a.kind === b.kind
    ? (a.kind === "act" ? String(a.activity.start || "").localeCompare(String(b.activity.start || "")) : rank[a.state] - rank[b.state])
    : a.kind === "act" ? -1 : 1)));
  return map;
}

/** จำนวนงานที่ยังต้องส่งในวันนั้น (ไม่นับที่ส่งแล้ว) */
export const openDueCount = (items = []) => items.filter((i) => i.kind === "due" && i.state !== "sent").length;
