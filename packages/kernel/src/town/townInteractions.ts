import { townMoney, type TownSkuState } from "./townCatalog.js";
import type { TownBusinessState } from "./townTypes.js";

export const CUSTOMER_THREAD_LIMIT = 30;
export const CUSTOMER_RESOLUTIONS = ["apologize", "refund", "voucher", "accept_inquiry", "decline"] as const;
export const CUSTOMER_STATUSES = ["open", "resolved", "expired", "all"] as const;
export type TownCustomerResolution = (typeof CUSTOMER_RESOLUTIONS)[number];

export interface TownCustomerThread {
  id: string;
  kind: "complaint" | "review" | "custom_inquiry";
  status: "open" | "resolved" | "expired";
  customerName: string;
  citizenId?: string;
  /** A visiting party's identity stays stable across the days of its trip. */
  partyId?: string;
  createdDay: number;
  expiresDay: number;
  message: string;
  sku?: string;
  stars?: number;
  maxRefund: number;
  inquiry?: { units: number; amount: number; requestedDay: number };
  reply?: { resolution: TownCustomerResolution; message: string; day: number; refundAmount?: number };
}

export function addCustomerThread(b: TownBusinessState, thread: TownCustomerThread): boolean {
  if (b.customerThreads.length >= CUSTOMER_THREAD_LIMIT) {
    const replace = b.customerThreads.findIndex((t) => t.status !== "open");
    if (replace < 0) return false;
    b.customerThreads.splice(replace, 1);
  }
  b.customerThreads.push(thread);
  b.stats.customerThreadsOpened++;
  return true;
}

export function cleanTownText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string" || value.length > maxLength) return undefined;
  const clean = value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/gu, " ").trim();
  return clean || undefined;
}

const FIRST = ["Maya", "Jordan", "Amelia", "Noah", "Evelyn", "Mateo", "Iris", "Elliot", "Claire", "Luca"];
const LAST = ["Lind", "Romero", "Hughes", "Kim", "Bennett", "Nguyen", "Hayes", "Ortiz", "Baker", "Brooks"];
export const visitorName = (u: number, v: number) => `${FIRST[Math.floor(u * FIRST.length)]} ${LAST[Math.floor(v * LAST.length)]}`;

export function inquiryDetails(b: TownBusinessState, sku: TownSkuState, day: number, event: string | null, u: number) {
  const rooms = sku.kind === "room_night";
  const units = rooms ? 2 + Math.floor(u * 3) : sku.kind === "appointment" ? 2 : Math.max(2, Math.min(Math.floor(sku.maxStock * 0.15), 6 + Math.floor(u * 24)));
  const amount = townMoney(units * sku.price * 0.9);
  const group = rooms ? "Wallowa Lake Hiking Club" : b.category === "cafe" ? "Joseph Charter School boosters" : u < 0.5 ? "Wallowa Valley Community Association" : "Joseph Charter School event committee";
  const requestedDay = day + 3;
  const detail = event ? ` for ${event}` : " for our group";
  return { group, units, amount, requestedDay, detail };
}

export function visitThreadDetails(b: TownBusinessState, sku: TownSkuState, outcome: number, amount: number, name: string, minute: number, day: number, publicReview: boolean, address?: string) {
  const negative = outcome !== 0;
  const stars = outcome === 0 ? (sku.price / sku.basePrice <= 1.1 ? 5 : 4) : outcome === 1 ? 1 : outcome === 2 ? 3 : 2;
  const hour = Math.floor(minute / 60);
  const time = `${hour % 12 || 12}:${String(minute % 60).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
  const visit = `I came by ${b.name} at ${time}`;
  const item = sku.label.toLowerCase();
  const experience = outcome === 0 ? `${visit}. Loved the ${item}.`
    : outcome === 1 ? `${visit}, but the door was closed during posted hours.`
    : outcome === 2 ? `${visit} for ${item} and left after a long wait.`
    : outcome === 3 ? `${visit}, but ${item} was already sold out.`
    : `${visit}. The new price for ${item} caught me by surprise.`;
  const thread: Pick<TownCustomerThread, "kind" | "message" | "createdDay" | "expiresDay" | "maxRefund" | "sku" | "stars"> = {
    kind: publicReview ? "review" : "complaint",
    message: address && negative ? `I'm ${name} from ${address}. ${experience}` : experience,
    createdDay: day, expiresDay: day + (negative ? 3 + day % 3 : 5),
    maxRefund: !negative ? 0 : amount > 0 ? amount : address ? townMoney(Math.min(25, sku.price * 0.5)) : 0,
    sku: sku.sku, ...(publicReview ? { stars } : {}),
  };
  return { thread, experience, stars };
}
