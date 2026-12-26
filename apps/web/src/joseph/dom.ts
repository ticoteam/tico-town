/**
 * Safe DOM helpers for the Joseph views. Every string from the kernel or a live server goes in as
 * `textContent` or an attribute value, never as HTML.
 */

type Child = Node | string | number | null | undefined | false;
type Attrs = Record<string, string | number | boolean | null | undefined | ((e: Event) => void)>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs | null = null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (typeof value === "function") {
        el.addEventListener(key.replace(/^on/, "").toLowerCase(), value as EventListener);
      } else if (key === "class") {
        el.className = String(value);
      } else if (key === "text") {
        el.textContent = String(value);
      } else if (value === true) {
        el.setAttribute(key, "");
      } else {
        el.setAttribute(key, String(value));
      }
    }
  }
  append(el, ...children);
  return el;
}

export function append(parent: Node, ...children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    parent.appendChild(typeof child === "object" ? child : document.createTextNode(String(child)));
  }
}

/** Replaces all children of `el`. */
export function fill(el: Element, ...children: Child[]): void {
  el.replaceChildren();
  append(el, ...children);
}

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
}

// ------------------------------------------------------------------ formatting

const usd0 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const usd2 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const int = new Intl.NumberFormat("en-US");

export function money(v: number | null | undefined, cents = false): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return (cents ? usd2 : usd0).format(v);
}

/** $4.05M / $812K / $930 */
export function moneyShort(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  const sign = v < 0 ? "-" : "";
  if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M`;
  if (a >= 1e4) return `${sign}$${Math.round(a / 1e3)}K`;
  if (a >= 1e3) return `${sign}$${(a / 1e3).toFixed(1)}K`;
  return `${sign}$${Math.round(a)}`;
}

export function count(v: number | null | undefined): string {
  return v === null || v === undefined || !Number.isFinite(v) ? "—" : int.format(Math.round(v));
}

export function pct(v: number | null | undefined, digits = 1): string {
  return v === null || v === undefined || !Number.isFinite(v) ? "—" : `${(v * 100).toFixed(digits)}%`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "2024-07-27" → "Jul 27, 2024" */
export function longDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return iso;
  return `${MONTHS[Number(m[2]) - 1] ?? m[2]} ${Number(m[3])}, ${m[1]}`;
}

/** "2024-07-27" → "Sat" (UTC calendar, so no timezone drift). */
export function weekdayShort(iso: string): string {
  const t = Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(t) ? WEEKDAYS[new Date(t).getUTCDay()]! : "";
}

/** 615 → "10:15 AM" */
export function clock12(minuteOfDay: number): string {
  const m = ((Math.floor(minuteOfDay) % 1440) + 1440) % 1440;
  const hh = Math.floor(m / 60);
  const mm = m % 60;
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${h12}:${String(mm).padStart(2, "0")} ${hh < 12 ? "AM" : "PM"}`;
}

/** Sim day index → ISO date, given the pack start date. */
export function dayToIso(startIso: string, day: number): string {
  const t = Date.parse(`${startIso}T00:00:00Z`) + day * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

export function titleCase(s: string): string {
  return s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function deg(v: number | null | undefined): string {
  return v === null || v === undefined || !Number.isFinite(v) ? "—" : `${Math.round(v)}°F`;
}

/** Formats remaining sim minutes as a compact countdown string. */
export function formatMinutesLeft(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  if (m === 0) return "Expired";
  if (m >= 120) {
    const h = Math.floor(m / 60);
    const rem = m % 60;
    return rem > 0 ? `${h}h ${rem}m left` : `${h}h left`;
  }
  return `${m} sim min left`;
}

/** Lightweight pure-SVG sparkline with optional zero baseline. */
export function sparklineSvg(
  values: readonly number[],
  opts: { width?: number; height?: number; color?: string; className?: string; label?: string; zeroBaseline?: boolean } = {},
): SVGSVGElement {
  const w = opts.width ?? 260;
  const hgt = opts.height ?? 54;
  const color = opts.color ?? "#38bdf8";
  const zeroBaseline = opts.zeroBaseline ?? true;
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${w} ${hgt}`);
  svg.setAttribute("class", opts.className ?? "bz-spark");
  svg.setAttribute("role", "img");
  if (opts.label) svg.setAttribute("aria-label", opts.label);
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length < 2) return svg;
  const rawMax = Math.max(...finite);
  const rawMin = Math.min(...finite);
  const max = zeroBaseline ? Math.max(rawMax, 1) : rawMax;
  const min = zeroBaseline ? Math.min(rawMin, 0) : rawMin;
  const span = max - min || 1;
  const pts = finite.map((v, i) => [
    (i / (finite.length - 1)) * w,
    rawMax === rawMin && !zeroBaseline ? hgt / 2 : hgt - 3 - ((v - min) / span) * (hgt - 6),
  ] as const);
  const area = document.createElementNS(NS, "path");
  area.setAttribute("d", `M0,${hgt} ${pts.map(([x, y]) => `L${x.toFixed(1)},${y.toFixed(1)}`).join(" ")} L${w},${hgt} Z`);
  area.setAttribute("fill", color);
  area.setAttribute("opacity", "0.14");
  const line = document.createElementNS(NS, "path");
  line.setAttribute("d", pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join(" "));
  line.setAttribute("fill", "none");
  line.setAttribute("stroke", color);
  line.setAttribute("stroke-width", "2");
  line.setAttribute("stroke-linejoin", "round");
  svg.append(area, line);
  return svg;
}
