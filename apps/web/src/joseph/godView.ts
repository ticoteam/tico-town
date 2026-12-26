import { addDays, isTownPackId, townWeekdayOf, type TownPack, type TownPackId } from "@tico-town/kernel";
import { businessInspector, citizenCard, civicCard, moverCard, replayCitizenCard } from "./cards.js";
import { byId, clock12, count, fill, h, longDate, moneyShort, pct, sparklineSvg, titleCase, weekdayShort } from "./dom.js";
import { LiveSlot } from "./liveSession.js";
import { createMapSurface, type MapSurface } from "./mapView.js";
import { renderOrgFeed } from "./orgActivity.js";
import { TownOverlay, type Hit } from "./overlay.js";
import { ACTIVITY_COLORS, ACTIVITY_LEGEND, ATTRACTION_COLOR, CIVIC_COLOR, CREDIT_UNION_COLOR, LIGHT_COLORS, LIGHT_LABELS, TOURIST_COLOR, TRUCK_COLOR, placesCollection, type BizLight, type TownGeo } from "./townGeo.js";
import { DEFAULT_START, LiveTown, SEED_PRESETS, SPEEDS, citizenId, normalizeSeed, normalizeServerUrl, recordTrendPoint, type CitizenProfile, type FrameBusiness, type LocalTown, type TownFrame, type TownTrendPoint } from "./townSource.js";

type Selection = { type: "citizen"; idx: number } | { type: "business"; id: string } | { type: "civic"; id: string } | { type: "mover"; id: string; kind: string } | null;
type EventTab = "shock" | "citations" | "auctions" | "locks";

export function nextChiefJosephDays(pack: TownPack, date: string): { date: string; label: string } {
  const peaks = pack.economics.calendarEvents.events.filter((event) => /Chief Joseph/i.test(event.name)).map((event) => {
    let saturday = event.start;
    while (saturday < event.end && townWeekdayOf(saturday) !== "sa") saturday = addDays(saturday, 1);
    return { date: saturday, label: `${event.name} ${saturday.slice(0, 4)}` };
  });
  const firstEligibleDate = date < DEFAULT_START.date ? DEFAULT_START.date : addDays(date, 1);
  return peaks.find((peak) => peak.date >= firstEligibleDate) ?? peaks[0]!;
}

export function januaryFreeze(pack: TownPack): { date: string; minF: number } {
  const january = pack.weather.filter((row) => row[0].slice(5, 7) === "01");
  const snowy = january.filter((row) => row[2] <= 10 && row[4] > 0);
  const coldest = (snowy.length ? snowy : january).reduce((best, row) => row[2] < best[2] ? row : best);
  return { date: coldest[0], minF: coldest[2] };
}

export interface GodViewHandle {
  show(): void;
  hide(): void;
  /** The frame on screen right now (live or local). */
  current(): TownFrame | null;
  liveBase(): string | null;
  isConnecting(): boolean;
  connectTo(origin: string): Promise<void>;
  /** Swaps to the canvas renderer, as a lost WebGL context does. */
  remountCanvas(): Promise<void>;
}

export function initGodView(
  local: LocalTown,
  geo: TownGeo,
  hooks: {
    openMyBusiness: (id: string) => void;
    placeName: (b: string | null) => string;
    onSwitchTown?: (packId: TownPackId, seed: number) => void;
    onSeedChange?: (seed: number) => void;
  },
): GodViewHandle {
  const homeView = {
    center: local.pack.meta.center as [number, number],
    zoom: local.pack.meta.id === "wallowa-county-or" ? 11.4 : 15.6,
    pitch: 35,
  };
  const mapEl = byId("god-map");
  const timeEl = byId("god-time");
  const dateEl = byId("god-date");
  const bannerEl = byId("god-banner");
  const eventsDrawerEl = byId("god-events-drawer");
  const pitchBtn = byId<HTMLButtonElement>("god-pitch");
  const recenterBtn = byId<HTMLButtonElement>("god-recenter");
  const basemapBtn = byId<HTMLButtonElement>("god-basemap");
  const rendererEl = byId("god-renderer");
  const legendEl = byId("god-legend");
  const playBtn = byId<HTMLButtonElement>("god-play");
  const speedsEl = byId("god-speeds");
  const jumpCjd = byId<HTMLButtonElement>("god-jump-cjd");
  const jumpFreeze = byId<HTMLButtonElement>("god-jump-freeze");
  const scrub = byId<HTMLInputElement>("god-scrub");
  const scrubLabel = byId("god-scrub-label");
  const serverInput = byId<HTMLInputElement>("god-server");
  const connectBtn = byId<HTMLButtonElement>("god-connect");
  const statusEl = byId("god-status");
  const packSelect = byId<HTMLSelectElement>("god-pack");
  const seedSelect = byId<HTMLSelectElement>("god-seed");
  const seedCustom = byId<HTMLInputElement>("god-seed-custom");
  const seedApplyBtn = byId<HTMLButtonElement>("god-seed-apply");
  const exportBtn = byId<HTMLButtonElement>("god-export-replay");
  const importBtn = byId<HTMLButtonElement>("god-import-replay");
  const importFile = byId<HTMLInputElement>("god-import-file");
  const replayErrorEl = byId("god-replay-error");
  const loadingEl = byId("god-loading");
  const loadingLabel = byId("god-loading-label");
  const loadingBar = byId("god-loading-bar");
  const kpisEl = byId("god-kpis");
  const trendsEl = byId("god-trends");
  const activityEl = byId("god-org-activity");
  const inspectorEl = byId("god-inspector");
  const dirEl = byId("god-dir");
  const dirCount = byId("god-dir-count");
  const searchEl = byId<HTMLInputElement>("god-search");
  const filterEl = byId<HTMLSelectElement>("god-filter");
  const sortEl = byId<HTMLSelectElement>("god-sort");

  let surface: MapSurface | null = null;
  let overlay: TownOverlay | null = null;
  /** The one live-server connection (a second Connect while one is pending is ignored). */
  const slot = new LiveSlot<LiveTown>();
  let live: LiveTown | null = null;
  let liveFrame: TownFrame | null = null;
  let liveTrend: TownTrendPoint[] = [];
  let scrubIdx: number | null = null;
  let selection: Selection = null;
  let activeEventTab: EventTab | null = null;
  let eventsSig = "";
  let liveProfile: { id: string; profile: CitizenProfile } | null = null;
  let profileRequest: { id: string; day: number; minute: number } | null = null;
  let localSort = sortEl.value;
  const privateSorts = [...sortEl.options].filter((option) => option.value === "profit" || option.value === "cash");
  let lightsSig = "";
  let activitySig = "";
  let pitched = true;
  let visible = true;

  function syncSeedControls(): void {
    packSelect.value = local.packId;
    const isPreset = (SEED_PRESETS as readonly number[]).includes(local.seed);
    if (isPreset) {
      seedSelect.value = String(local.seed);
      seedCustom.hidden = true;
      seedApplyBtn.hidden = true;
    } else {
      seedSelect.value = "custom";
      seedCustom.value = String(local.seed);
      seedCustom.hidden = false;
      seedApplyBtn.hidden = false;
    }
  }
  syncSeedControls();

  function clearReplayError(): void {
    replayErrorEl.hidden = true;
    fill(replayErrorEl);
  }

  function showReplayError(msg: string): void {
    replayErrorEl.hidden = false;
    fill(
      replayErrorEl,
      h("span", { text: msg }),
      h("button", { type: "button", class: "jv-x", "aria-label": "Dismiss error", onclick: clearReplayError, text: "×" }),
    );
    setStatus(msg, "bad");
  }

  // ---------------------------------------------------------------- map

  const lights = (f: TownFrame) => new Map<string, BizLight>(f.businesses.map((b) => [b.id, b.light]));

  // One observer for the map box, always resizing whichever surface is current.
  const resizer = new ResizeObserver(() => {
    surface?.resize();
    overlay?.resize();
  });
  resizer.observe(mapEl);
  let mountSeq = 0;

  async function mountSurface(prefer?: "maplibre" | "canvas"): Promise<void> {
    const seq = ++mountSeq;
    const f = current();
    const fc = placesCollection(geo.places, f ? lights(f) : new Map());
    surface?.destroy();
    surface = null;
    mapEl.replaceChildren();
    const s = await createMapSurface(mapEl, geo, fc, { ...homeView, pitch: pitched ? homeView.pitch : 0, onFatal: () => void mountSurface("canvas") }, prefer);
    if (seq !== mountSeq) {
      // A newer mount (e.g. a context loss mid-load) won; drop this one.
      s.destroy();
      return;
    }
    surface = s;
    rendererEl.textContent = s.kind === "maplibre" ? "MapLibre GL · offline vector" : "Canvas 2D · offline";
    rendererEl.title = s.kind === "maplibre" ? "WebGL map from the offline Town Pack" : "WebGL unavailable: projected canvas fallback";
    basemapBtn.disabled = s.kind !== "maplibre";
    basemapBtn.textContent = "Basemap: Offline";
    if (overlay) overlay.setSurface(s);
    else {
      overlay = new TownOverlay(s, geo, { streetLabels: true, businessLabels: true, weatherFx: true });
      if (!visible) overlay.pause();
    }
    s.onClick((x, y) => select(overlay!.hitTest(x, y)));
    const now = current();
    if (now) overlay.setFrame(now, 0, true);
  }

  pitchBtn.addEventListener("click", () => {
    pitched = !pitched;
    surface?.setPitch(pitched ? homeView.pitch : 0);
    pitchBtn.textContent = pitched ? "2.5D" : "Top-down";
  });
  recenterBtn.addEventListener("click", () => surface?.flyTo(homeView.center, homeView.zoom));
  basemapBtn.addEventListener("click", async () => {
    if (!surface || surface.kind !== "maplibre") return;
    const wantOnline = basemapBtn.textContent === "Basemap: Offline";
    basemapBtn.disabled = true;
    basemapBtn.textContent = wantOnline ? "Loading OpenFreeMap…" : "Basemap: Offline";
    const ok = await surface.setOnlineBasemap(wantOnline);
    basemapBtn.disabled = false;
    basemapBtn.textContent = wantOnline && ok ? "Basemap: OpenFreeMap" : "Basemap: Offline";
    if (wantOnline && !ok) setStatus("OpenFreeMap unreachable; staying on the offline map.", "warn");
    lightsSig = "";
  });

  // ---------------------------------------------------------------- legend

  const sw = (color: string, shape = "round") => {
    const el = h("i", { class: `jv-sw ${shape}` });
    el.style.setProperty("--c", color);
    return el;
  };
  fill(
    legendEl,
    h(
      "details",
      { open: window.innerWidth > 720 },
      h("summary", { text: "Legend" }),
      h(
        "div",
        { class: "jv-legend-grid" },
        ...ACTIVITY_LEGEND.map(([act, label]) => h("span", null, sw(ACTIVITY_COLORS[act]!), label)),
        h("span", null, sw(TOURIST_COLOR, "diamond"), "Tourists"),
        h("span", null, sw(TRUCK_COLOR, "truck"), "OR-82 freight"),
        ...(["open", "busy", "stressed", "after_hours", "closed"] as BizLight[]).map((l) => h("span", null, sw(LIGHT_COLORS[l], "block"), LIGHT_LABELS[l])),
        h("span", null, sw(CIVIC_COLOR, "block"), "Civic anchor"),
        h("span", null, sw(CREDIT_UNION_COLOR, "block"), "STCU"),
        h("span", null, sw(ATTRACTION_COLOR, "block"), "Museum / arts"),
      ),
    ),
  );

  // ---------------------------------------------------------------- timeline

  for (const s of SPEEDS) {
    const b = h("button", { type: "button", role: "radio", "aria-checked": String(s.id === local.speed.id), "data-speed": s.id, text: s.label });
    b.addEventListener("click", () => {
      local.setSpeed(s.id);
      for (const el of speedsEl.querySelectorAll("button")) el.setAttribute("aria-checked", String(el.dataset.speed === s.id));
    });
    speedsEl.appendChild(b);
  }

  function togglePlay(): void {
    if (live || slot.connecting || local.busy) return;
    if (scrubIdx !== null) {
      scrubIdx = null;
      if (local.latest) render(local.latest, true);
    }
    if (local.playing) local.pause();
    else local.play();
    syncPlay();
  }

  function stepScrub(delta: number): void {
    if (live || slot.connecting || local.busy || local.frames.length === 0) return;
    const cur = scrubIdx ?? local.frames.length - 1;
    const next = Math.max(0, Math.min(local.frames.length - 1, cur + delta));
    if (next === cur) return;
    if (next >= local.frames.length - 1) {
      scrubIdx = null;
      if (local.latest) render(local.latest, true);
      return;
    }
    local.pause();
    syncPlay();
    scrubIdx = next;
    render(local.frames[next]!, true);
  }

  function syncPlay(): void {
    playBtn.textContent = local.playing ? "Pause" : "Play";
  }
  playBtn.addEventListener("click", togglePlay);

  const onKeyDown = (e: KeyboardEvent) => {
    if (!mapEl.isConnected) {
      window.removeEventListener("keydown", onKeyDown);
      return;
    }
    if (!visible || live || slot.connecting || local.busy) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    if (target) {
      const tag = target.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) return;
      if (e.key === " " && (tag === "BUTTON" || tag === "A" || tag === "SUMMARY")) return;
    }
    if (e.key === " ") {
      e.preventDefault();
      togglePlay();
    } else if (e.key === "[") {
      e.preventDefault();
      stepScrub(-1);
    } else if (e.key === "]") {
      e.preventDefault();
      stepScrub(1);
    }
  };
  window.addEventListener("keydown", onKeyDown);

  packSelect.addEventListener("change", () => {
    if (live || slot.connecting || local.busy) return;
    const val = packSelect.value;
    if (!isTownPackId(val) || val === local.packId) return;
    clearReplayError();
    if (hooks.onSwitchTown) {
      hooks.onSwitchTown(val, local.seed);
    } else {
      setStatus(`Reload with ?town=${val}&seed=${local.seed} to switch town packs.`, "warn");
      packSelect.value = local.packId;
    }
  });

  async function applySeed(raw: number | string): Promise<void> {
    if (live || slot.connecting || local.busy) return;
    const next = normalizeSeed(raw, -1);
    if (next < 0) {
      showReplayError("Seed must be an integer between 0 and 2,147,483,647.");
      return;
    }
    clearReplayError();
    scrubIdx = null;
    activeEventTab = null;
    eventsSig = "";
    eventsDrawerEl.hidden = true;
    const cur = current();
    try {
      await local.setSeed(next, cur?.date, cur?.minuteOfDay);
      syncSeedControls();
      hooks.onSeedChange?.(local.seed);
      setStatus(`Restarted with seed ${local.seed}.`, "good");
    } catch (err) {
      showReplayError((err as Error).message);
    }
  }

  seedSelect.addEventListener("change", () => {
    if (seedSelect.value === "custom") {
      seedCustom.value = String(local.seed);
      seedCustom.hidden = false;
      seedApplyBtn.hidden = false;
      seedCustom.focus();
      seedCustom.select();
      return;
    }
    seedCustom.hidden = true;
    seedApplyBtn.hidden = true;
    void applySeed(seedSelect.value);
  });
  seedApplyBtn.addEventListener("click", () => void applySeed(seedCustom.value));
  seedCustom.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void applySeed(seedCustom.value);
    }
  });

  exportBtn.addEventListener("click", () => {
    if (live || slot.connecting || local.busy) return;
    clearReplayError();
    try {
      const log = local.exportReplay();
      const jsonText = JSON.stringify(log, null, 2);
      const blob = new Blob([jsonText], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `tico-town-${local.packId}-seed${local.seed}-day${log.finalDay + 1}.replay.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setStatus(`Exported replay JSON (Day ${log.finalDay + 1}, hash ${log.finalHash.slice(0, 8)}).`, "good");
    } catch (err) {
      showReplayError(`Export failed: ${(err as Error).message}`);
    }
  });

  importBtn.addEventListener("click", () => {
    if (live || slot.connecting || local.busy) return;
    clearReplayError();
    importFile.value = "";
    importFile.click();
  });

  importFile.addEventListener("change", async () => {
    const file = importFile.files?.[0];
    if (!file) return;
    clearReplayError();
    try {
      const text = await file.text();
      scrubIdx = null;
      activeEventTab = null;
      eventsSig = "";
      eventsDrawerEl.hidden = true;
      const frame = local.verifyAndLoadReplay(text);
      syncSeedControls();
      hooks.onSeedChange?.(local.seed);
      render(frame, true);
      setStatus(`Replay verified & loaded (Day ${frame.day + 1}, seed ${local.seed}).`, "good");
    } catch (err) {
      showReplayError(`Replay import failed: ${(err as Error).message}`);
    }
  });

  const freeze = januaryFreeze(local.pack);
  jumpFreeze.title = `Jump to ${longDate(freeze.date)} (${freeze.minF}°F)`;

  jumpCjd.addEventListener("click", () => {
    const t = nextChiefJosephDays(local.pack, current()?.date ?? local.kernel.date);
    scrubIdx = null;
    void local.goTo(t.date, 10 * 60, `Fast-forwarding to ${t.label}…`);
  });
  jumpFreeze.addEventListener("click", () => {
    scrubIdx = null;
    void local.goTo(freeze.date, 7 * 60, `Fast-forwarding to the ${freeze.minF}°F freeze on ${longDate(freeze.date)}…`);
  });

  scrub.addEventListener("input", () => {
    if (live) return;
    const idx = Number(scrub.value);
    if (idx >= local.frames.length - 1) {
      scrubIdx = null;
      if (local.latest) render(local.latest, true);
      return;
    }
    local.pause();
    syncPlay();
    scrubIdx = idx;
    render(local.frames[idx]!, true);
  });

  function syncLocalControls(): void {
    const showingLive = Boolean(live) || slot.connecting;
    loadingEl.hidden = showingLive || !local.busy;
    playBtn.closest(".jv-timeline")?.classList.toggle("watching", Boolean(live));
    const localDisabled = showingLive || local.busy;
    for (const control of [jumpCjd, jumpFreeze, playBtn, packSelect, seedSelect, seedCustom, seedApplyBtn, exportBtn, importBtn]) {
      control.disabled = localDisabled;
    }
    if (visible) local.setSuspended(showingLive);
  }

  local.onBusy((_busy, label, progress) => {
    loadingLabel.textContent = label;
    loadingBar.style.width = `${Math.round(progress * 100)}%`;
    syncLocalControls();
  });

  // ---------------------------------------------------------------- live server

  function setStatus(text: string, tone: "muted" | "good" | "warn" | "bad" = "muted"): void {
    statusEl.textContent = text;
    statusEl.className = `jv-status ${tone}`;
  }

  async function connect(): Promise<void> {
    // One connection at a time: a repeated Enter/click while connecting does nothing.
    if (slot.connecting || live) return;
    let base: string;
    try {
      base = normalizeServerUrl(serverInput.value);
    } catch (err) {
      return setStatus((err as Error).message, "bad");
    }
    connectBtn.disabled = true;
    setStatus("Connecting…");
    const wasPlaying = local.playing;
    local.pause();
    try {
      // Tracked before the first await, so its callbacks can tell whether it is still ours.
      let made: LiveTown | null = null;
      const ours = () => made !== null && slot.owns(made);
      const connection = slot.connect(
        () =>
          (made = new LiveTown(
            base,
            (f) => {
              // Frames from a client that's no longer ours (disconnected, replaced) are dropped.
              if (!ours()) return;
              if (!live) {
                // First live frame: leave replay before it renders, so the scrubber reads Live.
                live = made;
                liveTrend = [];
                scrubIdx = null;
                activeEventTab = null;
                eventsSig = "";
                eventsDrawerEl.hidden = true;
                localSort = sortEl.value;
                sortEl.value = "customers";
                for (const option of privateSorts) option.disabled = true;
                scrubLabel.textContent = "Live";
              }
              liveFrame = f;
              recordTrendPoint(liveTrend, f);
              render(f);
              setStatus(`Live · ${base.replace(/^https?:\/\//, "")} · ${f.date} ${f.time}`, "good");
            },
            (msg) => {
              if (ours()) setStatus(`Live: ${msg} (retrying)`, "warn");
            },
          )),
        (c) => c.start(),
      );
      syncLocalControls();
      const client = await connection;
      if (!client) return;
      local.pause();
      live = client;
      scrubIdx = null;
      connectBtn.textContent = "Disconnect";
      scrub.disabled = true;
      for (const b of speedsEl.querySelectorAll("button")) (b as HTMLButtonElement).disabled = true;
    } catch (err) {
      setStatus((err as Error).message, "bad");
      if (wasPlaying) local.play();
    } finally {
      connectBtn.disabled = false;
      syncLocalControls();
      syncPlay();
    }
  }

  function disconnect(): void {
    slot.disconnect();
    live = null;
    liveFrame = null;
    liveTrend = [];
    liveProfile = null;
    profileRequest = null;
    activeEventTab = null;
    eventsSig = "";
    eventsDrawerEl.hidden = true;
    for (const option of privateSorts) option.disabled = false;
    sortEl.value = localSort;
    // Back to the newest local frame: a scrub position from before connecting would freeze the view.
    scrubIdx = null;
    connectBtn.textContent = "Connect";
    syncLocalControls();
    scrub.disabled = false;
    for (const b of speedsEl.querySelectorAll("button")) (b as HTMLButtonElement).disabled = false;
    setStatus("Local simulation");
    local.play();
    syncPlay();
    if (local.latest) render(local.latest, true);
  }

  connectBtn.addEventListener("click", () => (live ? disconnect() : void connect()));
  serverInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !live && !slot.connecting && !connectBtn.disabled) void connect();
  });

  // ---------------------------------------------------------------- selection

  function select(hit: Hit | null): void {
    selection = hit;
    liveProfile = null;
    profileRequest = null;
    if (overlay) {
      overlay.selectedCitizen = hit?.type === "citizen" ? hit.idx : null;
      overlay.selectedBusiness = hit?.type === "business" || hit?.type === "civic" ? hit.id : null;
    }
    const f = current();
    if (f) renderInspector(f);
    if (f) renderDirectory(f);
  }

  function selectBusiness(id: string, fly = true): void {
    const st = geo.businessById.get(id);
    select(st && st.ticoEligible && st.role === "independent" ? { type: "business", id } : { type: "civic", id });
    if (fly && st) surface?.flyTo([st.lon, st.lat], Math.max(surface.zoom(), 17));
  }

  function selectCitizenById(id: string): void {
    const idx = Number(id.slice(2)) - 1;
    if (!Number.isInteger(idx) || idx < 0) return;
    select({ type: "citizen", idx });
    const f = current();
    if (f && idx < f.residents) surface?.flyTo([f.pos[idx * 2]!, f.pos[idx * 2 + 1]!], Math.max(surface.zoom(), 16.8));
  }

  const handlers = { onBusiness: (id: string) => selectBusiness(id), onCitizen: selectCitizenById, onOpenMyBusiness: hooks.openMyBusiness, placeName: hooks.placeName };
  const close = () => select(null);

  function renderInspector(f: TownFrame): void {
    const planOpen = inspectorEl.querySelector("details.jv-plan")?.hasAttribute("open") ?? false;
    renderInspectorInner(f);
    if (planOpen) inspectorEl.querySelector("details.jv-plan")?.setAttribute("open", "");
  }

  function renderInspectorInner(f: TownFrame): void {
    const sel = selection;
    if (!sel) {
      fill(inspectorEl, h("div", { class: "jv-empty" }, h("strong", { text: "Click anyone or anything" }), h("span", { class: "muted", text: "Residents, tourists, trucks and every building on the map open here." })));
      return;
    }
    const replay = replayLabel(f);
    if (sel.type === "business") {
      const fb = f.businesses.find((b) => b.id === sel.id);
      if (!fb) return close();
      // While scrubbing, only the frame's own snapshot is shown (never today's portal).
      fill(inspectorEl, businessInspector(fb, geo.businessById.get(fb.id), f.date, f.source === "local" && !replay ? local.portal(fb.id) : null, handlers, close, replay ? { label: replay } : undefined));
      return;
    }
    if (sel.type === "civic") {
      const c = f.civic.find((x) => x.id === sel.id) ?? geo.businessById.get(sel.id);
      if (!c) return close();
      fill(inspectorEl, civicCard(c, geo.businessById.get(sel.id), f.date, close));
      return;
    }
    if (sel.type === "mover") {
      fill(inspectorEl, moverCard(sel.kind, sel.id, close));
      return;
    }
    const id = citizenId(sel.idx);
    if (replay) {
      const c = local.kernel.population.citizens[sel.idx];
      if (!c || sel.idx >= f.residents) return close();
      fill(inspectorEl, replayCitizenCard({ id, name: c.name }, f.activities[f.act[sel.idx]!] ?? "home", replay, close));
      return;
    }
    if (f.source === "local") {
      const p = local.citizen(id);
      if (!p) return close();
      fill(inspectorEl, citizenCard(p, local.citizenExtras(sel.idx), handlers, close));
      return;
    }
    const client = live;
    if (!client || (profileRequest?.id === id && profileRequest.day === f.day && profileRequest.minute === f.minuteOfDay)) return;
    if (liveProfile?.id !== id) fill(inspectorEl, h("div", { class: "jv-empty" }, h("span", { class: "muted", text: `Loading ${id}…` })));
    const request = { id, day: f.day, minute: f.minuteOfDay };
    profileRequest = request;
    void client.citizen(id).then((profile) => {
      if (profileRequest !== request) return;
      liveProfile = { id, profile };
      fill(inspectorEl, citizenCard(profile, null, handlers, close));
    }).catch((err: Error) => {
      if (profileRequest !== request) return;
      profileRequest = null;
      setStatus(`Citizen: ${err.message}`, "warn");
    });
  }

  // ---------------------------------------------------------------- telemetry & directory

  function tile(label: string, value: string, sub: string, tone = ""): HTMLElement {
    return h("div", { class: `jv-kpi ${tone}` }, h("small", { text: label }), h("strong", { text: value }), h("span", { text: sub }));
  }

  function renderKpis(f: TownFrame): void {
    const k = f.kpis;
    const alive = k.aliveBusinesses + k.suspendedBusinesses;
    fill(
      kpisEl,
      tile("Residents", count(f.residents), `${count(k.employedResidents)} employed`),
      tile("Tourists", count(f.activeTourists), `${f.visitorIndex.toFixed(1)}× visitor index`),
      tile("GDP · 30d", moneyShort(k.gdp30), `${moneyShort(k.localRevenue30)} local`),
      tile("Businesses", `${alive} / ${alive + k.closedBusinesses}`, `${k.closedBusinesses} closed${k.suspendedBusinesses ? ` · ${k.suspendedBusinesses} susp.` : ""}`, k.closedBusinesses > 0 ? "warn" : ""),
      tile("Jobless", pct(k.unemploymentRate), `${count(k.unemployed)} of ${count(k.laborForce)}`),
      tile("Fraud caught", f.fraudCaught === null ? "—" : count(f.fraudCaught), f.fraudCaught === null ? "private on live" : "fakes voided", f.fraudCaught ? "good" : ""),
      ...(f.orgActivity && f.orgActivity.length > 0 ? [
        tile("Agent teams", `${new Set(f.orgActivity.map((e) => e.businessId)).size} orgs`, `${count(f.orgActivity.length)} recent turns${f.swarmCostUsd ? ` · $${f.swarmCostUsd.toFixed(2)}` : ""}`, "good"),
      ] : []),
    );
  }

  function trendCard(label: string, value: string, values: number[], color: string, emptyHint?: string): HTMLElement {
    return h(
      "div",
      { class: "jv-trend" },
      h("div", { class: "jv-trend-head" }, h("small", { text: label }), h("strong", { text: value })),
      values.length >= 2
        ? sparklineSvg(values, { width: 140, height: 28, color, className: "jv-trend-spark", label: `${label} trend`, zeroBaseline: false })
        : h("span", { class: "jv-trend-empty muted", text: emptyHint ?? "Waiting for samples…" }),
    );
  }

  function renderTrends(f: TownFrame): void {
    const raw = f.source === "live" ? liveTrend : local.trendHistory;
    const series = f.source === "local" && scrubIdx !== null
      ? raw.filter((pt) => pt.day < f.day || (pt.day === f.day && pt.minuteOfDay <= f.minuteOfDay))
      : raw;
    const gdps = series.map((p) => p.gdp);
    const biz = series.map((p) => p.activeBusinesses);
    const fraud = series.map((p) => p.fraudCaught).filter((v): v is number => v !== null);
    const unemp = series.map((p) => p.unemployed);
    fill(
      trendsEl,
      trendCard("GDP · 30d", moneyShort(f.kpis.gdp30), gdps, "#38bdf8"),
      trendCard("Active biz", count(f.kpis.aliveBusinesses + f.kpis.suspendedBusinesses), biz, "#34d399"),
      trendCard("Fraud caught", f.fraudCaught === null ? "—" : count(f.fraudCaught), fraud, "#f59e0b", f.fraudCaught === null ? "Private on live" : undefined),
      trendCard("Unemployed", count(f.kpis.unemployed), unemp, "#fb7185"),
    );
  }

  const LIGHT_ORDER: Record<BizLight, number> = { stressed: 0, busy: 1, open: 2, after_hours: 3, closed: 4 };

  function renderDirectory(f: TownFrame): void {
    searchEl.placeholder = `Search ${f.businesses.length} businesses…`;
    const q = searchEl.value.trim().toLowerCase();
    const filter = filterEl.value;
    const sort = sortEl.value;
    let list = f.businesses.filter((b) => (filter === "all" || (filter === "mcp" ? b.controller === "mcp" : b.light === filter)) && (!q || b.name.toLowerCase().includes(q) || b.category.replace(/_/g, " ").includes(q) || b.address.toLowerCase().includes(q)));
    const metric = (b: FrameBusiness): number => (sort === "cash" ? (b.cash ?? 0) : sort === "customers" ? b.customersToday : (b.netThisMonth ?? b.customersToday));
    list = [...list].sort((a, b) =>
      sort === "name" ? a.name.localeCompare(b.name) : sort === "status" ? LIGHT_ORDER[a.light] - LIGHT_ORDER[b.light] || a.name.localeCompare(b.name) : metric(b) - metric(a),
    );
    dirCount.textContent = `${list.length} of ${f.businesses.length}`;
    const selId = selection?.type === "business" ? selection.id : null;
    fill(
      dirEl,
      ...list.map((b) => {
        const m = metric(b);
        const value =
          sort === "customers" || f.source === "live" ? `${count(b.customersToday)} today`
          : sort === "cash" ? moneyShort(b.cash)
          : moneyShort(b.netThisMonth);
        const dot = h("i", { class: "jv-dot" });
        dot.style.setProperty("--c", LIGHT_COLORS[b.light]);
        return h(
          "li",
          null,
          h(
            "button",
            { type: "button", class: `jv-dir-row${b.id === selId ? " sel" : ""}`, onclick: () => selectBusiness(b.id) },
            dot,
            h("span", { class: "jv-dir-name" }, h("strong", { text: b.name }), h("small", { text: `${b.controller === "mcp" ? "Agent · " : ""}${titleCase(b.category)} · ${b.address.replace(/ Street$/, " St")}` })),
            h("span", { class: `jv-dir-val ${sort !== "customers" && f.source === "local" && sort !== "cash" ? (m >= 0 ? "good" : "bad") : ""}`, text: value }),
          ),
        );
      }),
    );
  }

  searchEl.addEventListener("input", () => current() && renderDirectory(current()!));
  filterEl.addEventListener("change", () => current() && renderDirectory(current()!));
  sortEl.addEventListener("change", () => current() && renderDirectory(current()!));

  // ---------------------------------------------------------------- render

  /** "07-27 10:00 AM"-style label when `f` is a replay frame (scrubbed back from Live), else null. */
  function replayLabel(f: TownFrame): string | null {
    if (live || scrubIdx === null || f.source !== "local" || f === local.latest) return null;
    return `${longDate(f.date)} · ${f.time}`;
  }

  function current(): TownFrame | null {
    if (live) return liveFrame;
    if (scrubIdx !== null) return local.frames[scrubIdx] ?? local.latest;
    return local.latest;
  }

  function toggleEventTab(tab: EventTab): void {
    activeEventTab = activeEventTab === tab ? null : tab;
    eventsSig = "";
    const f = current();
    if (f) {
      renderHud(f);
      renderEventsDrawer(f);
    }
  }

  function renderEventsDrawer(f: TownFrame): void {
    if (!activeEventTab) {
      eventsDrawerEl.hidden = true;
      return;
    }
    const shock = f.events?.activeSupplyShock ?? f.activeSupplyShock ?? null;
    const citationsCount = f.events ? f.events.openCitations.length : (f.openCitationsCount ?? 0);
    const auctionsCount = f.events ? f.events.openAuctions.length : (f.openAuctionsCount ?? 0);
    const locksCount = f.events ? f.events.activeSupplyLocks.length : (f.activeSupplyLocksCount ?? 0);
    const nextSig = JSON.stringify([activeEventTab, f.source, shock, f.events, citationsCount, auctionsCount, locksCount]);
    eventsDrawerEl.hidden = false;
    if (nextSig === eventsSig) return;
    eventsSig = nextSig;

    const tabs: Array<{ id: EventTab; label: string; n: number }> = [
      { id: "shock", label: "Shock", n: shock ? 1 : 0 },
      { id: "citations", label: "Citations", n: citationsCount },
      { id: "auctions", label: "Auctions", n: auctionsCount },
      { id: "locks", label: "Rate locks", n: locksCount },
    ];

    const body: HTMLElement[] = [];
    if (activeEventTab === "shock") {
      if (!shock) {
        body.push(h("p", { class: "muted small", text: "No active supply shock right now." }));
      } else {
        body.push(
          h(
            "div",
            { class: "jv-ev-item warn" },
            h("strong", { text: `${shock.label} (+${shock.surchargePct}%)` }),
            h("small", { class: "muted", text: `Days ${shock.startDay + 1}–${shock.endDay + 1} · ${titleCase(shock.kind)}` }),
            h("small", { text: `Affected: ${shock.categories.map(titleCase).join(", ")}` }),
          ),
        );
      }
    } else if (activeEventTab === "citations") {
      if (!f.events) {
        body.push(h("p", { class: "muted small", text: citationsCount ? `${citationsCount} open health citation${citationsCount === 1 ? "" : "s"}. Details are available in local simulation mode.` : "No open health citations." }));
      } else if (f.events.openCitations.length === 0) {
        body.push(h("p", { class: "muted small", text: "No open health citations." }));
      } else {
        for (const c of f.events.openCitations) {
          body.push(
            h(
              "div",
              { class: "jv-ev-item warn" },
              h("div", { class: "jv-ev-top" }, h("button", { type: "button", class: "jv-link", onclick: () => selectBusiness(c.businessId), text: c.businessName }), h("small", { class: "muted", text: `Due day ${c.dueDay + 1}` })),
              h("small", { class: "muted", text: `${c.issuer} · ${c.id} · issued day ${c.issuedDay + 1}` }),
              h("p", { text: c.reasons.join("; ") }),
              (c.requiresEquipmentOk || c.requiresNoRecalledStock)
                ? h("div", { class: "jv-badges" },
                    c.requiresEquipmentOk ? h("span", { class: "jv-pill warn", text: "Equipment fix req." }) : null,
                    c.requiresNoRecalledStock ? h("span", { class: "jv-pill warn", text: "Clear recall req." }) : null,
                  )
                : null,
            ),
          );
        }
      }
    } else if (activeEventTab === "auctions") {
      if (!f.events) {
        body.push(h("p", { class: "muted small", text: auctionsCount ? `${auctionsCount} open asset auction${auctionsCount === 1 ? "" : "s"}. Details are available in local simulation mode.` : "No open asset auctions." }));
      } else if (f.events.openAuctions.length === 0) {
        body.push(h("p", { class: "muted small", text: "No open asset auctions." }));
      } else {
        for (const a of f.events.openAuctions) {
          body.push(
            h(
              "div",
              { class: "jv-ev-item" },
              h("div", { class: "jv-ev-top" }, h("strong", { text: a.title }), h("span", { class: "jv-pill accent", text: titleCase(a.lotKind) })),
              h("p", { text: a.description }),
              h("small", { class: "muted", text: `Closes day ${a.closesDay + 1} · Reserve ${moneyShort(a.reservePrice)} · Est. ${moneyShort(a.estimatedValue)}` }),
              h("small", { text: a.bidCount ? `${a.bidCount} bid${a.bidCount === 1 ? "" : "s"} · high ${moneyShort(a.highestBid)}` : "No bids yet" }),
            ),
          );
        }
      }
    } else if (activeEventTab === "locks") {
      if (!f.events) {
        body.push(h("p", { class: "muted small", text: locksCount ? `${locksCount} active rate lock${locksCount === 1 ? "" : "s"}. Details are available in local simulation mode.` : "No active supply rate locks." }));
      } else if (f.events.activeSupplyLocks.length === 0) {
        body.push(h("p", { class: "muted small", text: "No active supply rate locks." }));
      } else {
        for (const sc of f.events.activeSupplyLocks) {
          body.push(
            h(
              "div",
              { class: "jv-ev-item" },
              h("div", { class: "jv-ev-top" }, h("button", { type: "button", class: "jv-link", onclick: () => selectBusiness(sc.businessId), text: sc.businessName }), h("span", { class: "jv-pill good", text: `${sc.lockedDiscountPct}% off` })),
              h("small", { class: "muted", text: `${sc.wholesaler} · days ${sc.startDay + 1}–${sc.expiresDay + 1}` }),
              h("small", { text: `Saved so far: ${moneyShort(sc.savingsUsd)}` }),
            ),
          );
        }
      }
    }

    fill(
      eventsDrawerEl,
      h(
        "div",
        { class: "jv-ev-head" },
        h(
          "div",
          { class: "jv-ev-tabs", role: "tablist", "aria-label": "Town event sections" },
          ...tabs.map((t) =>
            h("button", {
              type: "button",
              role: "tab",
              "aria-selected": String(activeEventTab === t.id),
              class: activeEventTab === t.id ? "sel" : "",
              onclick: () => toggleEventTab(t.id),
              text: `${t.label} (${t.n})`,
            }),
          ),
        ),
        h("button", {
          type: "button",
          class: "jv-x",
          "aria-label": "Close town events inspector",
          onclick: () => {
            activeEventTab = null;
            eventsSig = "";
            eventsDrawerEl.hidden = true;
            const cur = current();
            if (cur) renderHud(cur);
          },
          text: "×",
        }),
      ),
      h("div", { class: "jv-ev-list" }, ...body),
    );
  }

  function eventPill(tab: EventTab, cls: string, text: string): HTMLElement {
    return h("button", {
      type: "button",
      class: `jv-tag jv-tag-btn ${cls}${activeEventTab === tab ? " active" : ""}`,
      "aria-expanded": String(activeEventTab === tab),
      "aria-controls": "god-events-drawer",
      onclick: () => toggleEventTab(tab),
      text,
    });
  }

  function renderHud(f: TownFrame): void {
    timeEl.textContent = clock12(f.minuteOfDay);
    dateEl.textContent = `${weekdayShort(f.date)}, ${longDate(f.date)}`;
    const wx = f.weather;
    const parts: HTMLElement[] = [];
    if (f.event) parts.push(h("span", { class: "jv-tag event", text: f.event }));
    if (f.holiday) parts.push(h("span", { class: "jv-tag holiday", text: f.holiday }));
    parts.push(h("span", { class: "jv-tag wx", text: `${Math.round(wx.maxF)}°F / ${Math.round(wx.minF)}°F · ${titleCase(wx.condition)}${wx.snowCm > 0 ? ` · ${wx.snowCm} cm snow` : ""}` }));
    if (f.freightDelayed) parts.push(h("span", { class: "jv-tag warn", text: "OR-82 freight held" }));
    if (f.activeSupplyShock) {
      parts.push(eventPill(
        "shock",
        "warn",
        `Supply shock: +${f.activeSupplyShock.surchargePct}% ${f.activeSupplyShock.label} (→ Day ${f.activeSupplyShock.endDay + 1})`,
      ));
    }
    if (f.openCitationsCount && f.openCitationsCount > 0) {
      parts.push(eventPill(
        "citations",
        "warn",
        `Health citations open: ${f.openCitationsCount}`,
      ));
    }
    if (f.openAuctionsCount && f.openAuctionsCount > 0) {
      parts.push(eventPill(
        "auctions",
        "event",
        `Asset auctions open: ${f.openAuctionsCount}`,
      ));
    }
    if (f.activeSupplyLocksCount && f.activeSupplyLocksCount > 0) {
      parts.push(eventPill(
        "locks",
        "holiday",
        `Rate locks active: ${f.activeSupplyLocksCount}`,
      ));
    }
    parts.push(h("span", { class: "jv-tag", text: `Day ${f.day + 1} of ${f.totalDays}` }));
    fill(bannerEl, ...parts);
  }

  function render(f: TownFrame, snap = false): void {
    if (!visible) return;
    overlay?.setFrame(f, f.source === "live" ? (live?.intervalMs ?? 2000) : local.speed.intervalMs, snap);
    const sig = f.businesses.map((b) => b.light[0]).join("");
    if (surface && sig !== lightsSig) {
      lightsSig = sig;
      surface.setPlaces(placesCollection(geo.places, lights(f)));
    }
    renderHud(f);
    renderEventsDrawer(f);
    if (f.source === "local") {
      const peak = nextChiefJosephDays(local.pack, f.date);
      jumpCjd.title = `Jump to ${peak.label} on ${longDate(peak.date)}`;
    }
    renderKpis(f);
    renderTrends(f);
    const nextActivity = JSON.stringify([f.source, f.orgActivity]);
    if (nextActivity !== activitySig) {
      activitySig = nextActivity;
      renderOrgFeed(activityEl, f.orgActivity ?? [], f.source === "live", (id) => {
        if (!current()?.businesses.some(b => b.id === id)) return;
        selectBusiness(id);
        inspectorEl.scrollIntoView({ block: "nearest" });
      });
    }
    syncPlay();
    renderDirectory(f);
    renderInspector(f);
    const n = local.frames.length;
    if (!live) {
      scrub.max = String(Math.max(0, n - 1));
      scrub.value = String(scrubIdx ?? n - 1);
      scrubLabel.textContent = scrubIdx === null ? "Live" : `${local.frames[scrubIdx]!.date.slice(5)} ${local.frames[scrubIdx]!.time}`;
    }
  }

  local.onFrame((f) => {
    if (!live && scrubIdx === null) render(f);
    else if (!live) {
      scrub.max = String(Math.max(0, local.frames.length - 1));
    }
  });

  void mountSurface();
  renderInspector({ businesses: [], civic: [] } as unknown as TownFrame);
  syncPlay();

  return {
    show() {
      visible = true;
      syncLocalControls();
      overlay?.resume();
      requestAnimationFrame(() => {
        surface?.resize();
        overlay?.resize();
        const f = current();
        if (f) render(f, true);
      });
    },
    hide() {
      visible = false;
      overlay?.pause();
    },
    current,
    liveBase: () => live?.base ?? null,
    isConnecting: () => slot.connecting,
    connectTo(origin) {
      serverInput.value = origin;
      return connect();
    },
    remountCanvas: () => mountSurface("canvas"),
  };
}
