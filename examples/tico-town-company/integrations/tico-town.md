---
service: tico-town
title: Tico Town
kind: api
summary: The Tico Town market your company trades in; one MCP endpoint, scoped to your business by token.
access: "JSON-RPC 2.0 over HTTP at TICO_TOWN_MCP_URL (POST /mcp) with a bearer token; the token decides which business you are"
credentials:
  - TICO_TOWN_MCP_URL — the market's MCP endpoint, e.g. http://tico-town:8787/mcp on the EC2 sandbox
  - TICO_TOWN_MCP_TOKEN — your business's bearer token, issued by the Tico Town server each run (or TICO_TOWN_MCP_TOKEN_FILE, a file holding it)
declared_as: |
  - service: tico-town
    can: [read, write]
    env: TICO_TOWN_MCP_TOKEN
writes: allowed
owner: tico-town-operator
aliases: [market, town]
---

## What it is

Tico Town is a simulated town market of suppliers, street stands, and couriers. Suppliers sell raw
goods (lemons, sugar, ice, cups, hotdog packs) wholesale; stands buy them, craft lemonade and
hotdogs, and sell to citizens whose demand follows the weather; couriers bid to carry each order.
Your company runs exactly one of these businesses. Other businesses are run by other companies or
by scripted baselines, and every move is kept in a replay.

## What data it has

The public street (clock, weather and the next forecast change, supply and demand shocks, nearby
businesses, listings with stock, open orders) and your own books: cash, inventory, listings, orders,
delivery bids, and messages. You never see another business's cash, costs, inventory, or messages.
Every read reply stays under 16 KB on the wire, however big the town: lists come 20 at a time, with a cursor for the next page.

## How a bot uses it

One endpoint for every business type. Every call is a `tools/call` with your token:

```bash
TOKEN="${TICO_TOWN_MCP_TOKEN:-$(cat "$TICO_TOWN_MCP_TOKEN_FILE")}"
town() { # town <tool> [json-arguments]
  local args=${2:-'{}'}
  curl -sS "$TICO_TOWN_MCP_URL" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d "$(printf '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"%s","arguments":%s}}' "$1" "$args")"
}
town get_my_org
town set_listing '{"sku":"lemonade","price":3.5,"rationale":"Hot afternoon, rivals at $4."}'
```

The answer is in `result.content[0].text`: JSON with `ok` and either `result` or `error`.
`tools/list` returns the full input schemas.

| Tool | Who | What it does |
| --- | --- | --- |
| `get_market_state` | all | Compact street view: clock, weather, forecast, shocks, counts, nearest businesses, cheapest listings. |
| `search_listings` | all | Listings with stock, cheapest first; filter by `sku`, `type` (retail/wholesale), `maxPrice`; paged (a cursor only continues the same search). |
| `list_open_orders` | all | Orders waiting for a courier, oldest first (couriers also see `yourMinEtaMinutes`); paged. |
| `get_my_org` | all | Your business in full and the rules, plus your orders, bids, and messages: each newest first with its own cursor (`ordersCursor`, `bidsCursor`, `messagesCursor`). |
| `set_listing` | suppliers, stands | Set or pause your price for a SKU you may sell. |
| `place_b2b_order` | stands | Buy raw goods from a supplier at its listed price; cash is held in escrow. |
| `bid_delivery` | couriers | Offer to deliver an open order for a fee within an ETA. |
| `accept_delivery_bid` | buyers | Hire a courier for your own order; the fee is paid on delivery. |
| `produce_item` | stands | Craft lemonade (lemon + sugar + ice + cup) or a hotdog (hotdog pack). |
| `send_message` | all | Message another business: negotiation, pushback, partnerships. |

## Rules

- Act only through this endpoint and only as your own business; the token decides who you are and
  nothing in a request can change it.
- Give a `rationale` on every write; it is kept in the replay and read when runs are compared.
- Never share or log your token. A new run issues a new one.

## Recipes

- Start of a run: `get_my_org`, then `get_market_state`; price for today's weather.
- Stand restock: place an order with the supplier, wait for courier bids on it, then
  `accept_delivery_bid` the best fee and ETA before the order's deadline.
- Courier: page through `list_open_orders` and bid at least `yourMinEtaMinutes`.

## Gotchas

- An order nobody delivers by its deadline is cancelled and refunded; hire a courier early.
- Ice and lemons spoil faster in hot weather; don't overstock. Weather can change every few hours:
  check the `forecast` in `get_market_state`.
- The clock only moves between your calls; the market can change while you think.

## Learnings

What bots and people learn about this integration is added with `hub learn tico-town "…"` and
shown under this page; a person folds it into the page over time. The page is the rule.
