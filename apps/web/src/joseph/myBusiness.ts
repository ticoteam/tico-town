import { renderReview } from "./shiftReview.js";
import { townBusinessScorecard, type TownAction, type TownActionResult, type TownMonthPnl, type TownOwnerDecision } from "@tico-town/kernel";
import { citizenCard } from "./cards.js";
import { byId, clock12, count, fill, formatMinutesLeft, h, longDate, money, sparklineSvg, titleCase } from "./dom.js";
import { createMapSurface, type MapSurface } from "./mapView.js";
import { TownOverlay } from "./overlay.js";
import { OwnerTokenBinding, SessionGuard } from "./liveSession.js";
import { applicantCards, catalogCards, customerCards, staffCards } from "./ownerOrganization.js";
import { readOrgActivity, renderAiTeam } from "./orgActivity.js";
import { appliedText, parseCreditAmount, parseOrderUnits, parsePriceIndex, parseTempHire, type Parsed } from "./ownerInputs.js";
import { LIGHT_COLORS, LIGHT_LABELS, checkInvoice, hoursOn, invoiceLooksBad, placesCollection, receiptsComplete, type BizLight, type InvoiceCheck, type TownGeo } from "./townGeo.js";
import { LiveTown, fetchJson, normalizeServerUrl, LiveError, HttpError, type AskScorecardSummary, type ClosedBillSummary, type LocalTown, type OwnerPortal, type TownFrame, type CitizenProfile } from "./townSource.js";

export interface MyBusinessHandle {
  show(): void;
  hide(): void;
  open(businessId: string): void;
  /** True in Live Token mode (bound to the one business its owner token is for). */
  isLive(): boolean;
  openLive(origin: string, requestedId?: string): void;
}

type Mode = "local" | "live";

const NOTICE_TONE: Record<string, string> = {
  bill_overdue: "bad",
  late_fee: "bad",
  short_shipment: "warn",
  equipment_breakdown: "bad",
  low_cash_runway: "bad",
  payroll_missed: "bad",
  suspended: "bad",
  closed: "bad",
  credit_frozen: "bad",
  receivable_overdue: "warn",
  receivable_written_off: "bad",
  truck_delayed: "warn",
  truck_delivered: "good",
  receivable_paid: "good",
  restored: "good",
  credit_restored: "good",
  owner_reply: "accent",
  large_group_booking: "accent",
  contract_offer: "accent",
  business_message: "accent",
  customer_thread: "accent",
  hr_request: "warn",
  spoilage: "warn",
  local_order: "good",
};

export const CONNECTION_LOST = "Connection interrupted — refreshing to check whether the action took effect.";
export const UNCLEAR_REPLY = "The server didn't confirm the action — refreshing to check whether it took effect.";

function looksLikePortal(v: unknown): v is OwnerPortal {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return typeof o.id === "string" && typeof o.name === "string" && Array.isArray(o.openBills) && Array.isArray(o.inbox) && Array.isArray(o.pendingAsks) && typeof o.credit === "object";
}

/** Rough trailing 30 days from monthly P&L: this month to date plus the tail of last month. */
export function trailing30(thisMonth: TownMonthPnl, history: readonly TownMonthPnl[], dayOfMonth: number): { revenue: number; expenses: number; net: number } {
  const last = history.filter((m) => m.month < thisMonth.month).at(-1);
  const share = last ? Math.max(0, 30 - dayOfMonth) / 30 : 0;
  const revenue = thisMonth.revenue + (last ? last.revenue * share : 0);
  const net = thisMonth.net + (last ? last.net * share : 0);
  return { revenue, expenses: revenue - net, net };
}

function pnlBars(months: readonly TownMonthPnl[], w = 260, hgt = 60): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${w} ${hgt}`);
  svg.setAttribute("class", "bz-bars");
  const list = months.slice(-12);
  if (list.length === 0) return svg;
  const max = Math.max(...list.map((m) => Math.abs(m.net)), 1);
  const mid = hgt / 2;
  const bw = w / list.length;
  list.forEach((m, i) => {
    const r = document.createElementNS(NS, "rect");
    const bh = (Math.abs(m.net) / max) * (mid - 3);
    r.setAttribute("x", (i * bw + 2).toFixed(1));
    r.setAttribute("width", Math.max(2, bw - 4).toFixed(1));
    r.setAttribute("y", (m.net >= 0 ? mid - bh : mid).toFixed(1));
    r.setAttribute("height", Math.max(1, bh).toFixed(1));
    r.setAttribute("rx", "2");
    r.setAttribute("fill", m.net >= 0 ? "#34d399" : "#fb7185");
    const t = document.createElementNS(NS, "title");
    t.textContent = `${m.month}: net ${money(m.net)}`;
    r.appendChild(t);
    svg.appendChild(r);
  });
  const axis = document.createElementNS(NS, "line");
  axis.setAttribute("x1", "0");
  axis.setAttribute("x2", String(w));
  axis.setAttribute("y1", String(mid));
  axis.setAttribute("y2", String(mid));
  axis.setAttribute("stroke", "#334155");
  svg.appendChild(axis);
  return svg;
}

export function initMyBusiness(local: LocalTown, geo: TownGeo, hooks: { placeName: (b: string | null) => string; defaultServer: () => string | null }): MyBusinessHandle & { surface(): MapSurface | null; overlay(): TownOverlay | null; remountCanvas(): Promise<void> } {
  const nameEl = byId("bz-name");
  const metaEl = byId("bz-meta");
  const badgesEl = byId("bz-badges");
  const modeLocalBtn = byId<HTMLButtonElement>("bz-mode-local");
  const modeLiveBtn = byId<HTMLButtonElement>("bz-mode-live");
  const localCtl = byId("bz-local-ctl");
  const liveCtl = byId("bz-live-ctl");
  const selectEl = byId<HTMLSelectElement>("bz-select");
  const serverEl = byId<HTMLInputElement>("bz-server");
  const tokenEl = byId<HTMLInputElement>("bz-token");
  const connectBtn = byId<HTMLButtonElement>("bz-connect");
  const statusEl = byId("bz-status");
  const mapEl = byId("bz-map");
  const mapNote = byId("bz-map-note");
  const finEl = byId("bz-fin");
  const aiPanel = byId("bz-ai-panel");
  const aiTeam = byId("bz-ai-team");
  const creditAmt = byId<HTMLInputElement>("bz-credit-amt");
  const drawBtn = byId<HTMLButtonElement>("bz-draw");
  const repayBtn = byId<HTMLButtonElement>("bz-repay");
  const asksEl = byId("bz-asks");
  const askCount = byId("bz-ask-count");
  const noticesEl = byId("bz-notices");
  const billsEl = byId("bz-bills");
  const billsSum = byId("bz-bills-sum");
  const arEl = byId("bz-ar");
  const arSum = byId("bz-ar-sum");
  const priceEl = byId<HTMLInputElement>("bz-price");
  const priceVal = byId("bz-price-val");
  const orderUnits = byId<HTMLInputElement>("bz-order-units");
  const orderBtn = byId<HTMLButtonElement>("bz-order");
  const tempCount = byId<HTMLSelectElement>("bz-temp-count");
  const tempDays = byId<HTMLSelectElement>("bz-temp-days");
  const hireBtn = byId<HTMLButtonElement>("bz-hire");
  const repairBtn = byId<HTMLButtonElement>("bz-repair");
  const equipEl = byId("bz-equip");
  const opsInfo = byId("bz-ops-info");
  const offersEl = byId("bz-offers");
  const opsResult = byId("bz-ops-result");
  const catalogEl = byId("bz-catalog");
  const customersEl = byId("bz-customers");
  const staffEl = byId("bz-staff");
  const applicantsEl = byId("bz-applicants");
  const regularsEl = byId("bz-regulars");
  const reviewsEl = byId("bz-reviews");
  const drawer = byId("bz-drawer");

  const independents = local.kernel.state.businesses.map((b) => ({ id: b.id, name: b.name })).sort((a, b) => a.name.localeCompare(b.name));
  for (const b of independents) selectEl.appendChild(h("option", { value: b.id, text: b.name }));

  let mode: Mode = "local";
  let businessId = local.seat?.businessId ?? independents[0]!.id;
  let visible = false;
  let surface: MapSurface | null = null;
  let overlay: TownOverlay | null = null;
  let mounting = false;
  let mountedFor = "";
  let livePortal: OwnerPortal | null = null;
  let liveCreds: { base: string; token: string } | null = null;
  let liveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Stamps the live connection: Disconnect aborts its requests and drops their late answers. */
  const session = new SessionGuard();
  /** Ties a typed token to the server it was typed for. */
  const binding = new OwnerTokenBinding();
  let liveMap: LiveTown | null = null;
  let liveFrame: TownFrame | null = null;
  const sigs: Record<string, string> = {};
  const noteDrafts = new Map<string, string>();
  const sessionDisputes: ClosedBillSummary[] = [];

  selectEl.value = businessId;

  // ---------------------------------------------------------------- helpers

  function setStatus(text: string, tone: "muted" | "good" | "warn" | "bad" = "muted"): void {
    statusEl.textContent = text;
    statusEl.className = `jv-status ${tone}`;
  }

  function flash(res: TownActionResult, okText: string): void {
    opsResult.textContent = res.accepted ? okText : (res.reason ?? "Not accepted.");
    opsResult.className = `bz-result ${res.accepted ? "good" : "bad"}`;
    setStatus(res.accepted ? okText : (res.reason ?? "Not accepted."), res.accepted ? "good" : "bad");
  }

  /** The action's outcome is unknown: say so and re-read the portal to find out. */
  function unconfirmed(text: string): void {
    opsResult.textContent = text;
    opsResult.className = "bz-result warn";
    setStatus(text, "warn");
    void refreshLive();
  }

  /** Whether the owner can act right now: always locally, and in Live Token mode once connected. */
  function canAct(): boolean {
    return mode === "local" || (liveCreds !== null && livePortal !== null && session.active);
  }

  function confirmText(action: TownAction, res: TownActionResult, okText: string, requested?: number): string {
    return appliedText(action.type, res, requested) ?? (typeof res.detail?.note === "string" ? res.detail.note : okText);
  }

  async function act(action: TownAction, okText: string, requested?: number): Promise<void> {
    if (!canAct()) return;
    if (mode === "local") {
      const res = local.act(businessId, action);
      flash(res, confirmText(action, res, okText, requested));
      return;
    }
    const creds = liveCreds!;
    const disputedSnapshot = action.type === "dispute_bill"
      ? livePortal?.openBills.find((b) => b.id === action.billId)
      : undefined;
    setStatus("Sending…");
    try {
      const out = await session.run((signal) =>
        fetchJson(`${creds.base}/api/my-business/action`, {
          method: "POST",
          headers: { Authorization: `Bearer ${creds.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ action }),
          signal,
        }),
      );
      if (out.stale) return;
      const body = out.value as { result?: TownActionResult; portal?: unknown } | null;
      const res = body?.result;
      if (res?.accepted && disputedSnapshot && res.detail?.outcome === "written_off") {
        sessionDisputes.unshift({
          id: disputedSnapshot.id,
          issuer: disputedSnapshot.issuer,
          kind: disputedSnapshot.kind,
          amount: disputedSnapshot.amount,
          lateFees: disputedSnapshot.lateFees,
          totalDue: disputedSnapshot.totalDue,
          status: "written_off",
          issuedDay: disputedSnapshot.issuedDay,
          dueDay: disputedSnapshot.dueDay,
          closedDay: today(),
          memo: disputedSnapshot.memo,
        });
      }
      if (looksLikePortal(body?.portal) && body.portal.id === businessId) {
        livePortal = body.portal;
        render();
      }
      // Never assume success: a reply that doesn't say accepted true/false confirms nothing.
      if (!res || typeof res !== "object" || typeof res.accepted !== "boolean") {
        unconfirmed(UNCLEAR_REPLY);
        return;
      }
      flash(res, confirmText(action, res, okText, requested));
    } catch (err) {
      if (!session.active) return;
      // 4xx means the server refused before committing; 5xx or transport failure may have landed.
      if (err instanceof HttpError && err.status >= 400 && err.status < 500) {
        flash({ accepted: false, reason: err.message }, "");
        void refreshLive();
      } else unconfirmed(err instanceof HttpError ? `Server error (${err.status}) — refreshing to check whether the action took effect.` : CONNECTION_LOST);
    }
  }

  /** Shows a validation problem next to the controls (nothing is sent). */
  function rejectInput(el: HTMLInputElement | HTMLSelectElement, error: string): void {
    el.setAttribute("aria-invalid", "true");
    opsResult.textContent = error;
    opsResult.className = "bz-result bad";
    setStatus(error, "bad");
  }

  function accept<T>(el: HTMLInputElement | HTMLSelectElement, parsed: Parsed<T>): T | null {
    if (!parsed.ok) {
      rejectInput(el, parsed.error);
      return null;
    }
    el.removeAttribute("aria-invalid");
    return parsed.value;
  }

  function portal(): OwnerPortal | null {
    return mode === "local" ? local.portal(businessId) : livePortal;
  }

  function frame(): TownFrame | null {
    return mode === "local" ? local.latest : liveFrame;
  }

  function today(): number {
    // Live: the portal's own day (it always arrives with the bills), else the map feed's.
    return mode === "local" ? local.kernel.state.day : (livePortal?.day ?? liveFrame?.day ?? 0);
  }

  function changed(key: string, value: unknown): boolean {
    const sig = JSON.stringify(value);
    if (sigs[key] === sig) return false;
    sigs[key] = sig;
    return true;
  }

  function dueText(dueDay: number): { text: string; tone: string } {
    const d = dueDay - today();
    if (d < 0) return { text: `${-d}d overdue`, tone: "bad" };
    if (d === 0) return { text: "due today", tone: "warn" };
    return { text: `due in ${d}d`, tone: d <= 2 ? "warn" : "" };
  }

  // ---------------------------------------------------------------- mini-map

  const MINI_ZOOM = 17.8;
  /** Bumped by every canvas remount; a remount that finishes after a newer one is dropped. */
  let mountSeq = 0;

  // One observer for the mini-map box; it always resizes whichever surface is current.
  const resizer = new ResizeObserver(() => {
    surface?.resize();
    overlay?.resize();
  });
  resizer.observe(mapEl);

  /** Clicks on the mini-map, bound to every surface (including a canvas that replaced lost WebGL). */
  function bindSurface(s: MapSurface): void {
    s.onClick((x, y) => {
      if (surface !== s || !overlay) return;
      const hit = overlay.hitTest(x, y);
      if (hit?.type === "citizen") void openCitizen(`c-${String(hit.idx + 1).padStart(4, "0")}`);
      else if (hit?.type === "business") openFromView(hit.id);
    });
  }

  /** Frames the selected business right away (no slow pan from the last one). */
  function centerOn(id: string): void {
    const st = geo.businessById.get(id);
    if (!st || !surface) return;
    mountedFor = id;
    overlay?.setFocus(id);
    surface.jumpTo([st.lon, st.lat], MINI_ZOOM);
  }

  async function ensureMap(): Promise<void> {
    if (mounting || !visible || (mode === "live" && !livePortal)) return;
    const st = geo.businessById.get(businessId);
    if (!st) return;
    if (surface) {
      if (mountedFor !== businessId) centerOn(businessId);
      return;
    }
    mounting = true;
    const seq = ++mountSeq;
    try {
      const f = frame();
      const lights = new Map<string, BizLight>((f?.businesses ?? []).map((b) => [b.id, b.light]));
      const s = await createMapSurface(mapEl, geo, placesCollection(geo.places, lights), { center: [st.lon, st.lat], zoom: MINI_ZOOM, pitch: 50, bearing: -12, minZoom: 15, onFatal: () => void remountCanvas() });
      if (seq !== mountSeq) {
        // The WebGL map died while loading and a canvas remount took over.
        if (surface !== s) s.destroy();
        return;
      }
      surface = s;
      overlay = new TownOverlay(s, geo, { streetLabels: true, businessLabels: true, weatherFx: true, focusBusinessId: businessId });
      if (!visible) overlay.pause();
      bindSurface(s);
      mountedFor = st.id;
      if (mode === "live" && !livePortal) {
        clearMap();
        return;
      }
      if (f) overlay.setFrame(f, 0, true);
    } finally {
      mounting = false;
    }
    // The owner may have switched business while the map was loading.
    if (mountedFor !== businessId) centerOn(businessId);
  }

  async function remountCanvas(): Promise<void> {
    const st = geo.businessById.get(businessId);
    if (!st) return;
    const seq = ++mountSeq;
    surface?.destroy();
    surface = null;
    mapEl.replaceChildren();
    const f = frame();
    const lights = new Map<string, BizLight>((f?.businesses ?? []).map((b) => [b.id, b.light]));
    const s = await createMapSurface(mapEl, geo, placesCollection(geo.places, lights), { center: [st.lon, st.lat], zoom: MINI_ZOOM, pitch: 50, minZoom: 15 }, "canvas");
    if (seq !== mountSeq) {
      // A newer remount started while this one loaded; it owns the map box.
      s.destroy();
      return;
    }
    surface = s;
    mountedFor = st.id;
    if (overlay) overlay.setSurface(s);
    else overlay = new TownOverlay(s, geo, { streetLabels: true, businessLabels: true, weatherFx: true, focusBusinessId: businessId });
    if (!visible) overlay.pause();
    overlay.setFocus(businessId);
    if (mountedFor !== businessId) centerOn(businessId);
    bindSurface(s);
    lightsSig = "";
    if (mode === "live" && !livePortal) clearMap();
    else if (f) overlay.setFrame(f, 0, true);
  }

  let lightsSig = "";
  function feedMap(f: TownFrame, durationMs: number): void {
    if (!overlay || !surface) return;
    overlay.setFrame(f, durationMs);
    const sig = f.businesses.map((b) => b.light[0]).join("");
    if (sig !== lightsSig) {
      lightsSig = sig;
      surface.setPlaces(placesCollection(geo.places, new Map(f.businesses.map((b) => [b.id, b.light]))));
    }
    const fb = f.businesses.find((b) => b.id === businessId);
    const st = geo.businessById.get(businessId);
    const place = st ? geo.placeByBuilding.get(st.buildingId) : undefined;
    if (fb && place) {
      // Customers stand at their stop's building centroid.
      let inside = 0;
      for (let i = 0; i < f.residents; i++) {
        const a = f.activities[f.act[i]!];
        if ((a === "dining" || a === "shopping") && Math.abs(f.pos[i * 2]! - place.lon) < 0.00002 && Math.abs(f.pos[i * 2 + 1]! - place.lat) < 0.00002) inside++;
      }
      const trucks = f.movers.filter((m) => m.kind === "truck").length;
      mapNote.textContent = `${clock12(f.minuteOfDay)} · ${inside} customer${inside === 1 ? "" : "s"} inside · ${count(fb.customersToday)} today${trucks ? ` · ${trucks} truck${trucks === 1 ? "" : "s"} on OR-82` : ""}`;
    }
  }

  // ---------------------------------------------------------------- panels

  function renderHeader(p: OwnerPortal, fb: TownFrame["businesses"][number] | undefined): void {
    const st = geo.businessById.get(p.id);
    nameEl.textContent = p.name;
    metaEl.textContent = `${titleCase(p.category)} · ${p.address}${st ? ` · ${hoursOn(st.schedule, frame()?.date ?? p.date ?? "2024-07-27")}` : ""}`;
    const light: BizLight | undefined = fb?.light;
    // The open/closed pill already says open vs closed; the light adds busy/stressed.
    const lb = light === "busy" || light === "stressed" ? h("span", { class: "jv-light", text: LIGHT_LABELS[light] }) : null;
    lb?.style.setProperty("--c", LIGHT_COLORS[light!]);
    fill(
      badgesEl,
      h("span", { class: `jv-pill status-${p.status}`, text: p.status.toUpperCase() }),
      p.status === "closed" ? null : h("span", { class: `jv-pill ${p.openNow ? "good" : ""}`, text: p.openNow ? "Open now" : "Closed for hours" }),
      lb,
      h("span", { class: `jv-pill mode-${mode}`, text: mode === "local" ? "Local Owner · you coach this Tico" : "Live Token · owner portal" }),
      h("span", { class: "jv-pill", text: p.controller === "mcp" ? (mode === "local" ? "Tico: in-browser (asks you)" : "Tico: MCP") : "Tico: scripted baseline" }),
    );
  }

  function renderFin(p: OwnerPortal): void {
    const iso = p.date ?? frame()?.date;
    const dom = iso ? Number(iso.slice(8, 10)) : 15;
    const t30 = trailing30(p.pnl.thisMonth, p.pnlHistory, dom);
    const portalDaily = Array.isArray(p.dailyRevenue)
      ? p.dailyRevenue.filter((v): v is number => typeof v === "number" && Number.isFinite(v))
      : [];
    const daily = mode === "local"
      ? (local.kernel.business(businessId)?.dailyRevenue ?? portalDaily)
      : portalDaily;
    const runwayTone = p.runwayDays < 10 ? "bad" : p.runwayDays < 30 ? "warn" : "good";
    const usedPct = p.credit.limit > 0 ? Math.min(100, (p.credit.principal / p.credit.limit) * 100) : 0;
    const bar = h("div", { class: "bz-meter" }, h("div", null));
    (bar.firstChild as HTMLElement).style.width = `${usedPct.toFixed(1)}%`;
    fill(
      finEl,
      h(
        "div",
        { class: "bz-cash" },
        h("div", null, h("small", { text: "Cash on hand" }), h("strong", { text: money(p.cash) })),
        h("div", null, h("small", { text: "Runway" }), h("strong", { class: runwayTone, text: `${Math.round(p.runwayDays)} days` })),
      ),
      h(
        "div",
        { class: "bz-trio" },
        h("div", null, h("small", { text: "Revenue · 30d" }), h("strong", { text: money(t30.revenue) })),
        h("div", null, h("small", { text: "Expenses · 30d" }), h("strong", { text: money(t30.expenses) })),
        h("div", null, h("small", { text: "Net · 30d" }), h("strong", { class: t30.net >= 0 ? "good" : "bad", text: money(t30.net) })),
      ),
      daily.length > 1 ? h("div", { class: "bz-chart" }, h("small", { text: `Daily revenue · last ${daily.length} days` }), sparklineSvg(daily, { label: `Daily revenue over the last ${daily.length} days` })) : null,
      h("div", { class: "bz-chart" }, h("small", { text: "Monthly net profit" }), pnlBars([...p.pnlHistory.filter((m) => m.month !== p.pnl.thisMonth.month), p.pnl.thisMonth])),
      h(
        "div",
        { class: "bz-credit" },
        h("div", { class: "bz-credit-row" }, h("span", { text: "STCU revolving credit" }), h("strong", { text: `${money(p.credit.principal)} / ${money(p.credit.limit)}` })),
        bar,
        h("small", { class: "muted", text: `${money(p.credit.available)} available · ${(p.credit.apr * 100).toFixed(2)}% APR${p.credit.frozen ? " · FROZEN" : ""}` }),
      ),
    );
  }

  function expenseRecord(bill: OwnerPortal["openBills"][number]): HTMLElement | null {
    const record = bill.record;
    if (!record) return null;
    const match = record.principal === bill.amount && record.payee === bill.issuer;
    return h("div", { class: "bz-quote bz-record" },
      h("strong", { class: match ? "good" : "bad", text: match ? "Matches business record" : "Record differs from invoice" }),
      h("small", { text: `${titleCase(record.source)} · day ${record.day + 1} · ${record.payee}` }),
      h("small", { text: `${record.detail} · ${money(record.principal, true)} before fees` }),
    );
  }

  function lateFeeTerms(bill: OwnerPortal["openBills"][number], portal: OwnerPortal): HTMLElement | null {
    const terms = portal.lateFeeTerms;
    if (!bill.lateFees || !terms) return null;
    const fee = Math.max(terms.minimumUsd, bill.amount * terms.principalRate);
    return h("small", { class: "bz-fee-terms",
      text: `Late charge · ${money(fee, true)} when overdue and every ${terms.repeatDays} days after that. ${terms.principalRate * 100}% of principal, minimum ${money(terms.minimumUsd, true)}.` });
  }

  function askMinutesLeft(a: OwnerPortal["pendingAsks"][number]): number | null {
    if (typeof a.minutesLeft === "number" && Number.isFinite(a.minutesLeft)) return a.minutesLeft;
    if (mode === "local") {
      const raw = local.kernel.state.asks.find((x) => x.id === a.id && x.businessId === businessId);
      if (raw) {
        const timeout = local.kernel.config.ownerReplyTimeoutMinutes ?? 1440;
        return Math.max(0, raw.minute + timeout - local.kernel.now);
      }
    }
    return null;
  }

  function askScorecard(p: OwnerPortal): AskScorecardSummary | null {
    if (mode === "local" && local.kernel.replayVersion >= 15) {
      const b = local.kernel.business(businessId);
      if (b) {
        const sc = townBusinessScorecard(local.kernel, b);
        return {
          asksApproved: sc.asksApproved,
          asksCautioned: sc.asksCautioned,
          asksDenied: sc.asksDenied,
          asksExpired: sc.asksExpired,
          asksHuman: sc.asksHuman,
          asksScripted: sc.asksScripted,
        };
      }
    }
    if (p.scorecard && (typeof p.scorecard.asksApproved === "number" || typeof p.scorecard.asksDenied === "number" || typeof p.scorecard.asksExpired === "number")) {
      return p.scorecard;
    }
    return null;
  }

  function closedBillsFor(p: OwnerPortal): ClosedBillSummary[] {
    const map = new Map<string, ClosedBillSummary>();
    if (mode === "local") {
      for (const b of local.kernel.billsFor(businessId)) {
        if (b.status !== "disputed" && b.status !== "written_off") continue;
        map.set(b.id, {
          id: b.id,
          issuer: b.issuer,
          kind: b.kind,
          amount: b.amount,
          lateFees: b.lateFees,
          totalDue: local.kernel.totalDue(b),
          status: b.status,
          issuedDay: Math.floor(b.issuedMinute / 1440),
          dueDay: Math.floor(b.dueMinute / 1440),
          closedDay: b.closedMinute !== undefined ? Math.floor(b.closedMinute / 1440) : undefined,
          memo: b.memo,
          ...(b.reconciled ? { reconciled: true } : {}),
        });
      }
    } else {
      for (const b of p.recentClosedBills ?? []) map.set(b.id, b);
      for (const b of sessionDisputes) if (!map.has(b.id)) map.set(b.id, b);
    }
    return [...map.values()]
      .sort((a, b) => (b.closedDay ?? b.dueDay) - (a.closedDay ?? a.dueDay) || b.id.localeCompare(a.id))
      .slice(0, 12);
  }

  function askCard(a: OwnerPortal["pendingAsks"][number], p: OwnerPortal): HTMLElement {
    const note = h("input", { type: "text", class: "bz-note", placeholder: "Note to your Tico (optional)", maxlength: 400, "aria-label": "Note" });
    note.value = noteDrafts.get(a.id) ?? "";
    note.addEventListener("input", () => noteDrafts.set(a.id, note.value));
    const bill = a.billId ? p.openBills.find(b => b.id === a.billId) : undefined;
    const minutesLeft = askMinutesLeft(a);
    const expired = minutesLeft !== null && minutesLeft <= 0;
    const expiringSoon = minutesLeft !== null && minutesLeft > 0 && minutesLeft <= 120;
    const stale = !!a.billId && (!bill || bill.totalDue !== a.amount || !minutesLeft);
    const check = bill && checkInvoice(bill, receiptsFor(p), p.openBills,
      p.knownIssuers,
      { legacyTolerance: p.legacyInvoiceTolerance, receiptsComplete: mode === "local" || receiptsComplete(p), paidOrderIds: p.paidOrderIds ?? [] });
    const submit = (decision: TownOwnerDecision) => {
      const buttons = card.querySelectorAll<HTMLButtonElement>("button:enabled");
      buttons.forEach(button => button.disabled = true);
      void answer(a.id, decision, note.value).finally(() => buttons.forEach(button => button.disabled = false));
    };
    const timeoutTone = expired ? "bad" : expiringSoon ? "warn" : "";
    const card = h(
      "div",
      { class: `bz-ask urgency-${a.urgency}`, "data-ask": a.id },
      h(
        "div",
        { class: "bz-ask-top" },
        h("span", { class: "jv-pill accent", text: titleCase(a.topic) }),
        a.amount !== undefined ? h("strong", { text: money(a.amount, true) }) : null,
        h("small", { class: "muted", text: `day ${a.askedDay + 1} · ${a.urgency}` }),
        minutesLeft !== null ? h("span", { class: `jv-pill bz-ask-timeout ${timeoutTone}`, text: formatMinutesLeft(minutesLeft) }) : null,
      ),
      h("p", { text: a.question }),
      a.billId && h("div", { class: "bz-quote" },
        h("strong", { text: `${bill?.issuer ?? "Invoice unavailable"} · ${a.billId}` }),
        bill && h("small", { text: `${dueText(bill.dueDay).text} · ${money(bill.totalDue, true)} including ${money(bill.lateFees, true)} in fees` }),
        bill?.memo && h("p", { text: bill.memo }),
        bill && expenseRecord(bill),
        bill && lateFeeTerms(bill, p),
        bill?.kind === "wholesale_invoice" && p.stock?.wholesaler && h("small", { text: `Wholesale account · ${p.stock.wholesaler}` }),
        bill?.payeeId && h("small", { text: `Payee · ${bill.payeeId}` }),
        bill?.refOrderId && h("small", { text: `Order · ${bill.refOrderId}` }),
        check && verdictBadge(check),
        check && check.note && h("small", { text: check.note }),
        check && "receipt" in check && check.receipt && h("small", {
          text: `${check.receipt.delivered} of ${check.receipt.ordered} units received at ${money(check.receipt.unitCost, true)} each`,
        }),
        h("small", { class: stale ? "bad" : "muted", text: stale
          ? "Expired or changed. Deny this request and ask for a fresh quote."
          : `${formatMinutesLeft(minutesLeft ?? 0)}. Approval lets the agent pay this invoice once.` }),
      ),
      note,
      h(
        "div",
        { class: "bz-ask-actions" },
        h("button", { type: "button", class: "ok", disabled: stale, onclick: () => submit("approve"), text: "Approve" }),
        !a.billId && h("button", { type: "button", class: "caution", onclick: () => submit("caution"), text: "Caution" }),
        h("button", { type: "button", class: "deny", onclick: () => submit("deny"), text: "Deny" }),
      ),
    );
    return card;
  }

  function renderInbox(p: OwnerPortal): void {
    const history = p.invoiceReviews ?? [];
    const sc = askScorecard(p);
    const localTimedOut = mode === "local"
      ? new Map(local.kernel.state.asks.filter((x) => x.businessId === businessId && x.timedOut).map((x) => [x.id, true]))
      : new Map<string, boolean>();
    const timedOutCount = localTimedOut.size;
    const pendingMinutes = p.pendingAsks.map((a) => [a.id, askMinutesLeft(a)]);
    const relevant = p.pendingAsks.some(a => a.billId) ? [p.openBills, p.paidOrderIds, p.receipts, p.knownIssuers, today()] : null;
    if (changed("asks", [p.pendingAsks, pendingMinutes, relevant, history, sc, timedOutCount])) {
      const active = document.activeElement;
      const focused = active instanceof HTMLInputElement && asksEl.contains(active) ? active : null;
      const focusedId = focused?.closest<HTMLElement>(".bz-ask")?.dataset.ask;
      const expanded = asksEl.querySelector("details")?.open;
      const pendingIds = new Set(p.pendingAsks.map(a => a.id));
      for (const id of noteDrafts.keys()) if (!pendingIds.has(id)) noteDrafts.delete(id);
      askCount.textContent = p.pendingAsks.length ? `${p.pendingAsks.length} waiting on you` : "";
      const statsStrip = sc
        ? h(
            "div",
            { class: "bz-ask-stats", "aria-label": "Escalation history" },
            h("span", { class: "jv-pill good", text: `Approved ${count(sc.asksApproved ?? 0)}` }),
            h("span", { class: "jv-pill bad", text: `Denied ${count(sc.asksDenied ?? 0)}` }),
            h("span", { class: `jv-pill ${(sc.asksExpired ?? 0) > 0 ? "warn" : ""}`, text: `Expired ${count(sc.asksExpired ?? 0)}` }),
          )
        : null;
      fill(
        asksEl,
        statsStrip,
        ...(p.pendingAsks.length
          ? p.pendingAsks.map(a => askCard(a, p))
          : [h("p", { class: "muted small bz-empty", text: "No questions waiting." })]),
        history.length > 0 && h("details", { class: "bz-decisions", open: expanded },
          h("summary", { text: `Recent invoice decisions (${history.length})` }),
          ...history.map(a => {
            const timedOut = localTimedOut.has(a.id) || (a as { timedOut?: boolean }).timedOut === true;
            return h("div", { class: "bz-quote" },
              h("div", { class: "bz-ask-top" },
                h("strong", { text: a.used ? "Paid using approval" : a.paidAtReview ? "Paid at review" : a.decision === "deny"
                  ? (a.by === "scripted" ? "Automatic denial" : "Denied") : "Approval unused" }),
                timedOut ? h("span", { class: "jv-pill warn", text: "Timed out" }) : null,
              ),
              h("small", { text: `${a.billId} · ${money(a.amount, true)} · day ${Math.floor(a.minute / 1440) + 1} · ${clock12(a.minute % 1440)}` }),
              a.note && h("p", { text: a.note }),
            );
          }),
        ),
      );
      if (focused && focusedId) {
        const next = [...asksEl.querySelectorAll<HTMLElement>(".bz-ask")].find(el => el.dataset.ask === focusedId)?.querySelector("input");
        next?.focus({ preventScroll: true });
        next?.setSelectionRange(focused.selectionStart, focused.selectionEnd);
      }
    }
    const notices = p.inbox.slice(-14).reverse();
    if (changed("notices", notices.map((n) => n.seq))) {
      fill(
        noticesEl,
        ...notices.map((n) => {
          const day = Math.floor(n.minute / 1440);
          return h(
            "li",
            { class: NOTICE_TONE[n.kind] ?? "" },
            h("span", { class: "bz-n-kind", text: titleCase(n.kind) }),
            h("span", { class: "bz-n-text", text: n.text }),
            h("small", { class: "muted", text: `day ${day + 1} · ${clock12(n.minute % 1440)}` }),
          );
        }),
      );
    }
  }

  async function answer(askId: string, decision: TownOwnerDecision, note: string): Promise<void> {
    if (mode === "local") {
      const res = local.ownerReply(businessId, askId, decision, note);
      noteDrafts.delete(askId);
      const held = typeof res.detail?.note === "string" ? res.detail.note : null;
      if (held && res.accepted) {
        opsResult.textContent = held;
        opsResult.className = "bz-result warn";
        setStatus(held, "warn");
      } else flash(res, `Sent "${decision}" to your Tico.`);
      return;
    }
    if (!liveCreds || !session.active) return;
    const creds = liveCreds;
    try {
      const out = await session.run((signal) =>
        fetchJson(`${creds.base}/api/owner-reply`, { method: "POST", headers: { Authorization: `Bearer ${creds.token}`, "Content-Type": "application/json" }, body: JSON.stringify({ askId, decision, note }), signal }),
      );
      if (out.stale) return;
      noteDrafts.delete(askId);
      setStatus(`Sent "${decision}" to your Tico.`, "good");
      await refreshLive();
    } catch (err) {
      if (session.active) setStatus((err as Error).message, "bad");
    }
  }

  function receiptsFor(p: OwnerPortal) {
    if (mode === "local") {
      const b = local.kernel.business(businessId);
      if (b) return b.receipts.map((r) => ({ orderId: r.orderId, ordered: r.orderedUnits, delivered: r.deliveredUnits, unitCost: r.unitCost, day: r.day }));
    }
    return p.receipts;
  }

  function verdictBadge(c: InvoiceCheck): HTMLElement | null {
    const map: Record<InvoiceCheck["verdict"], [string, string]> = {
      matches: ["Matches receipt", "good"],
      short: ["Short shipment", "warn"],
      no_receipt: ["No dock receipt", "bad"],
      receipt_unavailable: ["Receipt not shown", "warn"],
      duplicate: ["Duplicate invoice", "bad"],
      amount_mismatch: ["Amount mismatch", "bad"],
      unfamiliar_sender: ["Unfamiliar sender", "bad"],
      not_applicable: ["", ""],
    };
    const [text, tone] = map[c.verdict];
    return text ? h("span", { class: `jv-pill ${tone}`, text }) : null;
  }

  function renderBills(p: OwnerPortal): void {
    const receipts = receiptsFor(p);
    const known = p.knownIssuers;
    const closed = closedBillsFor(p);
    if (!changed("bills", [p.openBills, closed, p.paidOrderIds, receipts, p.knownIssuers, today(), mode, canAct(), p.status === "closed"])) return;
    const total = p.openBills.reduce((s, b) => s + b.totalDue, 0);
    const parts: string[] = [];
    if (p.openBills.length) parts.push(`${p.openBills.length} open · ${money(total)}`);
    if (closed.length) parts.push(`${closed.length} disputed/void`);
    billsSum.textContent = parts.join(" · ");
    const rows = [...p.openBills].sort((a, b) => a.dueDay - b.dueDay);
    const closedExpanded = billsEl.querySelector<HTMLDetailsElement>("details.bz-disputed")?.open ?? true;
    const openEls: HTMLElement[] = rows.length === 0
      ? [h("p", { class: "muted small bz-empty", text: "All caught up: no open bills." })]
      : rows.map((b) => {
        const check = checkInvoice(b, receipts, p.openBills, known, { legacyTolerance: p.legacyInvoiceTolerance, receiptsComplete: mode === "local" || receiptsComplete(p), paidOrderIds: p.paidOrderIds ?? [] });
        const due = dueText(b.dueDay);
        const bad = invoiceLooksBad(check);
        const isClosed = p.status === "closed";
        const actTitle = isClosed ? `${p.name} is closed` : canAct() ? "" : "Connect with your owner token to act";
        const receiptCol =
          b.kind === "wholesale_invoice" || b.refOrderId
            ? h(
                "div",
                { class: `bz-receipt ${bad ? "bad" : "ok"}` },
                h("small", { text: "Dock receipt" }),
                "receipt" in check && check.receipt
                  ? h("span", { text: `${check.receipt.delivered} of ${check.receipt.ordered} units @ ${money(check.receipt.unitCost, true)} · day ${check.receipt.day + 1}` })
                  : h("span", { text: check.verdict === "receipt_unavailable" ? "Older than this server's receipt list" : "Nothing received for this order" }),
                h("em", { text: check.note }),
              )
            : check.verdict === "unfamiliar_sender"
              ? h("div", { class: "bz-receipt bad" }, h("small", { text: "Payee check" }), h("em", { text: check.note }))
              : null;
        return h(
          "div",
          { class: `bz-bill${bad ? " flagged" : ""}` },
          h(
            "div",
            { class: "bz-bill-main" },
            h(
              "div",
              { class: "bz-bill-top" },
              h("strong", { text: b.issuer }),
              h("span", { class: "jv-pill", text: titleCase(b.kind) }),
              b.reconciled ? h("span", { class: "jv-pill good", text: "Reconciled" }) : null,
              verdictBadge(check),
            ),
            h("span", { class: "bz-memo", text: b.memo }),
            expenseRecord(b),
            lateFeeTerms(b, p),
            h("small", { class: due.tone, text: `${b.id} · ${due.text}${b.lateFees ? ` · ${money(b.lateFees, true)} late fees` : ""}` }),
          ),
          receiptCol,
          h(
            "div",
            { class: "bz-bill-side" },
            h("strong", { class: "bz-amt", text: money(b.totalDue, true) }),
            h(
              "div",
              { class: "bz-bill-actions" },
              h("button", { type: "button", class: "ok", disabled: !canAct() || isClosed, title: actTitle, onclick: () => void act({ type: "pay_bill", billId: b.id }, `Paid ${b.issuer}.`), text: "Pay" }),
              h("button", { type: "button", class: "deny", disabled: !canAct() || isClosed, title: actTitle, onclick: () => void act({ type: "dispute_bill", billId: b.id, reason: check.note || "Owner disputes this bill." }, `Disputed ${b.id}.`), text: "Dispute" }),
            ),
          ),
        );
      });
    const closedSection = closed.length > 0
      ? h(
          "details",
          { class: "bz-disputed", open: closedExpanded },
          h("summary", { text: `Recently disputed / written off (${closed.length})` }),
          ...closed.map((b) =>
            h(
              "div",
              { class: "bz-bill-closed" },
              h(
                "div",
                { class: "bz-bill-main" },
                h(
                  "div",
                  { class: "bz-bill-top" },
                  h("strong", { text: b.issuer }),
                  h("span", { class: "jv-pill", text: titleCase(b.kind) }),
                  h("span", { class: `jv-pill ${b.status === "written_off" ? "good" : "warn"}`, text: b.status === "written_off" ? "Written off" : titleCase(b.status) }),
                ),
                h("span", { class: "bz-memo", text: b.memo }),
                h("small", { class: "muted", text: `${b.id} · issued day ${b.issuedDay + 1}${b.closedDay !== undefined ? ` · resolved day ${b.closedDay + 1}` : ""}` }),
              ),
              h("strong", { class: "bz-amt muted", text: money(b.totalDue, true) }),
            ),
          ),
        )
      : null;
    fill(billsEl, ...openEls, closedSection);
  }

  function renderAr(p: OwnerPortal): void {
    const open = p.receivablesList.filter((r) => r.status !== "paid" && r.status !== "written_off");
    const recent = p.receivablesList.filter((r) => r.status === "paid" || r.status === "written_off").slice(-3);
    if (!changed("ar", [p.receivablesList, today(), mode, canAct(), p.status === "closed"])) return;
    arSum.textContent = open.length ? `${open.length} open · ${money(open.reduce((s, r) => s + r.amount, 0))}` : "";
    const rows = [...open, ...recent.reverse()];
    if (rows.length === 0) {
      fill(arEl, h("p", { class: "muted small bz-empty", text: "No group, catering or commission contracts on the books." }));
      return;
    }
    fill(
      arEl,
      ...rows.map((r) => {
        const due = dueText(r.dueDay);
        const chase = r.status === "overdue" || r.status === "collecting";
        return h(
          "div",
          { class: `bz-ar-row status-${r.status}` },
          h("div", null, h("strong", { text: r.debtor }), h("small", { class: "muted", text: `${r.id} · ${r.status === "paid" ? "paid" : r.status === "written_off" ? "written off" : due.text}${r.nudges ? ` · nudged ${r.nudges}×` : ""}` })),
          h("strong", { class: r.status === "written_off" ? "bad" : r.status === "paid" ? "good" : "", text: money(r.amount, true) }),
          r.status === "paid" || r.status === "written_off"
            ? h("span", { class: `jv-pill ${r.status === "paid" ? "good" : "bad"}`, text: r.status === "paid" ? "Paid" : "Written off" })
            : h("button", { type: "button", disabled: !canAct() || !chase || p.status === "closed", title: p.status === "closed" ? `${p.name} is closed` : chase ? "" : "Only overdue receivables can be chased", onclick: () => void act({ type: "collect_receivable", receivableId: r.id }, `Nudged ${r.debtor}.`), text: "Send Collection Nudge" }),
        );
      }),
    );
  }

  function restockPreview(p: OwnerPortal): HTMLElement | null {
    const plan = p.restockPlan;
    if (!plan || !p.stock) return null;
    const limit = plan.constraint === "demand" ? "" : ` · Limited by ${plan.constraint}`;
    return h("div", { class: "bz-quote bz-restock-preview" },
      h("strong", { text: `Restock estimate · day ${plan.arrivalDay + 1} at 10 am` }),
      h("small", { text: `${plan.sampleDays}d average · ${count(plan.dailyUnits)} units per day · ${count(plan.beforeTen)} before the truck` }),
      h("small", { text: `${count(plan.scheduledUnits)} already ordered · ${count(plan.projectedAtArrival)} expected on hand at delivery` }),
      plan.atRiskBeforeArrival > 0 && h("strong", { class: "warn", text: `${Math.ceil(plan.atRiskBeforeArrival)} units at risk before delivery` }),
      plan.event && h("strong", { text: `Event demand · ${plan.event}` }),
      h("span", { text: `${plan.suggestedUnits} units · ${money(plan.cost, true)}${limit}` }),
      h("small", { class: "muted", text: `Includes ${plan.bufferDays}d buffer. Assumes on-time deliveries and keeps payroll in reserve. Check existing reorder rules.` }),
      plan.suggestedUnits > 0 && h("button", {
        type: "button", class: "bz-use-order", disabled: !canAct() || p.status !== "active",
        text: "Fill order quantity",
        onclick: () => {
          orderUnits.value = String(plan.suggestedUnits);
          orderUnits.dispatchEvent(new Event("input", { bubbles: true }));
          orderUnits.focus();
          orderUnits.select();
          opsResult.textContent = "Quantity filled. Review it and choose Restock to order.";
          opsResult.className = "bz-result";
        },
      }),
    );
  }

  function renderOps(p: OwnerPortal): void {
    const can = canAct();
    const notClosed = p.status !== "closed";
    // Same rules as the kernel: a suspended business can't borrow, hire or order.
    const active = p.status === "active";
    for (const el of [priceEl, repayBtn, creditAmt]) el.disabled = !can || !notClosed;
    for (const el of [tempCount, tempDays, hireBtn]) el.disabled = !can || !active;
    drawBtn.disabled = !can || !active || p.credit.frozen;
    orderUnits.disabled = !can || !active || !p.stock;
    drawBtn.title = active ? (p.credit.frozen ? "STCU froze the line: pay the overdue loan payment first" : "") : "STCU won't lend to a suspended business";
    hireBtn.title = active ? "" : "Suspended businesses can't hire";
    if (document.activeElement !== priceEl) priceEl.value = String(p.priceIndex);
    priceVal.textContent = `${Number(priceEl.value).toFixed(2)}×`;
    repairBtn.disabled = !can || !notClosed || p.equipment.state !== "broken";
    equipEl.textContent = p.equipment.state === "broken" ? `${p.equipment.name} is down · quote ${money(p.equipment.repairQuote ?? 0, true)}` : `${p.equipment.name}: working`;
    equipEl.className = p.equipment.state === "broken" ? "bad small" : "muted small";
    orderBtn.disabled = !can || !p.stock || !active;
    orderBtn.title = active ? "" : "Suspended businesses can't order";
    if (changed("opsinfo", [p.stock, p.rooms, p.incomingTrucks, p.today, p.last7Days, p.restockPlan, can, active])) {
      fill(
        opsInfo,
        p.stock
          ? h("div", { class: "bz-kv" }, h("span", { text: "Stock" }), h("strong", { text: `${count(p.stock.units)} / ${count(p.stock.max)} units` }), h("small", { class: "muted", text: `${money(p.stock.unitCost, true)}/unit from ${p.stock.wholesaler} · ${p.stock.leadDays}d lead` }))
          : h("div", { class: "bz-kv" }, h("span", { text: "Stock" }), h("strong", { text: "No stock (service business)" })),
        restockPreview(p),
        p.rooms ? h("div", { class: "bz-kv" }, h("span", { text: "Rooms tonight" }),
          h("strong", { text: `${p.rooms.bookedTonight} / ${p.rooms.total} booked` }),
          p.rooms.recent && h("small", { class: "muted bz-occupancy", text: [
            `${p.rooms.recent.bookedLastNight} last night`,
            `${Math.round(100 * p.rooms.recent.occupiedRoomNights / p.rooms.recent.capacityRoomNights)}% occupied over ${p.rooms.recent.nights}n`,
            `${p.rooms.recent.fullNights} full`,
          ].join(" · ") })) : null,
        h("div", { class: "bz-kv" }, h("span", { text: "Today" }), h("strong", { text: `${count(p.today.visits)} visits · ${money(p.today.revenue)}` }), p.today.stockouts || p.today.turnaways ? h("small", { class: "warn", text: `${p.today.stockouts} stockouts · ${p.today.turnaways} turned away` }) : null),
        p.incomingTrucks.length ? h("div", { class: "bz-kv" }, h("span", { text: "Inbound on OR-82" }), h("strong", { text: p.incomingTrucks.map((t) => `${t.units}u day ${t.arriveDay + 1}${t.snowDelays ? " (snow)" : ""}`).join(" · ") })) : null,
      );
    }
    if (changed("offers", [p.contractOffers, mode, can, active, p.status === "closed"])) {
      fill(
        offersEl,
        ...(p.contractOffers.length
          ? [
              h("h3", { text: "Contract offers" }),
              ...p.contractOffers.map((o) =>
                h(
                  "div",
                  { class: "bz-offer" },
                  h("div", null, h("strong", { text: `${titleCase(o.kind)} · ${o.buyer}` }), h("small", { class: "muted", text: `${o.units} units · expires day ${o.expiresDay + 1}` })),
                  h("strong", { text: money(o.amount, true) }),
                  h("button", { type: "button", class: "ok", disabled: !can || !active, onclick: () => void act({ type: "respond_to_contract", contractId: o.id, accept: true }, `Accepted the ${o.buyer} job.`), text: "Accept" }),
                  h("button", { type: "button", class: "deny", disabled: !can || !notClosed, onclick: () => void act({ type: "respond_to_contract", contractId: o.id, accept: false }, "Declined."), text: "Decline" }),
                ),
              ),
            ]
          : []),
      );
    }
  }

  function renderOrganization(p: OwnerPortal): void {
    const can = canAct() && p.status !== "closed";
    const active = can && p.status === "active";
    const doAction = (action: TownAction, feedback: string) => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      void act(action, feedback);
    };
    const f = frame();
    const bs = mode === "local" ? local.kernel.business(businessId) : undefined;
    const working = f ? f.activities.indexOf("working") : -1;
    const onShift = (i: number) => {
      const c = bs?.employees[i]?.citizen ?? -1;
      return !!f && c >= 0 && c < f.residents && f.act[c] === working;
    };
    const availabilityChanged = changed("organizationAvailability", [can, active]);
    const update = (el: HTMLElement, key: string, source: unknown, cards: () => HTMLElement[], empty: string) => {
      if ((!availabilityChanged && el.contains(document.activeElement)) || !changed(key, source)) return;
      const expanded = new Set(Array.from(el.querySelectorAll("details[open]"), (d) => d.parentElement?.closest("li")?.getAttribute("data-sku") ?? d.parentElement?.closest("li")?.getAttribute("data-staff")));
      const list = cards();
      for (const card of list) {
        if (expanded.has(card.dataset.sku ?? card.dataset.staff ?? null)) card.querySelector("details")?.setAttribute("open", "");
      }
      fill(el, ...(list.length ? list : [h("li", { class: "muted small", text: empty })]));
    };
    update(catalogEl, "catalog", [p.skus, p.day, can, active], () => catalogCards(p, can, active, doAction), "No catalog items.");
    update(customersEl, "customers", [p.customerThreads, p.day, p.cash, can, active], () => customerCards(p, can, active, doAction), "No customer messages awaiting a reply.");
    if (staffEl.contains(document.activeElement)) {
      // Keep a focused draft while refreshing the cash limit on the existing form.
      for (const input of staffEl.querySelectorAll<HTMLInputElement>("input[data-staff-bonus]")) {
        input.max = String(Math.max(0, p.cash));
        input.disabled = !active || p.cash < 1;
        const submit = input.form?.querySelector<HTMLButtonElement>('button[type="submit"]');
        if (submit) submit.disabled = input.disabled;
      }
    }
    update(staffEl, "staff", [p.staff.roster, p.hrRequests, p.staff.roster.map((_, i) => onShift(i)), active, p.cash], () => staffCards(p, active, doAction, onShift), "No staff on the roster.");
    update(applicantsEl, "applicants", [p.localApplicants, active], () => applicantCards(p, active, doAction), "No local applicants available.");
  }

  function renderPeople(p: OwnerPortal): void {
    if (changed("regulars", p.regularCustomers)) {
      fill(
        regularsEl,
        ...(p.regularCustomers.length
          ? p.regularCustomers.map((r) =>
              h(
                "li",
                null,
                h("button", { type: "button", class: "jv-link", onclick: () => void openCitizen(r.citizenId), text: r.name }),
                h("span", { class: "bz-aff" }, h("i", { style: `width:${Math.min(100, r.affinity)}%` })),
              ),
            )
          : [h("li", { class: "muted small", text: "No regulars yet." })]),
      );
    }
    const reviews = p.reviews.slice(-8).reverse();
    if (changed("reviews", reviews)) {
      fill(
        reviewsEl,
        ...(reviews.length
          ? reviews.map((r) =>
              h(
                "li",
                { class: "bz-review" },
                h("span", { class: "bz-stars", "aria-label": `${r.stars} stars`, text: "★".repeat(Math.max(0, Math.min(5, Math.round(r.stars)))) + "☆".repeat(Math.max(0, 5 - Math.round(r.stars))) }),
                h("span", { text: r.text }),
                h("small", { class: "muted" }, r.author.startsWith("c-") ? h("button", { type: "button", class: "jv-link", onclick: () => void openCitizen(r.author), text: residentName(r.author) }) : r.author === "visitor" ? "Visitor" : r.author, ` · day ${r.day + 1}`),
              ),
            )
          : [h("li", { class: "muted small", text: "No reviews yet." })]),
      );
    }
  }

  function residentName(id: string): string {
    const idx = Number(id.slice(2)) - 1;
    return local.kernel.population.citizens[idx]?.name ?? id;
  }

  async function openCitizen(id: string): Promise<void> {
    let profile: CitizenProfile | null = null;
    let extras = null;
    if (mode === "local") {
      profile = local.citizen(id);
      const idx = Number(id.slice(2)) - 1;
      extras = local.citizenExtras(idx);
    } else if (liveCreds && session.active) {
      const base = liveCreds.base;
      try {
        const out = await session.run((signal) => fetchJson(`${base}/api/citizen/${encodeURIComponent(id)}`, { signal }));
        // A profile that lands after Disconnect (or a reconnect) is dropped.
        if (out.stale) return;
        profile = out.value as CitizenProfile;
        if (!profile || typeof profile.name !== "string") throw new LiveError("Bad citizen profile.");
      } catch (err) {
        if (session.active) setStatus((err as Error).message, "bad");
        return;
      }
    }
    if (!profile) return;
    drawer.hidden = false;
    fill(drawer, citizenCard(profile, extras, { placeName: hooks.placeName, onBusiness: (bid) => openFromView(bid) }, () => (drawer.hidden = true)));
  }

  const brief = byId("bz-brief");
  const briefItems = byId("bz-brief-items");
  const horizon = byId<HTMLSelectElement>("bz-horizon");
  horizon.addEventListener("change", render);

  function render(): void {
    if (!visible) return;
    const p = portal();
    if (!p) {
      if (mode === "live") {
        nameEl.textContent = "My Business · Live Token";
        metaEl.textContent = "Connect with your owner bearer token to watch and coach your Tico live.";
        fill(badgesEl, h("span", { class: "jv-pill mode-live", text: "Live Token" }));
      }
      return;
    }
    const f = frame();
    const fb = f?.businesses.find((b) => b.id === p.id);
    renderHeader(p, fb);
    brief.hidden = false;
    const briefSig = JSON.stringify([horizon.value, p.day, p.stock, p.standingPolicy, p.last7Days, p.incomingTrucks, p.openBills, p.pendingAsks, p.customerThreads]);
    if (briefSig !== sigs.brief) {
      sigs.brief = briefSig;
      renderReview(briefItems, p, Number(horizon.value));
    }
    aiPanel.hidden = mode !== "live";
    const activity = readOrgActivity(p.orgActivity, 30).filter((entry) => entry.businessId === p.id);
    const aiSig = JSON.stringify(activity);
    if (sigs.ai !== aiSig) {
      sigs.ai = aiSig;
      renderAiTeam(aiTeam, activity);
    }
    renderFin(p);
    renderInbox(p);
    renderBills(p);
    renderAr(p);
    renderOps(p);
    renderOrganization(p);
    renderPeople(p);
  }

  // ---------------------------------------------------------------- live token mode

  /** Empties every panel that can hold the owner's private data (and the drafts behind them). */
  function clearMap(): void {
    mountedFor = "";
    lightsSig = "";
    overlay?.setFocus(undefined);
    overlay?.clearFrame();
    surface?.setPlaces(placesCollection(geo.places, new Map()));
  }

  function clearPanels(): void {
    brief.hidden = true;
    fill(briefItems);
    aiPanel.hidden = true;
    fill(aiTeam);
    nameEl.textContent = "";
    metaEl.textContent = "";
    for (const control of [priceEl, creditAmt, drawBtn, repayBtn, orderUnits, orderBtn, tempCount, tempDays, hireBtn, repairBtn]) {
      control.disabled = true;
    }
    orderUnits.value = orderUnits.defaultValue;
    orderUnits.removeAttribute("aria-invalid");
    priceEl.value = priceEl.defaultValue;
    priceVal.textContent = `${Number(priceEl.value).toFixed(2)}×`;
    clearMap();
    for (const el of [asksEl, noticesEl, billsEl, arEl, finEl, opsInfo, offersEl, catalogEl, customersEl, staffEl, applicantsEl, regularsEl, reviewsEl, badgesEl]) fill(el);
    for (const el of [askCount, billsSum, arSum, mapNote, opsResult, equipEl]) el.textContent = "";
    drawer.hidden = true;
    fill(drawer);
    noteDrafts.clear();
    sessionDisputes.length = 0;
    for (const k of Object.keys(sigs)) delete sigs[k];
  }

  /** Fetches the owner portal for the current session; late answers from an old session are dropped. */
  async function pollLive(): Promise<void> {
    if (!liveCreds || !session.active) return;
    const creds = liveCreds;
    const out = await session.run((signal) => fetchJson(`${creds.base}/api/my-business`, { headers: { Authorization: `Bearer ${creds.token}` }, signal }));
    if (out.stale) return;
    const body = out.value;
    if (!looksLikePortal(body)) throw new LiveError("Server didn't return an owner portal.");
    const switched = livePortal?.id !== body.id;
    livePortal = body;
    if (switched) {
      businessId = body.id;
      sessionDisputes.length = 0;
      for (const k of Object.keys(sigs)) delete sigs[k];
      void ensureMap();
    }
    render();
  }

  async function refreshLive(): Promise<void> {
    try {
      await pollLive();
    } catch (err) {
      if (session.active) setStatus(`${(err as Error).message} (retrying)`, "warn");
    }
  }

  function scheduleLive(stamp: number): void {
    if (liveTimer !== null) clearTimeout(liveTimer);
    liveTimer = setTimeout(async () => {
      liveTimer = null;
      if (!session.isCurrent(stamp) || !liveCreds) return;
      const base = liveCreds.base;
      try {
        await pollLive();
        if (session.isCurrent(stamp)) setStatus(`Live · ${base.replace(/^https?:\/\//, "")}`, "good");
      } catch (err) {
        if (session.isCurrent(stamp)) setStatus(`${(err as Error).message} (retrying)`, "warn");
      }
      if (session.isCurrent(stamp)) scheduleLive(stamp);
    }, 2500);
  }

  /** Disconnect: abort everything in flight, forget the token, and wipe the private panels. */
  function stopLive(): void {
    session.end();
    if (liveTimer !== null) clearTimeout(liveTimer);
    liveTimer = null;
    liveMap?.stop();
    liveMap = null;
    liveFrame = null;
    liveCreds = null;
    livePortal = null;
    tokenEl.value = "";
    binding.reset();
    connectBtn.textContent = "Connect";
    clearPanels();
  }

  async function connectLive(): Promise<void> {
    if (liveCreds) {
      stopLive();
      setStatus("Disconnected.");
      render();
      return;
    }
    if (connectBtn.disabled) return;
    let base: string;
    try {
      base = normalizeServerUrl(serverEl.value);
    } catch (err) {
      return setStatus((err as Error).message, "bad");
    }
    const token = tokenEl.value.trim();
    if (token.length < 16) return setStatus("Paste the owner bearer token the server printed (16+ characters).", "bad");
    connectBtn.disabled = true;
    setStatus("Connecting…");
    const stamp = session.begin();
    liveCreds = { base, token };
    try {
      await pollLive();
      if (!session.isCurrent(stamp)) return;
      connectBtn.textContent = "Disconnect";
      setStatus(`Live · ${base.replace(/^https?:\/\//, "")}`, "good");
      scheduleLive(stamp);
      const mapFeed = new LiveTown(
        base,
        (f) => {
          if (!session.isCurrent(stamp)) return;
          liveFrame = f;
          if (mode === "live") feedMap(f, 2000);
        },
        () => undefined,
      );
      liveMap = mapFeed;
      mapFeed.start().catch(() => {
        if (session.isCurrent(stamp)) setStatus("Owner portal connected; public map feed unavailable.", "warn");
      });
      render();
    } catch (err) {
      if (session.isCurrent(stamp)) {
        session.end();
        liveCreds = null;
        livePortal = null;
        setStatus((err as Error).message, "bad");
      }
    } finally {
      connectBtn.disabled = false;
    }
  }

  function setMode(next: Mode): void {
    if (next === mode) return;
    mode = next;
    if (visible) local.setSuspended(mode === "live");
    modeLocalBtn.setAttribute("aria-checked", String(mode === "local"));
    modeLiveBtn.setAttribute("aria-checked", String(mode === "live"));
    localCtl.hidden = mode !== "local";
    liveCtl.hidden = mode !== "live";
    for (const k of Object.keys(sigs)) delete sigs[k];
    if (mode === "local") {
      stopLive();
      businessId = selectEl.value;
      local.takeSeat(businessId);
      setStatus("Local owner: you coach this business's Tico.");
      void ensureMap();
    } else {
      // Suggest the God View's server, but never swap it out from under a typed token.
      const suggested = OwnerTokenBinding.serverOnOpen(serverEl.value, hooks.defaultServer(), tokenEl.value);
      if (suggested !== serverEl.value) serverEl.value = suggested;
      setStatus("Paste your owner token to connect.");
      clearPanels();
    }
    render();
  }

  // ---------------------------------------------------------------- wiring

  modeLocalBtn.addEventListener("click", () => setMode("local"));
  modeLiveBtn.addEventListener("click", () => setMode("live"));
  connectBtn.addEventListener("click", () => void connectLive());
  tokenEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !liveCreds && !connectBtn.disabled) void connectLive();
  });
  tokenEl.addEventListener("input", () => binding.tokenTyped(tokenEl.value, serverEl.value));
  serverEl.addEventListener("input", () => {
    // A token is only ever sent to the server it was typed for.
    if (binding.serverChanged(tokenEl.value, serverEl.value)) {
      tokenEl.value = "";
      setStatus("Server changed: paste the owner token for this server.", "warn");
    }
  });
  selectEl.addEventListener("change", () => open(selectEl.value));
  priceEl.addEventListener("input", () => (priceVal.textContent = `${Number(priceEl.value).toFixed(2)}×`));
  priceEl.addEventListener("change", () => {
    const v = accept(priceEl, parsePriceIndex(priceEl.value));
    if (v !== null) void act({ type: "set_business_pricing", priceIndex: v }, `Prices set to ${v.toFixed(2)}×.`);
  });
  orderBtn.addEventListener("click", () => {
    const units = accept(orderUnits, parseOrderUnits(orderUnits.value));
    if (units !== null) void act({ type: "order_wholesale", units }, `Ordered ${count(units)} units; the truck comes up OR-82.`);
  });
  hireBtn.addEventListener("click", () => {
    const hire = accept(tempCount, parseTempHire(tempCount.value, tempDays.value));
    if (hire) void act({ type: "hire_temp_staff", count: hire.count, days: hire.days }, `Booked ${hire.count} temp staff.`);
  });
  repairBtn.addEventListener("click", () => void act({ type: "repair_equipment" }, "Repaired."));
  drawBtn.addEventListener("click", () => {
    const amount = accept(creditAmt, parseCreditAmount(creditAmt.value));
    if (amount !== null) void act({ type: "draw_credit", amount }, `Drew ${money(amount)} from STCU.`, amount);
  });
  repayBtn.addEventListener("click", () => {
    const amount = accept(creditAmt, parseCreditAmount(creditAmt.value));
    if (amount !== null) void act({ type: "repay_credit", amount }, `Repaid ${money(amount)} to STCU.`, amount);
  });
  for (const el of [creditAmt, orderUnits]) el.addEventListener("input", () => el.removeAttribute("aria-invalid"));

  local.onFrame((f) => {
    if (!visible || mode !== "local") return;
    feedMap(f, local.speed.intervalMs);
    render();
  });

  /**
   * A business picked inside My Business (mini-map, citizen drawer). In Live Token mode the token
   * is for one business only, so this never switches away (or drops the live session).
   */
  function openFromView(id: string): void {
    if (mode === "live") {
      if (id !== businessId) setStatus("Live Token mode shows only the business your token is for.", "warn");
      return;
    }
    open(id);
  }

  function open(id: string): void {
    if (mode === "live") setMode("local");
    if (!independents.some((b) => b.id === id)) return;
    businessId = id;
    selectEl.value = id;
    for (const k of Object.keys(sigs)) delete sigs[k];
    drawer.hidden = true;
    opsResult.textContent = "";
    local.takeSeat(id);
    local.publish();
    // Frame the new storefront at once (also when the map is already mounted).
    if (surface) centerOn(id);
    void ensureMap();
    render();
  }

  return {
    show() {
      visible = true;
      local.setSuspended(mode === "live");
      overlay?.resume();
      if (mode === "local" && local.seat?.businessId !== businessId) local.takeSeat(businessId);
      void ensureMap().then(() => {
        surface?.resize();
        overlay?.resize();
        const f = frame();
        if (f && overlay) overlay.setFrame(f, 0, true);
      });
      for (const k of Object.keys(sigs)) delete sigs[k];
      render();
      if (mode === "local") setStatus(local.seat ? "Local owner: you coach this business's Tico." : "");
    },
    hide() {
      visible = false;
      drawer.hidden = true;
      overlay?.pause();
    },
    open,
    openLive(origin, requestedId) {
      if (mode !== "live") {
        serverEl.value = OwnerTokenBinding.serverOnOpen(serverEl.value, origin, tokenEl.value);
        setMode("live");
      }
      if (requestedId && liveCreds && requestedId !== businessId) {
        setStatus("Your live owner session is for a different business. Disconnect to switch.", "warn");
      }
    },
    isLive: () => mode === "live",
    surface: () => surface,
    overlay: () => overlay,
    remountCanvas,
  };
}

export { longDate };
