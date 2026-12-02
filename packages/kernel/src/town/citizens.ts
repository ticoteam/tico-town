import { minWageOnDate } from "./economics.js";
import { TownStream } from "./townRandom.js";
import type { TownBusiness, TownBusinessCategory, TownPack, TownPersona } from "./types.js";

/**
 * Joseph's ~1,054 residents, one by one: synthetic names, real ACS age brackets and household
 * sizes, a real home building on a real street, and a real employer (one of the 39 independent
 * businesses, a civic anchor, a remote employer, or a job up Highway 82). Generation is a pure
 * function of `(pack, seed)`, so the population never needs to be stored in a replay.
 */

export const CITIZEN_ACTIVITIES = ["sleeping", "commuting", "working", "school", "shopping", "dining", "errands", "leisure", "home"] as const;
export type CitizenActivity = (typeof CITIZEN_ACTIVITIES)[number];
export const ACT = Object.fromEntries(CITIZEN_ACTIVITIES.map((a, i) => [a, i])) as Record<CitizenActivity, number>;

export type TownAgeGroup = "infant" | "school_age" | "young_adult" | "adult" | "senior";
export type CitizenRole = "employed" | "student" | "child" | "retiree" | "not_in_labor_force";
export type EmployerKind = "independent" | "civic" | "remote" | "highway_commuter";

/** Employer ids for jobs outside Joseph's businesses. */
export const REMOTE_EMPLOYER = "remote";
export const HIGHWAY_COMMUTER_EMPLOYER = "highway_commuter";

export interface TownCitizen {
  /** `c-0001` … */
  id: string;
  idx: number;
  name: string;
  age: number;
  ageBracket: string;
  ageGroup: TownAgeGroup;
  householdIdx: number;
  role: CitizenRole;
  /** BLS ATUS schedule persona. */
  persona: TownPersona;
  profession: string | null;
  /** Business id, `remote`, `highway_commuter`, or null. */
  employerId: string | null;
  employerKind: EmployerKind | null;
  /** Base hourly wage (2023 $; never paid below the Oregon minimum in force). */
  hourlyWage: number;
  /** Owner-operator of an independent business. */
  owner: boolean;
}

export interface TownHousehold {
  /** `h-001` … */
  id: string;
  idx: number;
  buildingId: string;
  buildingIndex: number;
  address: string;
  lon: number;
  lat: number;
  roadNodeId: number;
  members: number[];
  tenure: "own" | "rent";
  /** Housing cost paid on the 1st (rent or mortgage, taxes, insurance). */
  monthlyHousing: number;
  /** Pensions, Social Security, disability, investments and side income, per week. */
  otherWeeklyIncome: number;
  /** Drawn from a lognormal around the ACS median ($54,444). */
  annualIncomeTarget: number;
}

/** A job slot at a business that no resident fills: someone who drives in from Enterprise or Lostine. */
export interface TownNonResidentStaff {
  businessId: string;
  name: string;
  profession: string;
  hourlyWage: number;
  owner: boolean;
}

export interface TownPopulation {
  citizens: TownCitizen[];
  households: TownHousehold[];
  nonResidentStaff: TownNonResidentStaff[];
  /** Business id → citizen indexes (residents) employed there at the start, owner first. */
  staffByEmployer: Record<string, number[]>;
}

const FIRST_NAMES = [
  "Ada", "Ben", "Cora", "Dale", "Edie", "Finn", "Gail", "Hank", "Iris", "Jack", "Kay", "Luke", "Mae", "Ned", "Opal", "Pete",
  "Quinn", "Rosa", "Sam", "Tess", "Uma", "Vern", "Wren", "Wade", "Yara", "Zeke", "Alma", "Boyd", "Clara", "Dean", "Ella", "Floyd",
  "Grace", "Hugh", "Ivy", "June", "Kurt", "Lena", "Milo", "Nora", "Otis", "Pearl", "Ray", "Sadie", "Ty", "Vera", "Walt", "Willa",
  "Amos", "Bea", "Cal", "Dot", "Eli", "Faye", "Gus", "Hazel", "Ike", "Jo", "Levi", "Mabel", "Noel", "Olive", "Roy", "Ruth",
];
const LAST_NAMES = [
  "Ashby", "Bennett", "Calder", "Dawson", "Ellis", "Fairbanks", "Garrison", "Hollister", "Ingram", "Jessup", "Keller", "Lindqvist",
  "McAlister", "Norby", "Osterman", "Prather", "Quaid", "Ransom", "Sorensen", "Thatcher", "Underwood", "Vance", "Whitlock", "Yates",
  "Abernathy", "Birchfield", "Coburn", "Delacroix", "Easley", "Fenwick", "Gallatin", "Harlan", "Iverson", "Juhl", "Kessler", "Larkin",
  "Merritt", "Nyquist", "Oakes", "Pendleton", "Rowley", "Strand", "Tollefson", "Upshaw", "Voss", "Wendt", "Yoder", "Zollinger",
];

const PROFESSIONS: Partial<Record<TownBusinessCategory, readonly string[]>> = {
  grocery: ["Grocery clerk", "Stocker", "Deli cook", "Produce manager", "Cashier", "Meat cutter"],
  restaurant: ["Line cook", "Server", "Dishwasher", "Bartender", "Host", "Prep cook"],
  cafe: ["Barista", "Baker", "Counter server", "Short-order cook"],
  brewpub: ["Brewer", "Server", "Line cook", "Bartender", "Dishwasher"],
  lodging: ["Front desk clerk", "Housekeeper", "Maintenance tech", "Innkeeper"],
  rv_park: ["Campground host", "Groundskeeper"],
  hardware: ["Hardware clerk", "Key and paint tech", "Yard hand"],
  lumber: ["Yard hand", "Forklift operator", "Delivery driver", "Sales counter clerk", "Estimator"],
  fuel: ["Fuel attendant", "Mechanic", "Cashier"],
  gift_shop: ["Shop clerk"],
  art_gallery: ["Gallery associate", "Bronze patina artist"],
  apparel: ["Boutique associate"],
  jewelry: ["Jeweler"],
  chocolatier: ["Chocolatier", "Counter clerk", "Candy packer"],
  liquor_store: ["Liquor clerk"],
  distillery: ["Distiller", "Tasting room host"],
  outdoor_outfitter: ["Outfitter", "Fly-tying instructor", "Rental tech"],
  guide_service: ["River guide", "Shuttle driver", "Trip coordinator"],
  bike_tours: ["Railrider guide", "Fleet mechanic", "Booking clerk"],
  real_estate: ["Real estate broker", "Office manager"],
  health_clinic: ["Registered nurse", "Medical assistant", "Physician", "Front office clerk", "Lab tech"],
  school: ["Teacher", "Para-educator", "Bus driver", "Custodian", "Cook"],
  government: ["City clerk", "Public works crew", "Forest ranger", "Wildland firefighter", "Planner"],
  post_office: ["Postal clerk", "Rural carrier"],
  credit_union: ["Loan officer", "Teller", "Branch manager"],
  community_center: ["Program coordinator"],
  fairgrounds: ["Fairgrounds caretaker"],
  museum: ["Museum docent"],
  arts_center: ["Arts educator"],
  visitor_center: ["Visitor guide"],
};
const OWNER_TITLE: Partial<Record<TownBusinessCategory, string>> = {
  restaurant: "Owner-chef",
  cafe: "Owner-baker",
  brewpub: "Owner-brewer",
  lodging: "Innkeeper-owner",
  art_gallery: "Gallery owner",
  jewelry: "Owner-jeweler",
  chocolatier: "Owner-chocolatier",
  distillery: "Owner-distiller",
  real_estate: "Principal broker",
  health_clinic: "Medical director",
  guide_service: "Outfitter-owner",
};
const REMOTE_PROFESSIONS = ["Remote software developer", "Remote accountant", "Remote designer", "Remote analyst", "Telehealth counselor", "Remote editor"];
const COMMUTER_PROFESSIONS = [
  "Nurse at Wallowa Memorial (Enterprise)", "County deputy", "Ranch hand", "Construction worker", "Wallowa County road crew",
  "Enterprise School District teacher", "Mill worker", "Rural electric lineman",
];

const CIVIC_WAGE: Record<string, number> = {
  school: 28, government: 27, post_office: 22, credit_union: 19.5, community_center: 18, fairgrounds: 17, museum: 18.5, arts_center: 18.5, visitor_center: 17,
};

const BRACKET_RANGES: Record<string, [number, number]> = {
  "0-4": [0, 4], "5-17": [5, 17], "18-24": [18, 24], "25-34": [25, 34], "35-44": [35, 44], "45-54": [45, 54], "55-64": [55, 64],
  "65-74": [65, 74], "75-84": [75, 84], "85+": [85, 94],
};

/** Labor-force participation by age, used to pick exactly `demographics.employed` workers. */
function employmentRate(age: number): number {
  if (age < 18) return 0;
  if (age < 25) return 0.55;
  if (age < 55) return 0.82;
  if (age < 65) return 0.62;
  if (age < 75) return 0.2;
  return 0.03;
}

function ageGroupOf(age: number): TownAgeGroup {
  if (age < 5) return "infant";
  if (age < 18) return "school_age";
  if (age < 25) return "young_adult";
  if (age < 65) return "adult";
  return "senior";
}

const round2 = (v: number) => Math.round(v * 100) / 100;

/** Household sizes from the ACS shares, nudged until they hold exactly `population` people. */
function householdSizes(pack: TownPack): number[] {
  const { households, population, householdSizeShares } = pack.demographics;
  const sizes: number[] = [];
  const entries = Object.entries(householdSizeShares).map(([k, share]) => [k === "7+" ? 7 : Number(k), share] as const);
  for (const [size, share] of entries) for (let i = 0; i < Math.round(share * households); i++) sizes.push(size);
  while (sizes.length > households) sizes.pop();
  while (sizes.length < households) sizes.push(2);
  sizes.sort((a, b) => a - b);
  let total = sizes.reduce((s, v) => s + v, 0);
  // Grow 2→3, 3→4, then 1→2 (from the larger end) until everyone has a home; shrink the other way.
  for (let guard = 0; total < population && guard < 10_000; guard++) {
    const at = sizes.findIndex((s) => s === 2) >= 0 ? sizes.lastIndexOf(2) : sizes.lastIndexOf(1);
    const idx = at >= 0 ? at : sizes.length - 1;
    sizes[idx]! += 1;
    total++;
    sizes.sort((a, b) => a - b);
  }
  for (let guard = 0; total > population && guard < 10_000; guard++) {
    const idx = sizes.findIndex((s) => s > 1);
    sizes[idx]! -= 1;
    total--;
  }
  return sizes.sort((a, b) => b - a);
}

/** Deterministic Fisher–Yates on a copy. */
function shuffled<T>(items: readonly T[], stream: TownStream, key: number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = stream.int(i + 1, key, i);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export function independentBusinesses(pack: TownPack): TownBusiness[] {
  return pack.businesses.filter((b) => b.ticoEligible && b.role === "independent");
}

export function civicAnchors(pack: TownPack): TownBusiness[] {
  return pack.businesses.filter((b) => !(b.ticoEligible && b.role === "independent"));
}

export function generateTownPopulation(pack: TownPack, seed: number): TownPopulation {
  const rng = new TownStream(seed, "population");
  const demo = pack.demographics;

  // ---- people with real ACS age brackets
  interface Person {
    age: number;
    bracket: string;
  }
  const people: Person[] = [];
  let k = 0;
  for (const [bracket, count] of Object.entries(demo.ageBrackets)) {
    const [lo, hi] = BRACKET_RANGES[bracket] ?? [30, 60];
    for (let i = 0; i < count; i++) people.push({ age: lo + rng.int(hi - lo + 1, 1, k++), bracket });
  }
  while (people.length < demo.population) people.push({ age: 40, bracket: "35-44" });
  people.length = demo.population;

  // ---- households (ACS sizes) filled family-first
  const sizes = householdSizes(pack);
  const kids = shuffled(people.filter((p) => p.age < 18), rng, 2);
  const parents = shuffled(people.filter((p) => p.age >= 25 && p.age < 55), rng, 3);
  const others = shuffled(people.filter((p) => p.age >= 18 && !(p.age >= 25 && p.age < 55)), rng, 4).sort((a, b) => a.age - b.age);
  const pop = (...pools: Person[][]): Person => {
    for (const pool of pools) if (pool.length > 0) return pool.pop()!;
    throw new Error("Population pools exhausted");
  };
  /** Partner closest in age to `age` from the remaining adults. */
  const partner = (age: number): Person => {
    const pool = parents.length > 0 && Math.abs(parents.at(-1)!.age - age) < 20 ? parents : others.length > 0 ? others : parents.length > 0 ? parents : kids;
    let best = 0;
    for (let i = 1; i < pool.length; i++) if (Math.abs(pool[i]!.age - age) < Math.abs(pool[best]!.age - age)) best = i;
    return pool.splice(best, 1)[0]!;
  };
  const householdMembers: Person[][] = sizes.map(() => []);
  sizes.forEach((size, h) => {
    if (size < 3) return;
    const head = pop(parents, others);
    const members = [head];
    if (size >= 2) members.push(partner(head.age));
    while (members.length < size) members.push(pop(kids, others, parents));
    householdMembers[h] = members;
  });
  // Single parents with one child, while children remain.
  sizes.forEach((size, h) => {
    if (size !== 2 || kids.length === 0 || parents.length === 0) return;
    householdMembers[h] = [pop(parents), pop(kids)];
  });
  // Couples (closest ages), then singles; leftover children join the youngest households as grandkids.
  const adultsLeft = () => parents.length + others.length;
  sizes.forEach((size, h) => {
    if (householdMembers[h]!.length > 0) return;
    const head = pop(others, parents, kids);
    const members = [head];
    while (members.length < size) members.push(adultsLeft() > 0 ? partner(head.age) : pop(kids));
    householdMembers[h] = members;
  });
  for (let h = 0; kids.length > 0; h = (h + 1) % sizes.length) householdMembers[h]!.push(kids.pop()!);

  // ---- homes: distinct dwelling units in real residential buildings
  const unitSlots: number[] = [];
  pack.buildings.forEach((b, i) => {
    if (b.units > 0) for (let u = 0; u < b.units; u++) unitSlots.push(i);
  });
  const homes = shuffled(unitSlots, rng, 5).slice(0, sizes.length);
  if (homes.length < sizes.length) throw new Error(`Only ${homes.length} dwelling units for ${sizes.length} households`);

  // ---- citizens
  const citizens: TownCitizen[] = [];
  const households: TownHousehold[] = [];
  householdMembers.forEach((members, h) => {
    const surname = LAST_NAMES[rng.int(LAST_NAMES.length, 6, h)]!;
    const building = pack.buildings[homes[h]!]!;
    const memberIdx: number[] = [];
    for (const person of members.sort((a, b) => b.age - a.age)) {
      const idx = citizens.length;
      memberIdx.push(idx);
      const first = FIRST_NAMES[rng.int(FIRST_NAMES.length, 7, idx)]!;
      const ageGroup = ageGroupOf(person.age);
      citizens.push({
        id: `c-${String(idx + 1).padStart(4, "0")}`,
        idx,
        name: `${first} ${surname}`,
        age: person.age,
        ageBracket: person.bracket,
        ageGroup,
        householdIdx: h,
        role: person.age < 5 ? "child" : person.age < 18 ? "student" : person.age >= 65 ? "retiree" : "not_in_labor_force",
        persona: person.age >= 5 && person.age < 18 ? "student" : "retiree",
        profession: null,
        employerId: null,
        employerKind: null,
        hourlyWage: 0,
        owner: false,
      });
    }
    households.push({
      id: `h-${String(h + 1).padStart(3, "0")}`,
      idx: h,
      buildingId: building.id,
      buildingIndex: homes[h]!,
      address: building.address,
      lon: building.lon,
      lat: building.lat,
      roadNodeId: building.roadNodeId,
      members: memberIdx,
      tenure: "own",
      monthlyHousing: 0,
      otherWeeklyIncome: 0,
      annualIncomeTarget: 0,
    });
  });

  // ---- exactly `employed` workers, weighted by age-specific participation
  const adults = citizens.filter((c) => c.age >= 18);
  const keyed = adults.map((c) => ({ c, key: rng.u(8, c.idx) / Math.max(employmentRate(c.age), 1e-6) })).sort((a, b) => a.key - b.key || a.c.idx - b.c.idx);
  const workers = keyed.slice(0, Math.min(demo.employed, keyed.length)).map((e) => e.c);
  for (const w of workers) {
    w.role = "employed";
    w.persona = "employed";
  }
  // Young adults not working are students (community college, OSU online); others stay as drawn.
  for (const c of citizens) if (c.role === "not_in_labor_force" && c.age < 25) {
    c.role = "student";
    c.persona = "student";
  }

  // ---- job slots: independents (owner first), then civic anchors
  interface Slot {
    business: TownBusiness;
    owner: boolean;
    order: number;
  }
  const independents = independentBusinesses(pack);
  const anchors = civicAnchors(pack);
  const slots: Slot[] = [];
  for (const b of [...independents, ...anchors]) for (let i = 0; i < b.typicalStaff; i++) slots.push({ business: b, owner: i === 0 && b.role === "independent", order: i });
  const minCommuters = Math.round(0.07 * workers.length);
  const localResidentJobs = Math.min(Math.round(slots.length * 0.88), workers.length - demo.workFromHome - minCommuters);

  const pool = shuffled(workers, rng, 9);
  const takeWorker = (preferOwner: boolean): TownCitizen | undefined => {
    if (preferOwner) {
      const at = pool.findIndex((c) => c.age >= 30 && c.age <= 72);
      if (at >= 0) return pool.splice(at, 1)[0];
    }
    return pool.pop();
  };

  // Remote workers first (prefer 28–64), so local slots don't swallow them.
  const remote: TownCitizen[] = [];
  for (let i = pool.length - 1; i >= 0 && remote.length < demo.workFromHome; i--) {
    if (pool[i]!.age >= 28 && pool[i]!.age < 65) remote.push(pool.splice(i, 1)[0]!);
  }
  while (remote.length < demo.workFromHome && pool.length > 0) remote.push(pool.pop()!);
  remote.forEach((c, i) => {
    c.employerId = REMOTE_EMPLOYER;
    c.employerKind = "remote";
    c.profession = REMOTE_PROFESSIONS[i % REMOTE_PROFESSIONS.length]!;
    c.hourlyWage = round2(30 + rng.u(10, c.idx) * 26);
  });

  const staffByEmployer: Record<string, number[]> = {};
  const nonResidentStaff: TownNonResidentStaff[] = [];
  const ownerSlots = slots.filter((s) => s.owner);
  const otherSlots = shuffled(
    slots.filter((s) => !s.owner),
    rng,
    11,
  );
  let residentJobs = 0;
  const fill = (slot: Slot, n: number) => {
    const b = slot.business;
    const titles = PROFESSIONS[b.category] ?? ["Staff"];
    const profession = slot.owner ? (OWNER_TITLE[b.category] ?? "Owner-operator") : titles[slot.order % titles.length]!;
    const base = b.role === "independent" ? pack.economics.wagesByCategory[b.category] : (CIVIC_WAGE[b.category] ?? 20);
    const wage = round2(base * (slot.owner ? 1.35 : 0.92 + rng.u(12, n) * 0.3));
    const worker = residentJobs < localResidentJobs ? takeWorker(slot.owner) : undefined;
    if (worker) {
      residentJobs++;
      worker.employerId = b.id;
      worker.employerKind = b.role === "independent" ? "independent" : "civic";
      worker.profession = profession;
      worker.hourlyWage = wage;
      worker.owner = slot.owner;
      (staffByEmployer[b.id] ??= []).push(worker.idx);
    } else {
      const first = FIRST_NAMES[rng.int(FIRST_NAMES.length, 13, n)]!;
      const last = LAST_NAMES[rng.int(LAST_NAMES.length, 14, n)]!;
      nonResidentStaff.push({ businessId: b.id, name: `${first} ${last}`, profession, hourlyWage: wage, owner: slot.owner });
      staffByEmployer[b.id] ??= [];
    }
  };
  ownerSlots.forEach((s, i) => fill(s, i));
  otherSlots.forEach((s, i) => fill(s, 1000 + i));
  // Owners first in each roster.
  for (const ids of Object.values(staffByEmployer)) ids.sort((a, b) => Number(citizens[b]!.owner) - Number(citizens[a]!.owner) || a - b);

  // Everyone left in the pool drives up OR-82 to a job in Enterprise or beyond.
  pool.forEach((c, i) => {
    c.employerId = HIGHWAY_COMMUTER_EMPLOYER;
    c.employerKind = "highway_commuter";
    c.profession = COMMUTER_PROFESSIONS[i % COMMUTER_PROFESSIONS.length]!;
    c.hourlyWage = round2(18 + rng.u(15, c.idx) * 16);
  });

  // ---- incomes and housing
  const startMinWage = minWageOnDate(pack.economics, pack.meta.startDate);
  for (const hh of households) {
    const target = Math.round(demo.medianIncome * Math.exp(0.72 * rng.normal(16, hh.idx)));
    hh.annualIncomeTarget = target;
    let weeklyWages = 0;
    let pensions = 0;
    for (const m of hh.members) {
      const c = citizens[m]!;
      if (c.role === "employed") weeklyWages += Math.max(c.hourlyWage, startMinWage) * 34;
      else if (c.role === "retiree") pensions += 330 + rng.u(17, c.idx) * 230;
      else if (c.role === "not_in_labor_force" && rng.u(18, c.idx) < 0.3) pensions += 260;
    }
    const gap = Math.max(0, target / 52 - weeklyWages - pensions);
    hh.otherWeeklyIncome = round2(pensions + gap * 0.55);
    const seniorHead = citizens[hh.members[0]!]!.age >= 62;
    hh.tenure = rng.u(19, hh.idx) < (seniorHead ? 0.82 : 0.6) ? "own" : "rent";
    const rent = demo.medianRent * (0.7 + rng.u(20, hh.idx) * 0.6);
    const payment = hh.tenure === "rent" ? rent : seniorHead ? rent * 0.45 : rent * 1.15;
    hh.monthlyHousing = Math.round(Math.min(payment, Math.max(450, (target / 12) * 0.4)));
  }

  return { citizens, households, nonResidentStaff, staffByEmployer };
}
