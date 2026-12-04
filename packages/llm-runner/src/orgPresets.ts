import { ORG_ARCHETYPES, TOWN_MCP_TOOLS, type OrgRole } from "@tico-town/kernel";

export { ORG_ARCHETYPES };
export const ORG_PRESETS = ["solo", "duo", "trio", "auto", ...ORG_ARCHETYPES] as const;
export type OrgPreset = (typeof ORG_PRESETS)[number];
export type OrgComposition = Exclude<OrgPreset, "auto">;

const rosters = {
  solo: ["general-manager"],
  duo: ["controller", "general-manager"],
  trio: ["controller", "ops-lead", "general-manager"],
  "flat-none": ["peer-1", "peer-2", "peer-3"],
  "traditional-hierarchy": ["ceo", "finance-clerk", "ops-specialist", "customer-rep"],
  "ownership-domains": ["owner-cash", "owner-customers", "owner-operations"],
  "ownership-pod-ceo": ["owner-cash", "owner-operations", "general-manager"],
  "solo-founder": ["general-manager"],
} as const satisfies Record<OrgComposition, readonly OrgRole[]>;

const all = TOWN_MCP_TOOLS.map(({ name }) => name);
const shared = ["get_town_status", "get_my_business", "get_inbox"];
const finance = ["list_bills", "pay_bill", "dispute_bill", "list_receivables", "collect_receivable", "draw_credit", "repay_credit"];
const ops = ["order_wholesale", "order_sku_stock", "discard_recalled_stock", "list_local_suppliers", "place_local_order", "list_staff", "manage_staff", "hire_temp_staff", "repair_equipment"];
const pricing = ["set_business_pricing", "set_sku_price", "run_promotion"];
const customers = ["list_customer_threads", "reply_customer_thread", "send_business_message"];
const governance = ["ask_owner", "respond_to_contract"];
const scopes: Record<OrgRole, readonly string[]> = {
  controller: finance,
  "ops-lead": ops,
  "general-manager": [...pricing, ...customers, ...governance, "end_turn"],
  "peer-1": all,
  "peer-2": all,
  "peer-3": all,
  ceo: governance,
  "finance-clerk": finance,
  "ops-specialist": ops,
  "customer-rep": [...pricing, ...customers, "end_turn"],
  "owner-cash": [...finance, ...pricing, "ask_owner"],
  "owner-customers": [
    ...customers, "set_sku_price", "run_promotion", "list_local_suppliers", "place_local_order",
    "repair_equipment", "discard_recalled_stock", "respond_to_contract", "ask_owner",
  ],
  "owner-operations": [...ops, "ask_owner", "end_turn"],
};

export function parseOrgPreset(value: string): OrgPreset {
  if (!(ORG_PRESETS as readonly string[]).includes(value)) throw new Error(`Unknown org preset "${value}". Use ${ORG_PRESETS.join(", ")}.`);
  return value as OrgPreset;
}

export function orgComposition(preset: OrgPreset, typicalStaff: number): OrgComposition {
  if (preset !== "auto") return preset;
  if (typicalStaff >= 5) return "trio";
  return typicalStaff >= 3 ? "duo" : "solo";
}

export const orgRoles = (composition: OrgComposition): readonly OrgRole[] => rosters[composition];

export function roleCanUse(composition: OrgComposition, role: OrgRole, tool: string): boolean {
  if (!orgRoles(composition).includes(role)) return false;
  if (composition === "solo" || composition === "solo-founder") return all.includes(tool);
  if (composition === "ownership-pod-ceo" && role === "owner-operations" && tool === "end_turn") return false;
  return shared.includes(tool) || scopes[role].includes(tool) ||
    (composition === "duo" && role === "general-manager" && ops.includes(tool));
}

const peerBrief = "An equal generalist in a flat collective. Every peer can work across all business functions. Inspect today's Shared Team Scratchpad and independently take on the most urgent unfinished work. Step in if a peer was interrupted. Share actions taken, open issues and next steps on the scratchpad.";
const ownership = "You own this outcome end-to-end. Act decisively today without waiting for permission (within the standing budget). Record what you completed and any cross-owner tradeoff on the Owner Commitments Board.";

export const ROLE_BRIEFS: Record<OrgRole, string> = {
  controller: "Controller. Read cash runway, STCU credit and accounts receivable; chase overdue receivables. Audit invoices against dock receipts by order ID, quantity and vendor. Dispute suspected ShadowInvoice fraud and short shipments. Pay verified bills approaching their due date. Ask the GM in your Finance Handoff to escalate any decision that exceeds your authority before acting. Include reserves and the winter cash target.",
  "ops-lead": "Operations & Supply Lead. Read the Finance Handoff. Pull recalled stock. Review per-SKU stock, spoilage, inbound trucks, OR-82 conditions and demand. Replenish only where needed, using a local supplier such as Mt Joseph Family Foods when appropriate. Address equipment, temporary staffing, overtime and urgent HR requests within budget. Put decisions that require approval and stock or staffing risks in your Ops Handoff for the GM.",
  "general-manager": "General Manager. Read available Finance and Ops Handoffs. Resolve customer complaints, refunds, reviews and inquiries. Adjust SKU prices and promotions when justified. Manage local business messages and contract offers. Use ask_owner when a decision or team request exceeds standing authority, and wait for approval. If a role is absent, cover its duties where you have the tools. Finish by calling end_turn, optionally with a short handoff as assistant text alongside the tool call.",
  "peer-1": `Peer 1. ${peerBrief}`,
  "peer-2": `Peer 2. ${peerBrief}`,
  "peer-3": `Peer 3. ${peerBrief}`,
  ceo: "CEO. Review the Morning Briefing and team memory. Handle B2B contract offers and use ask_owner for decisions that exceed standing authority. Issue an explicit CEO Directive with prioritized tasks and dollar budgets for Finance, Operations and Customer Experience. Write the directive using write_org_handoff before the specialists act.",
  "finance-clerk": "Finance Clerk. Follow the CEO Directive and its budget. Reconcile bills against dock receipts, dispute fraud and short shipments, handle valid payments, recover receivables and manage STCU credit. Refer decisions that exceed standing authority to the CEO for escalation.",
  "ops-specialist": "Ops Specialist. Follow the CEO Directive and its budget. Handle supply, OR-82 freight, local suppliers, staffing, and equipment. Refer decisions that exceed standing authority to the CEO for escalation.",
  "customer-rep": "Customer Rep. Follow the CEO Directive and its budget. Handle customer threads, prices, promotions and business messages. Refer contract decisions and decisions that exceed standing authority to the CEO. Finish by calling end_turn.",
  "owner-cash": `Cash, Margin & Integrity Owner. Own cash runway, net profit, ShadowInvoice and short-shipment defense, receivables, STCU credit and margin pricing/promotions. ${ownership}`,
  "owner-customers": `Customer Experience & Revenue Owner. Own customer thread resolution, repeat regulars, stock availability for popular items and equipment reliability. Use local suppliers, promotions and B2B contracts to protect those outcomes. ${ownership}`,
  "owner-operations": `Supply, Shelf Health & People Owner. Own perishable spoilage, OR-82 freight continuity, staff morale, retention, coverage, and local supplier relationships. ${ownership}`,
};

export function roleBrief(composition: OrgComposition, role: OrgRole): string {
  if (composition === "ownership-pod-ceo" && role === "general-manager") {
    return "General Manager. Own customer experience and revenue. Read the Owner Commitments Board after the autonomous owners have acted. Resolve customer threads, contracts and B2B messages, reconcile flagged tradeoffs, and use ask_owner when a decision exceeds standing authority. Record your decisions and call end_turn.";
  }
  if (composition === "solo-founder") return "Solo Founder. Own the entire business end-to-end, including cash, invoice integrity, supply, staff, equipment, customer relationships, pricing and contracts. Audit invoices against dock receipts, preserve a winter cash reserve, and use ask_owner when a decision exceeds standing authority. Call end_turn when done.";
  return ROLE_BRIEFS[role];
}
