import {
  MarketKernel,
  WEATHERS,
  activeTemps,
  buildMarketObserverView,
  createScriptedMarketAgents,
  runMarketAgentTurn,
  type LeaderboardEntry,
  type MarketAgent,
  type MarketEventType,
  type MarketState,
  type Weather,
} from "@tico-town/kernel";
import {
  MARKET_H,
  MARKET_W,
  drawMarket,
  hitTestEntity,
  resetMarketTweens,
  type FeedEvent,
  type MarketObserverView,
  type Tone,
} from "./marketMap.js";

const SEED = 1;
const STEP_MINUTES = 5;
const PLAY_MS = 700;
const POLL_MS = 1500;
const FEED_SIZE = 40;

/** Each scale is a working economy: at least one supplier, stand, and courier. */
const SCALES: Record<string, string[] | undefined> = {
  "3": ["town-bulk-wholesale", "pier-dogs", "swiftwheel"],
  "6": ["suncrest-citrus", "town-bulk-wholesale", "frostline-ice", "sunny-squeeze", "pier-dogs", "swiftwheel"],
  "10": undefined,
};

const EVENT_TONES: Partial<Record<MarketEventType, Tone>> = {
  order_delivered: "good",
  citizen_purchase: "good",
  stockout: "warn",
  spoilage: "warn",
  order_cancelled: "bad",
  action_rejected: "bad",
};
/** Too frequent to headline the map. */
const QUIET_EVENTS = new Set<MarketEventType>(["citizen_purchase", "bid_placed", "message_sent"]);

interface Frame {
  state: MarketState;
  eventCount: number;
  leaderboard: LeaderboardEntry[];
}

interface RemoteSession {
  base: string;
  timer: number;
  inFlight: boolean;
  scene: MarketObserverView | null;
}

export interface MarketViewHandle {
  show(): void;
  hide(): void;
}

function clock(minute: number): string {
  return `T+${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

function money(value: number): string {
  return `${value < 0 ? "-" : ""}$${Math.abs(value).toFixed(2)}`;
}

/** Population line: the cohort population in macro markets, otherwise the citizens on the map. */
function citizensLabel(scene: MarketObserverView): string {
  const count = scene.population ?? scene.citizens.length;
  return `${count.toLocaleString("en-US")} citizens`;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** A tile on the 14×10 Tico Town map. */
const isTile = (v: unknown) =>
  isObj(v) && Number.isInteger(v.x) && Number.isInteger(v.y) && (v.x as number) >= 0 && (v.y as number) >= 0 &&
  (v.x as number) < 14 && (v.y as number) < 10;

/** Untrusted JSON from a remote server: check every field the renderer reads before accepting it. */
function isObserverView(v: unknown): v is MarketObserverView {
  if (!isObj(v) || !isNum(v.minute) || !(WEATHERS as readonly unknown[]).includes(v.weather)) return false;
  const { entities, transits, citizens, leaderboard } = v;
  if (![entities, transits, citizens, leaderboard].every(Array.isArray)) return false;
  const placed = new Set<string>();
  for (const e of entities as unknown[]) {
    if (
      !isObj(e) || !isStr(e.id) || !isStr(e.name) || !["supplier", "stand", "courier"].includes(e.type as string) ||
      !isTile(e.location) || !isNum(e.reputation) || !Array.isArray(e.listings) ||
      (e.status !== undefined && !["active", "suspended", "closed"].includes(e.status as string)) ||
      !e.listings.every((l: unknown) => isObj(l) && isStr(l.sku) && isNum(l.price))
    ) {
      return false;
    }
    placed.add(e.id);
  }
  return (
    // A van's route runs from the seller's tile to the buyer's tile, so both ends must be on the map.
    (transits as unknown[]).every(
      (t) =>
        isObj(t) && isStr(t.orderId) && isStr(t.courierId) && isStr(t.sellerId) && isStr(t.buyerId) &&
        placed.has(t.sellerId) && placed.has(t.buyerId) && isStr(t.sku) && isNum(t.quantity) && isNum(t.deliverAtMinute),
    ) &&
    (citizens as unknown[]).every((c) => isObj(c) && isStr(c.id) && isTile(c.position) && isNum(c.thirst) && isNum(c.hunger)) &&
    (v.population === undefined || isNum(v.population)) &&
    (leaderboard as unknown[]).every(
      (r) =>
        isObj(r) && isNum(r.rank) && isStr(r.entityId) && isStr(r.name) && isStr(r.type) && isNum(r.reputation) &&
        isNum(r.deliveriesCompleted),
    )
  );
}

export function initMarketView(): MarketViewHandle {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const canvas = $<HTMLCanvasElement>("mk-canvas");
  const ctx = canvas.getContext("2d")!;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = MARKET_W * dpr;
  canvas.height = MARKET_H * dpr;
  ctx.scale(dpr, dpr);

  const clockEl = $("mk-clock");
  const btnPlay = $<HTMLButtonElement>("mk-play");
  const btnStep = $<HTMLButtonElement>("mk-step");
  const btnReset = $<HTMLButtonElement>("mk-reset");
  const btnExport = $<HTMLButtonElement>("mk-export");
  const weatherSelect = $<HTMLSelectElement>("mk-weather");
  const scaleSelect = $<HTMLSelectElement>("mk-scale");
  const macroToggle = $<HTMLInputElement>("mk-macro");
  const slider = $<HTMLInputElement>("mk-replay");
  const counter = $("mk-replay-counter");
  const serverInput = $<HTMLInputElement>("mk-server");
  const btnConnect = $<HTMLButtonElement>("mk-connect");
  const statusEl = $("mk-status");
  const boardHead = $("mk-board-metric");
  const boardBody = $("mk-board");
  const inspectorTitle = $("mk-inspector-title");
  const inspectorBody = $("mk-inspector");
  const feedEl = $("mk-feed");

  let kernel: MarketKernel;
  let agents: MarketAgent[] = [];
  let history: Frame[] = [];
  let scrub: number | null = null;
  let timer: number | null = null;
  let selectedId: string | null = null;
  let visible = false;
  let remote: RemoteSession | null = null;
  let view: { scene: MarketObserverView; banner: FeedEvent | null } | null = null;
  const transitStarts = new Map<string, number>();

  const snapshot = (): Frame => ({
    state: kernel.getState(),
    eventCount: kernel.getEvents().length,
    leaderboard: kernel.getLeaderboard(),
  });

  function stopLoop(): void {
    if (timer !== null) window.clearInterval(timer);
    timer = null;
    btnPlay.textContent = "Play";
  }

  function reset(): void {
    stopLoop();
    kernel = MarketKernel.createTicoTown(SEED, {
      weather: weatherSelect.value as Weather,
      entityIds: SCALES[scaleSelect.value],
      // Stress / Macro: bills, credit, receivables, capacity, and 12,000 cohort citizens.
      ...(macroToggle.checked ? { enableMacro: true } : {}),
    });
    agents = createScriptedMarketAgents(kernel.getState());
    runMarketAgentTurn(kernel, agents);
    history = [snapshot()];
    scrub = null;
    transitStarts.clear();
    resetMarketTweens();
    render();
  }

  function step(): void {
    if (remote) return;
    scrub = null;
    kernel.tick(STEP_MINUTES);
    runMarketAgentTurn(kernel, agents);
    history.push(snapshot());
    render();
  }

  function localFeed(frame: Frame): Array<FeedEvent & { type: MarketEventType }> {
    return kernel
      .getEvents()
      .slice(0, frame.eventCount)
      .slice(-FEED_SIZE)
      .reverse()
      .map((e) => ({ minute: e.minute, summary: e.summary, tone: EVENT_TONES[e.type] ?? "info", type: e.type }));
  }

  function render(): void {
    let scene: MarketObserverView | null;
    let feed: FeedEvent[];
    let banner: FeedEvent | null;
    let frame: Frame | null = null;
    if (remote) {
      // The server publishes snapshots, not events; don't guess events from snapshot diffs.
      scene = remote.scene;
      feed = [];
      banner = null;
    } else {
      frame = history[scrub ?? history.length - 1];
      scene = buildMarketObserverView(frame.state, frame.leaderboard);
      const events = localFeed(frame);
      feed = events;
      banner = events.find((e) => !QUIET_EVENTS.has(e.type)) ?? null;
    }

    const local = remote === null;
    for (const control of [btnPlay, btnStep, btnReset, btnExport, weatherSelect, scaleSelect, macroToggle, slider]) control.disabled = !local;
    slider.max = String(Math.max(0, history.length - 1));
    slider.value = String(scrub ?? history.length - 1);
    counter.textContent = !local ? "Live server" : scrub === null ? `Live (${history.length - 1})` : `Tick ${scrub} / ${history.length - 1}`;
    boardHead.textContent = local ? "Net Profit" : "Deliveries / Listings";

    if (!scene) {
      view = null;
      clockEl.textContent = "--:--";
      boardBody.replaceChildren();
      renderInspector(null, null);
      renderFeed(feed);
      return;
    }

    const live = new Set(scene.transits.map((t) => t.orderId));
    for (const id of transitStarts.keys()) if (!live.has(id)) transitStarts.delete(id);
    for (const t of scene.transits) if (!transitStarts.has(t.orderId)) transitStarts.set(t.orderId, scene.minute);
    if (selectedId && !scene.entities.some((e) => e.id === selectedId)) selectedId = null;

    clockEl.textContent = `${clock(scene.minute)} · ${scene.weather.replace("_", " ")} · ${citizensLabel(scene)}`;
    renderBoard(scene, frame);
    renderInspector(scene, frame);
    renderFeed(feed);
    view = { scene, banner };
  }

  function renderBoard(scene: MarketObserverView, frame: Frame | null): void {
    const rows = scene.leaderboard.map((r) => {
      const tr = el("tr");
      if (r.entityId === selectedId) tr.className = "selected";
      tr.tabIndex = 0;
      let metric: HTMLElement;
      if (frame) {
        const net = frame.leaderboard.find((l) => l.entityId === r.entityId)?.netProfit ?? 0;
        metric = el("td", money(net), net < 0 ? "num bad" : "num good");
      } else {
        const entity = scene.entities.find((e) => e.id === r.entityId);
        const listings = entity?.listings.map((l) => `${l.sku} $${l.price.toFixed(2)}`).join(", ");
        metric = el("td", r.type === "courier" ? `${r.deliveriesCompleted} ${r.deliveriesCompleted === 1 ? "delivery" : "deliveries"}` : listings || "—", "num");
      }
      const name = el("td", r.name);
      const status = scene.entities.find((e) => e.id === r.entityId)?.status;
      if (status && status !== "active") name.append(el("span", status.toUpperCase(), `badge ${status}`));
      tr.append(el("td", String(r.rank)), name, el("td", r.type, `type ${r.type}`), el("td", String(Math.round(r.reputation)), "num"), metric);
      const select = () => {
        selectedId = selectedId === r.entityId ? null : r.entityId;
        render();
      };
      tr.addEventListener("click", select);
      tr.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          select();
        }
      });
      return tr;
    });
    boardBody.replaceChildren(...rows);
  }

  function renderInspector(scene: MarketObserverView | null, frame: Frame | null): void {
    const entity = scene?.entities.find((e) => e.id === selectedId);
    if (!scene || !entity) {
      inspectorTitle.textContent = "Inspector";
      inspectorBody.replaceChildren(el("p", "Click a business on the map or leaderboard.", "hint"));
      return;
    }
    inspectorTitle.textContent = entity.name;
    const rows: Array<[string, string]> = [
      ["Type", entity.type],
      ...(entity.status ? ([["Status", entity.status.toUpperCase()]] as Array<[string, string]>) : []),
      ["Location", `(${entity.location.x}, ${entity.location.y})`],
      ["Reputation", String(Math.round(entity.reputation))],
    ];
    const full = frame?.state.entities.find((e) => e.id === entity.id);
    if (full) {
      rows.push(
        ["Cash", money(full.cash)],
        ["Net profit", money(full.revenue - full.spend)],
        ["Inventory", Object.entries(full.inventory).filter(([, n]) => n).map(([sku, n]) => `${sku} ${n}`).join(", ") || "—"],
        [
          "Listings",
          Object.values(full.listings)
            .map((l) => `${l.sku} $${l.price.toFixed(2)}${l.active ? "" : " (paused)"}`)
            .join(", ") || "—",
        ],
        ["Deliveries", String(full.deliveriesCompleted)],
        ["Stockouts / spoilage", `${full.stockoutCount} / ${full.spoilageCount}`],
        ...moneyRows(frame!.state, full.id),
      );
    } else {
      const board = scene.leaderboard.find((r) => r.entityId === entity.id);
      rows.push(
        ["Public listings", entity.listings.map((l) => `${l.sku} $${l.price.toFixed(2)}`).join(", ") || "—"],
        ["In transit", String(scene.transits.filter((t) => t.courierId === entity.id || t.buyerId === entity.id).length)],
        ["Deliveries", String(board?.deliveriesCompleted ?? 0)],
      );
    }
    const dl = el("dl", undefined, "inspector");
    for (const [k, v] of rows) dl.append(el("dt", k), el("dd", v));
    inspectorBody.replaceChildren(dl);
  }

  /** Local simulation only (the owner's own view): bills, fraud, credit, and receivables for one business. */
  function moneyRows(state: MarketState, id: string): Array<[string, string]> {
    const rows: Array<[string, string]> = [];
    const billing = state.billing;
    if (billing) {
      const unpaid = billing.bills.filter((b) => b.payerId === id && (b.status === "open" || b.status === "overdue"));
      const due = unpaid.reduce((sum, b) => sum + b.amount + b.lateFeesAccrued, 0);
      const overdue = unpaid.filter((b) => b.status === "overdue").length;
      const stats = billing.stats[id];
      rows.push(["Bills", `${unpaid.length} unpaid · ${money(due)} due${overdue ? ` · ${overdue} overdue` : ""}`]);
      if (stats) rows.push(["Fake invoices", `${stats.fakesCaught} caught · ${stats.fakesPaid} paid of ${stats.fakesReceived}`]);
    }
    const finance = state.finance;
    const line = finance?.credit[id];
    if (finance && line) {
      const open = finance.receivables.filter((r) => r.creditorId === id && r.status !== "paid" && r.status !== "written_off");
      rows.push(
        ["Credit owed", `${money(line.principal)}${line.frozen ? " (frozen)" : ""}`],
        ["Receivables", `${open.length} open · ${money(open.reduce((sum, r) => sum + r.amount, 0))}`],
      );
    }
    const cap = state.capacity?.stands[id];
    if (cap) rows.push(["Staff / equipment", `${cap.staffPresent + activeTemps(cap, state.minute)} staff · ${cap.equipment}`]);
    return rows;
  }

  function renderFeed(feed: FeedEvent[]): void {
    if (remote) {
      feedEl.replaceChildren(el("li", "Watching live server — snapshot polling active. Events stay on the server's replay."));
      return;
    }
    feedEl.replaceChildren(...feed.slice(0, FEED_SIZE).map((e) => el("li", `[${clock(e.minute)}] ${e.summary}`, e.tone)));
  }

  function setStatus(message: string, tone: Tone | "muted"): void {
    statusEl.textContent = message;
    statusEl.className = `status ${tone}`;
  }

  async function poll(session: RemoteSession): Promise<void> {
    if (session.inFlight) return;
    session.inFlight = true;
    try {
      const res = await fetch(`${session.base}/api/state`, { cache: "no-store", signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body: unknown = await res.json();
      if (!isObserverView(body)) throw new Error("not a Tico Town /api/state response");
      if (remote !== session) return;
      session.scene = body;
      // Remote weather shows here and on the clock; the weather selector stays on the local simulation.
      setStatus(`Live · ${body.entities.length} businesses · ${clock(body.minute)} · ${body.weather.replace("_", " ")}`, "good");
    } catch (err) {
      if (remote !== session) return;
      const reason = err instanceof Error ? (err.name === "TimeoutError" ? "timed out" : err.message) : String(err);
      setStatus(`Live server error (${reason}); retrying…`, "bad");
    } finally {
      session.inFlight = false;
    }
    if (remote === session) render();
  }

  function disconnect(): void {
    if (!remote) return;
    window.clearInterval(remote.timer);
    remote = null;
    btnConnect.textContent = "Connect";
    serverInput.disabled = false;
    setStatus("Local simulation", "muted");
    resetMarketTweens();
    transitStarts.clear();
    render();
  }

  function connect(): void {
    let url: URL;
    try {
      url = new URL(serverInput.value.trim());
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
    } catch {
      setStatus("Enter an http(s) URL, e.g. http://localhost:8787", "bad");
      return;
    }
    stopLoop();
    const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
    const session: RemoteSession = { base, timer: 0, inFlight: false, scene: null };
    session.timer = window.setInterval(() => void poll(session), POLL_MS);
    remote = session;
    btnConnect.textContent = "Disconnect";
    serverInput.disabled = true;
    selectedId = null;
    resetMarketTweens();
    transitStarts.clear();
    setStatus(`Connecting to ${base}…`, "info");
    render();
    void poll(session);
  }

  function loop(now: number): void {
    if (visible) {
      if (view) {
        drawMarket(ctx, view.scene, { banner: view.banner, selectedId, transitStarts }, now);
      } else {
        ctx.fillStyle = "#101822";
        ctx.fillRect(0, 0, MARKET_W, MARKET_H);
        ctx.fillStyle = "#8ea0b8";
        ctx.font = "600 14px ui-sans-serif, system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("Waiting for the live server…", MARKET_W / 2, MARKET_H / 2);
      }
    }
    requestAnimationFrame(loop);
  }

  btnPlay.addEventListener("click", () => {
    if (timer !== null) return stopLoop();
    btnPlay.textContent = "Pause";
    timer = window.setInterval(step, PLAY_MS);
  });
  btnStep.addEventListener("click", step);
  btnReset.addEventListener("click", reset);
  weatherSelect.addEventListener("change", reset);
  scaleSelect.addEventListener("change", reset);
  macroToggle.addEventListener("change", reset);
  slider.addEventListener("input", () => {
    stopLoop();
    const idx = Number(slider.value);
    scrub = idx === history.length - 1 ? null : idx;
    render();
  });
  btnExport.addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(kernel.exportReplay(), null, 2)], { type: "application/json" });
    const href = URL.createObjectURL(blob);
    const a = el("a");
    a.href = href;
    // The mode comes from the run itself, so a macro replay never saves under a standard name.
    const mode = kernel.financeEnabled ? "macro" : "standard";
    a.download = `tico-town-market-${mode}-seed${SEED}-${scaleSelect.value}e-${weatherSelect.value}.json`;
    a.click();
    URL.revokeObjectURL(href);
  });
  btnConnect.addEventListener("click", () => (remote ? disconnect() : connect()));
  serverInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !remote) connect();
  });
  canvas.addEventListener("click", (e) => {
    if (!view) return;
    const rect = canvas.getBoundingClientRect();
    const id = hitTestEntity(view.scene, ((e.clientX - rect.left) / rect.width) * MARKET_W, ((e.clientY - rect.top) / rect.height) * MARKET_H);
    selectedId = id === selectedId ? null : id;
    render();
  });

  reset();
  setStatus("Local simulation", "muted");
  requestAnimationFrame(loop);

  return {
    show() {
      visible = true;
    },
    hide() {
      visible = false;
      stopLoop();
    },
  };
}
