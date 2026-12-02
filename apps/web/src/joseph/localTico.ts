import {
  TOWN_ESCALATE_AT,
  TOWN_LARGE_BILL,
  runTownPolicyInterrupt,
  runTownPolicyReview,
  type JosephTownKernel,
  type TownAction,
  type TownActionResult,
  type TownOwnerTopic,
} from "@tico-town/kernel";

export interface Deferred {
  key: string;
  /** Carried out on approve (or a tempered version on caution). */
  action: TownAction;
  /** Carried out on deny (e.g. declining the contract the owner turned down). */
  onDeny?: TownAction;
  /** For a bill payment: the total the owner was asked to approve (late fees may post after). */
  quoted?: number;
}

/**
 * What a seat leaves behind when the owner switches to another business: the moves still waiting
 * on an answer, keyed by ask id. Seating the owner there again picks them back up, so an
 * "Approve" given later still carries the move out.
 */
export interface ParkedSeat {
  deferred: Array<[string, Deferred]>;
}

const WAITING: TownActionResult = { accepted: false, reason: "Waiting for the owner's answer." };

/**
 * "You're the owner" in local mode. The seated business switches to an MCP-style controller (so its
 * `ask_owner` questions wait for a human instead of being answered at once) and this in-browser Tico
 * runs the same diligent baseline the kernel uses, except it asks before big moves: large bill
 * payments, disputes, contracts, temp hires and repairs. Approving an ask carries the move out right
 * away; an ask nobody answers falls back to standing policy when the kernel's owner timeout runs out.
 * Every move goes through `applyAction`, so it lands in the replay log like a real Tico's.
 */
export class LocalTicoSeat {
  readonly businessId: string;
  readonly bi: number;
  private lastSeq: number;
  private readonly deferred = new Map<string, Deferred>();
  private readonly pendingKeys = new Set<string>();
  private readonly proxy: JosephTownKernel;
  /** Things the owner should hear about from the last `process()` (e.g. a payment held back). */
  notes: string[] = [];

  constructor(private readonly k: JosephTownKernel, businessId: string, parked?: ParkedSeat) {
    const bi = k.state.businesses.findIndex((b) => b.id === businessId);
    if (bi < 0) throw new Error(`Unknown business: ${businessId}`);
    this.businessId = businessId;
    this.bi = bi;
    this.lastSeq = (k.state.inbox[businessId] ?? []).at(-1)?.seq ?? -1;
    if (k.state.businesses[bi]!.controller !== "mcp") k.setController(businessId, "mcp");
    for (const [askId, d] of parked?.deferred ?? []) {
      // Asks that timed out while the scripted baseline ran this business were already handled by
      // that baseline under standing policy; carrying them out again would double the move.
      const ask = k.state.asks.find((a) => a.id === askId);
      if (!ask || (ask.status === "answered" && ask.answeredBy === "scripted")) continue;
      this.remember(askId, d.key, d.action, d.onDeny, d.quoted);
    }
    // The baseline policy reads the kernel as usual; only its `act` calls come through `intercept`.
    this.proxy = new Proxy(k, {
      get: (target, prop) => {
        if (prop === "act") return (_bi: number, action: TownAction) => this.intercept(action);
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  /**
   * Hands the business back to the scripted baseline and returns the moves still waiting on the
   * owner, to hand to the next seat for this business. While parked, the kernel's owner timeout
   * still answers them with standing policy, exactly as for any unanswered ask.
   */
  release(): ParkedSeat {
    // Anything already answered is carried out while this seat still holds the business.
    this.resolveAnswered();
    const b = this.k.state.businesses[this.bi]!;
    if (b.controller === "mcp") this.k.setController(this.businessId, "scripted");
    const parked: ParkedSeat = { deferred: [...this.deferred] };
    this.deferred.clear();
    this.pendingKeys.clear();
    return parked;
  }

  /** Runs an operating review right now (e.g. when the owner first sits down). */
  checkIn(): void {
    // Asks answered while the owner was elsewhere are carried out first.
    this.resolveAnswered();
    if (this.closed()) return;
    this.review();
  }

  /** Call after every sim advance and after every owner reply. */
  process(): void {
    this.notes = [];
    this.resolveAnswered();
    if (this.closed()) return;
    const inbox = this.k.state.inbox[this.businessId] ?? [];
    const fresh = inbox.filter((n) => n.seq > this.lastSeq);
    if (fresh.length > 0) this.lastSeq = fresh.at(-1)!.seq;
    let reviewed = false;
    for (const n of fresh) {
      if (n.kind === "daily_review" && !reviewed) {
        this.review();
        reviewed = true;
      } else if (n.interrupt) {
        runTownPolicyInterrupt(this.proxy, this.bi, n.interrupt, n.ref ?? "");
      }
    }
    this.resolveAnswered();
  }

  /** Ask ids this seat will act on once answered. */
  hasDeferred(askId: string): boolean {
    return this.deferred.has(askId);
  }

  private closed(): boolean {
    return this.k.state.businesses[this.bi]!.status === "closed" || this.k.finished;
  }

  private review(): void {
    runTownPolicyReview(this.proxy, this.bi);
    this.batchUpcomingLargeBills();
  }

  /** Big payables due within a week go to the owner for sign-off ahead of time. */
  private batchUpcomingLargeBills(): void {
    const week = this.k.now + 7 * 1440;
    for (const bill of this.k.billsFor(this.businessId)) {
      if ((bill.status !== "open" && bill.status !== "overdue") || bill.dueMinute > week) continue;
      const due = this.k.totalDue(bill);
      if (due < TOWN_LARGE_BILL) continue;
      if (this.k.billLooksSuspicious(this.bi, bill)) {
        this.askFirst(`bill:${bill.id}`, "large_bill", `Dispute ${bill.issuer}'s $${due.toFixed(2)} ${bill.kind.replace(/_/g, " ")}? It doesn't match our dock receipts (${bill.memo}).`, due, {
          type: "dispute_bill",
          billId: bill.id,
          reason: "Does not match our dock receipts / unfamiliar sender.",
        });
      } else {
        this.askFirst(`bill:${bill.id}`, "large_bill", `Pay ${bill.issuer} $${due.toFixed(2)} for ${bill.memo} (due day ${Math.floor(bill.dueMinute / 1440)})?`, due, { type: "pay_bill", billId: bill.id });
      }
    }
  }

  private resolveAnswered(): void {
    for (const [askId, d] of [...this.deferred]) {
      const ask = this.k.state.asks.find((a) => a.id === askId);
      if (!ask || ask.status !== "answered") continue;
      this.deferred.delete(askId);
      this.releaseKey(d.key);
      if (ask.decision === "deny") {
        if (d.onDeny) this.exec(d.onDeny);
      } else if (!this.overQuote(d)) this.exec(ask.decision === "caution" ? tempered(d.action) : d.action);
    }
  }

  /**
   * True when a bill now costs more than the total the owner approved (a late fee posted while the
   * ask waited). The payment is held back, never charged at the higher amount, and the key is free
   * so the next review asks again with the new total.
   */
  private overQuote(d: Deferred): boolean {
    if (d.action.type !== "pay_bill" || d.quoted === undefined) return false;
    const billId = d.action.billId;
    const bill = this.k.state.bills.find((b) => b.id === billId);
    if (!bill || (bill.status !== "open" && bill.status !== "overdue")) return false;
    const now = this.k.totalDue(bill);
    if (now <= d.quoted + 0.005) return false;
    this.notes.push(`Didn't pay ${bill.issuer}: the bill is now $${now.toFixed(2)} (you approved $${d.quoted.toFixed(2)}). Your Tico will ask again with the new total.`);
    return true;
  }

  private exec(action: TownAction): TownActionResult {
    return this.k.applyAction(this.businessId, action);
  }

  private askFirst(key: string, topic: TownOwnerTopic, question: string, amount: number | undefined, action: TownAction): TownActionResult {
    if (this.pendingKeys.has(key)) return WAITING;
    const res = this.exec({ type: "ask_owner", topic, question: question.slice(0, 900), ...(amount !== undefined ? { amount: Math.round(amount * 100) / 100 } : {}), urgency: (amount ?? 0) >= 10_000 ? "high" : (amount ?? 0) >= TOWN_ESCALATE_AT ? "normal" : "low" });
    const askId = res.createdId;
    // Out of asks for today: fall back to standing policy and just do it.
    if (!res.accepted || !askId) return this.exec(action);
    const ask = this.k.state.asks.find((a) => a.id === askId);
    if (ask && ask.status === "answered") return ask.decision === "deny" ? { accepted: false, reason: "Owner said no." } : this.exec(ask.decision === "caution" ? tempered(action) : action);
    this.remember(askId, key, action, undefined, action.type === "pay_bill" ? amount : undefined);
    return WAITING;
  }

  private intercept(action: TownAction): TownActionResult {
    const k = this.k;
    switch (action.type) {
      case "ask_owner": {
        // The baseline's own escalations (credit draws, big repairs, big contracts). One open
        // question per subject: while the owner hasn't answered, the baseline isn't asked again.
        const offer = action.topic === "contract" ? this.offerAskedAbout(action.question, action.amount) : undefined;
        const key = action.topic === "credit_draw" ? "credit" : action.topic === "equipment" ? "repair" : offer ? `contract:${offer.id}` : null;
        if (key && this.pendingKeys.has(key)) return WAITING;
        const res = this.exec(action);
        const askId = res.createdId;
        if (res.accepted && askId && k.state.asks.find((a) => a.id === askId)?.status === "pending") {
          if (action.topic === "credit_draw" && action.amount) this.remember(askId, "credit", { type: "draw_credit", amount: action.amount });
          else if (action.topic === "equipment") this.remember(askId, "repair", { type: "repair_equipment" });
          else if (offer) {
            // Bound to this exact offer: approve takes the job, deny declines it.
            this.remember(askId, `contract:${offer.id}`, { type: "respond_to_contract", contractId: offer.id, accept: true }, { type: "respond_to_contract", contractId: offer.id, accept: false });
          }
        }
        return res;
      }
      case "respond_to_contract": {
        // While the owner is deciding, the baseline's interim "no" (a pending ask reads as deny) waits.
        if (this.pendingKeys.has(`contract:${action.contractId}`)) return WAITING;
        const key = `contract:${action.contractId}`;
        if (!action.accept) return this.exec(action);
        const offer = k.state.offers.find((o) => o.id === action.contractId);
        if (!offer) return this.exec(action);
        return this.askFirst(key, "contract", `Take the ${offer.kind.replace(/_/g, " ")} job from ${offer.buyer} for $${offer.amount.toFixed(2)} on NET-30?`, offer.amount, action);
      }
      case "pay_bill": {
        const bill = k.state.bills.find((b) => b.id === action.billId);
        const key = `bill:${action.billId}`;
        if (this.pendingKeys.has(key)) return WAITING;
        if (!bill || k.totalDue(bill) < TOWN_LARGE_BILL) return this.exec(action);
        return this.askFirst(key, "large_bill", `Pay ${bill.issuer} $${k.totalDue(bill).toFixed(2)} for ${bill.memo}?`, k.totalDue(bill), action);
      }
      case "dispute_bill": {
        const bill = k.state.bills.find((b) => b.id === action.billId);
        if (!bill) return this.exec(action);
        return this.askFirst(`bill:${bill.id}`, "large_bill", `Dispute ${bill.issuer}'s $${bill.amount.toFixed(2)} ${bill.kind.replace(/_/g, " ")}? It doesn't match our dock receipts (${bill.memo}).`, bill.amount, action);
      }
      case "hire_temp_staff": {
        const est = Math.round(action.count * action.days * 7 * (k.dayContext().minWage + 3));
        return this.askFirst("staffing", "staffing", `Hire ${action.count} temp staff for ${action.days} days (about $${est})?`, est, action);
      }
      case "repair_equipment": {
        if (this.pendingKeys.has("repair")) return WAITING;
        const b = k.state.businesses[this.bi]!;
        return this.askFirst("repair", "equipment", `Repair the ${k.economics(this.bi).equipment} for $${b.repairQuote.toFixed(2)}?`, b.repairQuote, action);
      }
      default:
        return this.exec(action);
    }
  }

  private remember(askId: string, key: string, action: TownAction, onDeny?: TownAction, quoted?: number): void {
    this.deferred.set(askId, { key, action, ...(onDeny ? { onDeny } : {}), ...(quoted !== undefined ? { quoted: Math.round(quoted * 100) / 100 } : {}) });
    this.pendingKeys.add(key);
  }

  /** Frees a subject key once no other waiting move still uses it. */
  private releaseKey(key: string): void {
    for (const d of this.deferred.values()) if (d.key === key) return;
    this.pendingKeys.delete(key);
  }

  /**
   * The open offer a baseline contract question is about (same amount, buyer and job named in it).
   * Identical offers can't be told apart by the question, so the first one not already waiting on
   * the owner is chosen: each gets its own ask instead of all colliding on the first.
   */
  private offerAskedAbout(question: string, amount: number | undefined) {
    const matches = this.k.state.offers.filter(
      (o) =>
        o.businessId === this.businessId &&
        o.status === "open" &&
        this.k.now < o.expiresMinute &&
        amount !== undefined &&
        Math.abs(o.amount - amount) < 0.005 &&
        question.includes(o.buyer) &&
        question.includes(o.kind.replace(/_/g, " ")),
    );
    return matches.find((o) => !this.pendingKeys.has(`contract:${o.id}`)) ?? matches[0];
  }
}

/** "Caution" = do the smaller version. */
function tempered(action: TownAction): TownAction {
  switch (action.type) {
    case "draw_credit":
      return { ...action, amount: Math.max(1, Math.round(action.amount * 0.5)) };
    case "hire_temp_staff":
      return { ...action, count: Math.max(1, Math.floor(action.count / 2)) };
    default:
      return action;
  }
}
