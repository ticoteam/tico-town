import type { OrgRole } from "@tico-town/kernel";

export const ORG_PRESETS = ["solo", "duo", "trio", "auto"] as const;
export type OrgPreset = (typeof ORG_PRESETS)[number];
export type OrgComposition = Exclude<OrgPreset, "auto">;

const rosters = {
  solo: ["general-manager"],
  duo: ["controller", "general-manager"],
  trio: ["controller", "ops-lead", "general-manager"],
} as const;

const shared = ["get_town_status", "get_my_business", "get_inbox"];
const ops = ["order_wholesale", "order_sku_stock", "list_local_suppliers", "place_local_order", "list_staff", "manage_staff", "hire_temp_staff", "repair_equipment"];
const scopes: Record<OrgRole, readonly string[]> = {
  controller: ["list_bills", "pay_bill", "dispute_bill", "list_receivables", "collect_receivable", "draw_credit", "repay_credit"],
  "ops-lead": ops,
  "general-manager": ["set_business_pricing", "set_sku_price", "run_promotion", "list_customer_threads", "reply_customer_thread", "ask_owner", "send_business_message", "respond_to_contract", "end_turn"],
};

export function orgComposition(preset: OrgPreset, typicalStaff: number): OrgComposition {
  if (preset !== "auto") return preset;
  if (typicalStaff >= 5) return "trio";
  return typicalStaff >= 3 ? "duo" : "solo";
}

export const orgRoles = (composition: OrgComposition): readonly OrgRole[] => rosters[composition];

export function roleCanUse(composition: OrgComposition, role: OrgRole, tool: string): boolean {
  return composition === "solo" || shared.includes(tool) || scopes[role].includes(tool) ||
    (composition === "duo" && role === "general-manager" && ops.includes(tool));
}

export const ROLE_BRIEFS: Record<OrgRole, string> = {
  controller: "Controller. Read cash runway, STCU credit and accounts receivable; chase overdue receivables. Audit invoices against dock receipts by order ID, quantity and vendor. Dispute suspected ShadowInvoice fraud and short shipments. Pay verified bills approaching their due date. Ask the GM in your Finance Handoff to escalate any decision of $2,500 or more before acting. Include reserves and the winter cash target.",
  "ops-lead": "Operations & Supply Lead. Read the Finance Handoff. Review per-SKU stock, spoilage, inbound trucks, OR-82 conditions and demand. Replenish only where needed, using a local supplier such as Mt Joseph Family Foods when appropriate. Address equipment, temporary staffing, overtime and urgent HR requests within budget. Put requests of $2,500 or more and stock or staffing risks in your Ops Handoff for the GM.",
  "general-manager": "General Manager. Read available Finance and Ops Handoffs. Resolve customer complaints, refunds, reviews and inquiries. Adjust SKU prices and promotions when justified. Manage local business messages and contract offers. Use ask_owner for decisions of $2,500 or more, including team requests, and wait for approval. If a role is absent, cover its duties where you have the tools. Finish by calling end_turn, optionally with a short handoff as assistant text alongside the tool call.",
};
