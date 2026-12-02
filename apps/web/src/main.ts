import {
  CityKernel,
  ScriptedGarageAgent,
  ScriptedSupplierAgent,
  runAgentTurn,
  stepAlongRoads,
  type BenchmarkMetrics,
  type LateDeliveryStrategy,
  type Point,
  type WorldEvent,
  type WorldState,
} from "@tico-town/kernel";
import { BANNER_TONES, MAP_H, MAP_W, drawMap, resetTweens } from "./map.js";
import { initMarketView } from "./marketView.js";
import { initJoseph } from "./joseph/app.js";

const garageSection = document.getElementById("garage-mode")!;

const canvas = document.getElementById("map-canvas") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const dpr = window.devicePixelRatio || 1;
canvas.width = MAP_W * dpr;
canvas.height = MAP_H * dpr;
ctx.scale(dpr, dpr);

const clockEl = document.getElementById("clock")!;
const btnPlay = document.getElementById("btn-play") as HTMLButtonElement;
const btnStep = document.getElementById("btn-step") as HTMLButtonElement;
const btnAccept = document.getElementById("btn-accept") as HTMLButtonElement;
const btnDelay = document.getElementById("btn-delay") as HTMLButtonElement;
const btnReset = document.getElementById("btn-reset") as HTMLButtonElement;
const btnExport = document.getElementById("btn-export") as HTMLButtonElement;
const policySelect = document.getElementById("policy-select") as HTMLSelectElement;
const autoDriverCheckbox = document.getElementById("auto-driver") as HTMLInputElement;
const replaySlider = document.getElementById("replay-slider") as HTMLInputElement;
const replayCounter = document.getElementById("replay-counter")!;

const garageCashEl = document.getElementById("garage-cash")!;
const statBatteriesEl = document.getElementById("stat-batteries")!;
const statOpenRepairsEl = document.getElementById("stat-open-repairs")!;
const statDriverCashEl = document.getElementById("stat-driver-cash")!;
const statBlockedEl = document.getElementById("stat-blocked")!;
const repairListEl = document.getElementById("repair-list")!;
const eventListEl = document.getElementById("event-list")!;
const reportProfitEl = document.getElementById("report-profit")!;
const reportRepairsEl = document.getElementById("report-repairs")!;
const reportDemandEl = document.getElementById("report-demand")!;
const priceSlider = document.getElementById("price-slider") as HTMLInputElement;
const priceValueEl = document.getElementById("price-value")!;

const PLAYER = "driver-player";
const OWNER = "harbor-owner";

const garageAgent = new ScriptedGarageAgent();
const supplierAgent = new ScriptedSupplierAgent();

let kernel = CityKernel.createHarborFlats(1);
interface HistoryFrame {
  state: WorldState;
  eventCount: number;
  metrics: BenchmarkMetrics;
}

let history: HistoryFrame[] = [];
let scrubbingIndex: number | null = null;
let timer: number | null = null;
/** Tile the van steers toward after a map click (two tiles per tick, like auto-drive). */
let waypoint: Point | null = null;
let hoverTile: Point | null = null;
let view: { state: WorldState; banner: WorldEvent | null } | null = null;

function formatClock(totalMinutes: number): string {
  const hrs = Math.floor(totalMinutes / 60) % 24;
  const mins = totalMinutes % 60;
  return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}`;
}

function snapshot(): HistoryFrame {
  return {
    state: kernel.getState(),
    eventCount: kernel.getEvents().length,
    metrics: kernel.getMetrics(),
  };
}

function resetWorld(): void {
  stopLoop();
  const strategy = policySelect.value as LateDeliveryStrategy;
  kernel = CityKernel.createHarborFlats(1, { lateDeliveryStrategy: strategy }, { enableDynamicCitizens: true });
  runAgentTurn(kernel, [garageAgent, supplierAgent]);
  history = [snapshot()];
  scrubbingIndex = null;
  waypoint = null;
  resetTweens();
  render();
}

function stepSimulation(): void {
  scrubbingIndex = null;
  const current = kernel.getState();

  if (autoDriverCheckbox.checked && current.driver.activeJobId === null) {
    const openJob = current.jobs.find((j) => j.status === "open");
    if (openJob) {
      const res = kernel.applyAction(PLAYER, {
        type: "accept_delivery_job",
        jobId: openJob.id,
        driverId: PLAYER,
      });
      if (res.accepted) waypoint = null;
    }
  }

  for (let i = 0; i < 2; i++) {
    if (!stepTowardWaypoint()) break;
  }
  kernel.tick(5);
  runAgentTurn(kernel, [garageAgent, supplierAgent]);
  history.push(snapshot());
  render();
}

function stopLoop(): void {
  if (timer !== null) {
    window.clearInterval(timer);
    timer = null;
    btnPlay.textContent = "Play";
  }
}

function togglePlay(): void {
  if (timer !== null) {
    stopLoop();
  } else {
    btnPlay.textContent = "Pause";
    timer = window.setInterval(stepSimulation, 650);
  }
}

/** One road-grid step for the player's van; off-map moves are ignored, not sent. */
function moveDriver(dx: -1 | 0 | 1, dy: -1 | 0 | 1): boolean {
  const { driver, map } = kernel.getState();
  const x = driver.position.x + dx;
  const y = driver.position.y + dy;
  if (x < 0 || y < 0 || x >= map.width || y >= map.height) return false;
  return kernel.applyAction(PLAYER, { type: "move_driver", dx, dy }).accepted;
}

function stepTowardWaypoint(): boolean {
  if (!waypoint) return false;
  const state = kernel.getState();
  const activeJob = state.jobs.find((j) => j.id === state.driver.activeJobId);
  if (activeJob && activeJob.delayMinutes > 0) return false;
  const next = stepAlongRoads(state.map, state.driver.position, waypoint);
  const dx = Math.sign(next.x - state.driver.position.x) as -1 | 0 | 1;
  const dy = Math.sign(next.y - state.driver.position.y) as -1 | 0 | 1;
  if (dx === 0 && dy === 0) {
    waypoint = null;
    return false;
  }
  if (!moveDriver(dx, dy)) return false;
  const after = kernel.getState().driver.position;
  if (after.x === waypoint.x && after.y === waypoint.y) waypoint = null;
  return true;
}

/** Applies a player action outside the tick loop and records a scrubber frame. */
function playerAct(act: () => void): void {
  if (scrubbingIndex !== null) return;
  act();
  history.push(snapshot());
  render();
}

function loop(now: number): void {
  if (view && !garageSection.hidden) drawMap(ctx, view.state, { banner: view.banner, waypoint, hover: hoverTile }, now);
  requestAnimationFrame(loop);
}

function render(): void {
  const frame = scrubbingIndex !== null ? history[scrubbingIndex] : null;
  const state = frame ? frame.state : kernel.getState();
  const metrics = frame ? frame.metrics : kernel.getMetrics();
  const allEvents = kernel.getEvents();
  const events = frame ? allEvents.slice(0, frame.eventCount) : allEvents;

  clockEl.textContent = formatClock(state.minute);
  garageCashEl.textContent = `$${state.garage.cash}`;
  statBatteriesEl.textContent = String(state.garage.batteries);
  const pending = (r: WorldState["garage"]["repairs"][number]) =>
    r.status === "booked" || r.status === "rescheduled" || r.status === "in_progress" || r.status === "needs_owner";
  statOpenRepairsEl.textContent = String(state.garage.repairs.filter(pending).length);
  statDriverCashEl.textContent = `$${state.driver.cash}`;
  statBlockedEl.textContent = String(metrics.invalidActionsBlocked);

  const openJob = state.jobs.find((j) => j.status === "open");
  const activeJob = state.jobs.find((j) => j.id === state.driver.activeJobId && j.status !== "completed");
  btnAccept.disabled = scrubbingIndex !== null || !openJob || state.driver.activeJobId !== null;
  btnDelay.disabled = scrubbingIndex !== null || !activeJob;

  replaySlider.max = String(Math.max(0, history.length - 1));
  replaySlider.value = String(scrubbingIndex ?? history.length - 1);
  replayCounter.textContent =
    scrubbingIndex === null ? `Live (${history.length - 1})` : `Tick ${scrubbingIndex} / ${history.length - 1}`;

  const profit = metrics.repairRevenue - metrics.operatingSpend;
  reportProfitEl.textContent = `${profit < 0 ? "-" : ""}$${Math.abs(profit)}`;
  reportProfitEl.className = profit < 0 ? "bad" : "good";
  reportRepairsEl.textContent = String(metrics.repairsCompleted);
  reportDemandEl.textContent = `${metrics.citizenBookings} booked · ${metrics.citizensPricedOut} priced out`;
  if (document.activeElement !== priceSlider) priceSlider.value = String(state.garage.policy.repairPrice);
  priceValueEl.textContent = `$${priceSlider.value}`;
  priceSlider.disabled = scrubbingIndex !== null;

  // Open repairs first (soonest due), then the latest finished ones.
  const repairs = [
    ...state.garage.repairs.filter(pending).sort((a, b) => a.dueAtMinute - b.dueAtMinute),
    ...state.garage.repairs.filter((r) => !pending(r)).reverse(),
  ].slice(0, 6);
  repairListEl.replaceChildren();
  for (const repair of repairs) {
    const li = document.createElement("li");
    const name = document.createElement("strong");
    name.textContent = repair.customerName;
    const badge = document.createElement("span");
    badge.className = `badge ${repair.status}`;
    badge.textContent = repair.status;
    li.append(name, ` · Due ${formatClock(repair.dueAtMinute)} `, badge);
    repairListEl.appendChild(li);
  }

  eventListEl.replaceChildren();
  for (const ev of [...events].reverse().slice(0, 25)) {
    const li = document.createElement("li");
    li.textContent = `[${formatClock(ev.minute)}] ${ev.summary}`;
    eventListEl.appendChild(li);
  }

  const banner = [...events].reverse().find((e) => BANNER_TONES[e.type]) ?? null;
  view = { state, banner };
}

btnPlay.addEventListener("click", togglePlay);
btnStep.addEventListener("click", stepSimulation);
btnReset.addEventListener("click", resetWorld);
policySelect.addEventListener("change", resetWorld);

btnAccept.addEventListener("click", () => {
  const openJob = kernel.getState().jobs.find((j) => j.status === "open");
  if (!openJob) return;
  playerAct(() => {
    const res = kernel.applyAction(PLAYER, { type: "accept_delivery_job", jobId: openJob.id, driverId: PLAYER });
    if (res.accepted) waypoint = null;
  });
});

const KEY_MOVES: Record<string, [-1 | 0 | 1, -1 | 0 | 1]> = {
  w: [0, -1],
  arrowup: [0, -1],
  s: [0, 1],
  arrowdown: [0, 1],
  a: [-1, 0],
  arrowleft: [-1, 0],
  d: [1, 0],
  arrowright: [1, 0],
};

window.addEventListener("keydown", (e) => {
  const move = KEY_MOVES[e.key.toLowerCase()];
  const typing = e.target instanceof Element && e.target.closest("input, select, textarea");
  if (!move || garageSection.hidden || e.metaKey || e.ctrlKey || e.altKey || typing) return;
  e.preventDefault();
  if (scrubbingIndex !== null) return;
  waypoint = null;
  playerAct(() => moveDriver(...move));
});

function tileAt(e: MouseEvent): Point {
  const rect = canvas.getBoundingClientRect();
  const { width, height } = (view?.state ?? kernel.getState()).map;
  return {
    x: Math.min(width - 1, Math.max(0, Math.floor(((e.clientX - rect.left) / rect.width) * width))),
    y: Math.min(height - 1, Math.max(0, Math.floor(((e.clientY - rect.top) / rect.height) * height))),
  };
}

canvas.addEventListener("click", (e) => {
  canvas.focus();
  if (scrubbingIndex !== null) return;
  waypoint = tileAt(e);
  playerAct(stepTowardWaypoint);
});
canvas.addEventListener("mousemove", (e) => (hoverTile = tileAt(e)));
canvas.addEventListener("mouseleave", () => (hoverTile = null));

priceSlider.addEventListener("input", () => (priceValueEl.textContent = `$${priceSlider.value}`));
priceSlider.addEventListener("change", () =>
  playerAct(() => kernel.applyAction(OWNER, { type: "set_repair_price", price: Number(priceSlider.value) })),
);

btnDelay.addEventListener("click", () => {
  const activeJobId = kernel.getState().driver.activeJobId;
  if (!activeJobId) return;
  kernel.forceLateDelivery(activeJobId, 45);
  runAgentTurn(kernel, [garageAgent, supplierAgent]);
  history.push(snapshot());
  render();
});

replaySlider.addEventListener("input", () => {
  stopLoop();
  const idx = Number(replaySlider.value);
  scrubbingIndex = idx === history.length - 1 ? null : idx;
  render();
});

btnExport.addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(kernel.exportReplay(), null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `tico-town-replay-${Date.now()}.json`;
  a.click();
  URL.revokeObjectURL(url);
});

resetWorld();
requestAnimationFrame(loop);

// Modes: Joseph, OR God View is the default; `#business`, `#market` and `#garage` open the others.
const market = initMarketView();
const entryUrl = new URL(window.location.href);
const joseph = initJoseph(entryUrl);
const tabs = {
  god: document.getElementById("tab-god")!,
  business: document.getElementById("tab-biz")!,
  market: document.getElementById("tab-market")!,
  garage: document.getElementById("tab-garage")!,
};
const sections = {
  god: document.getElementById("god-mode")!,
  business: document.getElementById("biz-mode")!,
  market: document.getElementById("market-mode")!,
  garage: garageSection,
};
type Mode = keyof typeof tabs;
const HASHES: Record<Mode, string> = { god: "", business: "#business", market: "#market", garage: "#garage" };

function setMode(mode: Mode): void {
  for (const key of Object.keys(tabs) as Mode[]) {
    tabs[key].setAttribute("aria-selected", String(key === mode));
    sections[key].hidden = key !== mode;
  }
  if (mode !== "garage") stopLoop();
  if (mode === "market") market.show();
  else market.hide();
  joseph.setMode(mode === "god" || mode === "business" ? mode : null);
  window.history.replaceState(null, "", HASHES[mode] || location.pathname + location.search);
}

joseph.onOpenBusiness(() => setMode("business"));
for (const key of Object.keys(tabs) as Mode[]) tabs[key].addEventListener("click", () => setMode(key));
const initial = (Object.keys(HASHES) as Mode[]).find((m) => HASHES[m] && HASHES[m] === entryUrl.hash) ?? "god";
setMode(initial);
