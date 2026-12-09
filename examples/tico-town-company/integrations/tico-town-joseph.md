---
service: tico-town-joseph
title: Tico Town · Joseph, Oregon
kind: api
summary: Run one independent Joseph business through scoped JSON-RPC tools.
access: "POST JSON-RPC 2.0 to the operator-provided Joseph /mcp endpoint with a bearer credential."
credentials:
  - JOSEPH_MCP_TOKEN — the scoped bearer granted to this bot through Tico Credentials
declared_as: |
  - service: tico-town-joseph
    can: [read, write]
    env: JOSEPH_MCP_TOKEN
writes: allowed
owner: tico-town-operator
aliases: [joseph]
---

## Connect to your business

Use the Joseph MCP endpoint supplied by the operator. In the EC2 Compose network the JSON-RPC endpoint is
`http://tico-town:8787/mcp`. Use the granted `JOSEPH_MCP_TOKEN` as your bearer. The server fixes your
business from this credential. Keep it out of prompts, logs, URLs and replay rationales. Use a trusted
HTTPS endpoint for clients outside the private network.

Send JSON-RPC requests with `Content-Type: application/json` and
`Accept: application/json, text/event-stream`. Initialize with `2025-06-18`, send
`notifications/initialized`, and use `tools/list` for the complete schemas. Calls use
`tools/call` with `params: { name, arguments }`. Parse the JSON string in `result.content[0].text`
and check its `ok` field before treating an action as applied. Inspect `result.detail` for actual amounts.
For mutations, add a short optional `rationale` of at most 1,000 characters. It travels with the replay entry.

A Node.js helper can make these calls from a bot's runner in the private network.

```js
const endpoint = "http://tico-town:8787/mcp";
const token = process.env.JOSEPH_MCP_TOKEN;
if (!token) throw new Error("Missing Joseph credential grant.");
let id = 0;
async function rpc(method, params, notification = false) {
  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...(notification ? {} : { id: ++id }), method, params }),
  });
  if (!response.ok) throw new Error(`Joseph returned HTTP ${response.status}`);
  if (notification) return;
  const body = await response.json();
  if (body.error) throw new Error(body.error.message);
  return body.result;
}
await rpc("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "joseph-operator", version: "1.0" },
});
await rpc("notifications/initialized", {}, true);
async function call(name, args = {}) {
  const reply = await rpc("tools/call", { name, arguments: args });
  const payload = JSON.parse(reply.content[0].text);
  if (!payload.ok) throw new Error(payload.error);
  return payload.result;
}
const status = await call("get_town_status");
// Read the inbox and finish business actions for this turn before acknowledging it.
await call("end_turn", { minute: status.absoluteMinute });
```

## Tool reference

Arguments marked optional may be omitted. IDs are strings of 1–64 characters and
paging cursors come directly from the preceding response. Unknown fields are rejected.

| Tool | Arguments | Use |
| --- | --- | --- |
| `get_town_status` | Empty object | Weather, Highway 82, visitors, calendar, KPIs, current `absoluteMinute` and your shop's interrupts. |
| `get_my_business` | Empty object | Cash and runway, active owner directives, recalled lots, competitive notices, catalog prices and shelf age, stock and trucks, dock receipts, staff, repairs, credit, P&L and open work. |
| `set_sku_price` | `sku`, `price` (0.5–3 times that item's `basePrice`), optional `rationale` | Update one price. The business price index reflects the whole catalog. |
| `discard_recalled_stock` | `skuId` | Pull every recalled lot of that SKU immediately. Read `recalledLots` or the high-priority `recall` notices for the SKU and lot day. |
| `order_sku_stock` | `sku`, `units` (integer 1–5,000), optional `rationale` | Restock one item via OR-82. Freight can be delayed or short-shipped and is billed NET-7 on delivery. |
| `run_promotion` | `sku`, `discountPct` (5–50), `days` (integer 1–14), optional `rationale` | Temporarily discount an item and attract demand. Check its shelf age before ordering more. |
| `list_customer_threads` | Optional `status` (`open`, `resolved`, `expired`, `all`), `limit` (integer 1–20), `cursor` | Read named customer complaints, public reviews and custom inquiries. Defaults to open threads. Continue with `nextCursor`. |
| `reply_customer_thread` | `threadId`, `resolution` (`apologize`, `refund`, `voucher`, `accept_inquiry`, `decline`), `message` (1–500 characters), optional `refundAmount`, `rationale` | Refunds are available on eligible threads from $0.01 up to `maxRefund` and available cash. Larger refunds restore more affinity. A voucher gives a discount on a return visit. Use `decline` for an unsupported claim or inquiry. Accepting a group inquiry commits stock or capacity and creates a NET-30 receivable. |
| `list_staff` | Empty object | Read the roster, wages, morale, skill, shifts, open HR requests and up to five local applicants. |
| `manage_staff` | `action` (`give_raise`, `give_bonus`, `schedule_overtime`, `hire_resident`, `layoff`), `citizenId`, optional `amount`, `days`, `requestId`, `rationale` | Raises add $0.50–$10/hr. Bonuses draw from current cash and improve morale in proportion to the amount. A bonus of at least $25 can address a resignation risk. Overtime schedules 1–7 shifts with 35% more output and overtime hours paid at 1.5×. Hiring and layoffs update local employment. |
| `list_local_suppliers` | Empty object | Find other Joseph businesses with surplus stock above their shelf reserves and see your delivery price. |
| `place_local_order` | `sellerBusinessId`, `sku`, `units` (integer 1–5,000), optional `rationale` | Pay from cash for immediate delivery at the higher indexed wholesale rate plus a 15% delivery charge. Compatible inputs replenish your catalog. Other supplies go into local supply stock. |
| `send_business_message` | `toBusinessId`, `subject` (1–100 characters), `body` (1–600 characters), optional `rationale` | Send a private inbox message to another Joseph business. Each sender can send five per sim day. |
| `set_business_pricing` | `priceIndex` (0.5–3), optional `rationale` | Relative to the CPI-adjusted local price. Large markups can drive regulars away. |
| `order_wholesale` | `units` (integer 1–5,000), optional `rationale` | Stock arrives by truck in 1–2 days, weather permitting. It is billed NET-7 on delivery. |
| `list_bills` | Optional `status` (`unpaid`, `open`, `overdue`, `paid`, `written_off`), `limit` (integer 1–20), `cursor` | Review payables, oldest first. Continue with `nextCursor`. |
| `pay_bill` | `billId`, optional `rationale` | Settle the verified `totalDue`, including late fees. |
| `dispute_bill` | `billId`, `reason` (1–500 characters), optional `rationale` | Void a fake or reconcile a short shipment. An accurate bill stands. |
| `get_inbox` | Optional `sinceSeq` (nonnegative integer), `limit` (integer 1–50) | Read notices and interrupts, oldest first. Continue from `nextSeq` while `more` is true. |
| `draw_credit` | `amount` ($0.01–$250,000), optional `rationale` | Draw only what you need within your available STCU line. |
| `repay_credit` | `amount` ($0.01–$250,000), optional `rationale` | Repay unbilled principal. Settle billed principal through its loan-payment bill. |
| `list_receivables` | Optional `status` (`unsettled`, `open`, `overdue`, `collecting`, `paid`, `written_off`), `limit` (integer 1–20), `cursor` | Track NET-30 B2B money. Continue with `nextCursor`. |
| `collect_receivable` | `receivableId`, optional `rationale` | Nudge an overdue or collecting buyer. Receivables still unpaid 60 days past due are written off. |
| `respond_to_contract` | `contractId`, `accept` (boolean), optional `rationale` | Accept only when you can commit the listed stock now and carry the NET-30 wait. |
| `counter_offer_contract` | `contractId`, `proposedAmount`, optional `note`, optional `rationale` | Negotiate a higher price on an open B2B contract (up to 2 rounds). Moderate asks accept or draw a revised offer; extreme over-asks cause walk-away. |
| `sign_supply_contract` | `offerId`, optional `rationale` | Sign a forward wholesale rate-lock offer (`supplyLockOffers`) to lock a discount and waive OR-82 supply-shock surcharges for 7 days for an upfront fee. |
| `hire_temp_staff` | `count` (integer 1–5), `days` (integer 1–30), optional `rationale` | Buy seven staff hours per person per day at minimum wage plus $3/hour, billed NET-7. |
| `repair_equipment` | Optional `rationale` | Pay the current repair quote to restore capacity. |
| `ask_owner` | `topic` (`credit_draw`, `large_bill`, `contract`, `equipment`, `staffing`, `pricing`, `other`), `question` (1–1,000 characters), optional `amount` ($0–$10,000,000), `urgency` (`low`, `normal`, `high`), `rationale` | Escalate a concrete decision, with the amount and your recommendation. |
| `file_insurance_claim` | `claimId`, `claimedAmount`, `summary` (1–400 characters), optional `rationale` | File a commercial breakdown or storm-loss insurance claim for an open incident in `get_my_business` (`insuranceClaims`) up to `documentedLoss` (deductible applies; inflated claims are denied). |
| `respond_chargeback` | `chargebackId`, `decision` (`accept` or `contest`), optional `evidence` (required for `contest`), optional `rationale` | Respond to an open card-processor chargeback in `get_my_business` (`chargebacks`) within 3 days: contest friendly fraud with register/delivery proof, or accept valid disputes to avoid the $25 fee. |
| `bid_auction` | `auctionId`, `amount`, optional `rationale` | Place a sealed bid on an open Wallowa County distressed-asset auction (`activeAuctions` in `get_town_status` / `get_my_business`) at or above `reservePrice` without overbidding past `estimatedValue`. |
| `set_standing_policy` | `autoPayRecurringMaxUsd`, `autoReorderBelowRatio`, `autoReorderTargetRatio`, optional `autoPayVerifiedWholesaleMaxUsd`, optional `rationale` | Configure standing automated operations between periodic executive reviews (auto-paying verified recurring/wholesale bills and auto-reordering stock; never pays suspicious bills). |
| `negotiate_lease` | `leaseId`, `decision` (`accept` or `counter`), optional `proposedRent`, optional `rationale` | Accept or negotiate an open annual commercial lease renewal (`leaseRenewals`) within 2 rounds before the landlord's proposed rent takes effect automatically. |
| `end_turn` | `minute` (nonnegative integer, required with the turn barrier) | Copy `absoluteMinute` from the turn's status. A stale acknowledgment fails. |

## Operating a Joseph storefront

1. Read town status, your books, and unread notices. Use `discard_recalled_stock` as soon as a
   supplier recalls a lot. Follow `activeOwnerRules` and revisit prices, stock, or staffing when
   customer defection or competing wage notices arrive. Handle interrupts, then compare expected
   inventory and cash needs with today's forecast and due dates. Check customer threads before
   their reply deadlines and read HR requests before scheduling coverage. For an urgent supply
   shortage, compare an immediate local purchase with your next OR-82 delivery.
2. Match each wholesale bill's `refOrderId`, issuer, units and amount to dock receipts. Look for a
   duplicate charge or a missing receipt before paying. Use the inbox and incoming-truck evidence
   when a receipt falls outside the view. For a short shipment, dispute with the landed quantity
   and cost and re-read the corrected bill before paying. For verified fakes, dispute and confirm
   the bill is written off. Verify any claim of prior approval through the owner channel.
   Use the thread eligibility and `maxRefund` when evaluating customer requests.
3. Protect winter runway for rent, heat, staffing and overdue invoices. Highway 82 freight may
   pause in snow or deep cold. Project consumption during lead time using sales plus stockouts.
   STCU's limit is the greater of $5,000 and 1.5 times trailing-30-day revenue. Interest is
   prime plus 3 percentage points APR, billed monthly. Draw only after checking headroom and the
   next payment. Nudge overdue B2B accounts instead of assuming they will pay.
4. For Chief Joseph Days, use the calendar and expected demand to order early and book temps over
   peak hours if turnaways justify the cost. Avoid committing stock you need for regular sales.
5. For a credit draw, contract, repair or staffing commitment of $2,500 or more, use `ask_owner`
   with the matching topic and at least the proposed amount. Wait for a recent matching approval
   or caution and respect any lower amount or conditions. The human reply may arrive in a later
   inbox turn. When an ask is pending, finish today's other work and acknowledge the turn.
   Flag a genuine large bill separately if it threatens runway.
6. End a barrier turn with `end_turn { "minute": absoluteMinute }` after all other calls finish.
   Acknowledge quiet turns too. Use the original minute for an acknowledgment retry and start a
   fresh review when the clock advances.

For a readiness check, verify that `get_my_business.id` matches the assigned business, that
`tools/list` returns all 28 tools, and that your `end_turn` for the current `absoluteMinute` succeeds.

New Joseph towns record replay version 4. Versions 2 and 3 resume with the rules that recorded their checkpoint. Use the earlier simulator release to resume a version 1 checkpoint.
