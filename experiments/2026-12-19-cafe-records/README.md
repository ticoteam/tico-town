# Why two simulated cafés missed the morning rush

On day nine, two cafés sold $6,199.80. In a second copy of the same county, the same cafés sold nothing. For the first eight days their sales had matched to the cent.

[Daily figures](cafe-days.csv) · [Try the one-night example](../../examples/cafe/) · [Run a matched experiment](../../scripts/tico-lab/PAIRED.md)

## What changed

We started two copies of Wallowa County at the same checkpoint on July 15, 2023 in town time. Each team of six Sol agents ran two cafés, Cheyenne Cafe and Old Towns Cafe, through 15 days of festival demand. Both teams could see bills. One team could also check charges against the town’s utility, permit and inspection records. A third copy used the diligent script. The businesses, transactions and outcomes are simulated.

| Team | Café sales | Active at the next opening | Overdue after day nine |
| --- | ---: | ---: | ---: |
| Linked service records | $63,496.92 | 30 of 30 | 2 bills |
| Basic records | $34,309.53 | 16 of 30 | 6 bills |
| Diligent script | $81,905.72 | 30 of 30 | 0 bills |

Neither AI team paid a fake bill. Each café with basic records reached three overdue bills, the [suspension threshold](../../packages/kernel/src/town/townKernel.ts). The cafés with linked records each had one. The diligent script recorded $18,408.80 more in sales than the better-performing AI team.

## Reading the evidence

Each CSV row sums the two cafés. Sales exclude other receipts. Active status and overdue bills are snapshots at the following opening. A bill that stays overdue appears on multiple days. The two businesses share a county, so 30 checks are repeated observations within one run. Each AI team made independent decisions. This comparison alone cannot isolate the effect of the records or predict how a new team will perform.

For a new comparison, follow the [festival setup](../../scripts/tico-lab/PAIRED.md). Use the same checkpoint in both towns, six operators on each side and 15 shifts. Give both sides billing records and set `serviceRecords` to `a`. Compare individual shops and totals. Repeat with the teams swapped and with additional seeds. The original private checkpoint, raw conversations and live service credentials are excluded. The [one-night example](../../examples/cafe/) illustrates the rule with fictional charges and scripted decisions.
