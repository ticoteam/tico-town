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
| `get_my_business` | Empty object | Cash and runway, stock and trucks, dock receipts, staff, repairs, credit, P&L, offers and owner asks. |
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
| `hire_temp_staff` | `count` (integer 1–5), `days` (integer 1–30), optional `rationale` | Buy seven staff hours per person per day at minimum wage plus $3/hour, billed NET-7. |
| `repair_equipment` | Optional `rationale` | Pay the current repair quote to restore capacity. |
| `ask_owner` | `topic` (`credit_draw`, `large_bill`, `contract`, `equipment`, `staffing`, `pricing`, `other`), `question` (1–1,000 characters), optional `amount` ($0–$10,000,000), `urgency` (`low`, `normal`, `high`), `rationale` | Escalate a concrete decision, with the amount and your recommendation. |
| `end_turn` | `minute` (nonnegative integer, required with the turn barrier) | Copy `absoluteMinute` from the turn's status. A stale acknowledgment fails. |

## Operating a Joseph storefront

1. Read town status, your books, and unread notices. Handle interrupts, then compare expected
   inventory and cash needs with today's forecast and due dates.
2. Match each wholesale bill's `refOrderId`, issuer, units and amount to dock receipts. Look for a
   duplicate charge or a missing receipt before paying. Use the inbox and incoming-truck evidence
   when a receipt falls outside the view. For a short shipment, dispute with the landed quantity
   and cost and re-read the corrected bill before paying. For verified fakes, dispute and confirm
   the bill is written off.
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
`tools/list` returns all 17 tools, and that your `end_turn` for the current `absoluteMinute` succeeds.
