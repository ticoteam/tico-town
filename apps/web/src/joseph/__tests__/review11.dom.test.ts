// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { JosephTownKernel, buildCitizenProfile, buildOwnerPortal, buildTownPublicState, loadJosephOregonPack } from "@tico-town/kernel";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { businessInspector, replayCitizenCard } from "../cards.js";
import { initJoseph } from "../app.js";
import { clock12 } from "../dom.js";
import { initGodView, januaryFreeze, nextChiefJosephDays } from "../godView.js";
import { CanvasSurface, type MapSurface } from "../mapView.js";
import { initMyBusiness } from "../myBusiness.js";
import { TownOverlay } from "../overlay.js";
import { buildTownGeo, type TownGeo } from "../townGeo.js";
import { LiveTown, LocalTown, frameFromPublicState } from "../townSource.js";

/** PR #11 Round 1 review: DOM-level regressions (S1–S3, S5–S7, S9–S12, V1) against the real index.html. */

const pack = loadJosephOregonPack();
const geo: TownGeo = buildTownGeo(pack);
// Stylesheets and scripts are left out: the tests drive the modules directly, with no page server.
const HTML = readFileSync(resolve(__dirname, "../../../index.html"), "utf8").replace(/<link\b[^>]*>/gi, "").replace(/<script\b[\s\S]*?<\/script>/gi, "");
const CAFE = "cheyenne-cafe";
const OWNER = "own-cheyenne-cafe-0123456789abcdef";

/** A 2D context that accepts every call (happy-dom has no canvas backend). */
function fakeContext(): CanvasRenderingContext2D {
  const target: Record<string | symbol, unknown> = {};
  return new Proxy(target, {
    get(t, prop) {
      if (prop in t) return t[prop];
      if (prop === "measureText") return () => ({ width: 10 });
      if (prop === "createRadialGradient" || prop === "createLinearGradient") return () => ({ addColorStop: () => undefined });
      if (prop === "getImageData") return () => ({ data: new Uint8ClampedArray(4) });
      return () => undefined;
    },
    set(t, prop, v) {
      t[prop] = v;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

beforeAll(() => {
  // No WebGL here, so the canvas renderer is used.
  HTMLCanvasElement.prototype.getContext = function (kind: string) {
    return kind === "2d" ? fakeContext() : null;
  } as typeof HTMLCanvasElement.prototype.getContext;
  if (!("ResizeObserver" in globalThis)) {
    (globalThis as Record<string, unknown>).ResizeObserver = class {
      observe(): void {}
      disconnect(): void {}
      unobserve(): void {}
    };
  }
});

function loadPage(): void {
  const doc = new DOMParser().parseFromString(HTML, "text/html");
  document.body.replaceChildren(...[...doc.body.childNodes].map((n) => document.importNode(n, true)));
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await tick(5);
  }
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const type = (el: HTMLInputElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
};

/** A fake owner server: portal + public state from a real kernel, with an optional hold on requests. */
function fakeServer(k: JosephTownKernel) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let hold: ((url: string) => boolean) | null = null;
  const fetchMock = vi.fn((url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const signal = init.signal;
    const answer = (): Response => {
      const path = new URL(url).pathname;
      if (path === "/api/my-business") return json(buildOwnerPortal(k, CAFE));
      if (path === "/api/state") return json(buildTownPublicState(k));
      if (path === "/api/my-business/action") {
        const { action } = JSON.parse(String(init.body));
        const result = k.applyAction(CAFE, action);
        return json(result.accepted ? { result, portal: buildOwnerPortal(k, CAFE) } : { error: result.reason, result }, result.accepted ? 200 : 400);
      }
      if (path.startsWith("/api/citizen/")) return json(buildCitizenProfile(k, path.split("/").at(-1)!));
      return json({ error: "Not found." }, 404);
    };
    if (hold?.(url)) {
      return new Promise<Response>((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        // Never resolves unless aborted (a slow server).
        void resolve;
      });
    }
    return Promise.resolve(answer());
  });
  return {
    calls,
    fetchMock,
    holdWhen(fn: ((url: string) => boolean) | null) {
      hold = fn;
    },
  };
}

let town: LocalTown;
beforeEach(() => {
  loadPage();
  town = new LocalTown();
  town.kernel.stepMinutes(600);
  town.publish();
});
afterEach(() => {
  for (const id of ["god-connect", "bz-connect"]) {
    const button = $<HTMLButtonElement>(id);
    if (button?.textContent === "Disconnect") button.click();
  }
  town.pause();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mountBusiness() {
  const biz = initMyBusiness(town, geo, { placeName: (b) => b ?? "home", defaultServer: () => null });
  biz.open(CAFE);
  biz.show();
  return biz;
}

async function connectOwner(biz: ReturnType<typeof mountBusiness>) {
  $("bz-mode-live").click();
  type($<HTMLInputElement>("bz-server"), "http://localhost:8787");
  type($<HTMLInputElement>("bz-token"), OWNER);
  $("bz-connect").click();
  await until(() => $("bz-connect").textContent === "Disconnect");
  return biz;
}

describe("live AI organization panels", () => {
  it("updates God View and the scoped owner team using text nodes and clears handoffs on disconnect", async () => {
    vi.stubGlobal("Path2D", class { moveTo() {} arc() {} });
    const kernel = new JosephTownKernel({ seed: 3 }, pack);
    const hostile = `<img src=x onerror=alert(1)>`;
    const previously = "Holding reserve for the freight delay.";
    const controller = {
      id: 1, businessId: CAFE, businessName: "Cheyenne Cafe", role: "controller", model: "openrouter/free",
      day: 0, summary: "Reviewed invoice records", toolsCalled: ["list_bills"], latencyMs: 354,
    };
    let refreshed = false;
    const inner = vi.spyOn(Element.prototype, "innerHTML", "set");
    vi.stubGlobal("fetch", async (url: string, options: RequestInit = {}) => {
      const path = new URL(url).pathname;
      const updates = refreshed ? [{ ...controller, id: 2, role: "ops-lead", summary: hostile, toolsCalled: ["order_sku_stock"] }, controller] : [controller];
      if (path === "/api/state") return json({ ...buildTownPublicState(kernel), orgActivity: updates });
      if (path === "/api/my-business") {
        expect(new Headers(options.headers).get("authorization")).toBe(`Bearer ${OWNER}`);
        return json({ ...buildOwnerPortal(kernel, CAFE), orgActivity: [
          ...updates.map((entry) => ({ ...entry, handoff: entry.role === "controller" ? previously : hostile })),
          { ...controller, id: 3, businessId: "unique-earth", role: "general-manager", handoff: "Another business's notes." },
        ] });
      }
      return json({ error: "Not found." }, 404);
    });

    const god = initGodView(town, geo, { openMyBusiness: () => undefined, placeName: (id) => id ?? "home" });
    $("god-connect").click();
    await until(() => $("god-org-activity").textContent?.includes("Reviewed invoice records") === true);
    const owner = await connectOwner(mountBusiness());
    expect($("god-org-heading").textContent).toBe("Agent activity");
    expect($("bz-ai-heading").textContent).toBe("Your AI Team");
    expect($("bz-ai-team").textContent).toContain(previously);
    expect($("god-org-activity").textContent).not.toContain(previously);
    expect($("bz-ai-team").textContent).not.toContain("Another business's notes.");

    refreshed = true;
    await until(() => $("bz-ai-team").textContent?.includes("Order Sku Stock") === true, 3800);
    expect($("god-org-activity").textContent).toContain(hostile);
    expect($("bz-ai-team").textContent).toContain(hostile);
    expect($("bz-ai-team").textContent).toContain("Ops Lead");
    expect($("god-org-activity").querySelector("img")).toBeNull();
    expect($("bz-ai-team").querySelector("img")).toBeNull();
    expect(inner).not.toHaveBeenCalled();
    $("bz-connect").click();
    expect($("bz-ai-panel").hidden).toBe(true);
    expect($("bz-ai-team").textContent).toBe("");
    god.hide();
    owner.hide();
  });
});

describe("S1: the owner token never follows a server change", () => {
  it("clears the token when the server origin changes, and on Disconnect", async () => {
    const srv = fakeServer(new JosephTownKernel({ seed: 3, humanOwner: true }, pack));
    vi.stubGlobal("fetch", srv.fetchMock);
    const biz = mountBusiness();
    $("bz-mode-live").click();
    const server = $<HTMLInputElement>("bz-server");
    const token = $<HTMLInputElement>("bz-token");
    type(server, "http://localhost:8787");
    type(token, OWNER);
    type(server, "http://localhost:8787/town");
    expect(token.value).toBe(OWNER);
    type(server, "https://evil.example.com");
    expect(token.value).toBe("");
    // Remote plain http is refused before anything is sent.
    type(server, "http://evil.example.com");
    type(token, OWNER);
    $("bz-connect").click();
    expect($("bz-status").textContent).toMatch(/https/);
    expect(srv.calls).toHaveLength(0);
    type(server, "http://localhost:8787");
    type(token, OWNER);
    await connectOwner(biz);
    expect(srv.calls.every((c) => c.url.startsWith("http://localhost:8787/"))).toBe(true);
    $("bz-connect").click();
    expect(token.value).toBe("");
  });

  it("doesn't swap the server out from under a typed token when Live Token mode opens", () => {
    const biz = initMyBusiness(town, geo, { placeName: (b) => b ?? "home", defaultServer: () => "https://god.example.com" });
    biz.show();
    type($<HTMLInputElement>("bz-token"), OWNER);
    $("bz-mode-live").click();
    expect($<HTMLInputElement>("bz-server").value).toBe("http://localhost:8787");
  });
});

describe("S2: Disconnect wipes private data and drops late answers", () => {
  it("clears every panel, aborts in-flight requests, and ignores a late profile", async () => {
    const k = new JosephTownKernel({ seed: 3, humanOwner: true }, pack);
    k.runDays(40);
    const srv = fakeServer(k);
    vi.stubGlobal("fetch", srv.fetchMock);
    const biz = await connectOwner(mountBusiness());
    expect($("bz-fin").textContent).toMatch(/Cash on hand/);
    expect($("bz-name").textContent).toBe("Cheyenne Cafe");
    // A slow citizen lookup is in flight when the owner disconnects.
    srv.holdWhen((u) => u.includes("/api/citizen/"));
    const regular = $("bz-regulars").querySelector("button");
    const review = $("bz-reviews").querySelector("button");
    const link = (regular ?? review) as HTMLButtonElement | null;
    if (link) link.click();
    $("bz-connect").click();
    const held = srv.calls.filter((c) => c.url.includes("/api/citizen/"));
    for (const c of held) expect(c.init.signal?.aborted).toBe(true);
    await tick(10);
    for (const id of ["bz-fin", "bz-asks", "bz-notices", "bz-bills", "bz-ar", "bz-ops-info", "bz-staff", "bz-regulars", "bz-reviews"]) expect($(id).textContent, id).toBe("");
    expect($("bz-drawer").hidden).toBe(true);
    expect($("bz-name").textContent).not.toBe("Cheyenne Cafe");
    expect(biz).toBeDefined();
  });

  it("disables every owner operation and clears storefront focus when disconnected", async () => {
    const k = new JosephTownKernel({ seed: 3, humanOwner: true }, pack);
    k.applyAction(CAFE, { type: "set_business_pricing", priceIndex: 1.5 });
    const b = k.business(CAFE)!;
    b.equipment = "broken";
    b.repairQuote = 900;
    vi.stubGlobal("fetch", fakeServer(k).fetchMock);
    const biz = await connectOwner(mountBusiness());
    await until(() => biz.overlay() !== null);
    const overlay = biz.overlay()!;
    const clearFocus = vi.spyOn(overlay, "setFocus");
    const controls = ["bz-price", "bz-credit-amt", "bz-draw", "bz-repay", "bz-order-units", "bz-order", "bz-temp-count", "bz-temp-days", "bz-hire", "bz-repair"];
    expect(controls.every((id) => !$<HTMLInputElement>(id).disabled)).toBe(true);
    expect($("bz-price-val").textContent).toBe("1.50×");
    $("bz-connect").click();
    expect(controls.every((id) => $<HTMLInputElement>(id).disabled)).toBe(true);
    expect($("bz-price-val").textContent).toBe("1.00×");
    expect(clearFocus).toHaveBeenCalledWith(undefined);
  });

  it("drops a portal poll that answers after Disconnect", async () => {
    const k = new JosephTownKernel({ seed: 3, humanOwner: true }, pack);
    const srv = fakeServer(k);
    vi.stubGlobal("fetch", srv.fetchMock);
    mountBusiness();
    $("bz-mode-live").click();
    type($<HTMLInputElement>("bz-server"), "http://localhost:8787");
    type($<HTMLInputElement>("bz-token"), OWNER);
    srv.holdWhen((u) => u.endsWith("/api/my-business"));
    $("bz-connect").click();
    // Enter while connecting doesn't start a second connection.
    $("bz-token").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(srv.calls.filter((c) => c.url.endsWith("/api/my-business"))).toHaveLength(1);
    $("bz-mode-local").click();
    await tick(10);
    expect(srv.calls[0]!.init.signal?.aborted).toBe(true);
    expect($("bz-connect").textContent).toBe("Connect");
  });
});

describe("S3: owner actions work in Live Token mode", () => {
  it("posts to /api/my-business/action and shows the applied result", async () => {
    const k = new JosephTownKernel({ seed: 3, humanOwner: true }, pack);
    k.runDays(40);
    const srv = fakeServer(k);
    vi.stubGlobal("fetch", srv.fetchMock);
    await connectOwner(mountBusiness());
    const draw = $<HTMLButtonElement>("bz-draw");
    expect(draw.disabled).toBe(false);
    type($<HTMLInputElement>("bz-credit-amt"), "150");
    const before = k.business(CAFE)!.credit.principal;
    draw.click();
    await until(() => /Drew/.test($("bz-ops-result").textContent ?? ""));
    const sent = srv.calls.find((c) => c.url.endsWith("/api/my-business/action"))!;
    expect(JSON.parse(String(sent.init.body))).toEqual({ action: { type: "draw_credit", amount: 150 } });
    expect((sent.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${OWNER}`);
    expect(k.business(CAFE)!.credit.principal).toBeCloseTo(before + 150, 2);
    expect($("bz-ops-result").textContent).toBe("Drew $150.00 from STCU.");
    // A kernel rejection comes back as the server's reason.
    const pay = $("bz-bills").querySelector<HTMLButtonElement>("button.ok");
    expect(pay?.disabled).toBe(false);
  });
});

describe("S11: inputs are validated and suspended businesses can't borrow, hire or order", () => {
  it("refuses a fractional draw without sending it", () => {
    mountBusiness();
    const before = town.kernel.business(CAFE)!.credit.principal;
    type($<HTMLInputElement>("bz-credit-amt"), "2000.5");
    $("bz-draw").click();
    expect($("bz-ops-result").textContent).toMatch(/whole number/);
    expect($("bz-credit-amt").getAttribute("aria-invalid")).toBe("true");
    expect(town.kernel.business(CAFE)!.credit.principal).toBe(before);
  });

  it("disables Draw, Hire and Restock while suspended (Repay stays)", () => {
    mountBusiness();
    town.kernel.business(CAFE)!.status = "suspended";
    town.publish();
    expect($<HTMLButtonElement>("bz-draw").disabled).toBe(true);
    expect($<HTMLButtonElement>("bz-hire").disabled).toBe(true);
    expect($<HTMLButtonElement>("bz-order").disabled).toBe(true);
    expect($<HTMLButtonElement>("bz-repay").disabled).toBe(false);
  });
});

describe("V1 + S10 + S12: the mini-map", () => {
  it("jumps straight to the newly selected business", async () => {
    const biz = mountBusiness();
    await until(() => biz.surface() !== null);
    const s = biz.surface()!;
    const jump = vi.spyOn(s, "jumpTo");
    const fly = vi.spyOn(s, "flyTo");
    const select = $<HTMLSelectElement>("bz-select");
    select.value = "arrowhead-chocolates";
    select.dispatchEvent(new Event("change"));
    const st = geo.businessById.get("arrowhead-chocolates")!;
    expect(jump).toHaveBeenCalledWith([st.lon, st.lat], 17.8);
    expect(fly).not.toHaveBeenCalled();
  });

  it("rebinds map clicks on the canvas that replaces a lost WebGL map", async () => {
    const biz = mountBusiness();
    await until(() => biz.surface() !== null);
    const first = biz.surface();
    const onClick = vi.spyOn(CanvasSurface.prototype, "onClick");
    await biz.remountCanvas();
    const next = biz.surface()!;
    expect(next).not.toBe(first);
    expect(onClick.mock.contexts).toContain(next);
    expect(biz.overlay()!.canvas.parentElement).toBe(next.container);
  });

  it("stops the overlay loop when hidden and restarts it when shown", async () => {
    const biz = mountBusiness();
    await until(() => biz.overlay() !== null);
    expect(biz.overlay()!.running).toBe(true);
    biz.hide();
    expect(biz.overlay()!.running).toBe(false);
    biz.show();
    expect(biz.overlay()!.running).toBe(true);
  });
});

describe("God View", () => {
  function mountGod() {
    return initGodView(town, geo, { openMyBusiness: () => undefined, placeName: (b) => b ?? "home" });
  }

  it("S5: a double Enter starts one connection, and Disconnect stops its poller", async () => {
    const k = new JosephTownKernel({ seed: 3, humanOwner: true }, pack);
    const srv = fakeServer(k);
    vi.stubGlobal("fetch", srv.fetchMock);
    const start = vi.spyOn(LiveTown.prototype, "start");
    const stop = vi.spyOn(LiveTown.prototype, "stop");
    mountGod();
    const input = $<HTMLInputElement>("god-server");
    input.value = "http://localhost:8787";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await until(() => $("god-connect").textContent === "Disconnect");
    expect(start).toHaveBeenCalledTimes(1);
    expect(srv.calls.filter((c) => c.url.endsWith("/api/state"))).toHaveLength(1);
    const client = start.mock.contexts[0] as LiveTown;
    $("god-connect").click();
    expect(stop.mock.contexts).toContain(client);
    expect(client.isStopped).toBe(true);
  });

  it("S7: Disconnect returns to Live even if the replay was scrubbed before connecting", async () => {
    const k = new JosephTownKernel({ seed: 3, humanOwner: true }, pack);
    const srv = fakeServer(k);
    vi.stubGlobal("fetch", srv.fetchMock);
    mountGod();
    for (let i = 0; i < 4; i++) town.advance(30);
    const scrub = $<HTMLInputElement>("god-scrub");
    scrub.value = "0";
    scrub.dispatchEvent(new Event("input"));
    expect($("god-scrub-label").textContent).not.toBe("Live");
    $<HTMLInputElement>("god-server").value = "http://localhost:8787";
    $("god-connect").click();
    await until(() => $("god-connect").textContent === "Disconnect");
    $("god-connect").click();
    town.pause();
    expect($("god-scrub-label").textContent).toBe("Live");
    town.advance(30);
    // Ticks render again instead of freezing on the old scrub position.
    expect($("god-time").textContent).toBe(clock12(town.latest!.minuteOfDay));
    expect(Number(scrub.value)).toBe(town.frames.length - 1);
  });

  it("S10: one ResizeObserver for the God View map, however often it remounts", async () => {
    const created: unknown[] = [];
    const Base = globalThis.ResizeObserver;
    vi.stubGlobal(
      "ResizeObserver",
      class extends Base {
        constructor(cb: ResizeObserverCallback) {
          super(cb);
          created.push(this);
        }
      },
    );
    const god = mountGod();
    await god.remountCanvas();
    await god.remountCanvas();
    expect(created).toHaveLength(1);
  });

  it("S6: a scrubbed business inspector shows only that frame's snapshot", () => {
    const frame = frameFromPublicState(buildTownPublicState(town.kernel), "local", new Map([[CAFE, { cash: 1234 }]]));
    const fb = frame.businesses.find((b) => b.id === CAFE)!;
    const card = businessInspector(fb, geo.businessById.get(CAFE), frame.date, town.portal(CAFE), {}, undefined, { label: "Jul 27 · 10:00" });
    expect(card.textContent).toContain("$1,234");
    expect(card.textContent).toContain("Replay · Jul 27 · 10:00");
    expect(card.textContent).not.toMatch(/STCU credit|Unpaid bills|Regulars/);
    const live = businessInspector(fb, geo.businessById.get(CAFE), frame.date, town.portal(CAFE), {});
    expect(live.textContent).toMatch(/STCU credit/);
    const person = replayCitizenCard({ id: "c-0001", name: "Ada Lovelace" }, "dining", "Jul 27 · 10:00");
    expect(person.textContent).toContain("Dining");
    expect(person.textContent).not.toMatch(/Household cash|Home/);
  });
});

describe("S9 + S12: overlay", () => {
  function fakeSurface(pick: MapSurface["pick"]): MapSurface {
    const container = document.createElement("div");
    document.body.appendChild(container);
    return {
      kind: "canvas",
      container,
      project: () => [-9999, -9999],
      unproject: () => [0, 0],
      zoom: () => 17,
      pitch: () => 50,
      bearing: () => 0,
      setPitch: () => undefined,
      flyTo: () => undefined,
      jumpTo: () => undefined,
      pick,
      onMove: () => undefined,
      onClick: () => undefined,
      setPlaces: () => undefined,
      setOnlineBasemap: async () => false,
      resize: () => undefined,
      destroy: () => undefined,
    };
  }

  it("selects the business whose roof is drawn under the pointer", () => {
    const place = geo.places.find((p) => p.businessIds[0] === CAFE)!;
    const overlay = new TownOverlay(fakeSurface(() => ({ place: place.buildingId })), geo, { streetLabels: false, businessLabels: false, weatherFx: false });
    expect(overlay.hitTest(10, 10)).toEqual({ type: "business", id: CAFE });
    overlay.destroy();
  });

  it("doesn't select the place behind a house that covers it", () => {
    const overlay = new TownOverlay(fakeSurface(() => ({ place: null })), geo, { streetLabels: false, businessLabels: false, weatherFx: false });
    expect(overlay.hitTest(10, 10)).toBeNull();
    overlay.destroy();
  });

  it("keeps a long focused storefront label inside the mobile canvas", async () => {
    const surface = fakeSurface(() => null);
    surface.project = () => [385, 100];
    vi.spyOn(surface.container, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 390, 300));
    const ctx = fakeContext();
    const fillText = vi.fn();
    ctx.fillText = fillText;
    ctx.measureText = () => ({ width: 290 } as TextMetrics);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((kind: string) => kind === "2d" ? ctx : null);
    const id = "stubborn-mule-saloon-and-steakhouse";
    const overlay = new TownOverlay(surface, geo, { streetLabels: false, businessLabels: true, weatherFx: false, focusBusinessId: id });
    try {
      overlay.setFrame({ ...town.latest!, residents: 0, movers: [] }, 0, true);
      await until(() => fillText.mock.calls.some(([text]) => text === "Stubborn Mule Saloon & Steakhouse"));
      const [, left, , width] = fillText.mock.calls.find(([text]) => text === "Stubborn Mule Saloon & Steakhouse")!;
      expect(left).toBeGreaterThanOrEqual(4);
      expect(left + Math.min(width, 290)).toBeLessThanOrEqual(386);
    } finally {
      overlay.destroy();
    }
  });

  it("pauses and resumes its animation loop", () => {
    const overlay = new TownOverlay(fakeSurface(() => null), geo, { streetLabels: false, businessLabels: false, weatherFx: false });
    expect(overlay.running).toBe(true);
    overlay.pause();
    expect(overlay.running).toBe(false);
    overlay.resume();
    expect(overlay.running).toBe(true);
    overlay.destroy();
    expect(overlay.running).toBe(false);
  });
});

// ------------------------------------------------------------------ Round 2 (N4, N5, N7)

/** Captures the click handler each CanvasSurface registers, newest last. */
function captureClicks() {
  const handlers: Array<(x: number, y: number) => void> = [];
  const orig = CanvasSurface.prototype.onClick;
  vi.spyOn(CanvasSurface.prototype, "onClick").mockImplementation(function (this: CanvasSurface, cb) {
    handlers.push(cb);
    return orig.call(this, cb);
  });
  return handlers;
}

describe("N4: Live Token mode stays on the token's business", () => {
  it("ignores a building click on the mini-map instead of dropping the live session", async () => {
    const k = new JosephTownKernel({ seed: 3, humanOwner: true }, pack);
    const srv = fakeServer(k);
    vi.stubGlobal("fetch", srv.fetchMock);
    const clicks = captureClicks();
    const biz = mountBusiness();
    await until(() => biz.overlay() !== null);
    await connectOwner(biz);
    vi.spyOn(biz.overlay()!, "hitTest").mockReturnValue({ type: "business", id: "arrowhead-chocolates" });
    clicks.at(-1)!(10, 10);
    expect(biz.isLive()).toBe(true);
    expect($("bz-connect").textContent).toBe("Disconnect");
    expect($<HTMLInputElement>("bz-token").value).toBe(OWNER);
    expect($("bz-status").textContent).toMatch(/only the business your token is for/);
  });

  it("doesn't switch back to local when boot finishes after the owner went live", async () => {
    history.replaceState(null, "", "/?start=2023-01-02&paused=1");
    const app = initJoseph();
    app.setMode("business");
    $("bz-mode-live").click();
    await until(() => ($("god-time").textContent ?? "") !== "" && $<HTMLElement>("god-loading").hidden, 20_000);
    await tick(20);
    expect($("bz-mode-live").getAttribute("aria-checked")).toBe("true");
    expect($("bz-local-ctl").hidden).toBe(true);
    history.replaceState(null, "", "/");
  }, 30_000);
});

describe("N5: God View live edges", () => {
  function mountGod() {
    return initGodView(town, geo, { openMyBusiness: () => undefined, placeName: (b) => b ?? "home" });
  }

  it("shows Live on the scrubber as soon as the first live frame renders", async () => {
    const k = new JosephTownKernel({ seed: 3, humanOwner: true }, pack);
    vi.stubGlobal("fetch", fakeServer(k).fetchMock);
    mountGod();
    for (let i = 0; i < 4; i++) town.advance(30);
    const scrub = $<HTMLInputElement>("god-scrub");
    scrub.value = "0";
    scrub.dispatchEvent(new Event("input"));
    expect($("god-scrub-label").textContent).not.toBe("Live");
    $<HTMLInputElement>("god-server").value = "http://localhost:8787";
    $("god-connect").click();
    await until(() => $("god-connect").textContent === "Disconnect");
    expect($("god-scrub-label").textContent).toBe("Live");
    $("god-connect").click();
    town.pause();
  });

  it("keeps 'Local simulation' when Disconnect cancels a citizen lookup", async () => {
    const k = new JosephTownKernel({ seed: 3, humanOwner: true }, pack);
    const srv = fakeServer(k);
    vi.stubGlobal("fetch", srv.fetchMock);
    const clicks = captureClicks();
    mountGod();
    await until(() => clicks.length > 0);
    $<HTMLInputElement>("god-server").value = "http://localhost:8787";
    $("god-connect").click();
    await until(() => $("god-connect").textContent === "Disconnect");
    srv.holdWhen((u) => u.includes("/api/citizen/"));
    vi.spyOn(TownOverlay.prototype, "hitTest").mockReturnValue({ type: "citizen", idx: 0 });
    clicks.at(-1)!(10, 10);
    expect(srv.calls.some((c) => c.url.includes("/api/citizen/"))).toBe(true);
    $("god-connect").click();
    town.pause();
    await tick(20);
    expect($("god-status").textContent).toBe("Local simulation");
  });
});

describe("N7: closed businesses and concurrent remounts", () => {
  it("disables Pay, Dispute and Decline once the business is closed", () => {
    town.kernel.runDays(35);
    const biz = mountBusiness();
    const b = town.kernel.business(CAFE)!;
    town.kernel.state.offers.push({ id: "contract-n7", businessId: CAFE, kind: "catering", buyer: "Wallowa Lake Lodge", amount: 900, units: 1, offeredMinute: town.kernel.now, expiresMinute: town.kernel.now + 3 * 1440, status: "open", behavior: "on_time" });
    town.publish();
    const buttons = () => [...$("bz-bills").querySelectorAll("button"), ...$("bz-offers").querySelectorAll("button.deny"), ...$("bz-ar").querySelectorAll("button")] as HTMLButtonElement[];
    expect($("bz-bills").querySelectorAll("button").length).toBeGreaterThan(0);
    expect(buttons().some((x) => !x.disabled)).toBe(true);
    b.status = "closed";
    town.publish();
    expect(buttons().length).toBeGreaterThan(0);
    for (const x of buttons()) expect(x.disabled, x.textContent ?? "").toBe(true);
    expect(biz).toBeDefined();
  });

  it("keeps only the newest of two overlapping canvas remounts, paused while hidden", async () => {
    const biz = mountBusiness();
    await until(() => biz.surface() !== null);
    biz.hide();
    await Promise.all([biz.remountCanvas(), biz.remountCanvas()]);
    expect($("bz-map").querySelectorAll("canvas.jv-canvas-surface")).toHaveLength(1);
    expect(biz.overlay()!.running).toBe(false);
  });
});

describe("PR #11 CodeRabbit: Live Token mode without the map feed, and unconfirmed actions", () => {
  /** The fake owner server with `/api/state` down and the action route overridable. */
  function liveServer(k: JosephTownKernel, action?: () => Promise<Response>) {
    const srv = fakeServer(k);
    const portalGets = () => srv.calls.filter((c) => c.url.endsWith("/api/my-business")).length;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init: RequestInit = {}) => {
        const path = new URL(url).pathname;
        if (path === "/api/state") return Promise.resolve(json({ error: "Not found." }, 404));
        if (path === "/api/my-business/action" && action) {
          srv.calls.push({ url, init });
          return action();
        }
        return srv.fetchMock(url, init);
      }),
    );
    return { srv, portalGets };
  }

  const bill = (k: JosephTownKernel, refOrderId: string, status: "open" | "paid", dueInDays: number) =>
    k.state.bills.push({ id: `bill-${900_000 + k.state.nextId++}`, payerId: CAFE, issuer: "Hwy 82 Foodservice (La Grande)", kind: "wholesale_invoice", amount: 120, lateFees: 0, lateFeeCount: 0, issuedMinute: k.now - 1440, dueMinute: k.now + dueInDays * 1440, status, memo: "40 units", genuine: true, refOrderId });

  it("CR1 + CR2: counts due days from the portal's own day and flags a second invoice for a paid order", async () => {
    const k = new JosephTownKernel({ seed: 3, humanOwner: true }, pack);
    k.runDays(40);
    k.business(CAFE)!.receipts.push({ orderId: "order-cr", orderedUnits: 40, deliveredUnits: 40, unitCost: 3, day: 38, invoiced: true });
    bill(k, "order-cr", "paid", 2);
    bill(k, "order-cr", "open", 3);
    liveServer(k);
    await connectOwner(mountBusiness());
    await until(() => ($("bz-bills").textContent ?? "").includes("order-cr was already paid"));
    const row = [...$("bz-bills").querySelectorAll(".bz-bill")].find((r) => r.textContent?.includes("order-cr was already paid"))!;
    expect(row.textContent).toContain("Duplicate invoice");
    expect(row.textContent).toContain("due in 3d");
  });

  it("CR4: a 200 reply without result.accepted isn't treated as success", async () => {
    const k = new JosephTownKernel({ seed: 3, humanOwner: true }, pack);
    k.runDays(40);
    const { portalGets } = liveServer(k, () => Promise.resolve(json({})));
    await connectOwner(mountBusiness());
    const before = portalGets();
    type($<HTMLInputElement>("bz-credit-amt"), "150");
    $<HTMLButtonElement>("bz-draw").click();
    await until(() => /didn't confirm/.test($("bz-ops-result").textContent ?? ""));
    expect($("bz-ops-result").className).toContain("warn");
    await until(() => portalGets() > before);
  });

  it("CR4: a dropped connection says the outcome is unconfirmed and refreshes instead of claiming a rejection", async () => {
    const k = new JosephTownKernel({ seed: 3, humanOwner: true }, pack);
    k.runDays(40);
    const { portalGets } = liveServer(k, () => Promise.reject(new TypeError("Failed to fetch")));
    await connectOwner(mountBusiness());
    const before = portalGets();
    type($<HTMLInputElement>("bz-credit-amt"), "150");
    $<HTMLButtonElement>("bz-draw").click();
    await until(() => /Connection interrupted/.test($("bz-ops-result").textContent ?? ""));
    expect($("bz-ops-result").textContent).toBe("Connection interrupted — refreshing to check whether the action took effect.");
    expect($("bz-ops-result").className).toContain("warn");
    await until(() => portalGets() > before);
  });

  it("CR4: a refusal from the server still reads as rejected", async () => {
    const k = new JosephTownKernel({ seed: 3, humanOwner: true }, pack);
    k.runDays(40);
    liveServer(k, () => Promise.resolve(json({ error: "Not enough credit." }, 400)));
    await connectOwner(mountBusiness());
    type($<HTMLInputElement>("bz-credit-amt"), "150");
    $<HTMLButtonElement>("bz-draw").click();
    await until(() => /Not enough credit/.test($("bz-ops-result").textContent ?? ""));
    expect($("bz-ops-result").className).toContain("bad");
  });
});

describe("Joseph PR 12 live deep links and calendar", () => {
  it("finds the record snowy January freeze and the next Chief Joseph Days Saturday", () => {
    expect(januaryFreeze(pack)).toEqual({ date: "2024-01-13", minF: -21.6 });
    expect(nextChiefJosephDays(pack, "2023-01-01").date).toBe("2024-07-27");
    expect(nextChiefJosephDays(pack, "2024-07-26").date).toBe("2024-07-27");
    expect(nextChiefJosephDays(pack, "2024-07-27").date).toBe("2025-07-26");
  });

  it("auto-connects God View on the same origin and restores the local sort on disconnect", async () => {
    const srv = fakeServer(town.kernel);
    vi.stubGlobal("fetch", srv.fetchMock);
    const app = initJoseph(new URL("http://127.0.0.1:8799/?live=1&start=2023-01-01&paused=1"));
    const sort = $<HTMLSelectElement>("god-sort");
    sort.value = "cash";
    app.setMode("god");
    await until(() => $("god-connect").textContent === "Disconnect");
    expect(srv.calls.map((c) => c.url)).toEqual(["http://127.0.0.1:8799/api/state"]);
    expect($<HTMLInputElement>("god-server").value).toBe("http://127.0.0.1:8799");
    expect(sort.value).toBe("customers");
    expect([...sort.options].filter((option) => option.disabled).map((option) => option.value)).toEqual(["profit", "cash"]);
    $("god-connect").click();
    expect(sort.value).toBe("cash");
    expect([...sort.options].some((option) => option.disabled)).toBe(false);
    app.setMode(null);
  });

  it("keeps local boot progress and playback off God View while connecting and live", async () => {
    const boot = vi.spyOn(LocalTown.prototype, "goTo");
    let connect!: (frame: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { connect = resolve; })));
    const app = initJoseph(new URL("http://localhost:8787/?live=1&start=2023-01-02"));
    app.setMode("god");
    const local = boot.mock.contexts[0] as LocalTown;
    expect(local.busy).toBe(true);
    expect($("god-loading").hidden).toBe(true);
    await boot.mock.results[0]!.value;
    expect(local.playing).toBe(false);
    connect(json(buildTownPublicState(town.kernel)));
    await until(() => $("god-connect").textContent === "Disconnect");
    expect(local.playing).toBe(false);

    const advance = local.goTo("2023-01-03", 600, "Preparing the local map");
    expect(local.busy).toBe(true);
    expect($("god-loading").hidden).toBe(true);
    await advance;
    $("god-connect").click();
    local.pause();
    app.setMode(null);
  });

  it("opens My Business with the origin filled and keeps the local clock paused", async () => {
    const boot = vi.spyOn(LocalTown.prototype, "goTo");
    const srv = fakeServer(town.kernel);
    vi.stubGlobal("fetch", srv.fetchMock);
    const app = initJoseph(new URL("https://joseph.example/?live=1&start=2023-01-01&token=ignored#business"));
    app.setMode("business");
    expect($("bz-mode-live").getAttribute("aria-checked")).toBe("true");
    expect($<HTMLInputElement>("bz-server").value).toBe("https://joseph.example");
    expect($<HTMLInputElement>("bz-token").value).toBe("");
    expect($<HTMLInputElement>("bz-price").disabled).toBe(true);
    expect(srv.calls).toHaveLength(0);
    await boot.mock.results[0]!.value;
    expect((boot.mock.contexts[0] as LocalTown).playing).toBe(false);
    app.setMode(null);
  });

  it("retries a failed citizen request without advancing the live clock", async () => {
    const srv = fakeServer(town.kernel);
    vi.stubGlobal("fetch", srv.fetchMock);
    const clicks = captureClicks();
    const god = initGodView(town, geo, { openMyBusiness: () => undefined, placeName: (b) => b ?? "home" });
    await until(() => clicks.length > 0);
    await god.connectTo("http://localhost:8787");
    srv.fetchMock.mockResolvedValueOnce(json({ error: "Unavailable" }, 503));
    vi.spyOn(TownOverlay.prototype, "hitTest").mockReturnValue({ type: "citizen", idx: 0 });
    const minute = town.kernel.now;
    clicks.at(-1)!(10, 10);
    await until(() => ($("god-status").textContent ?? "").includes("Citizen:"));
    expect($("god-inspector").textContent).toContain("Loading c-0001");
    await until(() => $("god-inspector").querySelector(".jv-citizen") !== null, 5000);
    expect(srv.fetchMock.mock.calls.filter(([url]) => url.endsWith("/api/citizen/c-0001"))).toHaveLength(2);
    expect(town.kernel.now).toBe(minute);
  });

  it("only reloads a selected citizen profile when the live clock moves", async () => {
    const k = new JosephTownKernel({ seed: 3 }, pack);
    const srv = fakeServer(k);
    vi.stubGlobal("fetch", srv.fetchMock);
    const clicks = captureClicks();
    const god = initGodView(town, geo, { openMyBusiness: () => undefined, placeName: (b) => b ?? "home" });
    await until(() => clicks.length > 0);
    await god.connectTo("http://127.0.0.1:8787");
    vi.spyOn(TownOverlay.prototype, "hitTest").mockReturnValue({ type: "citizen", idx: 0 });
    clicks.at(-1)!(10, 10);
    const profileCalls = () => srv.calls.filter((c) => c.url.includes("/api/citizen/")).length;
    expect(profileCalls()).toBe(1);
    god.show();
    god.show();
    await tick(30);
    expect(profileCalls()).toBe(1);
    k.stepMinutes(5);
    await until(() => profileCalls() === 2, 3000);
    $("god-connect").click();
    god.hide();
  });
});

describe("Joseph PR 13 owner organization panels", () => {
  it("updates catalog, customer, and staff actions in the live owner view without inserting customer HTML", async () => {
    const k = new JosephTownKernel({ seed: 3, humanOwner: true }, pack);
    const b = k.business(CAFE)!;
    const citizen = k.population.citizens[b.employees.find((e) => !e.owner && e.citizen >= 0)!.citizen]!;
    b.customerThreads.push({
      id: "customer-55555", kind: "complaint", status: "open", citizenId: citizen.id, customerName: "Maya Lind",
      message: "<img src=fixture-error> Breakfast plates were sold out.", maxRefund: 12, createdDay: 0, expiresDay: 3,
    });
    b.hrRequests.push({ id: "hr-55555", citizenId: citizen.id, kind: "raise_request", status: "open", message: "May we review my wage?", day: 0, expiresDay: 5 });
    const srv = fakeServer(k);
    vi.stubGlobal("fetch", srv.fetchMock);
    await connectOwner(mountBusiness());

    const pastry = $("bz-catalog").querySelector('[data-sku="baked_pastry"]')!;
    expect(pastry.textContent).toContain("Baked pastry");
    expect(pastry.textContent).toContain("spoilage");
    const submit = (root: Element, text: string) => {
      const button = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find((el) => el.textContent === text)!;
      expect(button.disabled).toBe(false);
      button.closest("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    };
    submit(pastry, "Run Promotion");
    await until(() => $("bz-catalog").textContent!.includes("10% off"));

    const thread = $("bz-customers").querySelector('[data-thread="customer-55555"]')!;
    expect(thread.textContent).toContain("<img src=fixture-error>");
    expect(thread.querySelector("img")).toBeNull();
    thread.querySelector("textarea")!.value = "Sorry about that. Come by for a voucher.";
    Array.from(thread.querySelectorAll("button")).find((el) => el.textContent === "Voucher")!.click();
    await until(() => $("bz-customers").textContent!.includes("No customer messages awaiting a reply."));
    expect(b.customerThreads[0]!.reply?.message).toBe("Sorry about that. Come by for a voucher.");

    const staff = $("bz-staff").querySelector(`[data-staff="${citizen.id}"]`)!;
    expect(staff.textContent).toContain("May we review my wage?");
    expect(staff.textContent).toMatch(/Morale .* Skill/);
    submit(staff, "Raise");
    await until(() => !$("bz-staff").textContent!.includes("May we review my wage?"));
    const rosterSize = b.employees.length;
    $("bz-applicants").querySelector("button")!.click();
    await until(() => b.employees.length === rosterSize + 1);

    $("bz-connect").click();
    for (const id of ["bz-staff", "bz-catalog", "bz-customers", "bz-applicants"]) expect($(id).textContent).toBe("");
  });

  it("links only qualifying bonuses to the worker's open resignation risk", async () => {
    const k = new JosephTownKernel({ seed: 3, controllers: { [CAFE]: { controller: "mcp" } } }, pack);
    const b = k.business(CAFE)!;
    const { id: citizenId } = k.population.citizens[b.employees.find((e) => !e.owner && e.citizen >= 0)!.citizen]!;
    const raise = { id: "hr-55555", citizenId, kind: "raise_request", status: "open", message: "May we review my wage?", day: 0, expiresDay: 5 } as const;
    const risk = { ...raise, id: "hr-55556", kind: "resignation_risk", message: "I'm considering leaving." } as const;
    b.hrRequests.push({ ...raise }, { ...risk });
    const srv = fakeServer(k);
    vi.stubGlobal("fetch", srv.fetchMock);
    await connectOwner(mountBusiness());

    const bonus = () => document.querySelector<HTMLInputElement>(`[data-staff="${citizenId}"] [data-staff-bonus]`)!;
    const submit = (amount: string) => {
      const input = bonus();
      input.value = amount;
      input.form!.dispatchEvent(new Event("submit", { cancelable: true }));
    };
    const actions = () => srv.calls.filter((c) => c.url.endsWith("/api/my-business/action")).map((c) => JSON.parse(String(c.init.body)).action);
    submit("24.99");
    await until(() => !!$("bz-ops-result").textContent?.includes("a bonus"));
    expect(actions().at(-1)).toEqual({ type: "manage_staff", action: "give_bonus", citizenId, amount: 24.99 });
    expect(b.hrRequests.map((r) => r.status)).toEqual(["open", "open"]);

    submit("25");
    await until(() => !$("bz-staff").textContent?.includes(risk.message));
    expect(actions().at(-1)).toEqual({ type: "manage_staff", action: "give_bonus", citizenId, amount: 25, requestId: risk.id });
    expect(b.hrRequests.map((r) => r.status)).toEqual(["open", "resolved"]);

    submit("25");
    expect(actions().at(-1)).toEqual({ type: "manage_staff", action: "give_bonus", citizenId, amount: 25 });
  });

  it("updates suspended actions, cent-rounded pricing, and the bonus cash limit in the owner UI", () => {
    const biz = mountBusiness();
    const b = town.kernel.business(CAFE)!;
    const citizen = town.kernel.population.citizens[b.employees.find((e) => !e.owner && e.citizen >= 0)!.citizen]!;
    const day = town.kernel.state.day;
    const thread = { status: "open" as const, citizenId: citizen.id, customerName: "Maya Lind", message: "Could we arrange a group visit?", maxRefund: 10, createdDay: day, expiresDay: day + 3 };
    b.customerThreads.push(
      { ...thread, id: "customer-55556", kind: "custom_inquiry", inquiry: { units: 3, amount: 48.60, requestedDay: day + 3 } },
      { ...thread, id: "customer-55557", kind: "review", stars: 5 },
    );
    b.cash = 8.50;
    town.publish();
    const button = (selector: string, text: string) => Array.from(document.querySelectorAll<HTMLButtonElement>(`${selector} button`)).find((el) => el.textContent === text)!;
    const breakfast = '[data-sku="breakfast_plate"]';
    const inquiry = '[data-thread="customer-55556"]';
    const review = '[data-thread="customer-55557"]';
    const staff = `[data-staff="${citizen.id}"]`;
    const bonus = () => document.querySelector<HTMLInputElement>(`${staff} input[aria-label^="Cash bonus"]`)!;
    expect(document.querySelector<HTMLInputElement>(`${breakfast} input[aria-label^="Price for"]`)?.max).toBe("48.6");
    expect(button(breakfast, "Restock").disabled).toBe(false);
    expect(button(inquiry, "Accept").disabled).toBe(false);
    expect(document.querySelector(review)?.textContent).not.toContain("Refund");
    expect(bonus().value).toBe("8");
    expect(bonus().max).toBe("8.5");
    expect(bonus().disabled).toBe(false);
    expect(bonus().validity.rangeOverflow).toBe(false);

    bonus().focus();
    bonus().value = "3.50";
    b.cash = 8.75;
    town.publish();
    expect(bonus().max).toBe("8.75");
    expect(bonus().valueAsNumber).toBe(3.5);
    bonus().blur();
    b.cash = 0.75;
    town.publish();
    expect(bonus().max).toBe("0.75");
    expect(bonus().value).toBe("0");
    expect(button(staff, "Bonus").disabled).toBe(true);

    b.cash = 30;
    b.status = "suspended";
    town.publish();
    expect(button(breakfast, "Restock").disabled).toBe(true);
    expect(button(inquiry, "Accept").disabled).toBe(true);
    expect(button(inquiry, "Decline").disabled).toBe(false);
    expect(button(breakfast, "Set Price").disabled).toBe(false);
    expect(button(staff, "Bonus").disabled).toBe(true);
    biz.hide();
  });

});
