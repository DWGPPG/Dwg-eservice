// ══════════════════════════════════════════════════════════════
// ปฏิทินงาน (UI)
//  - mountFullCalendar: หน้าติดตามงาน (สลับ ตาราง/ปฏิทิน) — ปฏิทินเดือน + รายการของวันที่เลือก
//  - mountMiniCalendar: หน้าภาพรวม (การ์ดกระจกโปร่งมุมขวาบน) — ตามคนในสไลด์ / ทั้งฝ่าย
//  - openActivityModal: เพิ่ม/แก้ไขกิจกรรมของตนเอง (ผู้จัดการเพิ่มให้คนในทีมได้)
// ══════════════════════════════════════════════════════════════

import { state } from "../state.js";
import { escapeHtml } from "../utils.js";
import { holidayMap, toDateKey } from "../services/due-date.js";
import { getDrawingTeamMembers } from "../services/team-service.js";
import { levelOf, thresholds, workFactor } from "../services/workload-service.js";
import {
  ACT_COLOR, ACT_TYPES, actType, calendarItems, canEditFor, deleteActivity, DUE_STATE_LABEL, isDrawingStaff,
  isManager, openDueCount, saveActivity, WORK_TYPES,
} from "../services/calendar-service.js";
import { openModal } from "./modal.js";
import { showToast } from "./toast.js";

const norm = (v) => String(v || "").trim().toLowerCase();
const pad = (n) => String(n).padStart(2, "0");
const keyOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseKey = (k) => { const [y, m, d] = String(k).split("-").map(Number); return new Date(y, m - 1, d); };
const monthTitle = (d, short = false) => d.toLocaleDateString("th-TH", { month: short ? "short" : "long", year: "numeric" });
const dayTitle = (k, opt = { weekday: "long", day: "numeric", month: "long", year: "numeric" }) => parseKey(k).toLocaleDateString("th-TH", opt);
const DOW = ["อา.", "จ.", "อ.", "พ.", "พฤ.", "ศ.", "ส."];
const nameOf = (email) => getDrawingTeamMembers().find((m) => norm(m.email) === norm(email))?.name || email;
const firstName = (email) => String(nameOf(email)).split(/\s+/)[0];

/** สัปดาห์ของเดือน (เริ่มวันอาทิตย์ · 4–6 สัปดาห์ตามเดือน) */
function monthDays(month) {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const lastDay = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const weeks = Math.ceil((first.getDay() + lastDay) / 7);
  const start = new Date(first);
  start.setDate(start.getDate() - start.getDay());
  return Array.from({ length: weeks * 7 }, (_, i) => { const d = new Date(start); d.setDate(start.getDate() + i); return d; });
}

const STATE_CLS = { sent: "is-sent", late: "is-late", returned: "is-returned", waiting: "is-waiting", work: "is-work" };

function levelCls(who, key, n) {
  if (!n) return "";
  if (who === "all") return "is-team";
  return `is-${levelOf(n, thresholds().due, workFactor(who, key))}`;
}

function itemLine(it, who) {
  if (it.kind === "act") {
    const a = it.activity; const t = actType(a.type);
    const owner = who === "all" ? `${firstName(it.owner)}: ` : "";
    return `<span class="wc-ev is-act" style="--c:${ACT_COLOR}">${t.icon} ${escapeHtml(owner + (a.start && !a.allDay ? `${a.start} ` : "") + a.title)}</span>`;
  }
  const r = it.request;
  const owner = who === "all" && r.assignedToEmail ? `${firstName(r.assignedToEmail)}: ` : "";
  return `<span class="wc-ev ${STATE_CLS[it.state]}" style="--c:${it.type.color}" title="${escapeHtml(`${r.requestNo} · ${r.drawingNo || ""} ${r.drawingName || ""} — ${DUE_STATE_LABEL[it.state]}`)}">${it.state === "returned" ? "🔁 " : ""}${escapeHtml(owner + (r.drawingNo || r.requestNo))}</span>`;
}

function legendHtml() {
  return `<div class="wc-legend">${WORK_TYPES.map((w) => `<span><i style="background:${w.color}"></i>${escapeHtml(w.label)}</span>`).join("")}
    <span><i class="is-act" style="background:${ACT_COLOR}"></i>กิจกรรม</span>
    <span class="wc-legend-note">🔁 ตีกลับแก้ไข · ขีดฆ่า = ส่งแล้ว · แดง = เกินกำหนด</span></div>`;
}

const STATE_BADGE = { sent: "wc-b-sent", late: "wc-b-late", returned: "wc-b-ret", waiting: "wc-b-wait", work: "wc-b-work" };

function agendaHtml(items, key, who, { compact = false } = {}) {
  const dues = items.filter((i) => i.kind === "due");
  const acts = items.filter((i) => i.kind === "act");
  const canAdd = canEditFor(who === "all" ? state.user?.email : who);
  if (compact) {
    return `<div class="wc-mini-agenda-head">${escapeHtml(dayTitle(key, { weekday: "short", day: "numeric", month: "short" }))} · ${items.length} รายการ</div>
      ${items.length ? items.map((it) => {
        if (it.kind === "act") {
          const a = it.activity; const t = actType(a.type);
          return `<div class="wc-ag" style="--c:${ACT_COLOR}"><i></i><div><b>${t.icon} ${escapeHtml(a.title)}</b><small>${escapeHtml(a.allDay ? "ทั้งวัน" : `${a.start || ""}–${a.end || ""}`)}${who === "all" ? ` · ${escapeHtml(firstName(it.owner))}` : ""}</small></div><span class="wc-badge wc-b-act">กิจกรรม</span></div>`;
        }
        const r = it.request;
        return `<button type="button" class="wc-ag" style="--c:${it.type.color}" data-request-detail="${escapeHtml(r.requestNo)}"><i></i><div><b>${escapeHtml(r.drawingNo || r.requestNo)}</b><small>${escapeHtml(r.drawingName || r.projectName || "")}${who === "all" && r.assignedToEmail ? ` · ${escapeHtml(firstName(r.assignedToEmail))}` : ""}</small></div><span class="wc-badge ${STATE_BADGE[it.state]}">${escapeHtml(DUE_STATE_LABEL[it.state])}</span></button>`;
      }).join("") : `<div class="wc-empty">ไม่มีรายการ</div>`}`;
  }
  const n = openDueCount(items);
  const lv = levelCls(who, key, n);
  return `<div class="wc-side-head"><div><h3>รายการวันนี้</h3><small>${escapeHtml(dayTitle(key))}</small></div>${n ? `<span class="wc-count ${lv}">${n} งานต้องส่ง</span>` : ""}</div>
    ${items.length ? "" : `<p class="wc-empty">ไม่มีรายการ${canAdd ? " — ดับเบิลคลิกวันเพื่อเพิ่มกิจกรรม" : ""}</p>`}
    ${dues.length ? `<div class="wc-slot">📐 กำหนดส่งงานเขียนแบบ</div>` : ""}
    ${dues.map((it) => { const r = it.request; return `<div class="wc-card" style="--c:${it.type.color}"><div class="wc-bar"></div>
      <b>${escapeHtml(r.drawingNo || "—")}</b><small>${escapeHtml(r.drawingName || "")}</small>
      <small>${escapeHtml(r.projectName || "")} · ${escapeHtml(r.requestNo)}${who === "all" ? ` · 👤 ${escapeHtml(r.assignedToEmail ? nameOf(r.assignedToEmail) : "ยังไม่มีผู้รับ")}` : ""}</small>
      <div class="wc-row"><span class="wc-badge ${STATE_BADGE[it.state]}">${escapeHtml(DUE_STATE_LABEL[it.state])}</span><button type="button" class="wc-link" data-request-detail="${escapeHtml(r.requestNo)}">ดูคำร้อง →</button></div></div>`; }).join("")}
    ${acts.length ? `<div class="wc-slot">🗓️ กิจกรรม</div>` : ""}
    ${acts.map((it) => { const a = it.activity; const t = actType(a.type); const editable = canEditFor(it.owner); return `<div class="wc-card is-act">
      <b>${t.icon} ${escapeHtml(a.title)}</b>
      <small>${escapeHtml(a.allDay ? "ทั้งวัน" : `${a.start || ""} – ${a.end || ""} น.`)}${a.endDate && a.endDate !== a.date ? ` · ${escapeHtml(dayTitle(a.date, { day: "numeric", month: "short" }))} – ${escapeHtml(dayTitle(a.endDate, { day: "numeric", month: "short" }))}` : ""}${who === "all" || it.owner !== norm(state.user?.email) ? ` · 👤 ${escapeHtml(nameOf(it.owner))}` : ""}</small>
      ${a.note ? `<small class="wc-note">📝 ${escapeHtml(a.note)}</small>` : ""}
      ${a.ref ? `<small>📋 อ้างอิง <button type="button" class="wc-link" data-request-detail="${escapeHtml(a.ref)}">${escapeHtml(a.ref)}</button></small>` : ""}
      <div class="wc-row"><span class="wc-badge wc-b-act">${a.visibility === "private" ? "🔒 เห็นคนเดียว" : `${escapeHtml(t.label)} · ทีมเห็น`}</span>
        ${editable ? `<span><button type="button" class="wc-link" data-wc-edit="${escapeHtml(a.id)}" data-wc-owner="${escapeHtml(it.owner)}">✏️ แก้ไข</button> <button type="button" class="wc-link is-danger" data-wc-del="${escapeHtml(a.id)}" data-wc-owner="${escapeHtml(it.owner)}">🗑️ ลบ</button></span>` : ""}</div></div>`; }).join("")}
    ${canAdd ? `<button type="button" class="primary-button wc-add-day" data-wc-add="${key}">+ เพิ่มกิจกรรมวันนี้</button>` : ""}`;
}

// ══════════ ปฏิทินเต็ม (หน้าติดตามงาน) ══════════
const full = { month: null, sel: "", who: "" };

/**
 * @param {HTMLElement} el
 * @param {{ who?: string, onOpenRequest: (requestNo:string)=>void }} opt
 */
export function mountFullCalendar(el, opt) {
  const myEmail = norm(state.user?.email);
  if (opt.who) full.who = opt.who;
  if (!full.who) full.who = isDrawingStaff() ? myEmail : "all"; // ผู้ส่งคำร้องเริ่มที่ทั้งฝ่าย
  if (!full.month) { const t = new Date(); full.month = new Date(t.getFullYear(), t.getMonth(), 1); }
  if (!full.sel) full.sel = toDateKey(new Date());
  const team = getDrawingTeamMembers();

  const draw = () => {
    const days = monthDays(full.month);
    const from = keyOf(days[0]); const to = keyOf(days[days.length - 1]);
    const map = calendarItems({ who: full.who, from, to });
    const hol = holidayMap();
    const today = toDateKey(new Date());
    const cur = full.month.getMonth();
    el.innerHTML = `<div class="wc-wrap">
      <div class="wc-main">
        <div class="wc-head">
          <button type="button" class="wc-nav" data-wc-step="-1" aria-label="เดือนก่อน">‹</button>
          <span class="wc-month">${escapeHtml(monthTitle(full.month))}</span>
          <button type="button" class="wc-nav" data-wc-step="1" aria-label="เดือนถัดไป">›</button>
          <button type="button" class="wc-pill" data-wc-today>วันนี้</button>
          <span class="wc-gap"></span>
          ${isDrawingStaff() ? `<button type="button" class="wc-pill ${full.who === myEmail ? "is-on" : ""}" data-wc-who="${escapeHtml(myEmail)}">ของฉัน</button>` : ""}
          <button type="button" class="wc-pill ${full.who === "all" ? "is-on" : ""}" data-wc-who="all">👥 ทั้งฝ่าย</button>
          <select class="wc-select" data-wc-person aria-label="ดูปฏิทินของ">
            <option value="">ดูของ…</option>
            ${team.map((m) => `<option value="${escapeHtml(norm(m.email))}" ${norm(m.email) === full.who ? "selected" : ""}>${escapeHtml(m.name || m.email)}</option>`).join("")}
          </select>
          ${canEditFor(full.who === "all" ? myEmail : full.who) ? `<button type="button" class="primary-button wc-add" data-wc-add="${full.sel}">+ เพิ่มกิจกรรม</button>`
            : `<span class="wc-readonly">👁️ ดูอย่างเดียว</span>`}
        </div>
        ${legendHtml()}
        <div class="wc-dow">${DOW.map((d) => `<span>${d}</span>`).join("")}</div>
        <div class="wc-grid">
          ${days.map((d) => {
            const k = keyOf(d); const items = map.get(k) || []; const n = openDueCount(items);
            const off = d.getDay() === 0 || d.getDay() === 6 || hol.has(k);
            return `<div class="wc-day ${d.getMonth() !== cur ? "is-out" : ""} ${off ? "is-off" : ""} ${k === today ? "is-today" : ""} ${k === full.sel ? "is-sel" : ""}" data-wc-day="${k}" tabindex="0">
              <span class="wc-num">${d.getDate()}</span>${hol.has(k) ? `<span class="wc-hol">${escapeHtml(hol.get(k))}</span>` : ""}
              ${n ? `<span class="wc-count ${levelCls(full.who, k, n)}">${n} งาน</span>` : ""}
              ${items.slice(0, 3).map((it) => itemLine(it, full.who)).join("")}
              ${items.length > 3 ? `<span class="wc-more">+${items.length - 3} รายการ</span>` : ""}
            </div>`;
          }).join("")}
        </div>
      </div>
      <aside class="wc-side">${agendaHtml(map.get(full.sel) || [], full.sel, full.who)}</aside>
    </div>`;
  };

  if (!el.dataset.wcBound) {
    el.dataset.wcBound = "1";
    el.addEventListener("click", (e) => {
      const req = e.target.closest("[data-request-detail]");
      if (req) { opt.onOpenRequest?.(req.dataset.requestDetail); return; }
      const step = e.target.closest("[data-wc-step]");
      if (step) { full.month = new Date(full.month.getFullYear(), full.month.getMonth() + Number(step.dataset.wcStep), 1); draw(); return; }
      if (e.target.closest("[data-wc-today]")) { const t = new Date(); full.month = new Date(t.getFullYear(), t.getMonth(), 1); full.sel = toDateKey(t); draw(); return; }
      const w = e.target.closest("[data-wc-who]");
      if (w) { full.who = w.dataset.wcWho; draw(); return; }
      const add = e.target.closest("[data-wc-add]");
      if (add) { openActivityModal({ email: full.who === "all" ? myEmail : full.who, date: add.dataset.wcAdd }); return; }
      const ed = e.target.closest("[data-wc-edit]");
      if (ed) { openActivityModal({ email: ed.dataset.wcOwner, id: ed.dataset.wcEdit }); return; }
      const del = e.target.closest("[data-wc-del]");
      if (del) { confirmDelete(del.dataset.wcOwner, del.dataset.wcDel); return; }
      const day = e.target.closest("[data-wc-day]");
      if (day) { full.sel = day.dataset.wcDay; draw(); }
    });
    el.addEventListener("dblclick", (e) => {
      const day = e.target.closest("[data-wc-day]");
      const owner = full.who === "all" ? myEmail : full.who;
      if (day && canEditFor(owner)) openActivityModal({ email: owner, date: day.dataset.wcDay });
    });
    el.addEventListener("change", (e) => {
      const p = e.target.closest("[data-wc-person]");
      if (p && p.value) { full.who = p.value; draw(); }
    });
    el.addEventListener("keydown", (e) => {
      const day = e.target.closest("[data-wc-day]");
      if (day && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); full.sel = day.dataset.wcDay; draw(); }
    });
  }
  draw();
  return draw;
}

// ══════════ ปฏิทินย่อ (หน้าภาพรวม) ══════════
const mini = { month: null, sel: "" };

/**
 * @param {HTMLElement} el
 * @param {{ who: string, label: string, onOpenRequest: (no:string)=>void }} opt who = email | "all"
 */
export function mountMiniCalendar(el, opt) {
  if (!mini.month) { const t = new Date(); mini.month = new Date(t.getFullYear(), t.getMonth(), 1); }
  if (!mini.sel) mini.sel = toDateKey(new Date());
  el._wcOpt = opt;
  const draw = () => {
    const { who, label } = el._wcOpt;
    const days = monthDays(mini.month);
    const map = calendarItems({ who, from: keyOf(days[0]), to: keyOf(days[days.length - 1]) });
    const hol = holidayMap();
    const today = toDateKey(new Date());
    const cur = mini.month.getMonth();
    const full = `#/track?view=cal&who=${encodeURIComponent(who)}`;
    el.innerHTML = `<div class="wc-mini-head">
        <b>📅 ${escapeHtml(monthTitle(mini.month, true))}</b>
        <button type="button" class="wc-nav is-sm" data-mc-step="-1" aria-label="เดือนก่อน">‹</button>
        <button type="button" class="wc-nav is-sm" data-mc-step="1" aria-label="เดือนถัดไป">›</button>
        <span class="wc-mini-who">${who === "all" ? "👥" : "👤"} ${escapeHtml(label)}</span>
      </div>
      <div class="wc-mini-grid">
        ${DOW.map((d) => `<span class="wc-mini-dow">${d.replace(".", "")}</span>`).join("")}
        ${days.map((d) => {
          const k = keyOf(d); const items = map.get(k) || []; const n = openDueCount(items);
          const off = d.getDay() === 0 || d.getDay() === 6 || hol.has(k);
          return `<button type="button" class="wc-md ${d.getMonth() !== cur ? "is-out" : ""} ${off ? "is-off" : ""} ${k === today ? "is-today" : ""} ${k === mini.sel ? "is-sel" : ""}" data-mc-day="${k}" title="${escapeHtml(hol.get(k) || "")}">
            <span>${d.getDate()}</span>${n ? `<em class="wc-count ${levelCls(who, k, n)}">${n}</em>` : ""}
            <span class="wc-dots">${items.slice(0, 5).map((it) => `<i style="background:${it.kind === "act" ? ACT_COLOR : it.type.color}"></i>`).join("")}</span>
          </button>`;
        }).join("")}
      </div>
      <div class="wc-mini-agenda">${agendaHtml(map.get(mini.sel) || [], mini.sel, who, { compact: true })}</div>
      ${full ? `<a class="wc-mini-link" href="${full}">เปิดปฏิทินเต็ม →</a>` : ""}`;
  };
  if (!el.dataset.wcBound) {
    el.dataset.wcBound = "1";
    el.addEventListener("click", (e) => {
      const req = e.target.closest("[data-request-detail]");
      if (req) { e.stopPropagation(); el._wcOpt.onOpenRequest?.(req.dataset.requestDetail); return; }
      const step = e.target.closest("[data-mc-step]");
      if (step) { e.stopPropagation(); mini.month = new Date(mini.month.getFullYear(), mini.month.getMonth() + Number(step.dataset.mcStep), 1); draw(); return; }
      const day = e.target.closest("[data-mc-day]");
      if (day) { e.stopPropagation(); mini.sel = day.dataset.mcDay; draw(); }
    });
  }
  draw();
  return draw;
}

// ══════════ เพิ่ม/แก้ไขกิจกรรม ══════════
function confirmDelete(email, id) {
  openModal({
    title: "ลบกิจกรรม",
    body: `<p>ต้องการลบกิจกรรมนี้ออกจากปฏิทินหรือไม่?</p>`,
    actions: [
      { label: "ยกเลิก" },
      { label: "🗑️ ลบ", className: "danger-button", onClick: async (close) => {
        try { await deleteActivity(email, id); close(); showToast("ลบกิจกรรมแล้ว", "success"); }
        catch (err) { showToast(`ลบไม่สำเร็จ: ${err.message}`, "error"); }
      } },
    ],
  });
}

/**
 * @param {{ email: string, date?: string, id?: string }} p
 */
export function openActivityModal({ email, date, id }) {
  const own = norm(email);
  const existing = id ? (JSON.parse(state.masterData?.settings?.[`CalAct:${own}`] || "[]").find((a) => a.id === id) || null) : null;
  const a = existing || { title: "", date: date || toDateKey(new Date()), allDay: false, start: "09:00", end: "10:00", type: "meeting", visibility: "team", note: "", ref: "" };
  const team = getDrawingTeamMembers();
  const openReqs = (state.requests || []).filter((r) => norm(r.assignedToEmail) === own && !["done", "cancelled", "rejected"].includes(r.status)).slice(0, 80);
  const body = `<form class="wc-form" id="wc-form" onsubmit="return false">
    ${isManager() && !existing ? `<label><span>สำหรับ</span><select id="wc-owner">${team.map((m) => `<option value="${escapeHtml(norm(m.email))}" ${norm(m.email) === own ? "selected" : ""}>${escapeHtml(m.name || m.email)}</option>`).join("")}</select></label>`
      : own !== norm(state.user?.email) ? `<p class="wc-for">👤 ปฏิทินของ <b>${escapeHtml(nameOf(own))}</b></p>` : ""}
    <label><span>ชื่อกิจกรรม <em>*</em></span><input id="wc-title" maxlength="120" value="${escapeHtml(a.title)}" placeholder="เช่น ประชุมโครงการกับลูกค้า" required></label>
    <div class="wc-form-row">
      <label><span>วันที่ <em>*</em></span><input id="wc-date" type="date" value="${escapeHtml(a.date)}" required></label>
      <label><span>ถึงวันที่ <small>(ถ้าหลายวัน)</small></span><input id="wc-end-date" type="date" value="${escapeHtml(a.endDate || "")}"></label>
    </div>
    <label class="wc-check"><input id="wc-allday" type="checkbox" ${a.allDay ? "checked" : ""}> กิจกรรมทั้งวัน</label>
    <div class="wc-form-row" id="wc-time-row" ${a.allDay ? "hidden" : ""}>
      <label><span>เริ่ม</span><input id="wc-start" type="time" value="${escapeHtml(a.start || "09:00")}"></label>
      <label><span>สิ้นสุด</span><input id="wc-end" type="time" value="${escapeHtml(a.end || "10:00")}"></label>
    </div>
    <div class="wc-field"><span>ประเภท</span><div class="wc-chips" id="wc-type">${ACT_TYPES.map((t) => `<button type="button" class="wc-chip ${a.type === t.key ? "is-on" : ""}" data-v="${t.key}">${t.icon} ${t.label}</button>`).join("")}</div></div>
    <label><span>อ้างอิงคำร้อง <small>(ไม่บังคับ)</small></span><select id="wc-ref"><option value="">— ไม่อ้างอิง —</option>
      ${openReqs.map((r) => `<option value="${escapeHtml(r.requestNo)}" ${a.ref === r.requestNo ? "selected" : ""}>${escapeHtml(`${r.requestNo} · ${r.drawingNo || ""}`)}</option>`).join("")}
      ${a.ref && !openReqs.some((r) => r.requestNo === a.ref) ? `<option value="${escapeHtml(a.ref)}" selected>${escapeHtml(a.ref)}</option>` : ""}</select></label>
    <label><span>หมายเหตุ</span><textarea id="wc-note" rows="2" maxlength="500">${escapeHtml(a.note || "")}</textarea></label>
    <div class="wc-field"><span>การมองเห็น</span><div class="wc-chips" id="wc-vis">
      <button type="button" class="wc-chip ${a.visibility !== "private" ? "is-on" : ""}" data-v="team">👥 ทีมเห็น (นับเป็นภาระงาน)</button>
      <button type="button" class="wc-chip ${a.visibility === "private" ? "is-on" : ""}" data-v="private">🔒 เห็นคนเดียว</button></div></div>
    <p class="wc-hint">กิจกรรมที่ทีมเห็น ทั้งวัน หรือรวมตั้งแต่ 3 ชม. ขึ้นไป → เกณฑ์ภาระงานวันนั้นลดลงครึ่งหนึ่ง (เหมือนลาครึ่งวัน) · ผู้ส่งคำร้องไม่เห็นกิจกรรม</p>
    <p class="wc-error" id="wc-error" hidden></p>
  </form>`;
  const actions = [{ label: "ยกเลิก" }];
  if (existing) actions.push({ label: "🗑️ ลบ", className: "danger-button", onClick: async (close) => {
    try { await deleteActivity(own, existing.id); close(); showToast("ลบกิจกรรมแล้ว", "success"); }
    catch (err) { showToast(`ลบไม่สำเร็จ: ${err.message}`, "error"); }
  } });
  actions.push({ label: existing ? "💾 บันทึกการแก้ไข" : "บันทึก", className: "primary-button", onClick: async (close) => {
    const $ = (s) => document.querySelector(s);
    const err = $("#wc-error");
    const title = $("#wc-title").value.trim();
    const d = $("#wc-date").value; const ed = $("#wc-end-date").value;
    const allDay = $("#wc-allday").checked;
    const start = $("#wc-start").value; const end = $("#wc-end").value;
    const fail = (m) => { err.textContent = m; err.hidden = false; };
    if (!title) return fail("กรุณากรอกชื่อกิจกรรม");
    if (!d) return fail("กรุณาเลือกวันที่");
    if (ed && ed < d) return fail("\"ถึงวันที่\" ต้องไม่ก่อนวันที่เริ่ม");
    if (!allDay && (!start || !end || end <= start)) return fail("เวลาสิ้นสุดต้องหลังเวลาเริ่ม");
    const target = $("#wc-owner")?.value || own;
    const rec = {
      ...(existing || {}), title, date: d, endDate: ed && ed !== d ? ed : "", allDay,
      start: allDay ? "" : start, end: allDay ? "" : end,
      type: $("#wc-type .is-on")?.dataset.v || "other",
      visibility: $("#wc-vis .is-on")?.dataset.v || "team",
      ref: $("#wc-ref").value, note: $("#wc-note").value.trim(),
    };
    try {
      await saveActivity(target, rec);
      close();
      showToast(existing ? "บันทึกการแก้ไขแล้ว" : `เพิ่มกิจกรรม "${title}" แล้ว`, "success");
    } catch (e) { fail(`บันทึกไม่สำเร็จ: ${e.message}`); }
  } });
  openModal({ title: existing ? "✏️ แก้ไขกิจกรรม" : "➕ เพิ่มกิจกรรมในปฏิทิน", body, actions });
  const root = document.querySelector("#modal-root");
  root.querySelector(".modal")?.classList.add("wc-modal");
  root.querySelectorAll(".wc-chips").forEach((box) => box.addEventListener("click", (e) => {
    const chip = e.target.closest(".wc-chip"); if (!chip) return;
    box.querySelectorAll(".wc-chip").forEach((c) => c.classList.toggle("is-on", c === chip));
  }));
  root.querySelector("#wc-allday")?.addEventListener("change", (e) => { root.querySelector("#wc-time-row").hidden = e.target.checked; });
  root.querySelector("#wc-type")?.addEventListener("click", (e) => {
    const chip = e.target.closest(".wc-chip");
    if (chip?.dataset.v === "personal") root.querySelector('#wc-vis [data-v="private"]')?.click();
  });
  setTimeout(() => root.querySelector("#wc-title")?.focus(), 50);
}
