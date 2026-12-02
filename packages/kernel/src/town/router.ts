import { makeLocalProjection } from "./geo.js";
import type { LonLat, TownPack, TownPortalKind, TownRoads } from "./types.js";

export type TownTravelMode = "walk" | "drive";

export interface TownRoute {
  readonly mode: TownTravelMode;
  readonly from: number;
  readonly to: number;
  /** Node ids from `from` to `to` inclusive. */
  readonly nodes: readonly number[];
  /** Edge indexes into `roads.edges`, one per hop. */
  readonly edges: readonly number[];
  readonly meters: number;
  readonly seconds: number;
}

export interface TownRoadGraphOptions {
  /** Walking speed on every edge; default 1.35 m/s. */
  walkSpeedMps?: number;
  /** Max cached routes (FIFO eviction); default 50,000; 0 disables caching. */
  cacheSize?: number;
}

/** Binary min-heap keyed by float priority, storing node ids; stale entries are skipped by the caller. */
class NodeHeap {
  private prio = new Float64Array(256);
  private node = new Int32Array(256);
  size = 0;

  clear(): void {
    this.size = 0;
  }

  push(node: number, priority: number): void {
    if (this.size === this.prio.length) {
      const prio = new Float64Array(this.size * 2);
      prio.set(this.prio);
      this.prio = prio;
      const nodes = new Int32Array(this.size * 2);
      nodes.set(this.node);
      this.node = nodes;
    }
    let i = this.size++;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.prio[parent]! <= priority) break;
      this.prio[i] = this.prio[parent]!;
      this.node[i] = this.node[parent]!;
      i = parent;
    }
    this.prio[i] = priority;
    this.node[i] = node;
  }

  /** Removes the minimum and returns its node id. */
  pop(): number {
    const top = this.node[0]!;
    const lastPrio = this.prio[--this.size]!;
    const lastNode = this.node[this.size]!;
    let i = 0;
    for (;;) {
      let child = 2 * i + 1;
      if (child >= this.size) break;
      if (child + 1 < this.size && this.prio[child + 1]! < this.prio[child]!) child++;
      if (this.prio[child]! >= lastPrio) break;
      this.prio[i] = this.prio[child]!;
      this.node[i] = this.node[child]!;
      i = child;
    }
    this.prio[i] = lastPrio;
    this.node[i] = lastNode;
    return top;
  }
}

/**
 * A* router over a Town Pack street graph. Costs are travel seconds:
 * `drive` uses each edge's speed and skips `path` edges and the wrong way of
 * one-way streets; `walk` uses every edge in both directions at walking speed.
 * Routes are cached, so repeated trips (commutes, deliveries) cost a Map lookup.
 */
export class TownRoadGraph {
  readonly nodeCount: number;
  private readonly roads: TownRoads;
  private readonly project: (lon: number, lat: number) => [number, number];
  private readonly x: Float64Array;
  private readonly y: Float64Array;
  private readonly offsets: Int32Array;
  private readonly targets: Int32Array;
  private readonly entryEdge: Int32Array;
  /** 1 when the adjacency entry is walk-only (path edge or reverse of a one-way). */
  private readonly entryWalkOnly: Uint8Array;
  private readonly edgeDriveSeconds: Float64Array;
  private readonly edgeWalkSeconds: Float64Array;
  private readonly drivable: Uint8Array;
  private readonly maxDriveSpeed: number;
  /**
   * Scale <= 1 so that `scale * straightLine(u, v) <= edge.meters` holds for every
   * edge. With it, `scale * straightLine(v, target) / maxSpeed` is a consistent
   * (hence admissible) A* heuristic for any pack, even when stored lengths were
   * measured on unrounded geometry or the projection drifts from great-circle.
   */
  private readonly heuristicScale: number;
  private readonly walkSpeed: number;
  private readonly cacheSize: number;
  private readonly cache = new Map<number, TownRoute | null>();
  private readonly portals = new Map<TownPortalKind, number>();
  private readonly gScore: Float64Array;
  private readonly seen: Uint32Array;
  private readonly closed: Uint32Array;
  private readonly prevNode: Int32Array;
  private readonly prevEdge: Int32Array;
  private readonly heap = new NodeHeap();
  private generation = 0;
  cacheHits = 0;
  cacheMisses = 0;

  static fromPack(pack: TownPack, options?: TownRoadGraphOptions): TownRoadGraph {
    return new TownRoadGraph(pack.roads, options);
  }

  constructor(roads: TownRoads, options: TownRoadGraphOptions = {}) {
    this.roads = roads;
    this.walkSpeed = options.walkSpeedMps ?? 1.35;
    this.cacheSize = options.cacheSize ?? 50_000;
    const n = roads.nodes.length;
    this.nodeCount = n;
    const ref = roads.nodes[0] ?? { lon: 0, lat: 0 };
    this.project = makeLocalProjection(ref.lon, ref.lat);
    this.x = new Float64Array(n);
    this.y = new Float64Array(n);
    roads.nodes.forEach((node, i) => {
      if (node.id !== i) throw new Error(`Road node ${i} has id ${node.id}; ids must be dense indexes`);
      [this.x[i], this.y[i]] = this.project(node.lon, node.lat);
      if (node.portal) this.portals.set(node.portal, i);
    });

    const m = roads.edges.length;
    this.edgeDriveSeconds = new Float64Array(m);
    this.edgeWalkSeconds = new Float64Array(m);
    this.drivable = new Uint8Array(n);
    const degree = new Int32Array(n + 1);
    let maxSpeed = 1;
    roads.edges.forEach((edge, e) => {
      const isPath = edge.kind === "path";
      this.edgeDriveSeconds[e] = isPath ? Infinity : edge.meters / edge.speedMps;
      this.edgeWalkSeconds[e] = edge.meters / this.walkSpeed;
      if (!isPath) {
        maxSpeed = Math.max(maxSpeed, edge.speedMps);
        this.drivable[edge.from] = 1;
        this.drivable[edge.to] = 1;
      }
      degree[edge.from + 1]!++;
      degree[edge.to + 1]!++;
    });
    this.maxDriveSpeed = maxSpeed;
    let scale = 1;
    for (const edge of roads.edges) {
      const straight = Math.hypot(this.x[edge.from]! - this.x[edge.to]!, this.y[edge.from]! - this.y[edge.to]!);
      if (straight > 0) scale = Math.min(scale, edge.meters / straight);
    }
    this.heuristicScale = scale * (1 - 1e-9);
    for (let i = 0; i < n; i++) degree[i + 1]! += degree[i]!;
    this.offsets = degree;
    this.targets = new Int32Array(2 * m);
    this.entryEdge = new Int32Array(2 * m);
    this.entryWalkOnly = new Uint8Array(2 * m);
    const cursor = degree.slice(0, n);
    roads.edges.forEach((edge, e) => {
      const isPath = edge.kind === "path";
      const add = (a: number, b: number, walkOnly: boolean) => {
        const at = cursor[a]!++;
        this.targets[at] = b;
        this.entryEdge[at] = e;
        this.entryWalkOnly[at] = walkOnly ? 1 : 0;
      };
      add(edge.from, edge.to, isPath);
      add(edge.to, edge.from, isPath || edge.oneway === true);
    });

    this.gScore = new Float64Array(n);
    this.seen = new Uint32Array(n);
    this.closed = new Uint32Array(n);
    this.prevNode = new Int32Array(n);
    this.prevEdge = new Int32Array(n);
  }

  /** Node id of a highway portal, or undefined if the pack has none of that kind. */
  portal(kind: TownPortalKind): number | undefined {
    return this.portals.get(kind);
  }

  isDrivable(node: number): boolean {
    return this.drivable[node] === 1;
  }

  /** Nearest node (straight line); `drive` only considers nodes on drivable edges. */
  nearestNode(lon: number, lat: number, mode: TownTravelMode = "drive"): number {
    const [px, py] = this.project(lon, lat);
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < this.nodeCount; i++) {
      if (mode === "drive" && !this.drivable[i]) continue;
      const d = (this.x[i]! - px) ** 2 + (this.y[i]! - py) ** 2;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  /** Fastest route, or null when unreachable in that mode. Results are cached and shared; treat them as read-only. */
  route(from: number, to: number, mode: TownTravelMode = "drive"): TownRoute | null {
    const n = this.nodeCount;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= n || to < 0 || to >= n) {
      throw new RangeError(`Route endpoints must be road node ids in [0, ${n}): ${from} -> ${to}`);
    }
    const key = ((mode === "drive" ? 1 : 0) * n + from) * n + to;
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      this.cacheHits++;
      return cached;
    }
    this.cacheMisses++;
    const result = this.search(from, to, mode);
    if (this.cacheSize > 0) {
      if (this.cache.size >= this.cacheSize) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(key, result);
    }
    return result;
  }

  clearCache(): void {
    this.cache.clear();
    this.cacheHits = 0;
    this.cacheMisses = 0;
  }

  get cachedRoutes(): number {
    return this.cache.size;
  }

  /** Full polyline of a route along the real street geometry. */
  routeCoords(route: TownRoute): LonLat[] {
    const nodes = this.roads.nodes;
    const out: LonLat[] = [[nodes[route.from]!.lon, nodes[route.from]!.lat]];
    route.edges.forEach((e, i) => {
      const edge = this.roads.edges[e]!;
      const forward = edge.from === route.nodes[i];
      const mid = edge.coords ?? [];
      for (let k = 0; k < mid.length; k++) {
        const [lon, lat] = mid[forward ? k : mid.length - 1 - k]!;
        out.push([lon, lat]);
      }
      const next = nodes[route.nodes[i + 1]!]!;
      out.push([next.lon, next.lat]);
    });
    return out;
  }

  private search(from: number, to: number, mode: TownTravelMode): TownRoute | null {
    const drive = mode === "drive";
    if (drive && (!this.drivable[from] || !this.drivable[to])) return null;
    const edgeSeconds = drive ? this.edgeDriveSeconds : this.edgeWalkSeconds;
    const invSpeed = this.heuristicScale / (drive ? this.maxDriveSpeed : this.walkSpeed);
    const gen = ++this.generation;
    const tx = this.x[to]!;
    const ty = this.y[to]!;
    const h = (v: number) => Math.hypot(this.x[v]! - tx, this.y[v]! - ty) * invSpeed;

    this.heap.clear();
    this.seen[from] = gen;
    this.gScore[from] = 0;
    this.prevNode[from] = -1;
    this.heap.push(from, h(from));

    while (this.heap.size > 0) {
      const u = this.heap.pop();
      if (this.closed[u] === gen) continue;
      this.closed[u] = gen;
      if (u === to) return this.buildRoute(from, to, mode);
      const gu = this.gScore[u]!;
      for (let i = this.offsets[u]!, end = this.offsets[u + 1]!; i < end; i++) {
        if (drive && this.entryWalkOnly[i]) continue;
        const v = this.targets[i]!;
        if (this.closed[v] === gen) continue;
        const e = this.entryEdge[i]!;
        const g = gu + edgeSeconds[e]!;
        if (this.seen[v] !== gen || g < this.gScore[v]!) {
          this.seen[v] = gen;
          this.gScore[v] = g;
          this.prevNode[v] = u;
          this.prevEdge[v] = e;
          this.heap.push(v, g + h(v));
        }
      }
    }
    return null;
  }

  private buildRoute(from: number, to: number, mode: TownTravelMode): TownRoute {
    const nodes: number[] = [];
    const edges: number[] = [];
    let meters = 0;
    for (let v = to; v !== from; v = this.prevNode[v]!) {
      nodes.push(v);
      const e = this.prevEdge[v]!;
      edges.push(e);
      meters += this.roads.edges[e]!.meters;
    }
    nodes.push(from);
    nodes.reverse();
    edges.reverse();
    return { mode, from, to, nodes, edges, meters, seconds: this.gScore[to]! };
  }
}
