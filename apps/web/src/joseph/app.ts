/**
 * Joseph, OR dual-mode app: the God View (city control room) and My Business (owner portal) share
 * one in-browser kernel, so an owner's decisions show up on the town map and vice versa.
 */
import { initGodView } from "./godView.js";
import { initMyBusiness } from "./myBusiness.js";
import { buildTownGeo } from "./townGeo.js";
import { DEFAULT_SEAT, DEFAULT_START, LocalTown } from "./townSource.js";

export interface JosephApp {
  setMode(mode: "god" | "business" | null): void;
  onOpenBusiness(cb: () => void): void;
}

function startFromQuery(): { date: string; minute: number } {
  const q = new URLSearchParams(location.search);
  const date = q.get("start");
  const t = q.get("t");
  const m = t && /^(\d{1,2}):(\d{2})$/.exec(t);
  return {
    date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : DEFAULT_START.date,
    minute: m ? Math.min(1435, Number(m[1]) * 60 + Number(m[2])) : DEFAULT_START.minute,
  };
}

export function initJoseph(): JosephApp {
  const topbar = document.querySelector<HTMLElement>(".topbar");
  const syncTop = () => topbar && document.documentElement.style.setProperty("--topbar-h", `${topbar.offsetHeight}px`);
  syncTop();
  window.addEventListener("resize", syncTop);
  const local = new LocalTown();
  const geo = buildTownGeo(local.pack);
  const addressOf = new Map(local.pack.buildings.map((b) => [b.id, b.address]));

  const placeName = (buildingId: string | null): string => {
    if (!buildingId) return "home";
    const place = geo.placeByBuilding.get(buildingId);
    if (place) return place.businessIds.map((id) => geo.businessById.get(id)?.name ?? id).slice(0, 2).join(" / ");
    return addressOf.get(buildingId) ?? buildingId;
  };

  let openCb: () => void = () => undefined;
  let current: "god" | "business" | null = null;
  const q = new URLSearchParams(location.search);
  const seatId = q.get("business") ?? DEFAULT_SEAT;

  const god = initGodView(local, geo, {
    placeName,
    openMyBusiness: (id) => {
      biz.open(id);
      openCb();
    },
  });
  const biz = initMyBusiness(local, geo, { placeName, defaultServer: () => god.liveBase() });

  const start = startFromQuery();
  void local.goTo(start.date, start.minute, `Simulating Joseph from Jan 1, 2023 to ${start.date}…`).then(() => {
    if (local.kernel.business(seatId)) local.takeSeat(seatId);
    local.publish();
    if (q.get("paused") !== "1") local.play();
    // The owner may already be in Live Token mode; booting mustn't switch them back to local.
    if (!biz.isLive()) biz.open(local.seat?.businessId ?? seatId);
    if (current === "god") god.show();
  });

  return {
    setMode(mode) {
      current = mode;
      if (mode === "god") {
        biz.hide();
        god.show();
      } else if (mode === "business") {
        god.hide();
        biz.show();
      } else {
        god.hide();
        biz.hide();
        local.setSuspended(true);
      }
    },
    onOpenBusiness(cb) {
      openCb = cb;
    },
  };
}
