import {
  CityKernel,
  ScriptedGarageAgent,
  ScriptedSupplierAgent,
  runAgentTurn,
  type BenchmarkMetrics,
  type LateDeliveryStrategy,
  type WorldState,
} from "@tico-town/kernel";

const canvas = document.getElementById("map-canvas") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;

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
const statRepairsEl = document.getElementById("stat-repairs")!;
const statDriverCashEl = document.getElementById("stat-driver-cash")!;
const statBlockedEl = document.getElementById("stat-blocked")!;
const repairListEl = document.getElementById("repair-list")!;
const eventListEl = document.getElementById("event-list")!;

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
  kernel = CityKernel.createHarborFlats(1, { lateDeliveryStrategy: strategy });
  runAgentTurn(kernel, [garageAgent, supplierAgent]);
  history = [snapshot()];
  scrubbingIndex = null;
  render();
}

function stepSimulation(): void {
  scrubbingIndex = null;
  const current = kernel.getState();

  if (autoDriverCheckbox.checked && current.driver.activeJobId === null) {
    const openJob = current.jobs.find((j) => j.status === "open");
    if (openJob) {
      kernel.applyAction("driver-player", {
        type: "accept_delivery_job",
        jobId: openJob.id,
        driverId: "driver-player",
      });
    }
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

function drawMap(state: WorldState): void {
  const tileW = canvas.width / state.map.width;
  const tileH = canvas.height / state.map.height;

  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // Background block grass/asphalt
  ctx.fillStyle = "#111924";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Harbor water along top edge
  ctx.fillStyle = "#0b253a";
  ctx.fillRect(0, 0, canvas.width, tileH * 1.15);
  ctx.fillStyle = "#38bdf8";
  ctx.font = "12px ui-monospace, monospace";
  ctx.fillText("HARBOR WATERFRONT", 16, 22);

  // Subtle city grid
  ctx.strokeStyle = "#1e293b";
  ctx.lineWidth = 1;
  for (let x = 0; x <= state.map.width; x++) {
    ctx.beginPath();
    ctx.moveTo(x * tileW, 0);
    ctx.lineTo(x * tileW, canvas.height);
    ctx.stroke();
  }
  for (let y = 0; y <= state.map.height; y++) {
    ctx.beginPath();
    ctx.moveTo(0, y * tileH);
    ctx.lineTo(canvas.width, y * tileH);
    ctx.stroke();
  }

  // Main roads connecting garage, plaza, and supplier
  ctx.fillStyle = "#1f2937";
  ctx.fillRect(0, state.map.garageLocation.y * tileH + 8, canvas.width, tileH - 16);
  ctx.fillRect(state.map.supplierLocation.x * tileW + 8, tileH, tileW - 16, canvas.height - tileH);

  // Route dashed line if active job exists
  const activeJob = state.jobs.find((j) => j.id === state.driver.activeJobId);
  if (activeJob) {
    const target = state.driver.carryingOrderId ? activeJob.dropoff : activeJob.pickup;
    ctx.strokeStyle = activeJob.status === "late" ? "#f87171" : "#38bdf8";
    ctx.setLineDash([6, 6]);
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo((state.driver.position.x + 0.5) * tileW, (state.driver.position.y + 0.5) * tileH);
    ctx.lineTo((target.x + 0.5) * tileW, (target.y + 0.5) * tileH);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Draw Harbor Auto Garage
  const gx = state.map.garageLocation.x * tileW;
  const gy = state.map.garageLocation.y * tileH;
  ctx.fillStyle = "#1d4ed8";
  ctx.fillRect(gx - 12, gy - 12, tileW + 24, tileH + 24);
  ctx.strokeStyle = "#93c5fd";
  ctx.lineWidth = 2;
  ctx.strokeRect(gx - 12, gy - 12, tileW + 24, tileH + 24);
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 12px ui-sans-serif, sans-serif";
  ctx.fillText("Harbor Auto", gx - 6, gy + 16);
  ctx.font = "11px ui-monospace, monospace";
  ctx.fillText(`Bat: ${state.garage.batteries}`, gx - 6, gy + 36);

  // Draw Dockside Parts Supplier
  const sx = state.map.supplierLocation.x * tileW;
  const sy = state.map.supplierLocation.y * tileH;
  ctx.fillStyle = "#047857";
  ctx.fillRect(sx - 12, sy - 12, tileW + 24, tileH + 24);
  ctx.strokeStyle = "#6ee7b7";
  ctx.strokeRect(sx - 12, sy - 12, tileW + 24, tileH + 24);
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 12px ui-sans-serif, sans-serif";
  ctx.fillText("Dockside Parts", sx - 8, sy + 16);
  ctx.font = "11px ui-monospace, monospace";
  ctx.fillText(`Stock: ${state.supplier.batteries}`, sx - 8, sy + 36);

  // Draw Delivery Driver van
  const dx = (state.driver.position.x + 0.5) * tileW;
  const dy = (state.driver.position.y + 0.5) * tileH;
  ctx.beginPath();
  ctx.arc(dx, dy, 16, 0, Math.PI * 2);
  ctx.fillStyle = state.driver.carryingOrderId ? "#f59e0b" : "#e2e8f0";
  ctx.fill();
  ctx.strokeStyle = "#0f172a";
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.fillStyle = "#0f172a";
  ctx.font = "bold 11px ui-monospace, monospace";
  ctx.textAlign = "center";
  ctx.fillText(state.driver.carryingOrderId ? "BAT" : "VAN", dx, dy + 4);
  ctx.textAlign = "left";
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
  statRepairsEl.textContent = `${state.garage.repairs.filter((r) => r.status === "completed").length} / ${state.garage.repairs.length}`;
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

  repairListEl.innerHTML = "";
  for (const repair of state.garage.repairs) {
    const li = document.createElement("li");
    li.innerHTML = `<strong>${repair.customerName}</strong> · Due ${formatClock(repair.dueAtMinute)} <span class="badge ${repair.status}">${repair.status}</span>`;
    repairListEl.appendChild(li);
  }

  eventListEl.innerHTML = "";
  for (const ev of [...events].reverse().slice(0, 25)) {
    const li = document.createElement("li");
    li.textContent = `[${formatClock(ev.minute)}] ${ev.summary}`;
    eventListEl.appendChild(li);
  }

  drawMap(state);
}

btnPlay.addEventListener("click", togglePlay);
btnStep.addEventListener("click", stepSimulation);
btnReset.addEventListener("click", resetWorld);
policySelect.addEventListener("change", resetWorld);

btnAccept.addEventListener("click", () => {
  const openJob = kernel.getState().jobs.find((j) => j.status === "open");
  if (!openJob) return;
  kernel.applyAction("driver-player", {
    type: "accept_delivery_job",
    jobId: openJob.id,
    driverId: "driver-player",
  });
  history.push(snapshot());
  render();
});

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
