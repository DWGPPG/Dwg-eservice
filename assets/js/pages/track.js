import { isProposalType, ownerSummaryText } from "../services/owner-service.js";
import { checkOffDay, offDayText } from "../services/due-date.js";
import { reviewIncomingFiles } from "../components/file-guard.js";
import { paginate } from "../components/pager.js";
import { canTransferWork, openTransferWorkModal } from "../components/transfer-work.js";
import { STATUS, STATUS_LABELS, CLOSED_STATUSES , CANCEL_SOURCES, getCancelSource } from "../../../config/schema.js";
import { appConfig } from "../../../config/config.js";
import { openModal, confirmSameDayDueDate } from "../components/modal.js";
import { showToast } from "../components/toast.js";
import {
  adminCancel,
  patchRequest,
  requesterReview,
  submitSendwork,
  transferRequester,
  updateWorkStatus,
} from "../services/request-service.js";
import { auditForRequest, cleanRev, getAuditHistory, getTransmittals, mergeHistory, requestEvents, TRANSMITTAL_ACTION } from "../services/audit-service.js";
import { graphFetch } from "../graph.js";
import { openRequestChat } from "../components/request-chat.js";
import { bindDueChangeButtons, canRequestDueChange, dueCellHtml, dueChangeDetailHtml, mgrBannerHtml, onDueChange, openDueChangeRequestModal, pendingBannerHtml } from "../components/due-change.js";
import { refreshDueChanges } from "../services/due-change-service.js";
import { assigneeName, getDrawingTeamMembers, getKnownRequesters, teamPositionOf } from "../services/team-service.js";
import { escapeHtml, formatDate, formatDateOnly, minDueDateKey, projectKey, SAME_DAY_PRIORITY, uniqueProjectNames, workingDaysUntil } from "../utils.js";
import { hydrateRequesterFiles, renderFileGroups } from "../services/file-service.js";
import { navigate } from "../router.js";
import { state as appState } from "../state.js";
import { mountFullCalendar } from "../components/work-calendar.js";
import { onCalendarChange, refreshActivities } from "../services/calendar-service.js";

const WORK_STATUS_OPTIONS = [
  { value: STATUS.APPROVED, label: "🔵 รอดำเนินการ" },
  { value: STATUS.WORKING, label: "⚙️ กำลังดำเนินการ" },
  { value: "__duechange__", label: "📅 ขอเลื่อนกำหนดส่ง…" },
  { value: "__complete__", label: "✅ เสร็จสิ้น" },
  { value: "__cancel__", label: "❌ ยกเลิก" },
];

// คำร้องที่กำลังบันทึกสถานะอยู่ — ล็อกช่องเลือกสถานะไว้จนกว่าจะเสร็จ (ตารางถูกวาดใหม่ทันทีแบบ optimistic
// ถ้าไม่ล็อก ผู้ใช้เปลี่ยนซ้ำได้ระหว่างคำสั่งแรกยังไม่เสร็จ → แก้ไขรายการเดียวกันซ้อนกัน)
const statusSaving = new Set();

// สถานะที่ผู้รับผิดชอบอัปเดต/กดเสร็จสิ้นได้เอง (ใช้ทั้งตารางและ popup รายละเอียด)
const DESIGNER_EDITABLE_STATUSES = [STATUS.APPROVED, STATUS.WORKING, STATUS.MGR_REJECTED];

/** วาดหน้าที่เปิดอยู่ใหม่หลังทำรายการ — popup รายละเอียดเปิดได้จากหลายหน้า (ติดตามงาน / รับงานอนุมัติ) */
function refreshAfterAction(view, state) {
  if (state.currentRoute === "/track") renderWorkbookTrack(view, state);
  else navigate();
}

// แท็บกลุ่มหลัก: งานของฉัน / งานในฝ่าย (เฉพาะ designer/manager ที่เห็นแท็บหลังได้)
let scopeTab = "mine";
// แท็บย่อยในแต่ละกลุ่ม: งานปัจจุบัน / เสร็จสิ้น / ยกเลิก / ทั้งหมด
let statusTab = "current";
let searchQuery = "";

// ══════════════════════════════════════════════════════════════
// ช่องค้นหา: ปัญหาเดิมคือ re-render ทั้งหน้าทุกครั้งที่พิมพ์ 1 ตัวอักษร
// ทำให้ input ถูกสร้างใหม่ → หลุด focus → พิมพ์ต่อเป็นคำไม่ได้
// แก้โดย: หน่วงเวลา 250ms ให้พิมพ์จบคำก่อนค่อย re-render
//         แล้วคืน focus + ตำแหน่งเคอร์เซอร์เดิมกลับไปให้ครบ
// ══════════════════════════════════════════════════════════════
let _searchDebounceTimer = null;

function bindSearchInput(view, inputId, onChange, rerender) {
  const input = view.querySelector(inputId);
  if (!input) return;

  input.addEventListener("input", (event) => {
    onChange(event.target.value);

    // จำตำแหน่งเคอร์เซอร์ไว้ก่อน (รองรับกรณีผู้ใช้แก้กลางข้อความ ไม่ใช่แค่ต่อท้าย)
    const caretStart = event.target.selectionStart;
    const caretEnd   = event.target.selectionEnd;

    clearTimeout(_searchDebounceTimer);
    _searchDebounceTimer = setTimeout(() => {
      rerender();
      const fresh = view.querySelector(inputId);
      if (!fresh) return;
      fresh.focus();
      try {
        fresh.setSelectionRange(caretStart, caretEnd);
      } catch {
        // input บางชนิดไม่รองรับ setSelectionRange — ไม่เป็นไร แค่ focus ก็พอ
      }
    }, 250);
  });
}

let projectFilter = "";
let assigneeFilter = "";
let trackDateFrom = "";
let trackDateTo = "";
let drawingFilter = "";   // กรองตาม Drawing No.
let columnStatusFilter = ""; // กรองตามสถานะ (column filter ในตาราง)

// ── โฟลเดอร์ SharePoint สำหรับคำร้อง ──
function getRequestFolderUrl(requestNo) {
  const sp    = appConfig.sharePoint;
  const match = String(requestNo || "").match(/^(.*)-(Rev\.\d+)$/);
  const baseNo = match ? match[1] : requestNo;
  const revSeg = match ? `/${match[2]}` : "";
  const path   = `${sp.uploadFolder}/${baseNo}${revSeg}`;
  return `https://${sp.hostname}${sp.sitePath}/Shared%20Documents/${path.split("/").map(encodeURIComponent).join("/")}`;
}

export function renderTrack(view, state) {
  const role = state.user?.role;
  // ขอเลื่อนกำหนดส่ง: ปุ่มยอมรับ/ไม่ยอมรับ/ยกเลิก + วาดใหม่หลังเปลี่ยน · ดึงคำขอล่าสุดเบื้องหลัง
  bindDueChangeButtons();
  onDueChange(() => { if (state.currentRoute === "/track") renderTrack(view, state); });
  refreshDueChanges().then((changed) => { if (changed && state.currentRoute === "/track") renderTrack(view, state); }).catch(() => {});
  if (role === "manager" || role === "designer") {
    renderWorkbookTrack(view, state);
    // ลบ renderMyRequestsSection ออกแล้ว — รวม "รอตรวจรับ" ไว้ใน Tab งานของฉันแทน
  } else if (role === "requester") {
    renderRequesterTrack(view, state);
  } else {
    renderPublicTrack(view, state);
  }
}

// ══════════════════════════════════════════════════════════════
// WORKBOOK VIEW (designer + manager) — งานของฉัน / งานในฝ่าย
// mgr_review (ตรวจสอบ+ส่งมอบ) ย้ายไปอยู่หน้า "รับงาน/อนุมัติ" แล้ว ไม่อยู่หน้านี้
// ══════════════════════════════════════════════════════════════

function getMyEmail(state) {
  return String(state.user?.email || "").toLowerCase();
}

function isMine(item, state) {
  return String(item.assignedToEmail || "").toLowerCase() === getMyEmail(state);
}

/**
 * สิทธิ์ "โอนผู้ร้องขอ" — ใช้กรณีผู้ส่งคำร้องเดิมลาออก/ย้ายงาน
 * เงื่อนไข: เป็นงานที่ตัวเองรับผิดชอบ (หรือเป็นผู้จัดการ) และงานยังไม่ถูกยกเลิก/ตีกลับ
 */
function canTransferRequester(item, state) {
  const role = state.user?.role;
  if (role !== "designer" && role !== "manager") return false;
  if ([STATUS.CANCELLED, STATUS.REJECTED].includes(item.status)) return false;
  return role === "manager" || isMine(item, state);
}

/** งานที่ถูกตีกลับมาแก้ไขและยังค้างอยู่ — ผู้จัดการส่งกลับ (QC) หรือผู้ร้องขอขอแก้ไข/ไม่ยอมรับ */
export function isReturnedForRevision(item) {
  if (item.status === STATUS.MGR_REJECTED) return true;
  return item.status === STATUS.WORKING && ["revise", "reject"].includes(String(item.reviewResult || ""));
}
function returnedBy(item) {
  if (item.status === STATUS.MGR_REJECTED) return "ผู้จัดการส่งกลับแก้ไข";
  return item.reviewResult === "reject" ? "ผู้ร้องขอไม่ยอมรับงาน" : "ผู้ร้องขอขอแก้ไข";
}

function filterByStatusTab(items, state) {
  if (statusTab === "returned") return items.filter(isReturnedForRevision);
  if (statusTab === "current")  return items.filter((item) => !CLOSED_STATUSES.includes(item.status));
  if (statusTab === "done")     return items.filter((item) => item.status === STATUS.DONE);
  if (statusTab === "cancelled") return items.filter((item) => [STATUS.CANCELLED, STATUS.REJECTED].includes(item.status));
  if (statusTab === "awaiting") {
    // รอตรวจรับ — งานที่ฉันส่งเองและสถานะ DELIVERED (รอ Requester กดตรวจรับ)
    const myEmail = getMyEmail(state);
    return items.filter((item) =>
      item.status === STATUS.DELIVERED &&
      String(item.requesterEmail || "").toLowerCase() === myEmail
    );
  }
  return items; // ทั้งหมด
}

function filterBySearch(items) {
  const query = searchQuery.toLowerCase().trim();
  if (!query) return items;
  return items.filter((item) =>
    [item.requestNo, item.projectName, item.drawingNo, item.drawingName, item.assignedToName, item.requesterName]
      .some((value) => String(value || "").toLowerCase().includes(query))
  );
}

function filterByAssignee(items) {
  if (!assigneeFilter) return items;
  return items.filter((item) => (item.assignedToEmail || "") === assigneeFilter);
}

function filterByDate(items) {
  if (!trackDateFrom && !trackDateTo) return items;
  return items.filter((item) => {
    if (!item.submittedAt) return false;
    const d = new Date(item.submittedAt).setHours(0, 0, 0, 0);
    if (trackDateFrom && d < new Date(trackDateFrom).setHours(0, 0, 0, 0)) return false;
    if (trackDateTo   && d > new Date(trackDateTo).setHours(23, 59, 59, 999)) return false;
    return true;
  });
}

function filterByProject(items) {
  if (!projectFilter) return items;
  const key = projectKey(projectFilter);
  return items.filter((item) => projectKey(item.projectName) === key);
}

function filterByDrawing(items) {
  if (!drawingFilter) return items;
  return items.filter((item) => item.drawingNo === drawingFilter);
}

function filterByColumnStatus(items) {
  if (!columnStatusFilter) return items;
  return items.filter((item) => item.status === columnStatusFilter);
}

// มุมมองหน้าติดตามงาน: ตาราง / ปฏิทิน
var trackView = "table";
var calWho = "";
var calListenerBound = false;

function viewToggleHtml() {
  return `<div class="track-view-toggle" role="tablist" aria-label="มุมมอง">
    <button type="button" class="${trackView === "table" ? "is-on" : ""}" data-track-view="table">📋 ตาราง</button>
    <button type="button" class="${trackView === "calendar" ? "is-on" : ""}" data-track-view="calendar">📅 ปฏิทิน</button>
  </div>`;
}


function bindViewToggle(view, state) {
  view.querySelectorAll("[data-track-view]").forEach((btn) => btn.addEventListener("click", () => {
    if (trackView === btn.dataset.trackView) return;
    trackView = btn.dataset.trackView;
    rerenderTrack(view, state);
  }));
}

/** เปิดมุมมองปฏิทินจากลิงก์ #/track?view=cal&who=… */
function takeCalendarQuery(state) {
  if (state.routeQuery?.get("view") !== "cal") return;
  trackView = "calendar";
  calWho = String(state.routeQuery.get("who") || "").toLowerCase();
  state.routeQuery.delete("view");
}

function renderCalendarView(view, state) {
  view._workbookEvents?.abort(); // ปิดตัวจับเหตุการณ์ของมุมมองตาราง
  _requesterAbortMap.get(view)?.abort();
  view.innerHTML = `
    <section class="content-section track-workbook track-calendar">
      <div class="section-header">
        <h2>ติดตามงาน <span class="requester-result-count">ปฏิทินกำหนดส่ง + กิจกรรม</span></h2>
        ${viewToggleHtml()}
      </div>
      ${pendingBannerHtml()}
      ${mgrBannerHtml()}
      <div id="wc-full"></div>
    </section>`;
  bindViewToggle(view, state);
  mountFullCalendar(view.querySelector("#wc-full"), {
    who: calWho,
    onOpenRequest: (no) => { const r = state.requests.find((x) => x.requestNo === no); if (r) openRequestDetail(r); },
  });
  calWho = "";
  if (!calListenerBound) {
    calListenerBound = true;
    onCalendarChange(() => { if (state.currentRoute === "/track" && trackView === "calendar") { const v = document.querySelector("#app-view"); if (v) rerenderTrack(v, state); } });
  }
  refreshActivities().then((changed) => { if (changed && state.currentRoute === "/track" && trackView === "calendar") rerenderTrack(view, state); }).catch(() => {});
}

function renderWorkbookTrack(view, state) {
  takeCalendarQuery(state);
  if (trackView === "calendar") { renderCalendarView(view, state); return; }
  const myAll   = state.requests.filter((item) => isMine(item, state));
  const deptAll = state.requests;

  // ── Holiday set สำหรับคำนวณวันทำงานทั่วทั้งหน้า ──
  const holidaySet = new Set(
    (state.masterData?.holidays || [])
      .map((h) => h.holidayDate || h.HolidayDate || "")
      .filter(Boolean)
      .map((d) => new Date(d).toDateString())
  );

  const baseList       = scopeTab === "mine" ? myAll : deptAll;
  // ตัวเลือกในตัวกรอง = เฉพาะค่าที่มีในแท็บที่เปิดอยู่ (งานของฉัน/งานในฝ่าย × ปัจจุบัน/เสร็จ/ยกเลิก/ทั้งหมด)
  // ค่าที่เลือกค้างไว้ยังคงอยู่ในรายการ (ไม่หายเงียบเมื่อเปลี่ยนแท็บ)
  const tabRows = filterByStatusTab(baseList, state);
  const optionsOf = (values, keep) => [...new Set([...values, keep].filter(Boolean))]
    .sort((a, b) => String(a).localeCompare(String(b), "th", { numeric: true }));
  const projectOptions = uniqueProjectNames(tabRows.map((i) => i.projectName), projectFilter);
  const drawingOptions = optionsOf(tabRows.map((i) => i.drawingNo), drawingFilter);
  const statusOptions = Object.entries(STATUS_LABELS)
    .filter(([val]) => val === columnStatusFilter || tabRows.some((i) => i.status === val));
  const tabAssignees = new Set(tabRows.map((i) => String(i.assignedToEmail || "").toLowerCase()).filter(Boolean));
  const members = getDrawingTeamMembers()
    .filter((m) => tabAssignees.has(m.email.toLowerCase()) || m.email === assigneeFilter);

  let rows = tabRows;
  rows = filterByProject(rows);
  rows = filterByDrawing(rows);
  rows = filterByColumnStatus(rows);
  rows = filterByAssignee(rows);
  rows = filterByDate(rows);
  rows = filterBySearch(rows);

  // sort: อัปเดตล่าสุดขึ้นบนสุด
  rows = [...rows].sort((a, b) => {
    const da = new Date(a.updatedAt || a.submittedAt || 0);
    const db = new Date(b.updatedAt || b.submittedAt || 0);
    return db - da;
  });

  const currentCount = baseList.filter((i) => !CLOSED_STATUSES.includes(i.status)).length;
  const wbPage = paginate(rows, "track-workbook", {
    sig: [scopeTab, statusTab, searchQuery, projectFilter, assigneeFilter, trackDateFrom, trackDateTo, drawingFilter, columnStatusFilter].join("|"),
    onChange: () => renderWorkbookTrack(view, state),
  });
  const hasActiveFilter = assigneeFilter || trackDateFrom || trackDateTo;

  view.innerHTML = `
    <section class="content-section track-workbook">
      <div class="section-header">
        <h2>ติดตามงาน <span class="requester-result-count">งานปัจจุบัน ${currentCount} รายการ</span></h2>
        ${viewToggleHtml()}
      </div>
      ${pendingBannerHtml()}
      ${mgrBannerHtml()}

      <div class="track-filter-bar" style="flex-wrap:wrap;gap:8px;">
        <label class="track-search-field">
          <span>ค้นหางาน</span>
          <input id="track-search-input" type="search"
            placeholder="ค้นหาเลขที่คำร้อง โครงการ Drawing ผู้ขอ..."
            value="${escapeHtml(searchQuery)}" />
        </label>

        <label class="track-select-filter">
          <span>โครงการ</span>
          <select id="track-project-filter">
            <option value="">ทุกโครงการ</option>
            ${projectOptions.map((name) => `<option value="${escapeHtml(name)}" ${projectFilter === name ? "selected" : ""}>${escapeHtml(name)}</option>`).join("")}
          </select>
        </label>

        <label class="track-select-filter">
          <span>ผู้รับผิดชอบ</span>
          <select id="track-assignee-filter">
            <option value="">ทุกคน</option>
            ${members.map((m) => `<option value="${escapeHtml(m.email)}" ${assigneeFilter === m.email ? "selected" : ""}>${escapeHtml(m.name || m.email)}</option>`).join("")}
          </select>
        </label>

        <label class="track-select-filter">
          <span>Drawing</span>
          <select id="track-drawing-filter">
            <option value="">ทุก Drawing</option>
            ${drawingOptions.map((no) => `<option value="${escapeHtml(no)}" ${drawingFilter === no ? "selected" : ""}>${escapeHtml(no)}</option>`).join("")}
          </select>
        </label>

        <label class="track-select-filter">
          <span>สถานะ</span>
          <select id="track-status-filter">
            <option value="">ทุกสถานะ</option>
            ${statusOptions.map(([val, label]) => `<option value="${escapeHtml(val)}" ${columnStatusFilter === val ? "selected" : ""}>${escapeHtml(label)}</option>`).join("")}
          </select>
        </label>

        <label style="display:flex;align-items:center;gap:4px;font-size:13px;color:#555;">
          ตั้งแต่ <input id="track-date-from" type="date" value="${trackDateFrom}"
            style="border:1px solid #d0d7de;border-radius:6px;padding:4px 8px;font-size:13px;" />
        </label>
        <label style="display:flex;align-items:center;gap:4px;font-size:13px;color:#555;">
          ถึง <input id="track-date-to" type="date" value="${trackDateTo}"
            style="border:1px solid #d0d7de;border-radius:6px;padding:4px 8px;font-size:13px;" />
        </label>

        <button id="track-clear-filters" class="secondary-button" type="button">ล้าง</button>
      </div>

      <div class="track-tab-groups">
        <div class="track-tab-group">
          <div class="track-tab-group-label">งานของฉัน</div>
          <div class="track-tab-row">
            ${scopeStatusTabButton("mine", "current", "งานปัจจุบัน")}
            ${scopeStatusTabButton("mine", "returned", "🔁 ตีกลับแก้ไข", myAll.filter(isReturnedForRevision).length)}
            ${scopeStatusTabButton("mine", "done", "เสร็จสิ้น")}
            ${scopeStatusTabButton("mine", "cancelled", "ยกเลิก")}
            ${scopeStatusTabButton("mine", "all", "ทั้งหมด")}
            ${(()=>{
              const myEmail = getMyEmail(state);
              const awaitingItems = state.requests.filter((i) =>
                i.status === STATUS.DELIVERED &&
                String(i.requesterEmail || "").toLowerCase() === myEmail
              );
              const awaitingCount = awaitingItems.length;
              // หาจำนวนวันคงเหลือน้อยสุด (auto-approve ใน 3 วัน)
              const now = new Date();
              const minDays = awaitingItems.reduce((min, i) => {
                if (!i.reviewDeadline) return min;
                const wd = countWorkingDays(new Date(), new Date(i.reviewDeadline), holidaySet);
                return Math.min(min, wd);
              }, Infinity);
              const urgentBadge = awaitingCount > 0 && minDays <= 1
                ? `<span style="background:#EF4444;color:#fff;font-size:9px;font-weight:700;padding:1px 5px;border-radius:999px;margin-left:4px;">${minDays < 0 ? "หมดเวลา" : minDays === 0 ? "วันนี้วันสุดท้าย" : minDays+" วันทำงาน"}</span>`
                : awaitingCount > 0 && minDays <= 2
                ? `<span style="background:#F59E0B;color:#fff;font-size:9px;font-weight:700;padding:1px 5px;border-radius:999px;margin-left:4px;">${minDays} วันทำงาน</span>`
                : "";
              return scopeStatusTabButton("mine", "awaiting", "📦 รอตรวจรับ", awaitingCount) + urgentBadge;
            })()}
          </div>
        </div>
        <div class="track-tab-group track-tab-group-dept">
          <div class="track-tab-group-label">งานในฝ่าย</div>
          <div class="track-tab-row">
            ${scopeStatusTabButton("department", "current", "งานปัจจุบัน")}
            ${scopeStatusTabButton("department", "returned", "🔁 ตีกลับแก้ไข", deptAll.filter(isReturnedForRevision).length)}
            ${scopeStatusTabButton("department", "done", "เสร็จสิ้น")}
            ${scopeStatusTabButton("department", "cancelled", "ยกเลิก")}
            ${scopeStatusTabButton("department", "all", "ทั้งหมด")}
          </div>
        </div>
      </div>

      ${statusTab === "awaiting" ? `
        ${rows.length === 0
          ? `<div class="track-empty" style="padding:40px;text-align:center;color:#94a3b8;">✅ ไม่มีรายการรอตรวจรับ</div>`
          : `<div style="margin-bottom:12px;padding:10px 14px;background:#FEF3C7;border-radius:8px;border-left:3px solid #F59E0B;font-size:12px;color:#92400E;">
              ⏰ <b>หมายเหตุ:</b> หากไม่ตรวจรับภายใน <b>3 วัน</b> ระบบจะ Auto-Approve อัตโนมัติ
            </div>
            <div class="admin-list">
              ${rows.map((item) => {
                const reviewDeadline = item.reviewDeadline ? new Date(item.reviewDeadline) : null;
                const wdLeft = reviewDeadline ? countWorkingDays(new Date(), reviewDeadline, holidaySet) : null;
                const dayBadge = wdLeft !== null
                  ? `<span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:10px;font-weight:700;background:${wdLeft <= 0 ? "#FEE2E2" : wdLeft <= 1 ? "#FFEDD5" : "#DCFCE7"};color:${wdLeft <= 0 ? "#991B1B" : wdLeft <= 1 ? "#C2410C" : "#065F46"};">
                      ${wdLeft < 0 ? "⚠️ หมดเวลาแล้ว" : wdLeft === 0 ? "⏰ วันนี้วันสุดท้าย" : `⏰ เหลือ ${wdLeft} วันทำงาน`}
                    </span>`
                  : "";
                // inject badge เข้าใน review card
                return renderReviewCard(item).replace(
                  '<span class="badge badge-delivered">📦 รอตรวจรับ</span>',
                  `<span class="badge badge-delivered">📦 รอตรวจรับ</span> ${dayBadge}`
                );
              }).join("")}
            </div>`
        }
      ` : `
      ${wbPage.anchor}
      <div class="track-table-wrap">
        <table class="track-sheet">
          <thead>
            <tr>
              <th>เหลือ/เกินกำหนด</th>
              <th>เลขที่คำร้อง</th>
              <th>ผู้ร้องขอ</th>
              <th>
                <select id="track-col-project-filter" class="track-col-filter-select">
                  <option value="">โครงการ (ทั้งหมด)</option>
                  ${projectOptions.map((name) => `<option value="${escapeHtml(name)}" ${projectFilter === name ? "selected" : ""}>${escapeHtml(name)}</option>`).join("")}
                </select>
              </th>
              <th>
                <select id="track-col-drawing-filter" class="track-col-filter-select">
                  <option value="">DRAWING (ทั้งหมด)</option>
                  ${drawingOptions.map((no) => `<option value="${escapeHtml(no)}" ${drawingFilter === no ? "selected" : ""}>${escapeHtml(no)}</option>`).join("")}
                </select>
              </th>
              <th>กำหนดส่ง</th>
              <th>โฟลเดอร์ / ลิงก์</th>
              <th>
                <select id="track-col-status-filter" class="track-col-filter-select">
                  <option value="">สถานะ (ทั้งหมด)</option>
                  ${statusOptions.map(([val, label]) => `<option value="${escapeHtml(val)}" ${columnStatusFilter === val ? "selected" : ""}>${escapeHtml(label)}</option>`).join("")}
                </select>
              </th>
            </tr>
          </thead>
          <tbody>
            ${rows.length
              ? wbPage.rows.map((item) => renderWorkbookRow(item, state, holidaySet)).join("")
              : `<tr><td colspan="8" class="track-empty">ไม่พบงานในหมวดนี้</td></tr>`}
          </tbody>
        </table>
      </div>
      ${wbPage.html}
      `}
    </section>
  `;
  hydrateRequesterFiles(view); // ชื่อไฟล์ที่ผู้ร้องขอแนบ — โหลดเฉพาะแถวที่มองเห็น

  bindWorkbookEvents(view, state);
  bindViewToggle(view, state);
  bindReviewInteractions(view, state);
}

function scopeStatusTabButton(scope, status, label, count = null) {
  const isActive = scopeTab === scope && statusTab === status;
  const isAwaiting = status === "awaiting";
  const isReturned = status === "returned";
  const alertClass = isReturned && count > 0 ? "track-tab-returned" : isAwaiting && count > 0 ? "requester-tab-alert" : "";
  const badge = count > 0
    ? `<span class="${isReturned ? "track-returned-badge" : `requester-tab-badge${isAwaiting ? "" : " requester-tab-badge-gray"}`}">${count}</span>`
    : (isReturned ? `<span class="track-returned-zero">0</span>` : "");
  return `<button class="filter-button ${isActive ? "is-active" : ""} ${alertClass}" data-scope="${scope}" data-status-tab="${status}" type="button">${label}${badge}</button>`;
}

function renderWorkbookRow(item, state, holidaySet = new Set()) {
  const due = dueSummary(item.dueDate, item.status, holidaySet);
  const mine = isMine(item, state);
  const canEditStatus = mine && DESIGNER_EDITABLE_STATUSES.includes(item.status);
  return `
    <tr class="${isReturnedForRevision(item) ? "track-row-returned" : ""}">
      <td data-label="เหลือ/เกินกำหนด"><span class="due-chip ${due.className}">${escapeHtml(due.label)}</span></td>
      <td data-label="เลขที่คำร้อง"><button class="track-request-link" data-request-detail="${escapeHtml(item.requestNo)}" type="button">${escapeHtml(item.requestNo)}</button>
        ${isReturnedForRevision(item) ? `<br><span class="track-returned-chip" title="${escapeHtml(item.mgrRejectReason || item.reviseComment || item.revisionReason || item.deliveryRejectReason || "")}">🔁 ${escapeHtml(returnedBy(item))}</span>` : ""}</td>
      <td data-label="ผู้ร้องขอ" style="min-width:190px;">
        <span style="font-weight:600;">${escapeHtml(item.requesterName || "—")}</span><br>
        <small style="color:#94A3B8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:210px;display:inline-block;vertical-align:top;" title="${escapeHtml(item.requesterEmail || "")}">${escapeHtml(item.requesterEmail || "")}</small>
        ${canTransferRequester(item, state) ? `
          <br><button type="button" class="small-button secondary-button"
            data-transfer-requester="${escapeHtml(item.requestNo)}"
            title="โอนคำร้องนี้ให้ผู้ร้องขอคนใหม่ (กรณีผู้ร้องขอเดิมลาออก/ย้ายงาน)"
            style="margin-top:5px;font-size:11px;padding:2px 8px;">👤 โอนผู้ร้องขอ</button>
        ` : ""}
      </td>
      <td data-label="โครงการ"><strong>${escapeHtml(item.projectName || "—")}</strong></td>
      <td data-label="Drawing"><strong>${escapeHtml(item.drawingNo || "—")}</strong><br><small>${escapeHtml(item.drawingName || "")}</small></td>
      <td data-label="กำหนดส่ง">${dueCellHtml(item)}</td>
      <td data-label="โฟลเดอร์ / ลิงก์ / ไฟล์" class="file-groups-cell">${renderFileGroups(item)}</td>
      <td data-label="สถานะ" style="vertical-align:middle;text-align:center;width:155px;">
        ${canEditStatus ? `
          <select class="track-status-select" data-designer-status="${escapeHtml(item.requestNo)}" ${statusSaving.has(item.requestNo) ? "disabled title=\"กำลังบันทึก...\"" : ""}>
            ${item.status === STATUS.MGR_REJECTED ? `<option value="${STATUS.MGR_REJECTED}" selected disabled>↩️ ถูกส่งกลับแก้ไข</option>` : ""}
            ${WORK_STATUS_OPTIONS.map((opt) => `<option value="${opt.value}" ${item.status === opt.value ? "selected" : ""}>${opt.label}</option>`).join("")}
          </select>
          ${fm009Button(item)}
        ` : `
          <div style="display:inline-flex;align-items:center;gap:6px;">
            <span class="badge badge-${item.status}" style="white-space:nowrap;">${escapeHtml(STATUS_LABELS[item.status] || item.status)}</span>
            ${fm009Button(item)}
          </div>
        `}
        ${canTransferWork(item, state.user) ? `
          <button type="button" class="small-button secondary-button transfer-work-btn" data-transfer-work="${escapeHtml(item.requestNo)}"
            title="โอนงานนี้ให้บุคคลอื่นในฝ่ายเขียนแบบ">➡️ โอนงาน</button>` : ""}
      </td>
    </tr>
  `;
}

function bindWorkbookEvents(view, state) {
  view._workbookEvents?.abort();
  const controller = new AbortController();
  view._workbookEvents = controller;
  const opts = { signal: controller.signal };

  bindSearchInput(view, "#track-search-input",
    (val) => { searchQuery = val; },
    () => renderWorkbookTrack(view, state));

  view.querySelector("#track-project-filter")?.addEventListener("change", (e) => {
    projectFilter = e.target.value;
    renderWorkbookTrack(view, state);
  }, opts);

  view.querySelector("#track-col-project-filter")?.addEventListener("change", (e) => {
    projectFilter = e.target.value;
    renderWorkbookTrack(view, state);
  }, opts);

  view.querySelector("#track-col-drawing-filter")?.addEventListener("change", (e) => {
    drawingFilter = e.target.value;
    renderWorkbookTrack(view, state);
  }, opts);

  view.querySelector("#track-col-status-filter")?.addEventListener("change", (e) => {
    columnStatusFilter = e.target.value;
    renderWorkbookTrack(view, state);
  }, opts);

  // ตัวกรองชุดเดียวกัน แต่อยู่ในแถบตัวกรองด้านนอก (มือถือมองเห็นเสมอ แม้หัวตารางจะถูกซ่อน)
  view.querySelector("#track-drawing-filter")?.addEventListener("change", (e) => {
    drawingFilter = e.target.value;
    renderWorkbookTrack(view, state);
  }, opts);

  view.querySelector("#track-status-filter")?.addEventListener("change", (e) => {
    columnStatusFilter = e.target.value;
    renderWorkbookTrack(view, state);
  }, opts);

  view.querySelector("#track-assignee-filter")?.addEventListener("change", (e) => {
    assigneeFilter = e.target.value;
    renderWorkbookTrack(view, state);
  }, opts);

  view.querySelector("#track-date-from")?.addEventListener("change", (e) => {
    trackDateFrom = e.target.value;
    renderWorkbookTrack(view, state);
  }, opts);

  view.querySelector("#track-date-to")?.addEventListener("change", (e) => {
    trackDateTo = e.target.value;
    renderWorkbookTrack(view, state);
  }, opts);

  view.querySelector("#track-clear-filters")?.addEventListener("click", () => {
    searchQuery         = "";
    projectFilter        = "";
    drawingFilter         = "";
    columnStatusFilter    = "";
    assigneeFilter        = "";
    trackDateFrom        = "";
    trackDateTo          = "";
    renderWorkbookTrack(view, state);
  }, opts);

  view.addEventListener("click", (event) => {
    const tabButton = event.target.closest("[data-status-tab]");
    if (tabButton) {
      scopeTab = tabButton.dataset.scope;
      statusTab = tabButton.dataset.statusTab;
      renderWorkbookTrack(view, state);
      return;
    }

    const detailButton = event.target.closest("[data-request-detail]");
    if (detailButton) {
      const request = state.requests.find((item) => item.requestNo === detailButton.dataset.requestDetail);
      if (request) openRequestDetail(request);
      return;
    }


    const sendworkButton = event.target.closest("[data-sendwork-open]");
    if (sendworkButton) {
      const request = state.requests.find((item) => item.requestNo === sendworkButton.dataset.sendworkOpen);
      if (request) openSendworkModal(view, state, request);
      return;
    }

    const transferWorkButton = event.target.closest("[data-transfer-work]");
    if (transferWorkButton) {
      const request = state.requests.find((item) => item.requestNo === transferWorkButton.dataset.transferWork);
      if (request) openTransferWorkModal(request, state.user, () => { if (state.currentRoute === "/track") renderWorkbookTrack(view, state); });
      return;
    }

    const transferButton = event.target.closest("[data-transfer-requester]");
    if (transferButton) {
      const request = state.requests.find((item) => item.requestNo === transferButton.dataset.transferRequester);
      if (request) openTransferRequesterModal(view, state, request);
    }
  }, opts);

  view.addEventListener("change", async (event) => {
    const select = event.target.closest("[data-designer-status]");
    if (!select) return;
    const requestNo = select.dataset.designerStatus;
    const request = state.requests.find((item) => item.requestNo === requestNo);
    if (!request) return;
    const value = select.value;

    if (value === "__duechange__") {
      select.value = request.status;
      openDueChangeRequestModal(request);
      return;
    }

    if (value === "__complete__") {
      select.value = request.status;
      openSendworkModal(view, state, request);
      return;
    }

    if (value === "__cancel__") {
      select.value = request.status;
      openCancelOwnWorkModal(view, state, request);
      return;
    }

    // Optimistic update — เปลี่ยน state ทันทีก่อนรอ API (ช่องเลือกถูกล็อกจนบันทึกเสร็จ)
    if (statusSaving.has(requestNo)) return;
    statusSaving.add(requestNo);
    const originalValue = request.status;
    request.status = value; // update state ทันที
    renderWorkbookTrack(view, state); // re-render ทันที ผู้ใช้เห็นสถานะใหม่เลย

    try {
      await updateWorkStatus(request, value);
      showToast(`อัปเดตสถานะ ${requestNo} แล้ว`, "success");
    } catch (error) {
      request.status = originalValue; // คืนค่าเดิมถ้า error
      showToast(`อัปเดตไม่สำเร็จ: ${error.message}`, "error");
    } finally {
      statusSaving.delete(requestNo);
      if (state.currentRoute === "/track") renderWorkbookTrack(view, state); // ปลดล็อกช่องเลือก
    }
  }, opts);
}

/**
 * โอนผู้ร้องขอ — ใช้เมื่อผู้ส่งคำร้องเดิมลาออก/ย้ายงาน
 * คำร้องเดิมไม่ขาดตอน ประวัติ Audit Log ยังครบ และผู้รับช่วงต่อจะเห็นงานใน "งานของฉัน" ทันที
 */
/**
 * Modal โอนผู้ร้องขอ — ใช้ร่วมกันทั้งหน้าติดตามงาน (track.js) และหน้ารับงาน/อนุมัติ (admin.js)
 * เพื่อให้ผู้ใช้เห็นฟอร์มเดียวกันทุกจุดในระบบ ไม่ว่าจะกดปุ่มจากหน้าไหนก็ตาม
 * @param {Function} [onSuccess] เรียกหลังโอนสำเร็จ เพื่อ re-render หน้าปัจจุบัน
 *   ถ้าไม่ส่งมา จะ re-render หน้าติดตามงานเป็นค่าเริ่มต้น (สำหรับผู้เรียกจาก track.js เอง)
 *   ผู้เรียกจากไฟล์อื่น (เช่น admin.js) ควรส่ง callback ของตัวเองมาเสมอ
 */
export function openTransferRequesterModal(view, state, request, onSuccess) {
  const candidates = getKnownRequesters(request.requesterEmail);
  const frequent   = candidates.filter((c) => c.count > 0);
  const others     = candidates.filter((c) => c.count === 0);

  const body = `
    <div class="assign-work-panel">
      <div class="assign-work-summary">
        <span>${escapeHtml(request.requestNo)}</span>
        <strong>${escapeHtml(request.projectName || "—")}</strong>
        <small>${escapeHtml(request.drawingNo || "—")} · ${escapeHtml(request.drawingName || "—")}</small>
      </div>

      <div style="background:#EFF6FF;border:1px solid #BFDBFE;border-radius:8px;padding:10px 14px;margin:12px 0;font-size:12.5px;color:#1E3A8A;line-height:1.6;">
        👤 <b>ผู้ร้องขอปัจจุบัน:</b> ${escapeHtml(request.requesterName || "—")}
        <br><small style="color:#3B82F6;">${escapeHtml(request.requesterEmail || "")}</small>
        <br><br>ใช้เมื่อผู้ร้องขอเดิม<b>ลาออก / ย้ายงาน / ไม่สามารถตรวจรับงานได้</b>
        — คำร้องเดิมไม่ขาดตอน ประวัติทั้งหมดยังอยู่ครบ และผู้รับช่วงต่อจะเห็นงานนี้ใน "งานของฉัน" ทันที
      </div>

      <label class="field">
        <span>ผู้ร้องขอคนใหม่ <b class="req">*</b></span>
        <select id="tr-select">
          <option value="">— เลือกผู้รับช่วงต่อ —</option>
          ${frequent.length ? `<optgroup label="เคยส่งคำร้องในระบบ">
            ${frequent.map((c) => `<option value="${escapeHtml(c.email)}" data-name="${escapeHtml(c.name)}">${escapeHtml(c.name)} (${c.count} คำร้อง)</option>`).join("")}
          </optgroup>` : ""}
          ${others.length ? `<optgroup label="ฝ่ายเขียนแบบ">
            ${others.map((c) => `<option value="${escapeHtml(c.email)}" data-name="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`).join("")}
          </optgroup>` : ""}
          <option value="__custom__">➕ อื่นๆ — ระบุชื่อและอีเมลเอง</option>
        </select>
      </label>

      <div id="tr-custom" hidden style="margin-top:8px;display:flex;flex-direction:column;gap:8px;">
        <label class="field">
          <span>ชื่อผู้ร้องขอใหม่ <b class="req">*</b></span>
          <input id="tr-name" type="text" placeholder="ชื่อ-นามสกุล" />
        </label>
        <label class="field">
          <span>อีเมลผู้ร้องขอใหม่ <b class="req">*</b></span>
          <input id="tr-email" type="email" placeholder="name@primepower.co.th" />
        </label>
      </div>

      <label class="field" style="margin-top:8px;">
        <span>เหตุผลที่โอน <b class="req">*</b></span>
        <select id="tr-reason-select">
          <option value="">— เลือกเหตุผล —</option>
          <option value="ผู้ร้องขอเดิมลาออก">ผู้ร้องขอเดิมลาออก</option>
          <option value="ผู้ร้องขอเดิมย้ายหน่วยงาน">ผู้ร้องขอเดิมย้ายหน่วยงาน</option>
          <option value="เปลี่ยนผู้รับผิดชอบโครงการ">เปลี่ยนผู้รับผิดชอบโครงการ</option>
          <option value="ผู้ร้องขอเดิมลาระยะยาว">ผู้ร้องขอเดิมลาระยะยาว</option>
          <option value="อื่นๆ">อื่นๆ — ระบุเพิ่มเติม</option>
        </select>
        <input id="tr-reason-note" type="text" style="margin-top:8px;" placeholder="รายละเอียดเพิ่มเติม (ถ้ามี)..." />
      </label>

      <div style="margin-top:10px;padding:8px 12px;background:#FEF3C7;border-radius:8px;font-size:11.5px;color:#92400E;line-height:1.6;">
        📣 ระบบจะแจ้งเตือนทาง Teams ให้ <b>ผู้ร้องขอคนใหม่</b> และ <b>ผู้รับผิดชอบงาน</b> โดยอัตโนมัติ
      </div>
    </div>
  `;

  openModal({
    title: "👤 โอนผู้ร้องขอ",
    body,
    actions: [
      { label: "ยกเลิก", className: "secondary-button" },
      {
        label: "✅ ยืนยันโอนผู้ร้องขอ",
        className: "primary-button",
        onClick: async (close) => {
          const select = document.querySelector("#tr-select");
          const reasonSelect = document.querySelector("#tr-reason-select");
          const reasonNote   = document.querySelector("#tr-reason-note")?.value.trim() || "";

          let newRequester;
          if (select?.value === "__custom__") {
            const name  = document.querySelector("#tr-name")?.value.trim();
            const email = document.querySelector("#tr-email")?.value.trim();
            if (!name || !email) { showToast("กรุณากรอกชื่อและอีเมลผู้ร้องขอใหม่ให้ครบ", "warning"); return; }
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { showToast("รูปแบบอีเมลไม่ถูกต้อง", "warning"); return; }
            newRequester = { name, email };
          } else if (select?.value) {
            const opt = select.options[select.selectedIndex];
            newRequester = { name: opt.dataset.name || select.value, email: select.value };
          } else {
            showToast("กรุณาเลือกผู้ร้องขอคนใหม่", "warning");
            return;
          }

          if (String(newRequester.email).toLowerCase() === String(request.requesterEmail || "").toLowerCase()) {
            showToast("ผู้ร้องขอคนใหม่ซ้ำกับคนเดิม", "warning");
            return;
          }
          if (!reasonSelect?.value) { showToast("กรุณาเลือกเหตุผลที่โอน", "warning"); return; }

          const reason = reasonSelect.value === "อื่นๆ"
            ? (reasonNote || "อื่นๆ")
            : (reasonNote ? `${reasonSelect.value} — ${reasonNote}` : reasonSelect.value);

          const oldName = request.requesterName;
          const oldEmail = request.requesterEmail;
          try {
            await transferRequester(request, newRequester, reason);
            // อัปเดต state ทันทีเพื่อให้ตารางแสดงค่าใหม่โดยไม่ต้องรีโหลด
            request.requesterName  = newRequester.name;
            request.requesterEmail = newRequester.email;
            showToast(`โอนคำร้อง ${request.requestNo} ให้ ${newRequester.name} แล้ว`, "success");
            close();
            (onSuccess || (() => rerenderTrack(view, state)))();
          } catch (error) {
            request.requesterName  = oldName;
            request.requesterEmail = oldEmail;
            showToast(`โอนไม่สำเร็จ: ${error.message}`, "error");
          }
        },
      },
    ],
  });

  setTimeout(() => {
    const select = document.querySelector("#tr-select");
    const custom = document.querySelector("#tr-custom");
    select?.addEventListener("change", () => {
      if (custom) custom.hidden = select.value !== "__custom__";
    });
  }, 0);
}

function openCancelOwnWorkModal(view, state, request) {
  const body = `
    <div class="delivery-summary">
      <span>${escapeHtml(request.requestNo)}</span>
      <strong>${escapeHtml(request.projectName || "-")}</strong>
      <small>${escapeHtml(request.drawingNo || "-")} · ${escapeHtml(request.drawingName || "-")}</small>
    </div>
    <div style="margin-bottom:6px;">
          <label style="display:block;font-size:12px;font-weight:600;color:#991B1B;margin-bottom:4px;">
            ต้นเหตุการยกเลิก <b style="color:#EF4444;">*</b>
          </label>
          <select id="cancel-own-source" style="width:100%;padding:8px;border:1.5px solid #FCA5A5;background:#FEF2F2;border-radius:6px;font-size:13px;">
            <option value="">— เลือกต้นเหตุ —</option>
            ${CANCEL_SOURCES.map((s) => `<option value="${s.code}">${s.emoji} ${escapeHtml(s.label)}</option>`).join("")}
          </select>
          <div id="cancel-own-source-hint" style="margin-top:5px;font-size:10.5px;color:#B91C1C;line-height:1.5;">
            ℹ️ นับเข้า <b>KPI คุณภาพฝ่าย</b> เฉพาะรหัส 2.1 · นับเข้า <b>Wasted Cost</b> รหัส 2.1–2.4 เมื่อฝ่ายลงมือทำไปแล้ว
          </div>
        </div>
    <label class="field">
      <span>เหตุผลที่ยกเลิกงาน <b class="req">*</b></span>
      <textarea id="cancel-own-reason" rows="3" placeholder="ระบุเหตุผลที่ยกเลิกงานนี้..."></textarea>
    </label>
  `;

  setTimeout(() => {
    const sel = document.querySelector("#cancel-own-source");
    const hint = document.querySelector("#cancel-own-source-hint");
    sel?.addEventListener("change", () => {
      const meta = getCancelSource(sel.value);
      if (hint) hint.innerHTML = meta
        ? `${meta.emoji} <b>${escapeHtml(meta.short)}</b> — ${escapeHtml(meta.hint)}`
        : `ℹ️ นับเข้า <b>KPI คุณภาพฝ่าย</b> เฉพาะรหัส 2.1 · นับเข้า <b>Wasted Cost</b> รหัส 2.1–2.4 เมื่อฝ่ายลงมือทำไปแล้ว`;
    });
  }, 0);

  openModal({
    title: "❌ ยกเลิกงาน",
    body,
    actions: [
      { label: "ปิด", className: "secondary-button" },
      {
        label: "ยืนยันยกเลิก",
        className: "danger-button",
        onClick: async (close) => {
          const reason = document.querySelector("#cancel-own-reason")?.value.trim();
          const source = document.querySelector("#cancel-own-source")?.value || "";
          if (!source) {
            showToast("กรุณาเลือกต้นเหตุการยกเลิก", "warning");
            return;
          }
          if (!reason) {
            showToast("กรุณาระบุเหตุผลที่ยกเลิก", "warning");
            return;
          }
          try {
            await adminCancel(request, reason, source);
            showToast(`ยกเลิกงาน ${request.requestNo} แล้ว`, "warning");
            close();
            refreshAfterAction(view, state);
          } catch (error) {
            showToast(`ยกเลิกไม่สำเร็จ: ${error.message}`, "error");
          }
        },
      },
    ],
  });
}

// ══════════════════════════════════════════════════════════════
// SENDWORK MODAL — ส่งงานคืน → mgr_review (รอผู้จัดการตรวจที่หน้า "รับงาน/อนุมัติ")
// ══════════════════════════════════════════════════════════════

function openSendworkModal(view, state, request) {
  let pendingFiles = [];

  const body = `
    <form id="sendwork-form" class="delivery-form">
      <div class="delivery-summary">
        <span>${escapeHtml(request.requestNo)}</span>
        <strong>${escapeHtml(request.projectName || "-")}</strong>
        <small>${escapeHtml(request.drawingNo || "-")} · ${escapeHtml(request.drawingName || "-")}</small>
      </div>
      <label class="field">
        <span>Revise ที่ส่ง</span>
        <input name="reviseTag" type="text" placeholder="เช่น R1, R2" value="${escapeHtml(request.reviseNumber || "")}" />
      </label>
      <label class="field">
        <span>ลิงก์ไฟล์ DWG</span>
        <input name="dwgUrl" type="text" placeholder="https://..." />
      </label>
      <label class="field">
        <span>ลิงก์ไฟล์ PDF</span>
        <input name="pdfUrl" type="text" placeholder="https://..." />
      </label>
      <label class="delivery-file-drop" id="sendwork-file-drop">
        <input id="sendwork-files" type="file" multiple accept=".dwg,.dxf,.pdf,.doc,.docx,.xls,.xlsx,.jpg,.jpeg,.png,.zip" />
        <span class="delivery-drop-icon">⇪</span>
        <strong>ลากไฟล์มาวาง หรือคลิกเลือกไฟล์</strong>
        <small>DWG, PDF, รูปภาพ และเอกสารประกอบ</small>
      </label>
      <div id="sendwork-file-chips" style="display:none;flex-wrap:wrap;gap:6px;margin-top:8px;"></div>
      <label class="field">
        <span>หมายเหตุถึงผู้จัดการ / ผู้ร้องขอ</span>
        <textarea name="note" rows="2" placeholder="เช่น แบบ Revision 2 แก้ตามความต้องการของลูกค้า..."></textarea>
      </label>
    </form>
  `;

  openModal({
    title: "📤 ส่งงาน",
    body,
    actions: [
      { label: "ยกเลิก", className: "secondary-button" },
      {
        label: "ยืนยันนำส่ง",
        className: "primary-button",
        onClick: async (close) => {
          const form = document.querySelector("#sendwork-form");
          const data = new FormData(form);
          const dwgUrl = String(data.get("dwgUrl") || "").trim();
          const pdfUrl = String(data.get("pdfUrl") || "").trim();
          if (!dwgUrl && !pdfUrl && !pendingFiles.length) {
            showToast("กรุณาใส่ลิงก์ไฟล์ หรือแนบเอกสารอย่างน้อย 1 รายการ", "warning");
            return;
          }
          try {
            const totalFiles = pendingFiles.length;
            let uploadedFiles = 0;
            if (totalFiles > 0) showSendworkProgress(0, "", totalFiles, 0);

            await submitSendwork(request, {
              dwgUrl,
              pdfUrl,
              reviseTag: String(data.get("reviseTag") || "").trim(),
              note: String(data.get("note") || "").trim(),
              files: pendingFiles,
              onProgress: ({ fileName, percent }) => {
                const overall = Math.round(((uploadedFiles + percent / 100) / totalFiles) * 100);
                showSendworkProgress(overall, fileName, totalFiles, uploadedFiles + (percent === 100 ? 1 : 0));
                if (percent === 100) uploadedFiles++;
              },
            });

            hideSendworkProgress();
            showToast(`ส่งงานสำเร็จ! แจ้งเตือนผู้จัดการใน Microsoft Teams แล้ว — รอตรวจสอบก่อนส่งมอบ`, "success");
            close();
            refreshAfterAction(view, state);
          } catch (error) {
            hideSendworkProgress();
            showToast(`ส่งงานไม่สำเร็จ: ${error.message}`, "error");
          }
        },
      },
    ],
  });

  const drop = document.querySelector("#sendwork-file-drop");
  const input = document.querySelector("#sendwork-files");
  const chipsContainer = document.querySelector("#sendwork-file-chips");

  const formatSize = (bytes) => {
    if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
    if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(0)} KB`;
    return `${bytes} B`;
  };

  const renderChips = () => {
    drop.classList.toggle("has-files", pendingFiles.length > 0);
    if (!pendingFiles.length) {
      chipsContainer.style.display = "none";
      chipsContainer.innerHTML = "";
      return;
    }
    chipsContainer.style.display = "flex";
    chipsContainer.innerHTML = pendingFiles.map((f, i) => `
      <span style="display:inline-flex;align-items:center;gap:6px;background:#F0F9FF;border:1px solid #BFDBFE;border-radius:999px;padding:4px 6px 4px 12px;font-size:11.5px;color:#1E3A8A;max-width:280px;">
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>
        <span style="color:#64748B;flex-shrink:0;">(${formatSize(f.size)})</span>
        <button type="button" data-sw-remove="${i}"
          style="flex-shrink:0;width:18px;height:18px;border-radius:50%;border:none;background:#FEE2E2;color:#EF4444;font-size:11px;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center;line-height:1;">✕</button>
      </span>
    `).join("") + `
      <button type="button" id="sendwork-add-more"
        style="display:inline-flex;align-items:center;gap:4px;background:#F0FDF4;border:1.5px dashed #4ADE80;border-radius:999px;padding:4px 14px;font-size:12px;color:#16A34A;font-weight:600;cursor:pointer;">
        + เพิ่มไฟล์
      </button>`;

    chipsContainer.querySelectorAll("[data-sw-remove]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        const idx = parseInt(btn.dataset.swRemove, 10);
        pendingFiles = pendingFiles.filter((_, i) => i !== idx);
        renderChips();
      });
    });
    document.querySelector("#sendwork-add-more")?.addEventListener("click", (e) => {
      e.preventDefault();
      const tmp = document.createElement("input");
      tmp.type = "file";
      tmp.multiple = true;
      tmp.accept = ".dwg,.dxf,.pdf,.doc,.docx,.xls,.xlsx,.jpg,.jpeg,.png,.zip";
      tmp.style.display = "none";
      document.body.appendChild(tmp);
      tmp.addEventListener("change", () => {
        addFiles(tmp.files);
        document.body.removeChild(tmp);
      });
      tmp.addEventListener("cancel", () => document.body.removeChild(tmp));
      tmp.click();
    });
  };

  const addFiles = async (fileListLike) => {
    const list = Array.from(fileListLike || []);
    input.value = "";
    const incoming = await reviewIncomingFiles(list, { existing: pendingFiles });
    if (!incoming.length || !chipsContainer.isConnected) return;
    pendingFiles.push(...incoming);
    renderChips();
  };

  input.addEventListener("change", () => addFiles(input.files));
  drop.addEventListener("dragover", (event) => { event.preventDefault(); drop.classList.add("is-dragging"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("is-dragging"));
  drop.addEventListener("drop", (event) => {
    event.preventDefault();
    drop.classList.remove("is-dragging");
    addFiles(event.dataTransfer?.files);
  });
}

// ══════════════════════════════════════════════════════════════
// REQUESTER VIEW — คำร้องของฉัน + ตรวจรับงาน (approve/revise/reject)
// ══════════════════════════════════════════════════════════════

/**
 * แยก noteFromDrawing ออกเป็น { note, otherFiles }
 * รูปแบบ: "<หมายเหตุ>|||[{"name":"...","url":"..."}]"
 */
function parseNoteAndFiles(raw = "") {
  const sep = raw.indexOf("|||");
  if (sep === -1) return { note: raw, otherFiles: [] };
  const notePart = raw.slice(0, sep).trim();
  const jsonPart = raw.slice(sep + 3).trim();
  try {
    const otherFiles = JSON.parse(jsonPart);
    return { note: notePart, otherFiles: Array.isArray(otherFiles) ? otherFiles : [] };
  } catch {
    return { note: raw, otherFiles: [] };
  }
}

// ══════════════════════════════════════════════════════════════
// REQUESTER VIEW — งานของฉัน / งานในฝ่าย (แยกตามประเภทของแบบ)
// "งานในฝ่าย" = โหมดดูอย่างเดียว: เปิด/ดาวน์โหลดไฟล์ได้ แต่แก้สถานะหรือไฟล์ไม่ได้
// ใช้ติดตามงานแทนเพื่อนร่วมทีมกรณีขาด/ลา/มาสาย
// ══════════════════════════════════════════════════════════════

// ลำดับประเภทของแบบที่ใช้แสดงเป็นปุ่มกรอง (ตรงกับ REQUEST_TYPES ในหน้าส่งคำร้อง)
const REQUEST_TYPE_ORDER = [
  "📋 เขียนแบบ Proposal",
  "🏛️ ขออนุญาตก่อสร้าง",
  "🏗️ เขียนแบบก่อสร้าง",
  "🏁 As-Built Drawing",
  "📁 อื่นๆ",
];

// state ของหน้า requester
let reqScope       = "mine";   // "mine" | "dept"
let reqMyTab       = "";       // awaiting | inprogress | done | cancelled | all
let reqDeptType    = "";       // "" = ทุกประเภท, ไม่งั้นเป็นชื่อประเภทของแบบ
let reqDeptSearch  = "";
let reqDeptProject = "";
let reqDeptStatus  = "";

/** รวมรายชื่อประเภทของแบบที่มีจริงในระบบ เรียงตามลำดับมาตรฐานก่อน แล้วต่อด้วยประเภทอื่นที่พบ */
function getRequestTypeOptions(requests) {
  const found = new Set(requests.map((i) => i.requestType).filter(Boolean));
  const ordered = REQUEST_TYPE_ORDER.filter((t) => found.has(t));
  const extras  = [...found].filter((t) => !REQUEST_TYPE_ORDER.includes(t)).sort();
  return [...ordered, ...extras];
}

/** เซลล์ไฟล์แนบ — เปิด/ดาวน์โหลดได้อย่างเดียว (ไม่มีปุ่มแก้ไขใดๆ) */
function renderReadOnlyFileCell(item) {
  return renderFileGroups(item, { maxLen: 22 });
}

/** แถวตารางในมุม "งานในฝ่าย" — อ่านอย่างเดียว */
function renderDeptRow(item) {
  return `
    <tr>
      <td data-label="เลขที่คำร้อง"><button class="track-request-link" data-request-detail="${escapeHtml(item.requestNo)}" type="button" title="คลิกเพื่อดูใบคำขอ">${escapeHtml(item.requestNo)}</button></td>
      <td data-label="ประเภทของแบบ"><span class="badge badge-pending" style="white-space:nowrap;">${escapeHtml(item.requestType || "—")}</span></td>
      <td data-label="โครงการ"><strong>${escapeHtml(item.projectName || "-")}</strong></td>
      <td data-label="Drawing"><strong>${escapeHtml(item.drawingNo || "-")}</strong><br><small>${escapeHtml(item.drawingName || "")}</small></td>
      <td data-label="ผู้ส่งคำร้อง">${escapeHtml(item.requesterName || "—")}</td>
      <td data-label="ผู้รับผิดชอบ">${escapeHtml(assigneeName(item) || "—")}</td>
      <td data-label="กำหนดส่ง">${dueCellHtml(item)}</td>
      <td data-label="สถานะ"><span class="fm009-status"><span class="badge badge-${item.status}" style="white-space:nowrap;">${escapeHtml(STATUS_LABELS[item.status] || item.status)}</span>${fm009Button(item)}</span></td>
      <td data-label="ไฟล์ / โฟลเดอร์" style="min-width:170px;">${renderReadOnlyFileCell(item)}</td>
    </tr>
  `;
}

function renderRequesterTrack(view, state) {
  takeCalendarQuery(state);
  if (trackView === "calendar") { renderCalendarView(view, state); return; }
  const myItems = state.requests.filter((item) =>
    String(item.requesterEmail || "").toLowerCase() === String(state.user?.email || "").toLowerCase()
  );
  const active         = myItems.filter((item) => !CLOSED_STATUSES.includes(item.status));
  const awaitingReview = active.filter((item) => item.status === STATUS.DELIVERED);
  const inProgress     = active.filter((item) => item.status !== STATUS.DELIVERED);
  const done           = myItems.filter((item) => item.status === STATUS.DONE);
  const cancelled      = myItems.filter((item) => [STATUS.CANCELLED, STATUS.REJECTED].includes(item.status));

  // แท็บเริ่มต้นของ "งานของฉัน"
  if (!reqMyTab) reqMyTab = awaitingReview.length ? "awaiting" : "inprogress";

  // ── งานในฝ่ายทั้งหมด (ทุกคน) เรียงล่าสุดบนสุด ──
  const typeOptions = getRequestTypeOptions(state.requests);
  let deptRows = [...state.requests];
  if (reqDeptType)    deptRows = deptRows.filter((i) => (i.requestType || "") === reqDeptType);
  if (reqDeptProject) deptRows = deptRows.filter((i) => projectKey(i.projectName) === projectKey(reqDeptProject));
  if (reqDeptStatus)  deptRows = deptRows.filter((i) => i.status === reqDeptStatus);
  if (reqDeptSearch.trim()) {
    const q = reqDeptSearch.toLowerCase().trim();
    deptRows = deptRows.filter((i) =>
      [i.requestNo, i.projectName, i.drawingNo, i.drawingName, i.requesterName, i.assignedToName]
        .some((v) => String(v || "").toLowerCase().includes(q))
    );
  }
  deptRows.sort((a, b) => new Date(b.submittedAt || 0) - new Date(a.submittedAt || 0));

  // ตัวเลือกตามประเภทที่เลือกอยู่ (คงค่าที่เลือกค้างไว้)
  const deptBase = reqDeptType ? state.requests.filter((i) => (i.requestType || "") === reqDeptType) : state.requests;
  const deptProjects = uniqueProjectNames(deptBase.map((i) => i.projectName), reqDeptProject);
  const deptStatuses = Object.entries(STATUS_LABELS)
    .filter(([val]) => val === reqDeptStatus || deptBase.some((i) => i.status === val));
  const typeCount = (t) => state.requests.filter((i) => (i.requestType || "") === t).length;

  const myTabButton = (key, label, count = 0, alert = false) => `
    <button class="requester-tab ${reqScope === "mine" && reqMyTab === key ? "requester-tab-active" : ""} ${alert && count ? "requester-tab-alert" : ""}"
      data-req-scope="mine" data-req-tab="${key}" type="button">
      ${label}${count ? `<span class="requester-tab-badge${alert ? "" : " requester-tab-badge-gray"}">${count}</span>` : ""}
    </button>`;

  const deptTabButton = (typeValue, label, count) => `
    <button class="requester-tab ${reqScope === "dept" && reqDeptType === typeValue ? "requester-tab-active" : ""}"
      data-req-scope="dept" data-req-type="${escapeHtml(typeValue)}" type="button">
      ${escapeHtml(label)}${count ? `<span class="requester-tab-badge requester-tab-badge-gray">${count}</span>` : ""}
    </button>`;

  const myTable = (list, emptyMsg) => {
    const pg = paginate(list, "track-req-mine", { sig: reqMyTab, onChange: () => renderRequesterTrack(view, state) });
    return `
    ${pg.anchor}
    <div class="track-table-wrap">
      <table class="track-sheet requester-track-table">
        <thead>
          <tr><th>เลขที่คำร้อง</th><th>โครงการ</th><th>Drawing</th><th>กำหนดส่ง</th><th>สถานะ</th><th>ไฟล์งาน</th></tr>
        </thead>
        <tbody>${list.length ? pg.rows.map((item) => renderRequesterRow(item)).join("") : `<tr><td colspan="6" class="track-empty">${emptyMsg}</td></tr>`}</tbody>
      </table>
    </div>
    ${pg.html}`;
  };

  const deptPage = paginate(deptRows, "track-req-dept", {
    sig: [reqDeptType, reqDeptSearch, reqDeptProject, reqDeptStatus].join("|"),
    onChange: () => renderRequesterTrack(view, state),
  });

  view.innerHTML = `
    <section class="content-section requester-track">
      <div class="section-header">
        <h2>ติดตามงาน
          <span class="requester-result-count">${reqScope === "mine"
            ? `งานของฉัน — งานปัจจุบัน ${active.length} รายการ`
            : `งานในฝ่าย — ${deptRows.length} รายการ`}</span>
        </h2>
        ${viewToggleHtml()}
      </div>
      ${pendingBannerHtml()}

      <div class="track-tab-groups track-tab-groups-stacked">
        <div class="track-tab-group">
          <div class="track-tab-group-label">งานของฉัน</div>
          <div class="requester-tab-row">
            ${myTabButton("awaiting", "📦 รอตรวจรับ", awaitingReview.length, true)}
            ${myTabButton("inprogress", "🔄 กำลังดำเนินการ", inProgress.length)}
            ${myTabButton("done", "✅ เสร็จสิ้น", done.length)}
            ${myTabButton("cancelled", "❌ ยกเลิก/ส่งกลับ", cancelled.length)}
            ${myTabButton("all", `📋 ทั้งหมด (${myItems.length})`)}
          </div>
        </div>

        <div class="track-tab-group track-tab-group-dept">
          <div class="track-tab-group-label">งานในฝ่าย — เลือกประเภทของแบบ</div>
          <div class="requester-tab-row">
            ${deptTabButton("", `📚 ทุกประเภท`, state.requests.length)}
            ${typeOptions.map((t) => deptTabButton(t, t, typeCount(t))).join("")}
          </div>
        </div>
      </div>

      ${reqScope === "mine" ? `
        ${reqMyTab === "awaiting" ? `
          ${awaitingReview.length
            ? `<div class="admin-list">${awaitingReview.map((item) => renderReviewCard(item)).join("")}</div>`
            : `<div class="track-empty" style="padding:40px;text-align:center;color:#94a3b8;">✅ ไม่มีรายการรอตรวจรับ</div>`}
        ` : ""}
        ${reqMyTab === "inprogress" ? myTable(inProgress, "ไม่มีงานที่กำลังดำเนินการ") : ""}
        ${reqMyTab === "done"       ? myTable(done, "ยังไม่มีงานเสร็จสิ้น") : ""}
        ${reqMyTab === "cancelled"  ? myTable(cancelled, "ไม่มีรายการยกเลิก") : ""}
        ${reqMyTab === "all"        ? myTable(myItems, "ยังไม่มีคำร้องของคุณ") : ""}
      ` : `
        <div style="margin-bottom:12px;padding:10px 14px;background:#EFF6FF;border-radius:8px;border-left:3px solid #3B82F6;font-size:12px;color:#1E3A8A;line-height:1.6;">
          👀 <b>โหมดดูอย่างเดียว</b> — ใช้ติดตามงานแทนเพื่อนร่วมทีมกรณีขาด/ลา/มาสาย
          <br>เปิดดูใบคำขอและ<b>ดาวน์โหลดไฟล์แนบได้</b> แต่<b>ไม่สามารถแก้ไขสถานะหรือแก้ไขไฟล์ได้</b>
        </div>

        <div class="track-filter-bar" style="flex-wrap:wrap;gap:8px;">
          <label class="track-search-field">
            <span>ค้นหางาน</span>
            <input id="req-dept-search" type="search"
              placeholder="ค้นหาเลขที่คำร้อง โครงการ Drawing ผู้ขอ ผู้รับผิดชอบ..."
              value="${escapeHtml(reqDeptSearch)}" />
          </label>
          <label class="track-select-filter">
            <span>โครงการ</span>
            <select id="req-dept-project">
              <option value="">ทุกโครงการ</option>
              ${deptProjects.map((n) => `<option value="${escapeHtml(n)}" ${reqDeptProject === n ? "selected" : ""}>${escapeHtml(n)}</option>`).join("")}
            </select>
          </label>
          <label class="track-select-filter">
            <span>สถานะ</span>
            <select id="req-dept-status">
              <option value="">ทุกสถานะ</option>
              ${deptStatuses.map(([val, label]) => `<option value="${escapeHtml(val)}" ${reqDeptStatus === val ? "selected" : ""}>${escapeHtml(label)}</option>`).join("")}
            </select>
          </label>
          <button id="req-dept-clear" class="secondary-button" type="button">ล้าง</button>
        </div>

        ${deptPage.anchor}
        <div class="track-table-wrap">
          <table class="track-sheet">
            <thead>
              <tr>
                <th>เลขที่คำร้อง</th>
                <th>ประเภทของแบบ</th>
                <th>โครงการ</th>
                <th>Drawing</th>
                <th>ผู้ส่งคำร้อง</th>
                <th>ผู้รับผิดชอบ</th>
                <th>กำหนดส่ง</th>
                <th>สถานะ</th>
                <th>ไฟล์ / โฟลเดอร์ (ดาวน์โหลดได้)</th>
              </tr>
            </thead>
            <tbody>
              ${deptRows.length
                ? deptPage.rows.map((item) => renderDeptRow(item)).join("")
                : `<tr><td colspan="9" class="track-empty">ไม่พบคำร้องในประเภทนี้</td></tr>`}
            </tbody>
          </table>
        </div>
        ${deptPage.html}
      `}
    </section>
  `;
  hydrateRequesterFiles(view); // ชื่อไฟล์ที่ผู้ร้องขอแนบ — โหลดเฉพาะแถวที่มองเห็น

  // ── สลับ scope / tab ── (ใช้ re-render เพื่อให้ state คงที่ทุกครั้ง)
  view.querySelectorAll("[data-req-scope]").forEach((btn) => {
    btn.addEventListener("click", () => {
      reqScope = btn.dataset.reqScope;
      if (reqScope === "mine") reqMyTab = btn.dataset.reqTab;
      else reqDeptType = btn.dataset.reqType || "";
      renderRequesterTrack(view, state);
    });
  });

  // ── ตัวกรองในมุมงานในฝ่าย ──
  bindSearchInput(view, "#req-dept-search",
    (val) => { reqDeptSearch = val; },
    () => renderRequesterTrack(view, state));
  view.querySelector("#req-dept-project")?.addEventListener("change", (e) => {
    reqDeptProject = e.target.value;
    renderRequesterTrack(view, state);
  });
  view.querySelector("#req-dept-status")?.addEventListener("change", (e) => {
    reqDeptStatus = e.target.value;
    renderRequesterTrack(view, state);
  });
  view.querySelector("#req-dept-clear")?.addEventListener("click", () => {
    reqDeptSearch = ""; reqDeptProject = ""; reqDeptStatus = "";
    renderRequesterTrack(view, state);
  });

  bindRequesterReviewEvents(view, state);
  bindViewToggle(view, state);
  bindReviewInteractions(view, state);
}

function renderReviewCard(item) {
  const { note, otherFiles } = parseNoteAndFiles(item.noteFromDrawing || "");
  return `
    <article class="admin-card" id="review-card-${escapeHtml(item.requestNo)}">
      <div class="admin-card-header">
        <div>
          <div class="admin-card-title">${escapeHtml(item.requestNo)}</div>
          <div class="admin-card-ref">${escapeHtml(item.projectName || "—")} · ${escapeHtml(item.drawingNo || "—")} — ${escapeHtml(item.drawingName || "—")}</div>
        </div>
        <span class="badge badge-delivered">📦 รอตรวจรับ</span>
      </div>

      <div class="lv1-info-block">
        <div class="lv1-info-grid">
          <div><span>ผู้ร้องขอ:</span> <b>${escapeHtml(item.requesterName || item.requesterEmail || "—")}</b></div>
          <div><span>Drawing No.:</span> <b>${escapeHtml(item.drawingNo || "—")}</b></div>
          <div><span>Drawing Name:</span> ${escapeHtml(item.drawingName || "—")}</div>
          <div><span>โครงการ:</span> ${escapeHtml(item.projectName || "—")}</div>
          <div><span>Revise:</span> ${escapeHtml(item.currentRevise || item.reviseNumber || "—")}</div>
          <div><span>กำหนดส่ง:</span> ${item.dueDate ? new Date(item.dueDate).toLocaleDateString("th-TH", { year: "numeric", month: "short", day: "numeric" }) : "—"}</div>
          ${note ? `<div class="span-full"><span>📝 หมายเหตุจากผู้เขียนแบบ:</span> ${escapeHtml(note)}</div>` : ""}
        </div>
      </div>

      <!-- ไฟล์งาน -->
      <div class="mgr-file-review-block">
        <div class="mgr-file-review-label">📎 ไฟล์งานที่ส่งมา</div>
        <div class="mgr-file-review-links">
          ${item.dwgFileUrl ? `<a href="${escapeHtml(item.dwgFileUrl)}" target="_blank" rel="noopener noreferrer" class="mgr-file-btn dwg-btn"><span>📐</span><span>DWG</span></a>` : ""}
          ${item.pdfFileUrl ? `<a href="${escapeHtml(item.pdfFileUrl)}" target="_blank" rel="noopener noreferrer" class="mgr-file-btn pdf-btn"><span>📄</span><span>PDF</span></a>` : ""}
          ${otherFiles.map((f) => {
            const fname = f.name || "ไฟล์แนบ"; const shortName = fname.length > 22 ? fname.slice(0, 19) + "…" : fname;
            return `<a href="${escapeHtml(f.url)}" target="_blank" rel="noopener noreferrer" class="mgr-file-btn other-btn" title="${escapeHtml(fname)}"><span>📎</span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:140px;">${escapeHtml(shortName)}</span></a>`;
          }).join("")}
          ${!item.dwgFileUrl && !item.pdfFileUrl && !otherFiles.length ? `<span class="mgr-file-missing">— ไม่มีไฟล์แนบ</span>` : ""}
        </div>
      </div>

      <div class="admin-card-footer">
        <div class="admin-card-actions" style="width:100%;justify-content:flex-end;">
          <button class="secondary-button small-flow-button" data-review-action="toggle-revise" data-request="${escapeHtml(item.requestNo)}">✏️ ขอแก้ไข</button>
          <button class="danger-button small-flow-button" data-review-action="toggle-reject" data-request="${escapeHtml(item.requestNo)}">❌ Reject</button>
          <button class="primary-button small-flow-button" data-review-action="approve" data-request="${escapeHtml(item.requestNo)}">✅ ตรวจรับงาน</button>
        </div>
      </div>
      <div id="review-box-${escapeHtml(item.requestNo)}" class="admin-action-box" hidden>
        <div id="review-label-${escapeHtml(item.requestNo)}" class="admin-action-label"></div>

        <!-- Dropdown สาเหตุ — แสดงเฉพาะตอน "ขอแก้ไข" -->
        <div id="review-source-wrap-${escapeHtml(item.requestNo)}" hidden style="margin-bottom:8px;">
          <label style="font-size:12px;font-weight:600;color:var(--text-secondary);display:block;margin-bottom:4px;">สาเหตุการแก้ไข <b style="color:#EF4444;">*</b></label>
          <select id="review-source-${escapeHtml(item.requestNo)}" style="width:100%;height:34px;padding:0 10px;border:1px solid var(--line);border-radius:8px;font-size:13px;background:var(--surface-1);">
            <option value="">-- เลือกสาเหตุ --</option>
            <option value="1.1">1.1 ความผิดพลาดจากฝ่ายเขียนแบบ</option>
            <option value="1.2">1.2 ความผิดพลาดจากผู้ส่งคำร้อง</option>
            <option value="1.3">1.3 ความผิดพลาดจากงานติดตั้งโครงการ</option>
            <option value="1.4">1.4 ความผิดพลาดจากลูกค้า</option>
          </select>
          <div id="review-source-note-${escapeHtml(item.requestNo)}" style="display:none;margin-top:6px;padding:7px 10px;background:#FEF2F2;border-radius:6px;border-left:3px solid #EF4444;font-size:11px;color:#991B1B;">
            ⚠️ เช่น เกิดจากคำผิด ใส่รายละเอียดไม่ครบตามคำขอ — หากฝ่ายเขียนแบบตรวจสอบแล้วไม่พบความสอดคล้อง จะยกเลิกคำขอทันที
          </div>
        </div>

        <label style="font-size:12px;font-weight:600;color:var(--text-secondary);display:block;margin-bottom:4px;">รายละเอียด <b style="color:#EF4444;">*</b></label>
        <textarea id="review-note-${escapeHtml(item.requestNo)}" rows="3" placeholder="ระบุรายละเอียดที่ต้องแก้ไข..." style="width:100%;border:1px solid var(--line);border-radius:8px;padding:8px;font-size:13px;resize:vertical;"></textarea>

        <!-- แนบหลักฐาน: ลิงก์ + ลากไฟล์มาวาง (UI ชุดเดียวกับหน้าส่งคำร้อง) -->
        <div id="review-evidence-wrap-${escapeHtml(item.requestNo)}" hidden style="margin-top:10px;">
          <label class="field" style="display:block;margin-bottom:6px;">
            <span style="font-size:12px;font-weight:600;color:var(--text-secondary);display:block;margin-bottom:4px;">แนบลิงก์ข้อมูล <small style="color:#94A3B8;">ถ้ามี</small></span>
            <input id="review-evidence-link-${escapeHtml(item.requestNo)}" type="text" placeholder="Google Drive, OneDrive, SharePoint..." style="width:100%;border:1px solid var(--line);border-radius:8px;padding:8px;font-size:13px;" />
          </label>
          <span class="attachment-or" style="display:block;text-align:center;font-size:11px;color:#94A3B8;margin:6px 0;">หรือ</span>
          <label class="drawing-file-drop" data-evidence-drop="${escapeHtml(item.requestNo)}">
            <input type="file" multiple accept=".dwg,.pdf,*/*" />
            <span class="drawing-file-drop-icon">⇧</span>
            <span class="drawing-file-drop-copy">
              <strong>ลากไฟล์มาวาง หรือคลิกเลือก (แนบได้หลายไฟล์)</strong>
              <small>รองรับทุกประเภทไฟล์ — รูปภาพ, PDF, DWG, Office, ZIP และอื่นๆ</small>
            </span>
          </label>
          <div id="review-evidence-list-${escapeHtml(item.requestNo)}" class="attached-file-chips" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;"></div>
        </div>

        <div id="review-due-wrap-${escapeHtml(item.requestNo)}" hidden style="margin-top:12px;">
          <span style="font-size:12px;font-weight:600;color:var(--text-secondary);display:block;margin-bottom:4px;">
            📅 กำหนดส่งใหม่ <b style="color:#EF4444;">*</b>
          </span>
          <input id="review-due-${escapeHtml(item.requestNo)}" type="date" data-due-guard data-priority="${escapeHtml(item.priority || "ปกติ")}"
            style="width:100%;border:1.5px solid #FCD34D;background:#FFFBEB;border-radius:8px;padding:8px;font-size:13px;" />
          <small style="display:block;margin-top:4px;color:#64748B;font-size:11px;">${item.priority === SAME_DAY_PRIORITY
            ? "คำร้องนี้ “เร่งด่วนมาก” — กำหนดส่งเป็นวันนี้ได้"
            : `ส่งภายในวันได้เฉพาะ “${SAME_DAY_PRIORITY}” — เลือกได้ตั้งแต่วันถัดไป`}</small>
          <div id="review-due-warn-${escapeHtml(item.requestNo)}" style="display:none;"></div>
        </div>

        <div class="admin-action-buttons">
          <button class="secondary-button small-flow-button" data-review-action="close-box" data-request="${escapeHtml(item.requestNo)}">ยกเลิก</button>
          <button class="danger-button small-flow-button" data-review-action="confirm-box" data-request="${escapeHtml(item.requestNo)}">ยืนยัน</button>
        </div>
      </div>
    </article>
  `;
}

function renderRequesterRow(item) {
  return `
    <tr>
      <td data-label="เลขที่คำร้อง"><button class="track-request-link" data-request-detail="${escapeHtml(item.requestNo)}" type="button">${escapeHtml(item.requestNo)}</button></td>
      <td data-label="โครงการ"><strong>${escapeHtml(item.projectName || "-")}</strong></td>
      <td data-label="Drawing"><strong>${escapeHtml(item.drawingNo || "-")}</strong><small>${escapeHtml(item.drawingName || "")}</small></td>
      <td data-label="กำหนดส่ง">${dueCellHtml(item)}</td>
      <td data-label="สถานะ"><span class="fm009-status"><span class="badge badge-${item.status}">${escapeHtml(STATUS_LABELS[item.status] || item.status)}</span>${fm009Button(item)}</span></td>
      <td data-label="ไฟล์งาน">${item.pdfFileUrl ? `<a class="track-file-link" href="${escapeHtml(item.pdfFileUrl)}" target="_blank" rel="noopener noreferrer">FILE</a>` : `<span class="track-no-file">-</span>`}</td>
    </tr>
  `;
}

// เก็บ AbortController ของแต่ละ view เพื่อ cancel listener เก่าก่อน bind ใหม่
const _requesterAbortMap = new WeakMap();

// เก็บไฟล์หลักฐานที่ผู้ตรวจรับเลือกไว้ (ยังไม่อัปโหลด) — requestNo -> File[]
const reviewEvidenceFiles = new Map();
function getReviewFiles(requestNo) { return reviewEvidenceFiles.get(requestNo) || []; }
function fmtFileSize(bytes) {
  if (!bytes && bytes !== 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
function addReviewFiles(requestNo, fileListLike) {
  const existing = getReviewFiles(requestNo).filter((f) => f instanceof File && f.name && typeof f.size === "number");
  const incoming = Array.from(fileListLike || []).filter((f) => f instanceof File && f.name && typeof f.size === "number");
  const merged = [...existing];
  incoming.forEach((nf) => {
    if (!merged.some((ef) => ef.name === nf.name && ef.size === nf.size)) merged.push(nf);
  });
  reviewEvidenceFiles.set(requestNo, merged);
}
function renderEvidenceList(view, requestNo) {
  const listEl = view.querySelector(`#review-evidence-list-${cssEscape(requestNo)}`);
  if (!listEl) return;
  const files = getReviewFiles(requestNo);
  if (!files.length) { listEl.innerHTML = ""; return; }
  listEl.innerHTML =
    files.map((f, i) =>
      `<span class="file-chip" style="display:inline-flex;align-items:center;gap:6px;background:#F0F9FF;border:1px solid #BFDBFE;border-radius:999px;padding:4px 6px 4px 12px;font-size:11.5px;color:#1E3A8A;max-width:260px;">
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>
        <span style="color:#64748B;flex-shrink:0;">(${fmtFileSize(f.size)})</span>
        <button type="button" data-evidence-remove="${escapeHtml(requestNo)}" data-idx="${i}" style="flex-shrink:0;width:18px;height:18px;border-radius:50%;border:none;background:#FEE2E2;color:#EF4444;font-size:11px;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center;line-height:1;" title="ลบไฟล์นี้">✕</button>
      </span>`
    ).join("") +
    `<button type="button" data-evidence-add="${escapeHtml(requestNo)}" style="display:inline-flex;align-items:center;gap:4px;background:#F0FDF4;border:1.5px dashed #4ADE80;border-radius:999px;padding:4px 14px;font-size:12px;color:#16A34A;font-weight:600;cursor:pointer;">+ เพิ่มไฟล์</button>`;
}

// ── Detail popup handler (ใช้ฝั่ง requester) ──
function bindRequesterReviewEvents(view, state) {
  _requesterAbortMap.get(view)?.abort();
  const ac = new AbortController();
  _requesterAbortMap.set(view, ac);
  view.addEventListener("click", (event) => {
    if (ac.signal.aborted) return;
    const detailButton = event.target.closest("[data-request-detail]");
    if (detailButton) {
      const request = state.requests.find((item) => item.requestNo === detailButton.dataset.requestDetail);
      if (request) openRequestDetail(request);
    }
  }, { signal: ac.signal });
}

// ── Review card handler (ใช้ร่วมทุก role: requester + manager/designer) ──
const _reviewInteractionMap = new WeakMap();
function bindReviewInteractions(view, state) {
  _reviewInteractionMap.get(view)?.abort();
  const ac = new AbortController();
  _reviewInteractionMap.set(view, ac);
  const signal = ac.signal;

  // เลือกไฟล์แนบ (input อยู่ในโซนลากวาง)
  view.addEventListener("change", (event) => {
    if (signal.aborted) return;
    const dropZone = event.target.closest("[data-evidence-drop]");
    if (!dropZone || event.target.type !== "file") return;
    const requestNo = dropZone.dataset.evidenceDrop;
    addReviewFiles(requestNo, event.target.files);
    renderEvidenceList(view, requestNo);
    event.target.value = "";
  }, { signal });

  // ลากไฟล์มาวาง
  view.addEventListener("dragover", (event) => {
    const dropZone = event.target.closest("[data-evidence-drop]");
    if (!dropZone) return;
    event.preventDefault();
    dropZone.classList.add("is-dragging");
  }, { signal });
  view.addEventListener("dragleave", (event) => {
    const dropZone = event.target.closest("[data-evidence-drop]");
    if (dropZone) dropZone.classList.remove("is-dragging");
  }, { signal });
  view.addEventListener("drop", (event) => {
    const dropZone = event.target.closest("[data-evidence-drop]");
    if (!dropZone) return;
    event.preventDefault();
    dropZone.classList.remove("is-dragging");
    const requestNo = dropZone.dataset.evidenceDrop;
    addReviewFiles(requestNo, event.dataTransfer?.files);
    renderEvidenceList(view, requestNo);
  }, { signal });

  view.addEventListener("click", async (event) => {
    if (signal.aborted) return;

    // ปุ่ม "+ เพิ่มไฟล์" (ใช้ temporary input กัน trigger ซ้ำ)
    const addBtn = event.target.closest("[data-evidence-add]");
    if (addBtn) {
      event.preventDefault();
      const requestNo = addBtn.dataset.evidenceAdd;
      const tmp = document.createElement("input");
      tmp.type = "file"; tmp.multiple = true; tmp.accept = ".dwg,.pdf,*/*"; tmp.style.display = "none";
      document.body.appendChild(tmp);
      tmp.addEventListener("change", () => {
        addReviewFiles(requestNo, tmp.files);
        renderEvidenceList(view, requestNo);
        document.body.removeChild(tmp);
      });
      tmp.addEventListener("cancel", () => document.body.removeChild(tmp));
      tmp.click();
      return;
    }
    // ลบไฟล์ที่เลือก
    const rmBtn = event.target.closest("[data-evidence-remove]");
    if (rmBtn) {
      const requestNo = rmBtn.dataset.evidenceRemove;
      const idx = parseInt(rmBtn.dataset.idx, 10);
      reviewEvidenceFiles.set(requestNo, getReviewFiles(requestNo).filter((_, i) => i !== idx));
      renderEvidenceList(view, requestNo);
      return;
    }

    const button = event.target.closest("[data-review-action]");
    if (!button) return;
    const requestNo = button.dataset.request;
    const request = state.requests.find((item) => item.requestNo === requestNo);
    if (!request) return;
    const action = button.dataset.reviewAction;
    const safeId = cssEscape(requestNo);

    if (action === "toggle-revise" || action === "toggle-reject") {
      toggleReviewBox(view, requestNo, action === "toggle-revise" ? "revise" : "reject");
      return;
    }
    if (action === "close-box") {
      const box = view.querySelector(`#review-box-${safeId}`);
      if (box) box.hidden = true;
      return;
    }
    if (action === "approve") {
      button.disabled = true;
      button.classList.add("is-loading");
      try {
        await requesterReview(request, "approve");
        showToast(`${requestNo} ตรวจรับงานเรียบร้อย — เสร็จสิ้น`, "success");
        rerenderTrack(view, state);
      } catch (error) {
        showToast(`เกิดข้อผิดพลาด: ${error.message}`, "error");
        button.disabled = false;
        button.classList.remove("is-loading");
      }
      return;
    }
    if (action === "confirm-box") {
      const box    = view.querySelector(`#review-box-${safeId}`);
      const mode   = box?.dataset.mode;
      const note   = view.querySelector(`#review-note-${safeId}`)?.value.trim();
      const source = view.querySelector(`#review-source-${safeId}`)?.value || "";
      const link   = view.querySelector(`#review-evidence-link-${safeId}`)?.value.trim() || "";

      const newDue = view.querySelector(`#review-due-${safeId}`)?.value || "";
      const files  = getReviewFiles(requestNo);

      if (mode === "revise") {
        // ── บังคับกรอกให้ครบ: สาเหตุ / รายละเอียด / ไฟล์แนบ / กำหนดส่งใหม่ ──
        if (!source)        { showToast("กรุณาเลือกสาเหตุการแก้ไข (1.1–1.4)", "warning"); return; }
        if (!note)          { showToast("กรุณาระบุรายละเอียดที่ต้องแก้ไข", "warning"); return; }
        if (!files.length)  { showToast("กรุณาแนบไฟล์ประกอบอย่างน้อย 1 ไฟล์", "warning"); return; }
        if (!newDue)        { showToast("กรุณากรอกกำหนดส่งใหม่", "warning"); return; }
        const offDay = checkOffDay(newDue);
        if (offDay) { showToast(`⛔ ${offDayText(offDay)} — กรุณาเลือกวันใหม่`, "warning"); return; }
        if (newDue < minDueDateKey(request.priority)) {
          showToast(request.priority === SAME_DAY_PRIORITY
            ? "กำหนดส่งใหม่เป็นวันที่ผ่านมาแล้ว — กรุณาเลือกใหม่"
            : `ส่งภายในวันได้เฉพาะคำร้อง “${SAME_DAY_PRIORITY}” — กรุณาเลือกกำหนดส่งตั้งแต่วันถัดไป`, "warning");
          return;
        }

        // ── เตือนถ้ากำหนดส่งใหม่เป็นวันเดียวกัน (เตือนเฉยๆ ยังไปต่อได้) ──
        const now = new Date();
        const todayKey = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,"0")}-${String(now.getDate()).padStart(2,"0")}`;
        if (newDue === todayKey) {
          const proceed = await confirmSameDayDueDate(newDue);
          if (!proceed) return;
        }
      } else if (!note) {
        showToast("กรุณาระบุเหตุผล", "warning"); return;
      }

      button.disabled = true;
      button.classList.add("is-loading");
      try {
        await requesterReview(request, mode, note, source, { files, link, newDueDate: newDue });
        reviewEvidenceFiles.delete(requestNo);
        showToast(`${requestNo} ${mode === "revise" ? "ส่งขอแก้ไขแล้ว" : "Reject แล้ว — ส่งกลับ Designer"}`, "warning");
        rerenderTrack(view, state);
      } catch (error) {
        showToast(`เกิดข้อผิดพลาด: ${error.message}`, "error");
        button.disabled = false;
        button.classList.remove("is-loading");
      }
    }
  }, { signal });
}

function rerenderTrack(view, state) {
  if (state.user?.role === "requester") renderRequesterTrack(view, state);
  else renderWorkbookTrack(view, state);
}

function toggleReviewBox(view, requestNo, mode) {
  const safeId = cssEscape(requestNo);
  const box        = view.querySelector(`#review-box-${safeId}`);
  const label      = view.querySelector(`#review-label-${safeId}`);
  const note       = view.querySelector(`#review-note-${safeId}`);
  const srcWrap    = view.querySelector(`#review-source-wrap-${safeId}`);
  const srcSelect  = view.querySelector(`#review-source-${safeId}`);
  const srcNote    = view.querySelector(`#review-source-note-${safeId}`);
  const evWrap     = view.querySelector(`#review-evidence-wrap-${safeId}`);
  const evLink     = view.querySelector(`#review-evidence-link-${safeId}`);
  const dueWrap    = view.querySelector(`#review-due-wrap-${safeId}`);
  const dueInput   = view.querySelector(`#review-due-${safeId}`);
  const dueWarn    = view.querySelector(`#review-due-warn-${safeId}`);

  if (!box.hidden && box.dataset.mode === mode) {
    box.hidden = true;
    return;
  }
  box.dataset.mode = mode;
  box.hidden = false;
  note.value = "";
  if (srcSelect) srcSelect.value = "";
  if (srcNote) srcNote.style.display = "none";
  // เคลียร์หลักฐานที่ค้างไว้ทุกครั้งที่เปิดกล่องใหม่
  if (evLink) evLink.value = "";
  reviewEvidenceFiles.delete(requestNo);
  renderEvidenceList(view, requestNo);
  if (evWrap) evWrap.hidden = false; // แนบหลักฐานได้ทั้ง revise และ reject

  // รีเซ็ตช่องกำหนดส่งใหม่ทุกครั้งที่เปิดกล่อง
  if (dueInput) dueInput.value = "";
  if (dueWarn) { dueWarn.style.display = "none"; dueWarn.innerHTML = ""; }

  if (mode === "revise") {
    label.innerHTML = "✏️ <b>ขอแก้ไข</b> — เลือกสาเหตุ แนบไฟล์ และกำหนดส่งใหม่";
    note.placeholder = "ระบุจุดที่ต้องการให้แก้ไข...";
    box.className = "admin-action-box tone-warning";
    // แสดง dropdown สาเหตุ + ช่องกำหนดส่งใหม่
    if (srcWrap) srcWrap.hidden = false;
    if (dueWrap) dueWrap.hidden = false;
    if (dueInput && dueWarn) {
      const now = new Date();
      const todayKey = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,"0")}-${String(now.getDate()).padStart(2,"0")}`;
      const minKey = minDueDateKey(dueInput.dataset.priority);
      dueInput.min = minKey;
      dueInput.onchange = () => {
        if (dueInput.value && dueInput.value < minKey) {
          dueWarn.style.display = "block";
          dueWarn.innerHTML = `<div style="margin-top:7px;padding:9px 12px;background:#FEF2F2;border:1.5px solid #DC2626;border-radius:8px;font-size:11.5px;color:#B91C1C;font-weight:600;line-height:1.6;">
            ⛔ ${dueInput.value === todayKey ? `ส่งภายในวันได้เฉพาะคำร้อง “${SAME_DAY_PRIORITY}”` : "วันที่นี้ผ่านมาแล้ว"} — กรุณาเลือกวันถัดไปเป็นต้นไป
          </div>`;
        } else if (dueInput.value === todayKey) {
          dueWarn.style.display = "block";
          dueWarn.innerHTML = `<div style="margin-top:7px;padding:9px 12px;background:#FEF2F2;border:1.5px solid #DC2626;border-radius:8px;font-size:11.5px;color:#B91C1C;font-weight:600;line-height:1.6;">
            🚨 กำหนดส่งใหม่เป็น<b>วันนี้</b> — กรุณาเผื่อเวลาให้ฝ่ายเขียนแบบได้แก้ไขงาน<br>
            <span style="font-weight:400;">ยังยืนยันใช้วันนี้ได้ ระบบจะถามยืนยันอีกครั้งตอนกดส่ง</span>
          </div>`;
        } else {
          dueWarn.style.display = "none";
          dueWarn.innerHTML = "";
        }
      };
    }
    // แสดง note เตือนเมื่อเลือก 1.1
    if (srcSelect && srcNote) {
      srcSelect.onchange = () => {
        srcNote.style.display = srcSelect.value === "1.1" ? "block" : "none";
      };
    }
  } else {
    label.innerHTML = "❌ <b>Reject</b> — ระบุเหตุผล";
    note.placeholder = "ระบุเหตุผลที่ Reject...";
    box.className = "admin-action-box tone-danger";
    // ซ่อน dropdown สาเหตุ + ช่องกำหนดส่งใหม่ สำหรับ Reject
    if (srcWrap) srcWrap.hidden = true;
    if (dueWrap) dueWrap.hidden = true;
  }
  note.focus();
}

// ══════════════════════════════════════════════════════════════
// PUBLIC VIEW (viewer role) — ดูภาพรวมอย่างเดียว ไม่มี action
// ══════════════════════════════════════════════════════════════

function renderPublicTrack(view, state) {
  const rows = [...state.requests].sort((a, b) => new Date(b.submittedAt || 0) - new Date(a.submittedAt || 0));
  const pubPage = paginate(rows, "track-public", { onChange: () => renderPublicTrack(view, state) });
  view.innerHTML = `
    <section class="content-section track-workbook public-track">
      <div class="section-header">
        <h2>ติดตามงานทั้งหมด <span class="requester-result-count">งานทั้งหมด ${rows.length} รายการ</span></h2>
      </div>
      ${pubPage.anchor}
      <div class="track-table-wrap">
        <table class="track-sheet">
          <thead>
            <tr><th>เลขที่คำร้อง</th><th>โครงการ</th><th>Drawing</th><th>กำหนดส่ง</th><th>สถานะ</th></tr>
          </thead>
          <tbody>
            ${rows.length ? pubPage.rows.map((item) => `
              <tr>
                <td><button class="track-request-link" data-request-detail="${escapeHtml(item.requestNo)}" type="button">${escapeHtml(item.requestNo)}</button></td>
                <td><strong>${escapeHtml(item.projectName || "-")}</strong></td>
                <td><strong>${escapeHtml(item.drawingNo || "-")}</strong></td>
                <td>${formatDateOnly(item.dueDate)}</td>
                <td><span class="fm009-status"><span class="badge badge-${item.status}">${escapeHtml(STATUS_LABELS[item.status] || item.status)}</span>${fm009Button(item)}</span></td>
              </tr>
            `).join("") : `<tr><td colspan="5" class="track-empty">ยังไม่มีคำร้องในระบบ</td></tr>`}
          </tbody>
        </table>
      </div>
      ${pubPage.html}
    </section>
  `;
  // ยกเลิก listener ของรอบก่อน — #app-view อยู่ตลอดทุกหน้า ถ้าไม่ยกเลิกจะซ้อนกันทุกครั้งที่หน้าวาดใหม่
  view._publicTrackEvents?.abort();
  view._publicTrackEvents = new AbortController();
  view.addEventListener("click", (event) => {
    const detailButton = event.target.closest("[data-request-detail]");
    if (!detailButton) return;
    const request = state.requests.find((item) => item.requestNo === detailButton.dataset.requestDetail);
    if (request) openRequestDetail(request);
  }, { signal: view._publicTrackEvents.signal });
}

// ══════════════════════════════════════════════════════════════
// SHARED: REQUEST DETAIL MODAL (พร้อม timeline ประวัติคำร้อง)
// ══════════════════════════════════════════════════════════════

export function openRequestDetail(request) {
  const state = appState;
  const role = state.user?.role;
  // อัปเดตสถานะ/ส่งงานได้เฉพาะบุคลากรฝ่ายเขียนแบบที่เป็นผู้รับผิดชอบงานนี้ (เงื่อนไขเดียวกับตารางติดตามงาน)
  const canAct = ["designer", "manager"].includes(role) && isMine(request, state) && DESIGNER_EDITABLE_STATUSES.includes(request.status);

  const closeDetail = openModal({
    title: request.requestNo,
    body: `
      <div class="request-detail-layout">
        <article class="request-detail-panel">
          <div class="request-detail-heading">
            <strong>${escapeHtml(request.requestNo)}</strong>
            <span class="detail-status badge badge-${request.status}">${escapeHtml(STATUS_LABELS[request.status] || request.status)}</span>
          </div>
          ${dueChangeDetailHtml(request)}
          <div class="request-detail-grid">
            ${detailItem("โครงการ", request.projectName)}
            ${detailItemLink("Location โครงการ", request.location)}
            ${detailItem("ประเภทแบบ", request.requestType)}
            ${request.department ? detailItem("กลุ่มบริษัท", request.department) : ""}
            ${detailItem("Drawing Number", request.drawingNo)}
            ${detailItem("Drawing Name", request.drawingName)}
            ${detailItem("Revise", request.currentRevise || request.reviseNumber || "—")}
            ${(request.revisionSource || request.revisionReason || (request.revisionEvidence && request.revisionEvidence !== "[]")) ? `
              <div class="request-detail-item request-detail-revision" style="grid-column:1/-1;background:#FFF7ED;border:1px solid #FED7AA;border-radius:8px;padding:10px 14px;margin-top:2px;">
                <div style="font-size:11px;font-weight:700;color:#C2410C;margin-bottom:6px;">🔄 สาเหตุที่ส่งกลับแก้ไข</div>
                ${request.revisionSource ? (() => {
                  const srcMap = { "1.1":"🔴 1.1 ความผิดพลาดจากฝ่ายเขียนแบบ","1.2":"🟡 1.2 ความผิดพลาดจากผู้ส่งคำร้อง","1.3":"🟠 1.3 ความผิดพลาดจากงานติดตั้งโครงการ","1.4":"🔵 1.4 ความผิดพลาดจากลูกค้า" };
                  return `<div style="font-size:12px;font-weight:600;color:#92400E;margin-bottom:4px;">${escapeHtml(srcMap[request.revisionSource] || request.revisionSource)}</div>`;
                })() : ""}
                ${request.revisionReason ? `<div style="font-size:12px;color:#78350F;line-height:1.6;white-space:pre-wrap;">${escapeHtml(request.revisionReason)}</div>` : ""}
                ${(() => {
                  let ev = [];
                  try { ev = JSON.parse(request.revisionEvidence || "[]"); } catch { ev = []; }
                  if (!Array.isArray(ev) || !ev.length) return "";
                  return `<div style="margin-top:8px;font-size:11px;font-weight:700;color:#C2410C;">📎 หลักฐานแนบ</div>` +
                    ev.map((f) => `<div style="font-size:12px;margin-top:2px;"><a href="${escapeHtml(f.url)}" target="_blank" rel="noopener noreferrer" style="color:#2563EB;">${escapeHtml(f.name || f.url)}</a></div>`).join("");
                })()}
              </div>` : ""}
            ${detailItem("ผู้ส่งคำร้อง (ชื่อ)", request.requesterName)}
            ${detailItem("ผู้ส่งคำร้อง (อีเมล)", request.requesterEmail)}
            ${detailItem("ผู้รับผิดชอบ (เขียนแบบ)", assigneeName(request))}
            ${ownerSummaryText(request.projectName, request.requestType) ? detailItem(isProposalType(request.requestType) ? "ผู้รับผิดชอบงาน Proposal" : "ผู้รับผิดชอบโครงการ", ownerSummaryText(request.projectName, request.requestType)) : ""}
            ${detailItem("กำหนดส่ง", formatDateOnly(request.dueDate))}
            ${detailItem("ความเร่งด่วน", request.priority)}
            ${detailItem("วันที่ส่งคำร้อง", formatDate(request.submittedAt))}
          </div>
          <div class="request-detail-note"><span>รายละเอียด</span><strong>${escapeHtml(request.description || "-")}</strong></div>

          <!-- ── โฟลเดอร์ + ไฟล์ + ลิงก์ (แยกผู้ส่งคำขอ / ฝ่ายเขียนแบบ) ── -->
          <div class="request-detail-files">
            <strong>📎 ไฟล์ / โฟลเดอร์ / ลิงก์</strong>
            ${renderFileGroups(request, { maxLen: 44 })}
          </div>

          ${request.mgrRejectReason ? `<div class="request-detail-note cancellation-detail"><span>เหตุผลที่ผู้จัดการส่งกลับ</span><strong>${escapeHtml(request.mgrRejectReason)}</strong></div>` : ""}
          ${request.rejectReason ? `<div class="request-detail-note cancellation-detail"><span>เหตุผลส่งกลับ/ยกเลิก</span><strong>${escapeHtml(request.rejectReason)}</strong></div>` : ""}
          <div class="request-detail-note fm009-slot" id="fm009-slot" hidden></div>
        </article>

        <aside class="request-detail-history">
          <div class="request-detail-history-heading">ประวัติคำร้อง</div>
          <div class="request-detail-timeline" id="audit-timeline-slot">
            <div class="timeline-loading">⏳ กำลังโหลดประวัติ...</div>
          </div>
          <!-- แผงอัปเดตงาน อยู่มุมล่างขวาของ popup — เห็นตลอดแม้เลื่อนดูรายละเอียด/ประวัติ -->
          ${canAct ? `
          <div class="detail-actions">
            <div class="detail-actions-title">🛠️ อัปเดตงานของคุณ</div>
            <div class="detail-actions-row">
              <label class="detail-actions-status">
                <span>สถานะ</span>
                <select data-detail-status>
                  ${request.status === STATUS.MGR_REJECTED ? `<option value="${STATUS.MGR_REJECTED}" selected disabled>↩️ ถูกส่งกลับแก้ไข</option>` : ""}
                  ${WORK_STATUS_OPTIONS.filter((o) => !o.value.startsWith("__")).map((o) => `<option value="${o.value}" ${request.status === o.value ? "selected" : ""}>${o.label}</option>`).join("")}
                </select>
              </label>
              <button type="button" class="primary-button" data-detail-complete>✅ เสร็จสิ้น — ส่งงาน</button>
              ${canRequestDueChange(request) ? `<button type="button" class="small-button" data-detail-duechange>📅 ขอเลื่อนกำหนดส่ง</button>` : ""}
              <button type="button" class="small-button danger" data-detail-cancel>❌ ยกเลิกงาน</button>
            </div>
            ${request.status === STATUS.MGR_REJECTED && request.mgrRejectReason ? `<p class="detail-actions-note">↩️ ผู้จัดการส่งกลับ: ${escapeHtml(request.mgrRejectReason)}</p>` : ""}
          </div>` : ""}
        </aside>
      </div>
    `,
    actions: [],
  });

  const modalRoot = document.querySelector("#modal-root");
  if (modalRoot) hydrateRequesterFiles(modalRoot);
  if (canAct && modalRoot) bindDetailActions(modalRoot, request, closeDetail);
  loadAuditTimeline(request);
  loadTransmittalSlot(request);
  openRequestChat(request, document.querySelector("#modal-root .modal"));
}

/** ปุ่มอัปเดตสถานะ / เสร็จสิ้นส่งงาน / ยกเลิก ใน popup รายละเอียด — ใช้ขั้นตอนเดียวกับตารางติดตามงาน */
function bindDetailActions(root, request, closeDetail) {
  const state = appState;
  const view = document.querySelector("#app-view");
  const select = root.querySelector("[data-detail-status]");
  const badge = root.querySelector(".detail-status");
  root.querySelector("[data-detail-duechange]")?.addEventListener("click", () => openDueChangeRequestModal(request));

  select?.addEventListener("change", async () => {
    const value = select.value;
    const original = request.status;
    if (statusSaving.has(request.requestNo)) { select.value = original; return; }
    statusSaving.add(request.requestNo);
    select.disabled = true;
    request.status = value;
    try {
      await updateWorkStatus(request, value);
      if (badge) {
        badge.className = `detail-status badge badge-${value}`;
        badge.textContent = STATUS_LABELS[value] || value;
      }
      showToast(`อัปเดตสถานะ ${request.requestNo} แล้ว`, "success");
      refreshAfterAction(view, state); // หน้าด้านหลัง popup เห็นสถานะใหม่ทันที
    } catch (error) {
      request.status = original;
      select.value = original;
      showToast(`อัปเดตไม่สำเร็จ: ${error.message}`, "error");
    } finally {
      statusSaving.delete(request.requestNo);
      select.disabled = false;
    }
  });

  // ระบบเปิด popup ได้ทีละอัน — ปิดรายละเอียดก่อนแล้วเปิดฟอร์มส่งงาน/ยกเลิกตัวเดิม
  root.querySelector("[data-detail-complete]")?.addEventListener("click", () => {
    closeDetail();
    openSendworkModal(view, state, request);
  });
  root.querySelector("[data-detail-cancel]")?.addEventListener("click", () => {
    closeDetail();
    openCancelOwnWorkModal(view, state, request);
  });
}

async function loadAuditTimeline(request) {
  const slot = document.querySelector("#audit-timeline-slot");
  if (!slot) return; // ผู้ใช้ปิด modal ไปแล้วก่อนโหลดเสร็จ

  // ประวัติ = บันทึกใน AuditLog + ขั้นตอนหลักจากวันเวลาในตัวคำร้อง (ไม่ว่างแม้ AuditLog บางรายการหายไป)
  const derived = requestEvents(request);
  // แสดงขั้นตอนหลักจากตัวคำร้องทันที แล้วเติมบันทึกละเอียดเมื่อโหลด AuditLog (เฉพาะคำร้องนี้) เสร็จ
  if (derived.length) {
    slot.innerHTML = mergeHistory([], derived).map(timelineEntry).join("") + `<div class="timeline-loading">⏳ กำลังโหลดบันทึกละเอียด...</div>`;
  }
  let audit = [];
  let failed = false;
  try {
    audit = (await auditForRequest(request.requestNo)).filter((e) => e.action !== TRANSMITTAL_ACTION);
  } catch (error) {
    failed = true;
    console.warn("โหลดประวัติคำร้องไม่สำเร็จ:", error.message);
  }
  const freshSlot = document.querySelector("#audit-timeline-slot");
  if (!freshSlot) return; // เช็คซ้ำเผื่อปิด modal ระหว่างรอ fetch

  const history = mergeHistory(audit, derived);
  const warn = failed ? `<div class="timeline-empty">⚠️ โหลดบันทึกละเอียด (AuditLog) ไม่สำเร็จ — แสดงขั้นตอนหลักจากข้อมูลคำร้อง</div>` : "";
  freshSlot.innerHTML = history.length
    ? warn + history.map(timelineEntry).join("")
    : warn || `<div class="timeline-empty">ยังไม่มีประวัติบันทึกไว้</div>`;
}

function timelineEntry(entry) {
  return `
    <div class="timeline-item">
      <span class="timeline-dot" aria-hidden="true"></span>
      <div class="timeline-item-body">
        <div class="timeline-item-top">
          <strong>${escapeHtml(entry.action || "—")}</strong>${entry.derived ? ` <small class="timeline-derived" title="จากวันเวลาที่บันทึกในคำร้อง">• ข้อมูลคำร้อง</small>` : ""}
          <time>${formatDate(entry.actionAt)}</time>
        </div>
        <div class="timeline-item-user">${escapeHtml(entry.userName || entry.userEmail || "—")}</div>
        ${entry.detail ? `<div class="timeline-item-note">${escapeHtml(entry.detail)}</div>` : ""}
      </div>
    </div>
  `;
}

function detailItem(label, value) {
  return `<div class="request-detail-item"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value || "-")}</strong></div>`;
}

function detailItemLink(label, url) {
  if (!url) return "";
  return `<div class="request-detail-item"><span>${escapeHtml(label)}</span><strong><a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">เปิดแผนที่ 📍</a></strong></div>`;
}

// ══════════════════════════════════════════════════════════════
// UTILS
// ══════════════════════════════════════════════════════════════

function startOfDay(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

// วันทำงานคงเหลือแบบไม่นับวันนี้ (ดู workingDaysUntil ใน utils.js) — วันที่ผิดรูปแบบนับเป็น 0
function countWorkingDays(fromDate, toDate, holidaySet) {
  return workingDaysUntil(fromDate, toDate, holidaySet) ?? 0;
}

function dueSummary(dueDate, status, holidaySet = new Set()) {
  if (CLOSED_STATUSES.includes(status)) return { label: "ปิดแล้ว", className: "done" };
  if (status === "delivered") return { label: "ส่งมอบแล้ว", className: "done" };
  if (!dueDate) return { label: "-", className: "neutral" };
  const today = startOfDay(new Date());
  const due   = startOfDay(new Date(dueDate));
  // วันนี้ตรงกับวันครบกำหนดพอดี — ไม่ต้องนับจำนวนวัน
  if (today.getTime() === due.getTime()) return { label: "ครบกำหนดวันนี้", className: "today" };
  const workDays = countWorkingDays(today, due, holidaySet);
  // กำหนดส่งตรงวันหยุด (ข้อมูลเก่าก่อนมีการบล็อกวันหยุด) และไม่มีวันทำงานเหลือก่อนถึงวันนั้น
  if (workDays === 0) return { label: "⚠️ ครบกำหนดวันหยุด", className: "today" };
  if (workDays < 0) return { label: `เกินกำหนด ${Math.abs(workDays)} วันทำงาน`, className: "overdue" };
  return { label: `เหลืออีก ${workDays} วันทำงาน`, className: "soon" };
}

function cssEscape(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, "_");
}

// ══════════════════════════════════════════════════════════════
// DELIVERY FORM — ใบส่งมอบงาน FM-ENG-009 Rev.03
// ══════════════════════════════════════════════════════════════

let deliverySig2 = null; // Reviewed by (ผู้ร้องขอ)
let deliverySig3 = null; // Approved by (ผู้จัดการผู้ร้องขอ)
let deliveryDrawing2 = false;
let deliveryDrawing3 = false;
let deliveryCurrentCanvas = null;

// ── ตำแหน่งในสายงาน (FM-ENG-009) ──
//  ฝ่ายเขียนแบบ: คอลัมน์ Position ใน DrawingTeam (ถ้ามี) ไม่งั้นตาม Role
//  ผู้ร้องขอ/ผู้อนุมัติ: จำค่าที่กรอกล่าสุดต่อชื่อ (เครื่องนี้) · ถ้าผู้ใช้เป็นผู้ร้องขอเอง ใช้ตำแหน่ง/แผนกจาก Microsoft 365
const FM009_POS_KEY = "ppg-fm009-pos";
var fm009Me = null; // { jobTitle, department } ของผู้ใช้ที่ล็อกอิน
function fm009Memory() { try { return JSON.parse(localStorage.getItem(FM009_POS_KEY) || "{}"); } catch (_) { return {}; } }
function fm009Remember(name, position, dept) {
  if (!name || name === "—") return;
  try {
    const m = fm009Memory();
    m[name.trim().toLowerCase()] = { position: position || "", dept: dept || "" };
    localStorage.setItem(FM009_POS_KEY, JSON.stringify(m));
  } catch (_) { /* storage ปิด */ }
}
/** "Position / Division / Department" ภาษาอังกฤษของทีมเขียนแบบ จากหน้าจัดการข้อมูล → ทีม & สิทธิ์ */
function teamPosition(nameOrEmail, fallbackRole) {
  const key = String(nameOrEmail || "").trim().toLowerCase();
  const raw = (appState.masterData?.team || []).find((m) => [m.Email, m.Title0, m.Title].some((v) => String(v || "").trim().toLowerCase() === key));
  const en = raw ? teamPositionOf(raw) : {};
  const line = [en.PositionEN, en.SectionEN, en.DepartmentEN].map((v) => String(v || "").trim()).filter(Boolean).join(" / ");
  if (line) return line;
  const manager = raw ? (raw.IsAdmin === true || raw.IsAdmin === "Yes") : /manager/i.test(fallbackRole || "");
  return manager ? "Drawing Manager / Drawing Department" : "Draftsman / Drawing Department";
}
function fm009DefaultPositions(request, { issuedName, checkerName, reviewName }) {
  const mem = fm009Memory();
  const recall = (name) => mem[String(name || "").trim().toLowerCase()]?.position || "";
  const isMe = String(appState.user?.email || "").toLowerCase() === String(request.requesterEmail || "").toLowerCase();
  const me = [fm009Me?.jobTitle, fm009Me?.department].filter(Boolean).join(" / ");
  return {
    issued: teamPosition(request.assignedToEmail || issuedName, "Designer"),
    checker: teamPosition(checkerName, "Manager"),
    review: recall(reviewName) || (isMe ? me : ""),
    approved: recall("__approved__"),
  };
}
function collectFm009Positions() {
  const v = (id) => document.getElementById(id)?.value.trim() || "";
  const dateKey = v("fm-approved-date");
  const approvedDate = dateKey ? new Date(`${dateKey}T00:00:00`).toLocaleDateString("th-TH", { year: "numeric", month: "short", day: "numeric" }) : "";
  return { posIssued: v("fm-pos-issued"), posChecker: v("fm-pos-checker"), posReview: v("fm-pos-review"), posApproved: v("fm-pos-approved"), approvedDate };
}
function loadFm009Me() {
  if (fm009Me) return;
  fm009Me = {};
  graphFetch("/me?$select=jobTitle,department").then((me) => { fm009Me = { jobTitle: me?.jobTitle || "", department: me?.department || "" }; }).catch(() => {});
}

// ── Note ของ FM-ENG-009: สาเหตุ 1.1–1.4 + เหตุผล ──
const REVISION_SOURCE_TEXT = {
  "1.1": "1.1 ความผิดพลาดจากฝ่ายเขียนแบบ",
  "1.2": "1.2 ความผิดพลาดจากผู้ส่งคำร้อง",
  "1.3": "1.3 ความผิดพลาดจากงานติดตั้งโครงการ",
  "1.4": "1.4 ความผิดพลาดจากลูกค้า",
};
const sourceText = (src) => REVISION_SOURCE_TEXT[String(src || "").trim()] || String(src || "").trim();
/**
 * รอบส่งกลับแก้ไข (RC/X): สาเหตุ + เหตุผลที่ผู้ร้องขอกรอกตอนตรวจรับ
 * รอบอนุมัติ (AP): ถ้าเป็นงาน Revise — สาเหตุ + เหตุผลของการ Revise ครั้งนี้ (จากคำร้อง)
 */
function fm009Note(request, round) {
  const fmt = (label, src, reason) => {
    const s = sourceText(src);
    const r = String(reason || "").trim();
    if (!s && !r) return "";
    return `${label}${s ? ` สาเหตุ ${s}` : ""}${r ? ` — เหตุผล: ${r}` : ""}`;
  };
  if (round.code !== "AP") {
    return fmt(round.code === "X" ? "Rejected:" : "ส่งกลับแก้ไข:", round.source || (round.legacy ? request.revisionSource : ""), round.comment || (round.legacy ? request.revisionReason || request.reviseComment : ""));
  }
  const revised = request.isRevision || request.revisionSource || request.revisionReason || (round.rev && round.rev !== "0");
  const fromRequest = revised ? fmt(`Revise (Rev.${round.rev}):`, request.revisionSource, request.revisionReason || request.reviseComment) : "";
  return [fromRequest, round.comment || ""].filter(Boolean).join(" · ");
}

/** ปุ่มใบทวนสอบและอนุมัติแบบ FM-ENG-009 ข้างสถานะ — มีเมื่อผู้ร้องขอเคยตอบกลับ (อนุมัติ/ขอแก้ไข/Reject) */
function fm009Button(item) {
  if (!(item.status === STATUS.DONE || item.reviewedAt || item.doneAt)) return "";
  return `<button type="button" class="fm009-btn" data-fm009-open="${escapeHtml(item.requestNo)}" title="ใบทวนสอบและอนุมัติแบบ FM-ENG-009 (1 ใบต่อการตอบกลับ อนุมัติ/ขอแก้ไข)" aria-label="ใบทวนสอบและอนุมัติแบบ FM-ENG-009">
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="12" x2="12" y2="18"/><polyline points="9 15 12 18 15 15"/></svg><span>FM-009</span></button>`;
}

// ปุ่ม FM-ENG-009 ใช้ได้ทุกตาราง (ผู้ร้องขอ / ฝ่ายเขียนแบบ / ผู้จัดการ) — ผูกครั้งเดียวที่ document
var fm009Bound = false;
function bindFm009Buttons() {
  if (fm009Bound) return;
  fm009Bound = true;
  document.addEventListener("click", async (event) => {
    const btn = event.target.closest("[data-fm009-open]");
    if (!btn || btn.disabled) return;
    event.preventDefault();
    const request = (appState.requests || []).find((r) => r.requestNo === btn.dataset.fm009Open);
    if (!request) return;
    btn.disabled = true;
    btn.classList.add("is-loading");
    try { await openTransmittalPicker(document.querySelector("#app-view"), appState, request); }
    catch (error) { showToast(`เปิดใบทวนสอบไม่สำเร็จ: ${error.message}`, "error"); }
    finally { btn.disabled = false; btn.classList.remove("is-loading"); }
  });
}
bindFm009Buttons();

const FM009_STATUS_TEXT = { AP: "AP — อนุมัติ (Approved)", AC: "AC — อนุมัติพร้อมความเห็น", RC: "RC — ส่งกลับแก้ไข (Return for Correction)", X: "X — ไม่อนุมัติ (Rejected)" };

/** เลือกใบ FM-ENG-009 ของคำร้อง (1 ใบต่อการตอบกลับของผู้ร้องขอ 1 ครั้ง) — มีใบเดียวเปิดเลย */
async function openTransmittalPicker(view, state, request) {
  loadFm009Me();
  const rounds = await getTransmittals(request);
  if (!rounds.length) { showToast("คำร้องนี้ยังไม่มีการตอบกลับจากผู้ร้องขอ (อนุมัติ/ขอแก้ไข)", "warning"); return; }
  if (rounds.length === 1) { openDeliveryFormModal(view, state, request, rounds[0]); return; }
  openModal({
    title: `📄 FM-ENG-009 — ${escapeHtml(request.requestNo)}`,
    body: `<p class="manage-hint">1 ใบต่อการตอบกลับของผู้ร้องขอ 1 ครั้ง — เลือกใบที่ต้องการ</p>${transmittalListHtml(rounds)}`,
    actions: [{ label: "ปิด", className: "secondary-button" }],
  });
  document.querySelectorAll("#modal-root [data-fm009-round]").forEach((btn) => btn.addEventListener("click", () => {
    openDeliveryFormModal(view, state, request, rounds[Number(btn.dataset.fm009Round)]);
  }));
}

function transmittalListHtml(rounds) {
  return `<div class="fm009-rounds">${rounds.map((r, i) => `
    <button type="button" class="fm009-round is-${r.code.toLowerCase()}" data-fm009-round="${i}">
      <span class="fm009-round-code">${escapeHtml(r.code)}</span>
      <span class="fm009-round-main"><b>${escapeHtml(r.transNo)}</b>
        <small>${escapeHtml(FM009_STATUS_TEXT[r.code] || r.code)} · ${escapeHtml(formatDate(r.at))}${r.by ? ` · ${escapeHtml(r.by)}` : ""}</small>
        ${r.comment ? `<small class="fm009-round-note">💬 ${escapeHtml(r.source ? `[${r.source}] ` : "")}${escapeHtml(r.comment)}</small>` : ""}</span>
      <span class="fm009-round-go">📄 เปิดฟอร์ม</span>
    </button>`).join("")}</div>`;
}

/** ส่วน "ใบทวนสอบและอนุมัติแบบ" ใน popup รายละเอียดคำร้อง */
async function loadTransmittalSlot(request) {
  const slot = document.querySelector("#fm009-slot");
  if (!slot) return;
  const rounds = await getTransmittals(request);
  const fresh = document.querySelector("#fm009-slot");
  if (!fresh) return;
  if (!rounds.length) { fresh.hidden = true; return; }
  fresh.hidden = false;
  fresh.innerHTML = `<span>📄 ใบทวนสอบและอนุมัติแบบ FM-ENG-009 (${rounds.length} ใบ)</span>${transmittalListHtml(rounds)}`;
  fresh.querySelectorAll("[data-fm009-round]").forEach((btn) => btn.addEventListener("click", () => {
    openDeliveryFormModal(document.querySelector("#app-view"), appState, request, rounds[Number(btn.dataset.fm009Round)]);
  }));
}

function openDeliveryFormModal(view, state, request, round = null) {
  // เปิดจากหน้าต่างอื่น (รายการใบ / รายละเอียดคำร้อง) → ปิดหน้าต่างเดิมก่อน (ระบบเปิดได้ทีละหน้าต่าง)
  document.querySelector("#modal-root .modal header .icon-button")?.click();
  const thaiDate = (iso) => iso
    ? new Date(iso).toLocaleDateString("th-TH", { year:"numeric", month:"short", day:"numeric" })
    : "—";

  deliverySig2 = null;
  deliverySig3 = null;

  // ข้อมูลอัตโนมัติ — ใช้ข้อมูลของรอบที่เลือก (บันทึกไว้ตอนผู้ร้องขอตอบกลับ) ก่อน แล้วค่อยใช้ข้อมูลคำร้อง
  round = round || { code: "AP", rev: cleanRev(request.currentRevise || request.reviseNumber), at: request.reviewedAt || request.doneAt, by: request.requesterName };
  if (!round.transNo) round.transNo = `${request.requestNo}-Rev.${round.rev}`;
  const issuedName  = round.issuedName || request.assignedToName || "—";
  const issuedDate  = thaiDate(round.issuedAt || request.deptFinishedAt || request.approvedLv2At || request.submittedAt);
  const checkerName = round.checkerName || request.mgrApprovedBy || "—";
  const checkerDate = thaiDate(round.checkerAt || request.mgrApprovedAt || request.deliveredAt);
  const reviewName  = round.by || request.requesterName || "—";
  const reviewDate  = thaiDate(round.at);
  const today       = thaiDate(new Date().toISOString());
  const extra = {
    round,
    transNo: round.transNo,
    rev: round.rev,
    statusCode: round.code,
    note: fm009Note(request, round),
    deliveryDate: reviewDate,
  };

  const pos = fm009DefaultPositions(request, { issuedName, checkerName, reviewName });
  const canvasStyle = "border:1.5px dashed #CBD5E1;border-radius:8px;background:#FAFAFA;cursor:crosshair;touch-action:none;width:100%;height:90px;display:block;";

  const body = `
    <div style="font-size:13px;color:#334155;">

      <!-- ข้อมูลคำร้อง -->
      <div style="background:#F0F6FF;border-radius:8px;padding:12px 14px;margin-bottom:14px;">
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px 16px;">
          <div><span style="color:#64748B;font-size:11px;">TRANS NO</span><br><b>${escapeHtml(round.transNo)}</b></div>
          <div><span style="color:#64748B;font-size:11px;">โครงการ</span><br><b>${escapeHtml(request.projectName || "—")}</b></div>
          <div><span style="color:#64748B;font-size:11px;">Drawing No.</span><br><b>${escapeHtml(request.drawingNo || "—")}</b></div>
          <div><span style="color:#64748B;font-size:11px;">Drawing Name</span><br><b>${escapeHtml(request.drawingName || "—")}</b></div>
          <div><span style="color:#64748B;font-size:11px;">Revise</span><br><b>${escapeHtml(round.rev)}</b></div>
          <div><span style="color:#64748B;font-size:11px;">ผลการตรวจของผู้ร้องขอ (${escapeHtml(reviewDate)})</span><br><b style="color:${round.code === "AP" ? "#0b7a3b" : "#b45309"}">${escapeHtml(FM009_STATUS_TEXT[round.code] || round.code)}</b></div>
          ${extra.note ? `<div style="grid-column:1/-1"><span style="color:#64748B;font-size:11px;">Note</span><br>${escapeHtml(extra.note)}</div>` : ""}
        </div>
      </div>

      <!-- ลายเซ็น 4 ช่อง -->
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">

        <!-- Issued by (อัตโนมัติ) -->
        <div style="border:1px solid #E2E8F0;border-radius:8px;padding:10px;">
          <div style="font-size:11px;font-weight:600;color:#005DAC;margin-bottom:6px;">Issued by — ผู้เขียนแบบ</div>
          <div style="background:#F8FAFC;border-radius:6px;padding:8px 10px;font-size:12px;">
            <b>${escapeHtml(issuedName)}</b><br>
            <span style="color:#64748B;font-size:11px;">วันที่: ${escapeHtml(issuedDate)}</span><br>
            <span style="color:#94A3B8;font-size:10px;">Drawing Department</span>
          </div>
          <input id="fm-pos-issued" type="text" placeholder="Position / Division / Department (EN)" value="${escapeHtml(pos.issued)}" style="width:100%;height:28px;padding:0 8px;border:1px solid #E2E8F0;border-radius:6px;font-size:12px;margin-top:6px;box-sizing:border-box;" />
          <div style="font-size:10px;color:#0b7a3b;font-weight:600;margin-top:4px;text-align:center;">✔ อนุมัติผ่านระบบ PPG DWG eService</div>
        </div>

        <!-- Checker by (อัตโนมัติ) -->
        <div style="border:1px solid #E2E8F0;border-radius:8px;padding:10px;">
          <div style="font-size:11px;font-weight:600;color:#005DAC;margin-bottom:6px;">Checker by — ผู้จัดการฝ่ายแบบ</div>
          <div style="background:#F8FAFC;border-radius:6px;padding:8px 10px;font-size:12px;">
            <b>${escapeHtml(checkerName)}</b><br>
            <span style="color:#64748B;font-size:11px;">วันที่: ${escapeHtml(checkerDate)}</span><br>
            <span style="color:#94A3B8;font-size:10px;">Drawing Department</span>
          </div>
          <input id="fm-pos-checker" type="text" placeholder="Position / Division / Department (EN)" value="${escapeHtml(pos.checker)}" style="width:100%;height:28px;padding:0 8px;border:1px solid #E2E8F0;border-radius:6px;font-size:12px;margin-top:6px;box-sizing:border-box;" />
          <div style="font-size:10px;color:#0b7a3b;font-weight:600;margin-top:4px;text-align:center;">✔ อนุมัติผ่านระบบ PPG DWG eService</div>
        </div>

        <!-- Reviewed by (วาดเอง) -->
        <div style="border:1px solid #E2E8F0;border-radius:8px;padding:10px;">
          <div style="font-size:11px;font-weight:600;color:#0DB14B;margin-bottom:6px;">Reviewed by — ผู้ร้องขอ</div>
          <div style="font-size:11px;color:#334155;margin-bottom:4px;"><b>${escapeHtml(reviewName)}</b> · ${escapeHtml(reviewDate)}</div>
          <input id="fm-pos-review" type="text" placeholder="Position / Division / Department (EN)" value="${escapeHtml(pos.review)}" style="width:100%;height:28px;padding:0 8px;border:1px solid #E2E8F0;border-radius:6px;font-size:12px;margin-bottom:6px;box-sizing:border-box;" />
          <canvas id="deliverySig2" style="${canvasStyle}"></canvas>
          <div style="display:flex;justify-content:space-between;margin-top:4px;">
            <span id="deliverySig2Status" style="font-size:10px;color:#94A3B8;">วาดลายเซ็น</span>
            <button type="button" onclick="clearDeliverySig(2)" style="font-size:10px;color:#EF4444;background:none;border:none;cursor:pointer;">ล้าง</button>
          </div>
        </div>

        <!-- Approved by (กรอก + วาด) -->
        <div style="border:1px solid #E2E8F0;border-radius:8px;padding:10px;">
          <div style="font-size:11px;font-weight:600;color:#0DB14B;margin-bottom:6px;">Approved by — ผู้จัดการผู้ร้องขอ</div>
          <input id="deliveryApprovedName" type="text" placeholder="กรอกชื่อผู้อนุมัติ..."
            style="width:100%;height:30px;padding:0 8px;border:1px solid #E2E8F0;border-radius:6px;font-size:12px;margin-bottom:6px;box-sizing:border-box;" />
          <input id="fm-pos-approved" type="text" placeholder="Position / Division / Department (EN)" value="${escapeHtml(pos.approved)}" style="width:100%;height:28px;padding:0 8px;border:1px solid #E2E8F0;border-radius:6px;font-size:12px;margin-bottom:6px;box-sizing:border-box;" />
          <label style="display:flex;align-items:center;gap:8px;font-size:12px;margin-bottom:6px;">
            <span style="white-space:nowrap;">📅 วันที่อนุมัติ</span>
            <input id="fm-approved-date" type="date" value="${(() => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}-${String(n.getDate()).padStart(2, "0")}`; })()}" style="flex:1;height:28px;padding:0 8px;border:1px solid #E2E8F0;border-radius:6px;font-size:12px;box-sizing:border-box;" />
          </label>
          <canvas id="deliverySig3" style="${canvasStyle}"></canvas>
          <div style="display:flex;justify-content:space-between;margin-top:4px;">
            <span id="deliverySig3Status" style="font-size:10px;color:#94A3B8;">วาดลายเซ็น</span>
            <button type="button" onclick="clearDeliverySig(3)" style="font-size:10px;color:#EF4444;background:none;border:none;cursor:pointer;">ล้าง</button>
          </div>
        </div>
      </div>

      <div id="deliveryPreviewSection" style="display:none;margin-top:14px;">
        <div style="font-size:12px;font-weight:600;color:#334155;margin-bottom:8px;">Preview ใบส่งมอบ</div>
        <div id="deliveryPdfPreview" style="background:#e5e7eb;border:1px solid #E2E8F0;border-radius:8px;padding:0;overflow:hidden;"></div>
      </div>

    </div>
  `;

  openModal({
    title: "📄 ใบส่งมอบงาน FM-ENG-009 (ทวนสอบและอนุมัติแบบ)",
    body,
    size: "large",
    actions: [
      { label: "ยกเลิก", className: "secondary-button" },
      {
        label: "👁️ Preview PDF",
        className: "secondary-button",
        onClick: (close) => {
          renderDeliveryPreview(request, issuedName, issuedDate, checkerName, checkerDate, reviewName, reviewDate, today, extra);
          return false; // ไม่ปิด modal
        },
      },
      {
        label: "📄 Export & บันทึก",
        className: "primary-button",
        onClick: async (close) => {
          const approvedName = document.getElementById("deliveryApprovedName")?.value.trim();
          if (!approvedName) {
            showToast("กรุณากรอกชื่อ Approved by", "warning");
            return;
          }
          try {
            await exportDeliveryPDF(view, state, request, {
              issuedName, issuedDate, checkerName, checkerDate,
              reviewName, reviewDate, approvedName, today, ...extra, ...collectFm009Positions(),
            });
            close();
          } catch (err) {
            showToast(`เกิดข้อผิดพลาด: ${err.message}`, "error");
          }
        },
      },
    ],
  });

  // ผูก signature pad หลัง modal render
  setTimeout(() => {
    bindDeliveryCanvas("deliverySig2", 2);
    bindDeliveryCanvas("deliverySig3", 3);
  }, 100);
}

function bindDeliveryCanvas(canvasId, sigNum) {
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  let drawing = false, lx, ly;

  const getPos = (e) => {
    const r = canvas.getBoundingClientRect();
    const sx = canvas.width / r.width;
    const sy = canvas.height / r.height;
    if (e.touches) return { x: (e.touches[0].clientX - r.left) * sx, y: (e.touches[0].clientY - r.top) * sy };
    return { x: (e.clientX - r.left) * sx, y: (e.clientY - r.top) * sy };
  };

  // set canvas pixel size
  canvas.width  = canvas.offsetWidth  || 280;
  canvas.height = 90;

  const start = (e) => { e.preventDefault(); drawing = true; const p = getPos(e); lx = p.x; ly = p.y; };
  const move  = (e) => {
    e.preventDefault();
    if (!drawing) return;
    const p = getPos(e);
    ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(p.x, p.y);
    ctx.strokeStyle = "#1a1a1a"; ctx.lineWidth = 2; ctx.lineCap = "round"; ctx.stroke();
    lx = p.x; ly = p.y;
    const data = canvas.toDataURL("image/png");
    if (sigNum === 2) deliverySig2 = data;
    if (sigNum === 3) deliverySig3 = data;
    const statusEl = document.getElementById(`deliverySig${sigNum}Status`);
    if (statusEl) { statusEl.textContent = "✅ มีลายเซ็น"; statusEl.style.color = "#0DB14B"; }
  };
  const stop  = () => drawing = false;

  canvas.addEventListener("mousedown", start);
  canvas.addEventListener("mousemove", move);
  canvas.addEventListener("mouseup", stop);
  canvas.addEventListener("mouseleave", stop);
  canvas.addEventListener("touchstart", start, { passive: false });
  canvas.addEventListener("touchmove",  move,  { passive: false });
  canvas.addEventListener("touchend",   stop);
}

window.clearDeliverySig = function(sigNum) {
  const canvas = document.getElementById(`deliverySig${sigNum}`);
  if (!canvas) return;
  canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
  if (sigNum === 2) deliverySig2 = null;
  if (sigNum === 3) deliverySig3 = null;
  const statusEl = document.getElementById(`deliverySig${sigNum}Status`);
  if (statusEl) { statusEl.textContent = "วาดลายเซ็น"; statusEl.style.color = "#94A3B8"; }
};

function renderDeliveryPreview(request, issuedName, issuedDate, checkerName, checkerDate, reviewName, reviewDate, today, extra = {}) {
  const approvedName = document.getElementById("deliveryApprovedName")?.value.trim() || "—";
  const preview = document.getElementById("deliveryPdfPreview");
  const section = document.getElementById("deliveryPreviewSection");
  if (!preview || !section) return;
  section.style.display = "block";
  ensureFm009Assets();
  preview.innerHTML = `<div class="fm009-scale">${buildDeliveryHTML(request, { issuedName, issuedDate, checkerName, checkerDate, reviewName, reviewDate, approvedName, today, deliveryDate: checkerDate, ...extra, ...collectFm009Positions() })}</div>`;
  const page = preview.querySelector(".fm009");
  const fit = () => { if (page) page.style.zoom = String(Math.min(1, (preview.clientWidth - 2) / page.offsetWidth)); };
  fit(); requestAnimationFrame(fit);
  preview.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

// ── FM-ENG-009 Rev.03 "ทวนสอบและอนุมัติแบบ" — จัดตามไฟล์ Word ต้นฉบับ (A4, ขอบ 12.7 มม., TH Sarabun 14pt) ──
const FM009_CODE = "FM-ENG-009 Rev.03 (31/08/2569)";
const FM009_FONT_URL = "https://fonts.googleapis.com/css2?family=Sarabun:wght@400;700&display=swap";
const FM009_SYSTEM_NOTE = "อนุมัติผ่านระบบ PPG DWG eService";

/** FOR ตามประเภทงาน: Proposal = Q · ขออนุญาต = A · ก่อสร้าง = C · As-Built = B · อื่นๆ = I */
function fm009ForCode(type) {
  const t = String(type || "");
  if (/Proposal/i.test(t)) return "Q";
  if (/ขออนุญาต/.test(t)) return "A";
  if (/As-?Built/i.test(t)) return "B";
  if (/ก่อสร้าง/.test(t)) return "C";
  return "I";
}

const FM009_CSS = `
  .fm009 { box-sizing:border-box; width:210mm; min-height:297mm; padding:12.7mm; background:#fff; color:#000;
    font-family:"TH SarabunPSK","TH Sarabun New","Sarabun",sans-serif; font-size:10.5pt; line-height:1.35; display:flex; flex-direction:column; }
  .fm009 * { box-sizing:border-box; }
  .fm009 b { font-weight:700; }
  .fm009-head { display:grid; grid-template-columns:1fr 1fr 1fr; align-items:center; margin-bottom:5mm; }
  .fm009-head img { height:13mm; }
  .fm009-head .t { text-align:center; font-weight:700; font-size:14pt; }
  .fm009-head .pg { text-align:right; }
  .fm009-line { display:flex; align-items:flex-end; gap:2mm; margin-bottom:2.2mm; font-weight:700; }
  .fm009-u { border-bottom:0.8pt solid #000; min-height:1.3em; padding:0 2mm; font-weight:400; }
  .fm009-attach { display:grid; grid-template-columns:57% 43%; font-weight:700; margin:1mm 0 3mm; }
  .fm009-attach .l div:not(:first-child) { padding-left:9mm; }
  .fm009-attach .r div:not(:first-child) { padding-left:13mm; }
  .fm009-attach .on { text-decoration:underline; }
  .fm009-box { display:inline-block; width:7mm; text-align:center; font-weight:700; }
  .fm009-tbl { width:100%; border-collapse:collapse; table-layout:fixed; margin:0 0 1.5mm; }
  .fm009-tbl th, .fm009-tbl td { border:0.8pt solid #000; padding:0.6mm 1.2mm; height:6.4mm; vertical-align:middle; }
  .fm009 .fm009-tbl th, .fm009 .fm009-tbl td { background:#fff !important; color:#000 !important; text-transform:none !important; letter-spacing:0 !important; font-size:10.5pt !important; font-family:inherit !important; box-shadow:none !important; }
  .fm009 .fm009-tbl th { font-weight:700 !important; text-align:center; line-height:1.15; }
  .fm009-tbl td.c { text-align:center; }
  .fm009-legend { font-weight:700; margin-bottom:1mm; }
  .fm009-legend .h u { text-decoration:underline; }
  .fm009-legend .g { display:grid; grid-template-columns:30% 42% 28%; }
  .fm009-note { font-weight:700; margin:1mm 0 5mm; }
  .fm009-dots { border-bottom:1pt dotted #000; height:5.6mm; font-weight:400; }
  .fm009-notebox { position:relative; }
  .fm009-notetext { position:absolute; inset:0; font-weight:400; line-height:5.6mm; padding-top:0.6mm; overflow:hidden; display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; }
  .fm009-signs { display:grid; grid-template-columns:1fr 1fr; column-gap:14mm; row-gap:6mm; }
  .fm009-sign .who { font-weight:700; margin-bottom:2mm; }
  .fm009-sign .row { display:flex; align-items:flex-end; gap:1mm; }
  .fm009-sign .sig { flex:1.25; border-bottom:1pt dotted #000; height:11mm; display:flex; align-items:flex-end; justify-content:center; }
  .fm009-sign .sig img { max-height:10.5mm; max-width:100%; }
  .fm009-sign .dt { flex:1; border-bottom:1pt dotted #000; text-align:center; font-weight:400; white-space:nowrap; }
  .fm009-sign .lbl { font-weight:700; white-space:nowrap; }
  .fm009-sign .nm { display:flex; align-items:flex-end; margin-top:3mm; font-weight:400; }
  .fm009-sign .nm span.u { flex:1; border-bottom:0.8pt solid #000; text-align:center; min-height:1.3em; }
  .fm009-sign .dept { margin-top:2mm; padding:0 4mm; text-align:center; }
  .fm009-sign .dept .u { display:block; border-bottom:1pt dotted #000; min-height:1.3em; font-weight:400; font-size:9.5pt; line-height:1.3; }
  .fm009-sign .dept small { display:block; font-family:"Times New Roman",serif; font-size:8pt; margin-top:0.5mm; }
  .fm009-sys { font-size:9pt; font-weight:700; color:#0b7a3b; white-space:nowrap; line-height:1.3; text-align:center; padding-bottom:0.5mm; }
  .fm009-sys small { display:block; font-weight:400; color:#333; font-size:7.5pt; line-height:1.3; }
  .fm009-foot { margin-top:auto; padding-top:4mm; display:flex; justify-content:space-between; }
`;

function ensureFm009Assets(doc = document) {
  if (!doc.getElementById("fm009-font")) {
    const link = doc.createElement("link");
    link.id = "fm009-font"; link.rel = "stylesheet"; link.href = FM009_FONT_URL;
    doc.head.appendChild(link);
  }
  if (!doc.getElementById("fm009-css")) {
    const style = doc.createElement("style");
    style.id = "fm009-css"; style.textContent = FM009_CSS;
    doc.head.appendChild(style);
  }
}

function buildDeliveryHTML(request, d) {
  const logoUrl = new URL("./PPC NEW-2024 - R1.png", document.baseURI).href;
  const forCode = fm009ForCode(request.requestType);
  const rev = d.rev || cleanRev(request.currentRevise || request.reviseNumber);
  const statusCode = d.statusCode || "AP";
  const transNo = d.transNo || `${request.requestNo}-Rev.${rev}`;
  const forList = [["I", "INFORMATION"], ["R", "REVIEW"], ["A", "APPROVAL"], ["C", "CONSTRUCTION"], ["E", "REQUESTED"], ["Q", "QUOTATION"], ["B", "AS BUILT"]];
  const forItem = ([c, label]) => `<span class="${c === forCode ? "on" : ""}">${c === forCode ? "☑" : ""}${c}－${label}</span>`;
  const attach = ["DRAWING", "SPECIFICATION", "INSTRUCTION", "PHOTOCOPY OF LETTER", "CALCULATION", "ADMINISTRATION"];
  const box = (on) => `（<span class="fm009-box">${on ? "✓" : "&nbsp;"}</span>）`;
  // ซ้าย: หัวข้อ + 6 รายการ · ขวา: FOR + 7 รายการ (เรียงบรรทัดตรงกับต้นฉบับ)
  const leftRows = ["", "", ...attach.map((a, i) => `${box(i === 0)}${a}`)];
  const rightRows = [`FOR ： ${forItem(forList[0])}`, ...forList.slice(1).map(forItem), ""];
  const rows = [...Array(7)].map((_, i) => i === 0
    ? `<tr><td class="c">1</td><td>${escapeHtml(request.drawingNo || request.requestNo)}</td><td class="c">${escapeHtml(rev)}</td><td>${escapeHtml(request.drawingName || "—")}</td><td class="c">${forCode}</td><td class="c"><b>${escapeHtml(statusCode)}</b></td></tr>`
    : `<tr><td></td><td></td><td></td><td></td><td></td><td></td></tr>`).join("");
  const sign = (who, { sig = "", name = "", date = "", dept = "", position = "", system = false } = {}) => `
    <div class="fm009-sign">
      <div class="who">${who} :</div>
      <div class="row">
        <span class="sig">${system ? `<span class="fm009-sys">✔ ${FM009_SYSTEM_NOTE}<small>(ลงนามอิเล็กทรอนิกส์ — ไม่ต้องเซ็นมือ)</small></span>` : sig}</span>
        <span class="lbl">Date :</span><span class="dt">${escapeHtml(date && date !== "—" ? date : "")}</span>
      </div>
      <div class="nm">(<span class="u">${escapeHtml(name && name !== "—" ? name : "")}</span>)</div>
      <div class="dept"><span class="u">${escapeHtml(position || dept) || "&nbsp;"}</span><small>Position / Division / Department</small></div>
    </div>`;
  const sig2 = deliverySig2 ? `<img src="${deliverySig2}" alt="">` : "";
  const sig3 = deliverySig3 ? `<img src="${deliverySig3}" alt="">` : "";

  return `
    <div class="fm009">
      <div class="fm009-head">
        <div><img src="${logoUrl}" alt="PRIME POWER CONSTRUCTION" onerror="this.style.display='none'"></div>
        <div class="t">ทวนสอบและอนุมัติแบบ</div>
        <div class="pg">หน้า 1 / 1</div>
      </div>

      <div class="fm009-line"><span>PROJECT :</span><span class="fm009-u" style="flex:1.45">${escapeHtml(request.projectName || "")}</span>
        <span style="margin-left:3mm">TRANS NO :</span><span class="fm009-u" style="flex:1">${escapeHtml(transNo)}</span></div>
      <div class="fm009-line"><span>DATE :</span><span class="fm009-u" style="width:52mm">${escapeHtml(d.deliveryDate && d.deliveryDate !== "—" ? d.deliveryDate : d.today)}</span></div>

      <div class="fm009-attach">
        <div class="l"><div>PLEASE FIND ATTACHED THE FOLLOWING ：</div>${leftRows.slice(1).map((r) => `<div>${r || "&nbsp;"}</div>`).join("")}</div>
        <div class="r">${rightRows.map((r) => `<div>${r || "&nbsp;"}</div>`).join("")}</div>
      </div>

      <table class="fm009-tbl">
        <colgroup><col style="width:7%"><col style="width:29.2%"><col style="width:6.9%"><col style="width:26.9%"><col style="width:5.1%"><col style="width:24.9%"></colgroup>
        <thead><tr><th>Item<br>No</th><th>Document no.<br>Drawing no.</th><th>Rev.</th><th>Title</th><th>For</th><th>Approval Status</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>

      <div class="fm009-legend">
        <div class="h">***<u>Approval Status</u>***</div>
        <div class="g"><span>AP: Approved</span><span>AC: Approved with Comment</span><span>RC: Return for Correction</span></div>
        <div>X : Rejected</div>
      </div>
      <div class="fm009-note">Note:
        <div class="fm009-notebox"><div class="fm009-dots"></div><div class="fm009-dots"></div><div class="fm009-dots"></div>
          ${d.note ? `<div class="fm009-notetext">${escapeHtml(d.note)}</div>` : ""}</div>
      </div>

      <div class="fm009-signs">
        ${sign("Issued by", { name: d.issuedName, date: d.issuedDate, position: d.posIssued || "Drawing Department", system: true })}
        ${sign("Checker by", { name: d.checkerName, date: d.checkerDate, position: d.posChecker || "Drawing Department", system: true })}
        ${sign("Reviewed by", { sig: sig2, name: d.reviewName, date: d.reviewDate, position: d.posReview })}
        ${sign("Approved by", { sig: sig3, name: d.approvedName, date: d.approvedDate || d.today, position: d.posApproved })}
      </div>

      <div class="fm009-foot"><span>Form Page 1 / 1</span><span>${FM009_CODE}</span></div>
    </div>`;
}

async function exportDeliveryPDF(view, state, request, d) {
  fm009Remember(d.reviewName, d.posReview, "");
  fm009Remember(d.approvedName, d.posApproved, "");
  fm009Remember("__approved__", d.posApproved, "");
  showToast("กำลัง generate PDF...", "info");

  // สร้าง iframe ชั่วคราวสำหรับ print
  const printFrame = document.createElement("iframe");
  printFrame.style.cssText = "position:fixed;top:-9999px;left:-9999px;width:210mm;height:297mm;border:none;";
  document.body.appendChild(printFrame);

  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(request.requestNo)} — FM-ENG-009</title>
    <link rel="stylesheet" href="${FM009_FONT_URL}">
    <style>${FM009_CSS}
      html, body { margin:0; padding:0; background:#fff; }
      @page { size:A4; margin:0; }
      .fm009 { height:297mm; overflow:hidden; }
      * { -webkit-print-color-adjust:exact; print-color-adjust:exact; }
    </style>
  </head><body>${buildDeliveryHTML(request, { deliveryDate: d.checkerDate, ...d })}</body></html>`;

  printFrame.contentDocument.open();
  printFrame.contentDocument.write(html);
  printFrame.contentDocument.close();

  // รอฟอนต์ + โลโก้โหลดครบก่อนสั่งพิมพ์ (ไม่งั้นพิมพ์ออกมาเป็นฟอนต์สำรอง/ไม่มีโลโก้)
  await new Promise(r => setTimeout(r, 300));
  try { await Promise.race([printFrame.contentDocument.fonts.ready, new Promise(r => setTimeout(r, 2500))]); } catch (_) { /* ignore */ }
  await Promise.all([...printFrame.contentDocument.images].map((img) => img.complete ? null : new Promise((r) => { img.onload = img.onerror = r; setTimeout(r, 2500); })));

  printFrame.contentWindow.focus();
  printFrame.contentWindow.print();

  setTimeout(() => document.body.removeChild(printFrame), 2000);

  // บันทึก metadata ลง SharePoint
  const now = new Date().toISOString();
  try {
    await patchRequest(request, {
      deliveryFormGeneratedAt: now,
    }, `สร้างใบทวนสอบและอนุมัติแบบ FM-ENG-009 ${d.transNo || ""}`);
    showToast("สร้างใบส่งมอบสำเร็จ — กด Print หรือ Save as PDF ในหน้าต่างที่เปิดขึ้น", "success");
  } catch (err) {
    console.warn("บันทึก deliveryFormGeneratedAt ไม่สำเร็จ:", err.message);
    showToast("สร้างใบส่งมอบสำเร็จ", "success");
  }
}

// ── Sendwork Upload Progress Overlay ─────────────────────────
function showSendworkProgress(percent, fileName, totalFiles, uploadedFiles) {
  let overlay = document.querySelector("#sendwork-progress-overlay");
  if (!overlay) {
    overlay = document.createElement("div");
    overlay.id = "sendwork-progress-overlay";
    overlay.style.cssText = "position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.55);display:flex;align-items:center;justify-content:center;";
    document.body.appendChild(overlay);
  }
  const isDone = percent >= 100;
  overlay.innerHTML = `
    <div style="background:#fff;border-radius:16px;padding:32px 40px;min-width:360px;max-width:480px;width:90%;box-shadow:0 20px 60px rgba(0,0,0,0.3);text-align:center;">
      <div style="font-size:36px;margin-bottom:12px;">${isDone ? "✅" : "⬆️"}</div>
      <div style="font-size:17px;font-weight:700;color:#1E293B;margin-bottom:4px;">${isDone ? "อัปโหลดเสร็จสิ้น!" : "กำลังอัปโหลดไฟล์..."}</div>
      ${fileName ? `<div style="font-size:12px;color:#64748B;margin-bottom:16px;word-break:break-all;">📄 ${fileName}</div>` : "<div style='margin-bottom:16px;'></div>"}
      <div style="background:#E2E8F0;border-radius:999px;height:10px;overflow:hidden;margin-bottom:10px;">
        <div style="height:100%;border-radius:999px;background:linear-gradient(90deg,#005DAC,#0DB14B);width:${percent}%;transition:width 0.3s ease;"></div>
      </div>
      <div style="font-size:13px;color:#005DAC;font-weight:600;">${percent}%</div>
      ${totalFiles > 1 ? `<div style="font-size:11px;color:#94A3B8;margin-top:6px;">ไฟล์ที่ ${uploadedFiles} จาก ${totalFiles} ไฟล์</div>` : ""}
      ${isDone ? "" : `<div style="font-size:11px;color:#94A3B8;margin-top:8px;">กรุณารอสักครู่ อย่าปิดหน้าต่าง</div>`}
    </div>
  `;
}

function hideSendworkProgress() {
  document.querySelector("#sendwork-progress-overlay")?.remove();
}

// ══════════════════════════════════════════════════════════════
// Section "คำร้องที่ฉันส่ง" — สำหรับ Designer/Manager ที่ส่งคำร้องเอง
// แสดงใต้ Workbook section อัตโนมัติถ้ามีคำร้องที่ตัวเองส่ง
// ══════════════════════════════════════════════════════════════

function renderMyRequestsSection(view, state) {
  const myEmail = String(state.user?.email || "").toLowerCase();
  const myItems = state.requests.filter(
    (item) => String(item.requesterEmail || "").toLowerCase() === myEmail
  );

  // ไม่แสดง Section นี้ถ้าไม่มีคำร้องที่ตัวเองส่งเลย
  if (!myItems.length) return;

  const awaitingReview = myItems.filter((item) => item.status === STATUS.DELIVERED);
  const inProgress     = myItems.filter((item) => !CLOSED_STATUSES.includes(item.status) && item.status !== STATUS.DELIVERED);
  const done           = myItems.filter((item) => item.status === STATUS.DONE);
  const cancelled      = myItems.filter((item) => [STATUS.CANCELLED, STATUS.REJECTED].includes(item.status));

  // สร้าง wrapper div ต่อท้าย view
  const wrapper = document.createElement("div");
  wrapper.id = "my-requests-section";
  wrapper.style.cssText = "margin-top:2rem;";
  wrapper.innerHTML = `
    <section class="content-section requester-track" style="border-top:2px solid var(--line,#e2e8f0);padding-top:1.5rem;">
      <div class="section-header" style="display:flex;align-items:center;gap:12px;margin-bottom:1rem;">
        <h2 style="margin:0;">คำร้องที่ฉันส่ง</h2>
        ${awaitingReview.length ? `<span style="background:#F59E0B;color:#fff;font-size:11px;font-weight:700;padding:2px 10px;border-radius:999px;">${awaitingReview.length} รอตรวจรับ</span>` : ""}
        <span style="font-size:13px;color:var(--muted,#64748b);">ทั้งหมด ${myItems.length} รายการ</span>
      </div>

      <!-- Tab row -->
      <div class="requester-tab-row">
        <button class="requester-tab ${awaitingReview.length ? "requester-tab-alert" : ""}" data-my-tab="awaiting" type="button">
          📦 รอตรวจรับ
          ${awaitingReview.length ? `<span class="requester-tab-badge">${awaitingReview.length}</span>` : ""}
        </button>
        <button class="requester-tab" data-my-tab="inprogress" type="button">
          🔄 กำลังดำเนินการ
          ${inProgress.length ? `<span class="requester-tab-badge requester-tab-badge-gray">${inProgress.length}</span>` : ""}
        </button>
        <button class="requester-tab" data-my-tab="done" type="button">
          ✅ เสร็จสิ้น
          ${done.length ? `<span class="requester-tab-badge requester-tab-badge-gray">${done.length}</span>` : ""}
        </button>
        <button class="requester-tab" data-my-tab="cancelled" type="button">
          ❌ ยกเลิก/ส่งกลับ
          ${cancelled.length ? `<span class="requester-tab-badge requester-tab-badge-gray">${cancelled.length}</span>` : ""}
        </button>
        <button class="requester-tab" data-my-tab="all" type="button">
          📋 ทั้งหมด (${myItems.length})
        </button>
      </div>

      <!-- Panel: รอตรวจรับ -->
      <div id="my-panel-awaiting">
        ${awaitingReview.length
          ? `<div class="admin-list">${awaitingReview.map((item) => renderReviewCard(item)).join("")}</div>`
          : `<div class="track-empty" style="padding:40px;text-align:center;color:#94a3b8;">✅ ไม่มีรายการรอตรวจรับ</div>`}
      </div>

      <!-- Panel: กำลังดำเนินการ -->
      <div id="my-panel-inprogress" hidden>
        <div class="track-table-wrap">
          <table class="track-sheet requester-track-table">
            <thead><tr><th>เลขที่คำร้อง</th><th>โครงการ</th><th>Drawing</th><th>กำหนดส่ง</th><th>สถานะ</th><th>ไฟล์งาน</th></tr></thead>
            <tbody>${inProgress.length ? inProgress.map((item) => renderRequesterRow(item)).join("") : `<tr><td colspan="6" class="track-empty">ไม่มีงานที่กำลังดำเนินการ</td></tr>`}</tbody>
          </table>
        </div>
      </div>

      <!-- Panel: เสร็จสิ้น -->
      <div id="my-panel-done" hidden>
        <div class="track-table-wrap">
          <table class="track-sheet requester-track-table">
            <thead><tr><th>เลขที่คำร้อง</th><th>โครงการ</th><th>Drawing</th><th>กำหนดส่ง</th><th>สถานะ</th><th>ไฟล์งาน</th></tr></thead>
            <tbody>${done.length ? done.map((item) => renderRequesterRow(item)).join("") : `<tr><td colspan="6" class="track-empty">ยังไม่มีงานเสร็จสิ้น</td></tr>`}</tbody>
          </table>
        </div>
      </div>

      <!-- Panel: ยกเลิก/ส่งกลับ -->
      <div id="my-panel-cancelled" hidden>
        <div class="track-table-wrap">
          <table class="track-sheet requester-track-table">
            <thead><tr><th>เลขที่คำร้อง</th><th>โครงการ</th><th>Drawing</th><th>กำหนดส่ง</th><th>สถานะ</th><th>ไฟล์งาน</th></tr></thead>
            <tbody>${cancelled.length ? cancelled.map((item) => renderRequesterRow(item)).join("") : `<tr><td colspan="6" class="track-empty">ไม่มีรายการยกเลิก</td></tr>`}</tbody>
          </table>
        </div>
      </div>

      <!-- Panel: ทั้งหมด -->
      <div id="my-panel-all" hidden>
        <div class="track-table-wrap">
          <table class="track-sheet requester-track-table">
            <thead><tr><th>เลขที่คำร้อง</th><th>โครงการ</th><th>Drawing</th><th>กำหนดส่ง</th><th>สถานะ</th><th>ไฟล์งาน</th></tr></thead>
            <tbody>${myItems.map((item) => renderRequesterRow(item)).join("")}</tbody>
          </table>
        </div>
      </div>
    </section>
  `;

  view.appendChild(wrapper);

  // ── Tab click handler ──
  wrapper.querySelectorAll("[data-my-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      wrapper.querySelectorAll("[data-my-tab]").forEach((b) => b.classList.remove("requester-tab-active"));
      btn.classList.add("requester-tab-active");
      ["awaiting","inprogress","done","cancelled","all"].forEach((name) => {
        const panel = wrapper.querySelector(`#my-panel-${name}`);
        if (panel) panel.hidden = btn.dataset.myTab !== name;
      });
    });
  });

  // เปิด tab รอตรวจรับก่อนถ้ามี
  const defaultTab = awaitingReview.length ? "awaiting" : "inprogress";
  wrapper.querySelector(`[data-my-tab="${defaultTab}"]`)?.click();

  // ── Event handler: ใช้ data-review-action เหมือน renderReviewCard เดิม ──
  const myAc = new AbortController();
  wrapper.addEventListener("click", async (event) => {
    if (myAc.signal.aborted) return;

    // เปิด popup รายละเอียด
    const detailBtn = event.target.closest("[data-request-detail]");
    if (detailBtn) {
      const req = state.requests.find((i) => i.requestNo === detailBtn.dataset.requestDetail);
      if (req) openRequestDetail(req);
      return;
    }


    // ปุ่ม data-review-action (จาก renderReviewCard)
    const button = event.target.closest("[data-review-action]");
    if (!button) return;
    const reviewAction = button.dataset.reviewAction;
    const requestNo   = button.dataset.request;
    const request     = state.requests.find((i) => i.requestNo === requestNo);
    if (!request) return;

    if (reviewAction === "toggle-revise") {
      const box = wrapper.querySelector(`#review-box-${escapeHtml(requestNo)}`);
      if (box) { box.hidden = false; box.dataset.mode = "revise";
        const label = wrapper.querySelector(`#review-label-${escapeHtml(requestNo)}`);
        if (label) label.textContent = "✏️ ระบุสิ่งที่ต้องแก้ไข"; }
      return;
    }
    if (reviewAction === "toggle-reject") {
      const box = wrapper.querySelector(`#review-box-${escapeHtml(requestNo)}`);
      if (box) { box.hidden = false; box.dataset.mode = "reject";
        const label = wrapper.querySelector(`#review-label-${escapeHtml(requestNo)}`);
        if (label) label.textContent = "❌ ระบุเหตุผลที่ปฏิเสธ"; }
      return;
    }
    if (reviewAction === "close-box") {
      const box = wrapper.querySelector(`#review-box-${escapeHtml(requestNo)}`);
      if (box) box.hidden = true;
      return;
    }

    if (reviewAction === "approve") {
      button.disabled = true;
      button.classList.add("is-loading");
      try {
        await requesterReview(request, "approve");
        showToast(`${requestNo} ตรวจรับงานเรียบร้อย — เสร็จสิ้น`, "success");
        myAc.abort();
        renderWorkbookTrack(view, state);
        renderMyRequestsSection(view, state);
      } catch (err) {
        showToast(`เกิดข้อผิดพลาด: ${err.message}`, "error");
        button.disabled = false;
        button.classList.remove("is-loading");
      }
      return;
    }

    if (reviewAction === "confirm-box") {
      const box  = wrapper.querySelector(`#review-box-${escapeHtml(requestNo)}`);
      const mode = box?.dataset.mode;
      const note = wrapper.querySelector(`#review-note-${escapeHtml(requestNo)}`)?.value.trim();
      if (!note) { showToast("กรุณาระบุเหตุผล", "warning"); return; }
      button.disabled = true;
      try {
        await requesterReview(request, mode, note);
        showToast(mode === "reject" ? `${requestNo} ปฏิเสธงานแล้ว` : `${requestNo} ขอแก้ไขแล้ว`, "success");
        myAc.abort();
        renderWorkbookTrack(view, state);
        renderMyRequestsSection(view, state);
      } catch (err) {
        showToast(`เกิดข้อผิดพลาด: ${err.message}`, "error");
        button.disabled = false;
      }
      return;
    }
  }, { signal: myAc.signal });
}
