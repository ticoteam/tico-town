(() => {
  'use strict';
  const shops = ['Café', 'Market'];
  const shopRent = [160, 190];
  const teams = ['Solo', 'Flat peers', 'Hierarchy', 'Domains'];
  const roles = [
    ['Lee · Owner'],
    ['Jo · Peer', 'Eli · Peer'],
    ['Sam · Manager', 'Jo · Buyer'],
    ['Jo · Stock', 'Eli · Finance'],
  ];
  const eventLabels = ['Ordinary day', 'Festival', 'Blizzard', 'Supply shortage', 'Labor dispute'];
  const eventNotes = [
    'Regular trucks and staffing.',
    '14 additional customers today.',
    'Half the traffic. No truck today.',
    'Only one lot at $96 today.',
    '18 service slots. Wages rise to $140.',
  ];
  const baseEvents = [1, 0, 0, 2, 0, 0, 0];
  const money = n => (n < 0 ? '-' : '') + Math.abs(Math.round(n)).toLocaleString('en-US', {
    style: 'currency', currency: 'USD', maximumFractionDigits: 0,
  });
  const by = id => document.getElementById(id);

  function hash01(seed, day, shop, salt) {
    let x = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b)
      + Math.imul((day + 1) ^ (salt * 131), 0xc2b2ae35)
      + Math.imul(shop + 1, 0x27d4eb2f);
    x ^= x >>> 16;
    x = Math.imul(x, 0x7feb352d);
    x ^= x >>> 15;
    x = Math.imul(x, 0x846ca68b);
    x ^= x >>> 16;
    return (x >>> 0) / 4294967296;
  }

  function defaultEventFor(d, seed) {
    if (d < baseEvents.length) return baseEvents[d];
    const r = hash01(seed, d, 0, 17);
    if (r < 0.14) return 1;
    if (r < 0.24) return 2;
    if (r < 0.32) return 3;
    if (r < 0.39) return 4;
    return 0;
  }

  function makeArray(n, fill, existing) {
    const out = Array.from({ length: n }, (_, i) => (existing && i < existing.length ? existing[i] : fill(i)));
    return out;
  }

  function fresh(horizon = 7, seed = 7) {
    return {
      schema: 'main-street/v2',
      version: 2,
      seed,
      horizon,
      noise: 15,
      spoilage: 30,
      timeout: 30,
      human: false,
      teams: [0, 3],
      events: makeArray(horizon, d => defaultEventFor(d, seed)),
      orders: [Array(horizon).fill(0), Array(horizon).fill(0)],
      appeals: [Array(horizon).fill(0), Array(horizon).fill(0)],
      billActions: [Array(horizon).fill(0), Array(horizon).fill(0)],
    };
  }

  function resizeConfig(cfg, horizon) {
    cfg.horizon = horizon;
    cfg.events = makeArray(horizon, d => defaultEventFor(d, cfg.seed), cfg.events);
    cfg.orders = cfg.orders.map(arr => makeArray(horizon, () => 0, arr));
    cfg.appeals = cfg.appeals.map(arr => makeArray(horizon, () => 0, arr));
    cfg.billActions = cfg.billActions.map(arr => makeArray(horizon, () => 0, arr));
  }

  function validList(a, n, max) {
    return Array.isArray(a) && a.length === n && a.every(k => Number.isInteger(k) && k >= 0 && k <= max);
  }

  function normalizeConfig(input) {
    if (!input || typeof input !== 'object') return null;
    if (input.version === 1) {
      if (![7, 19, 83].includes(input.seed) || !validList(input.teams, 2, 3) ||
        !validList(input.events, 7, 4) || !Array.isArray(input.orders) ||
        input.orders.length !== 2 || !input.orders.every(a => validList(a, 7, 3))) {
        return null;
      }
      return {
        schema: 'main-street/v1',
        version: 1,
        seed: input.seed,
        horizon: 7,
        noise: 0,
        spoilage: 0,
        timeout: 0,
        human: false,
        teams: [...input.teams],
        events: [...input.events],
        orders: input.orders.map(a => [...a]),
        appeals: [Array(7).fill(0), Array(7).fill(0)],
        billActions: [Array(7).fill(0), Array(7).fill(0)],
      };
    }
    if (input.version !== 2) return null;
    if (!Number.isInteger(input.seed) || input.seed < 1 || input.seed > 999999) return null;
    if (![7, 14, 30].includes(input.horizon)) return null;
    if (![0, 15, 30, 45].includes(input.noise)) return null;
    if (![0, 15, 30, 50].includes(input.spoilage)) return null;
    if (![0, 30, 60].includes(input.timeout)) return null;
    if (typeof input.human !== 'boolean') return null;
    const h = input.horizon;
    if (!validList(input.teams, 2, 3)) return null;
    if (!validList(input.events, h, 4)) return null;
    if (!Array.isArray(input.orders) || input.orders.length !== 2 || !input.orders.every(a => validList(a, h, 3))) return null;
    if (!Array.isArray(input.appeals) || input.appeals.length !== 2 || !input.appeals.every(a => validList(a, h, 2))) return null;
    if (!Array.isArray(input.billActions) || input.billActions.length !== 2 || !input.billActions.every(a => validList(a, h, 2))) return null;
    return {
      schema: 'main-street/v2',
      version: 2,
      seed: input.seed,
      horizon: h,
      noise: input.noise,
      spoilage: input.spoilage,
      timeout: input.timeout,
      human: input.human,
      teams: [...input.teams],
      events: [...input.events],
      orders: input.orders.map(a => [...a]),
      appeals: input.appeals.map(a => [...a]),
      billActions: input.billActions.map(a => [...a]),
    };
  }

  function canonical(value) {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value && typeof value === 'object') {
      const keys = Object.keys(value).sort();
      return '{' + keys.map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
    }
    return JSON.stringify(value);
  }

  function week(cfg, shop, side) {
    let cash = 720;
    let stock = 12;
    let prior = 18;
    let pending = 0;
    let net = 0;
    let cumStockouts = 0;
    let cumSpoiled = 0;
    let lastFakeDay = -10;
    const openBills = [];
    const team = cfg.teams[side];
    const capDollars = team === 3 ? 180 : 90;

    return cfg.events.map((event, d) => {
      const override = side === 0 ? cfg.orders[shop][d] : 0;
      const appealAct = side === 0 && cfg.human ? cfg.appeals[shop][d] : 0;
      const billAct = side === 0 && cfg.human ? cfg.billActions[shop][d] : 0;
      const base = 14 + shop * 5 + ((cfg.seed * 17 + (d + 1) * 13 + shop * 7 + (d + 1) * cfg.seed) % 11);
      const demand = event === 1 ? base + 14 : event === 2 ? Math.floor(base / 2) : base;
      const capacity = event === 4 ? 18 : 36;
      const wages = event === 4 ? 140 : 80;
      const cost = event === 3 ? 96 : 60;
      const limit = event === 2 ? 0 : event === 3 ? 1 : 4;
      const opening = cash;
      const start = stock;
      const messages = [];

      // Check 3-overdue-bill suspension at morning open
      const suspended = openBills.length >= 3;
      const closedCash = cash < wages;
      const closed = closedCash || suspended;
      const closedReason = suspended ? 'suspended' : closedCash ? 'cash' : '';

      // Noisy demand forecast — NO team gets exact future demand
      const sigma = cfg.noise / 100;
      const noiseDraw = hash01(cfg.seed, d, shop, 1) + hash01(cfg.seed, d, shop, 2) - 1;
      const noisyForecast = Math.max(1, Math.round(demand * (1 + noiseDraw * sigma)));
      const forecast = team === 0 && d > 0 ? prior : noisyForecast;
      prior = demand;

      const need = Math.max(0, Math.ceil((Math.min(forecast, capacity) - stock) / 12));
      let order = need;
      let appealToday = false;
      let appealTimedOut = false;

      if (override) {
        order = override - 1;
        messages.push((cfg.human ? 'You' : 'Owner') + ' · Override today’s order to ' + order + ' lots.');
        if (pending > 0) {
          messages.push('Desk · Override cleared the pending approval for ' + pending + ' lots.');
          pending = 0;
        }
      } else if (team === 0) {
        messages.push('Lee · ' + (d > 0 ? 'Yesterday brought ' : 'Forecast expects ') + forecast + ' visitors. Ordering ' + order + ' lots.');
      } else if (team === 1) {
        order = need * 2;
        messages.push(
          'Jo · Forecast is ' + forecast + '. I sent an order for ' + need + ' lots.',
          'Eli · I sent the same request. The supplier has both (' + order + ' lots).'
        );
      } else if (team === 2 || team === 3) {
        const who = 'Jo';
        const reviewer = team === 2 ? 'Sam' : 'Eli';
        if (team === 3) {
          messages.push(
            who + ' · ' + stock + ' units in stock; forecast is ' + forecast + '. Requesting ' + need + ' lots.',
            reviewer + ' · Reserved ' + money(wages) + ' for shift. Standing budget is ' + money(capDollars) + '.'
          );
        } else {
          messages.push(who + ' · Forecast is ' + forecast + '; we need ' + need + ' lots. Prior approval covers ' + pending + '.');
        }
        order = Math.max(need, pending);
        const overCap = order * cost > capDollars && order > pending;
        if (overCap) {
          appealToday = true;
          if (appealAct === 1) {
            messages.push('You · Appeals Court override: approved ' + order + ' lots immediately.');
            pending = 0;
          } else if (appealAct === 2) {
            messages.push('You · Appeals Court override: denied over-cap order.');
            order = pending;
            pending = 0;
          } else {
            const timedOut = hash01(cfg.seed, d, shop, 5 + side) < cfg.timeout / 100;
            if (timedOut) {
              appealTimedOut = true;
              const held = order;
              order = pending;
              pending = held;
              messages.push('Appeals · Reviewer timed out (' + cfg.timeout + '%). ' + held + ' lots held for tomorrow.');
            } else {
              const later = order;
              order = pending;
              pending = later;
              messages.push(reviewer + ' · Above ' + money(capDollars) + ' cap. Approved ' + later + ' lots for tomorrow.');
            }
          }
        } else {
          if (team === 2) messages.push(reviewer + ' · Clear to order ' + order + ' today.');
          pending = 0;
        }
      }

      const lots = closed ? 0 : Math.min(order, limit, Math.max(0, Math.floor((cash - wages) / cost)));
      const delivered = lots * 12;
      stock += delivered;
      const served = closed ? 0 : Math.min(stock, demand, capacity);
      const stockout = closed ? demand : Math.max(0, Math.min(demand, capacity) - served);
      const revenue = served * 12;
      const spend = lots * cost;
      stock -= served;

      // Perishable nightly spoilage on unsold stock
      const spoiled = cfg.spoilage > 0 ? Math.floor(stock * cfg.spoilage / 100) : 0;
      const spoilageLoss = spoiled * 5;
      stock -= spoiled;

      // Apply shift cash before paying bills
      const shiftWages = closedCash ? 0 : wages;
      cash += revenue - spend - shiftWages;

      // Bills: weekly rent/utilities every 7th day + occasional fake invoice
      let billToday = null;
      if ((d + 1) % 7 === 0) {
        billToday = { name: 'Rent & utilities', amount: shopRent[shop], genuine: true, dueDay: d + 1 };
        openBills.push(billToday);
      } else if (d > 0 && d - lastFakeDay >= 7 && hash01(cfg.seed, d, shop, 3) < 0.19) {
        lastFakeDay = d;
        billToday = { name: 'Permit notice (fake)', amount: 140 + shop * 30, genuine: false, dueDay: d + 1 };
        openBills.push(billToday);
      }

      let billsPaid = 0;
      let fraudPaid = 0;
      let billsDisputed = 0;

      // Process open bills (oldest first)
      if (openBills.length > 0) {
        const remaining = [];
        for (let i = 0; i < openBills.length; i++) {
          const bill = openBills[i];
          const isToday = bill === billToday;
          if (isToday && billAct === 1 && cash >= bill.amount) {
            cash -= bill.amount;
            billsPaid += bill.amount;
            if (!bill.genuine) fraudPaid += bill.amount;
            messages.push('You · Paid ' + bill.name + ' (' + money(bill.amount) + ').');
            continue;
          }
          if (isToday && billAct === 2) {
            if (!bill.genuine) {
              billsDisputed++;
              messages.push('You · Disputed ' + bill.name + ' — cleared with no fee.');
              continue;
            }
            cash -= 25;
            messages.push('You · Dispute failed on genuine ' + bill.name + ' ($25 fee; stays overdue).');
            remaining.push(bill);
            continue;
          }
          if (!bill.genuine) {
            if (team === 3) {
              billsDisputed++;
              messages.push('Eli · Cross-checked records and disputed fake ' + bill.name + '.');
              continue;
            }
            if (team === 1 && hash01(cfg.seed, d, shop, 9 + i) < 0.5 && cash >= bill.amount) {
              cash -= bill.amount;
              billsPaid += bill.amount;
              fraudPaid += bill.amount;
              messages.push('Desk · Paid unverified ' + bill.name + ' (' + money(bill.amount) + ' lost to fraud).');
              continue;
            }
            if (team === 0 && hash01(cfg.seed, d, shop, 11 + i) < 0.35 && cash >= bill.amount) {
              cash -= bill.amount;
              billsPaid += bill.amount;
              fraudPaid += bill.amount;
              messages.push('Lee · Accidentally paid ' + bill.name + ' (' + money(bill.amount) + ' lost).');
              continue;
            }
            messages.push('Desk · Held suspicious ' + bill.name + ' without formal dispute (counts overdue).');
            remaining.push(bill);
            continue;
          }
          // Genuine bill
          const billTimedOut = team === 2 && hash01(cfg.seed, d, shop, 13 + i) < cfg.timeout / 100;
          if (billTimedOut) {
            messages.push('Appeals · Payment approval for ' + bill.name + ' timed out.');
            remaining.push(bill);
          } else if (cash >= bill.amount) {
            cash -= bill.amount;
            billsPaid += bill.amount;
            messages.push('Desk · Paid ' + bill.name + ' (' + money(bill.amount) + ').');
          } else {
            messages.push('Desk · Insufficient cash for ' + bill.name + ' (' + money(bill.amount) + ' overdue).');
            remaining.push(bill);
          }
        }
        openBills.length = 0;
        openBills.push(...remaining);
      }

      const change = cash - opening;
      net += change;
      cumStockouts += stockout;
      cumSpoiled += spoiled;

      if (suspended) {
        messages.push('Desk · Suspended (' + openBills.length + ' overdue bills; ≥3 suspends service).');
      } else if (closedCash) {
        messages.push('Desk · Closed. Cash (' + money(opening) + ') couldn’t cover shift wages (' + money(wages) + ').');
      } else {
        let line = 'Desk · ' + delivered + ' units arrived. Served ' + served + ' of ' + demand + ' customers.';
        if (spoiled > 0) line += ' ' + spoiled + ' unsold spoiled (' + money(spoilageLoss) + ').';
        messages.push(line);
      }

      return {
        day: d + 1,
        event,
        opening,
        start,
        demand,
        forecast,
        order,
        delivered,
        cost,
        wages: shiftWages,
        served,
        stockout,
        cumStockouts,
        spoiled,
        cumSpoiled,
        spoilageLoss,
        revenue,
        spend,
        billsPaid,
        fraudPaid,
        billsDisputed,
        overdue: openBills.length,
        appealToday,
        appealTimedOut,
        billToday: billToday ? billToday.name : '',
        stock,
        change,
        cash,
        net,
        closed,
        suspended,
        closedReason,
        messages,
      };
    });
  }

  function run(c) {
    return shops.map((_, i) => c.teams.map((__, s) => week(c, i, s)));
  }

  function loadInitialConfig() {
    const hash = location.hash || '';
    if (hash.startsWith('#cfg=')) {
      try {
        const b64 = hash.slice(5).replace(/-/g, '+').replace(/_/g, '/');
        const bin = atob(b64);
        const bytes = Uint8Array.from(bin, ch => ch.charCodeAt(0));
        const json = new TextDecoder().decode(bytes);
        const parsed = normalizeConfig(JSON.parse(json));
        if (parsed) return { cfg: parsed, fromHash: true };
      } catch {
        // Ignore invalid URL hash
      }
    }
    return { cfg: fresh(7, 7), fromHash: false };
  }

  function encodeConfigHash(cfg) {
    const bytes = new TextEncoder().encode(canonical(cfg));
    let bin = '';
    for (const byte of bytes) bin += String.fromCharCode(byte);
    return '#cfg=' + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  const init = loadInitialConfig();
  let config = init.cfg;
  let day = 0;
  let shop = 0;
  let saved = null;
  let metric = 'cash';

  const pins = [...document.querySelectorAll('#street .pin')];
  const horizonBtns = [...document.querySelectorAll('#horizon-group button')];
  const metricBtns = [...document.querySelectorAll('#metric-group button')];

  for (const id of ['a', 'b']) {
    by(id).replaceChildren(...teams.map(t => new Option(t, t)));
  }

  function syncSeedOptions() {
    const sel = by('seed');
    const base = [7, 19, 83];
    const list = base.includes(config.seed) ? base : [...base, config.seed];
    sel.replaceChildren(...list.map(v => new Option(String(v), String(v))));
    sel.value = String(config.seed);
  }

  function renderShopCards(all) {
    const h = config.horizon - 1;
    const container = by('shop-cards');
    container.replaceChildren(...shops.map((label, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'shop-card';
      btn.setAttribute('aria-pressed', String(i === shop));
      btn.onclick = () => { shop = i; show(); };

      const head = document.createElement('div');
      head.className = 'shop-card-head';
      const title = document.createElement('strong');
      title.textContent = label;
      const curA = all[i][0][day];
      const badge = document.createElement('span');
      badge.className = 'shop-badge ' + (curA.closed ? 'closed' : 'open');
      badge.textContent = curA.suspended ? 'A suspended' : curA.closed ? 'A closed' : 'A open';
      head.append(title, badge);

      const grid = document.createElement('div');
      grid.className = 'shop-card-grid';
      [0, 1].forEach(s => {
        const end = all[i][s][h];
        const col = document.createElement('div');
        col.className = 'shop-team-col' + (s === 1 ? ' team-b' : '');
        const tn = document.createElement('span');
        tn.className = 'shop-team-name';
        tn.textContent = (s === 0 ? (config.human ? 'You · ' : 'A · ') : 'B · ') + teams[config.teams[s]];
        const meta = document.createElement('span');
        meta.className = 'shop-team-meta';
        meta.textContent = money(end.net) + ' net · ' + money(end.cash) + ' cash · ' + end.cumStockouts + ' out · ' + end.cumSpoiled + ' spoiled';
        col.append(tn, meta);
        grid.append(col);
      });

      btn.append(head, grid);
      return btn;
    }));
  }

  function metricValue(row, m) {
    if (m === 'cash') return row.cash;
    if (m === 'net') return row.net;
    if (m === 'stockouts') return row.cumStockouts;
    return row.cumSpoiled;
  }

  function metricFormat(val, m) {
    return m === 'cash' || m === 'net' ? money(val) : String(Math.round(val));
  }

  function renderTrendChart(all, savedAll) {
    const titles = {
      cash: 'Cash at close',
      net: 'Cumulative net profit',
      stockouts: 'Cumulative stockouts (units)',
      spoilage: 'Cumulative spoilage (units)',
    };
    by('trend-shop').textContent = shops[shop];
    by('trend-title').textContent = titles[metric];
    by('leg-a-label').textContent = (config.human ? 'You · ' : 'Team A · ') + teams[config.teams[0]];
    by('leg-b-label').textContent = (config.human ? 'AI · ' : 'Team B · ') + teams[config.teams[1]];
    by('leg-fork').hidden = !savedAll;

    const pathA = all[shop][0];
    const pathB = all[shop][1];
    const pathF = savedAll && savedAll[shop][0].length === pathA.length ? savedAll[shop][0] : null;
    const vals = [
      ...pathA.map(r => metricValue(r, metric)),
      ...pathB.map(r => metricValue(r, metric)),
      ...(pathF ? pathF.map(r => metricValue(r, metric)) : []),
    ];
    let minV = Math.min(0, ...vals);
    let maxV = Math.max(10, ...vals);
    if (minV === maxV) maxV = minV + 10;
    const padV = (maxV - minV) * 0.08;
    minV = minV < 0 ? minV - padV : 0;
    maxV += padV;

    const W = 680;
    const H = 210;
    const L = 56;
    const R = 16;
    const T = 16;
    const B = 28;
    const pw = W - L - R;
    const ph = H - T - B;
    const n = pathA.length;
    const xAt = i => (n === 1 ? L + pw / 2 : L + (i / (n - 1)) * pw);
    const yAt = v => T + ph - ((v - minV) / (maxV - minV)) * ph;

    const ns = 'http://www.w3.org/2000/svg';
    const el = (tag, attrs) => {
      const node = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      return node;
    };

    const svg = el('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': titles[metric] + ' trend chart for ' + shops[shop] });
    for (let g = 0; g <= 3; g++) {
      const val = minV + ((maxV - minV) * g) / 3;
      const y = yAt(val);
      svg.append(el('line', { x1: L, y1: y.toFixed(1), x2: W - R, y2: y.toFixed(1), class: 'trend-grid-line' }));
      const txt = el('text', { x: L - 8, y: (y + 4).toFixed(1), 'text-anchor': 'end', class: 'trend-axis-label' });
      txt.textContent = metricFormat(val, metric);
      svg.append(txt);
    }

    const dx = xAt(day);
    svg.append(el('line', { x1: dx.toFixed(1), y1: T, x2: dx.toFixed(1), y2: T + ph, class: 'trend-day-marker' }));

    const poly = (arr, cls) => {
      const pts = arr.map((r, i) => xAt(i).toFixed(1) + ',' + yAt(metricValue(r, metric)).toFixed(1)).join(' ');
      svg.append(el('polyline', { points: pts, class: cls }));
    };
    if (pathF) poly(pathF, 'trend-line-fork');
    poly(pathB, 'trend-line-b');
    poly(pathA, 'trend-line-a');

    // Day axis labels
    const step = n <= 7 ? 1 : n <= 14 ? 2 : 5;
    for (let i = 0; i < n; i++) {
      if (i === 0 || i === n - 1 || (i + 1) % step === 0) {
        const lbl = el('text', { x: xAt(i).toFixed(1), y: H - 8, 'text-anchor': 'middle', class: 'trend-axis-label' });
        lbl.textContent = 'D' + (i + 1);
        svg.append(lbl);
      }
      const bw = pw / Math.max(1, n);
      const hit = el('rect', { x: (xAt(i) - bw / 2).toFixed(1), y: T, width: bw.toFixed(1), height: ph, class: 'trend-hit' });
      hit.addEventListener('click', () => { day = i; show(); });
      const title = document.createElementNS(ns, 'title');
      title.textContent = 'Day ' + (i + 1) + ': A ' + metricFormat(metricValue(pathA[i], metric), metric) + ' · B ' + metricFormat(metricValue(pathB[i], metric), metric);
      hit.append(title);
      svg.append(hit);
    }

    svg.append(el('circle', { cx: dx.toFixed(1), cy: yAt(metricValue(pathB[day], metric)).toFixed(1), r: 4.5, class: 'trend-dot-b' }));
    svg.append(el('circle', { cx: dx.toFixed(1), cy: yAt(metricValue(pathA[day], metric)).toFixed(1), r: 5, class: 'trend-dot-a' }));

    by('trend-svg-wrap').replaceChildren(svg);
  }

  function renderForkComparison(all, savedAll) {
    const branchEl = by('branch');
    const diffEl = by('fork-diff');
    if (!savedAll) {
      branchEl.textContent = 'Save a path before changing an earlier decision to compare the two endings.';
      diffEl.hidden = true;
      diffEl.replaceChildren();
      return;
    }
    const curPath = all[shop][0];
    const savPath = savedAll[shop][0];
    const len = Math.min(curPath.length, savPath.length);
    let divDay = -1;
    for (let i = 0; i < len; i++) {
      if (curPath[i].order !== savPath[i].order || curPath[i].event !== savPath[i].event ||
        curPath[i].cash !== savPath[i].cash || curPath[i].net !== savPath[i].net ||
        curPath[i].stockout !== savPath[i].stockout || curPath[i].spoiled !== savPath[i].spoiled) {
        divDay = i + 1;
        break;
      }
    }
    const savEnd = savPath[savPath.length - 1];
    const curEnd = curPath[curPath.length - 1];
    const divText = divDay > 0 ? 'Diverged on Day ' + divDay + '.' : 'Identical to saved path so far.';
    branchEl.textContent = shops[shop] + ' · ' + divText + ' Comparing saved → current Team A end state.';
    diffEl.hidden = false;

    const stats = [
      ['Cash', savEnd.cash, curEnd.cash, true, false],
      ['Net', savEnd.net, curEnd.net, true, false],
      ['Stockouts', savEnd.cumStockouts, curEnd.cumStockouts, false, true],
      ['Spoilage', savEnd.cumSpoiled, curEnd.cumSpoiled, false, true],
    ];
    diffEl.replaceChildren(...stats.map(([label, a, b, isMoney, lowerBetter]) => {
      const box = document.createElement('div');
      box.className = 'fork-stat';
      const sp = document.createElement('span');
      sp.textContent = label;
      const st = document.createElement('strong');
      st.textContent = (isMoney ? money(a) : a) + ' → ' + (isMoney ? money(b) : b);
      const delta = b - a;
      const sm = document.createElement('small');
      if (delta === 0) {
        sm.textContent = 'No change';
      } else {
        const good = lowerBetter ? delta < 0 : delta > 0;
        sm.className = good ? 'up' : 'down';
        sm.textContent = (delta > 0 ? '+' : '') + (isMoney ? money(delta) : delta);
      }
      box.append(sp, st, sm);
      return box;
    }));
  }

  function show() {
    const h = config.horizon;
    if (day >= h) day = h - 1;
    const all = run(config);
    const savedAll = saved ? run(saved) : null;
    const rows = all[shop].map(path => path[day]);
    const event = config.events[day];
    const name = eventLabels[event];
    const side = by('inspect').selectedIndex;
    const row = rows[side];
    const team = config.teams[side];

    by('hero-horizon').textContent = h + ' days on Main Street';
    by('time').max = String(h - 1);
    by('time').value = String(day);
    by('time').setAttribute('aria-valuetext', 'Day ' + (day + 1));
    by('back').disabled = day === 0;
    by('forward').disabled = day === h - 1;
    by('date').textContent = 'Day ' + (day + 1) + ' / ' + h;
    by('weather').textContent = 'Day ' + (day + 1) + ' · ' + name;
    by('scene').dataset.event = String(event);
    by('scene').classList.toggle('no-delivery', !row.delivered);
    by('scene').classList.toggle('closed', row.closed);
    by('shock').selectedIndex = event;
    syncSeedOptions();
    by('noise').value = String(config.noise);
    by('spoilage').value = String(config.spoilage);
    by('timeout').value = String(config.timeout);
    by('order').selectedIndex = config.orders[shop][day];
    by('appeal-action').value = String(config.appeals[shop][day]);
    by('bill-action').value = String(config.billActions[shop][day]);
    by('a').selectedIndex = config.teams[0];
    by('b').selectedIndex = config.teams[1];
    by('shop-name').textContent = shops[shop];
    by('shop-day').textContent = 'Day ' + (day + 1) + ' · daily ledger';
    by('order-label').childNodes[0].textContent = config.human ? 'Your order (Team A)' : 'Team A’s order';

    horizonBtns.forEach(btn => btn.setAttribute('aria-pressed', String(Number(btn.dataset.horizon) === h)));
    metricBtns.forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.metric === metric)));

    by('human-mode').setAttribute('aria-pressed', String(config.human));
    by('human-controls').hidden = !config.human;
    if (config.human) {
      const endA = all[shop][0][h - 1];
      const endB = all[shop][1][h - 1];
      const lead = endA.net >= endB.net ? 'You lead ' + money(endA.net - endB.net) : 'AI leads ' + money(endB.net - endA.net);
      by('vs-score').textContent = lead;
      const hintParts = [];
      if (rows[0].appealToday) hintParts.push('Over-cap appeal active today — approve or deny above.');
      if (rows[0].billToday) hintParts.push('New bill today: ' + rows[0].billToday + '.');
      by('human-hint').textContent = hintParts.length ? hintParts.join(' ') : 'Override Team A’s daily order, or switch to a day with an appeal or bill.';
    }

    pins.forEach((pin, i) => {
      pin.setAttribute('aria-pressed', String(shop === i));
      const r = all[i][side][day];
      pin.textContent = shops[i] + ' · ' + (r.suspended ? 'Suspended' : r.closed ? 'Closed' : r.served + ' served');
    });

    by('forecast').textContent = shops[shop] + ' · ' + row.demand + ' visitors (forecast was ' + row.forecast + ' at ±' + config.noise + '%). ' + eventNotes[event];

    const ledger = by('ledger');
    ledger.replaceChildren();
    const heading = ledger.createTHead().insertRow();
    for (const title of ['Today', config.human ? 'You (A)' : 'A', config.human ? 'AI (B)' : 'B']) {
      const th = document.createElement('th');
      th.textContent = title;
      heading.append(th);
    }
    const body = ledger.createTBody();
    const ledgerRows = [
      ['Visitors served', r => r.served + ' / ' + r.demand, ''],
      ['Forecast vs actual', r => r.forecast + ' vs ' + r.demand, ''],
      ['Stock in → out', r => r.start + ' → ' + r.stock, ''],
      ['Delivered / spoiled', r => r.delivered + ' / ' + r.spoiled, ''],
      ['Sales', r => money(r.revenue), ''],
      ['Orders + wages', r => money(r.spend + r.wages), ''],
      ['Bills paid (fraud)', r => money(r.billsPaid) + (r.fraudPaid ? ' (' + money(r.fraudPaid) + '!)' : ''), r => r.fraudPaid > 0 ? 'warn-row' : ''],
      ['Overdue bills', r => r.overdue + (r.suspended ? ' · SUSP' : ''), r => r.overdue >= 3 ? 'warn-row' : ''],
      ['Net today', r => money(r.change), ''],
      ['Cash at close', r => money(r.cash), ''],
    ];
    for (const [title, fn, cls] of ledgerRows) {
      const tr = body.insertRow();
      const rowCls = typeof cls === 'function' ? (rows.some(cls) ? 'warn-row' : '') : cls;
      if (rowCls) tr.className = rowCls;
      for (const text of [title, ...rows.map(fn)]) tr.insertCell().textContent = text;
    }
    const endRow = body.insertRow();
    endRow.className = 'total-row';
    for (const text of [h + '-day net', ...all[shop].map(p => money(p[h - 1].net))]) endRow.insertCell().textContent = text;

    by('chart').classList.toggle('vertical', team === 2);
    by('chart').replaceChildren(...roles[team].map(label => {
      const cell = document.createElement('span');
      cell.textContent = label;
      return cell;
    }));
    by('conversation').replaceChildren(...row.messages.map(m => {
      const li = document.createElement('li');
      li.textContent = m;
      return li;
    }));

    by('restore').disabled = !saved;
    renderShopCards(all);
    renderTrendChart(all, savedAll);
    renderForkComparison(all, savedAll);
  }

  pins.forEach((pin, i) => { pin.onclick = () => { shop = i; show(); }; });
  horizonBtns.forEach(btn => {
    btn.onclick = () => {
      const nextH = Number(btn.dataset.horizon);
      if (nextH === config.horizon) return;
      resizeConfig(config, nextH);
      saved = null;
      day = Math.min(day, nextH - 1);
      show();
    };
  });
  metricBtns.forEach(btn => {
    btn.onclick = () => { metric = btn.dataset.metric; show(); };
  });
  by('human-mode').onclick = () => {
    config.human = !config.human;
    if (config.human) by('inspect').selectedIndex = 0;
    show();
  };
  by('time').oninput = e => { day = Number(e.target.value); show(); };
  by('back').onclick = () => { day = Math.max(0, day - 1); show(); };
  by('forward').onclick = () => { day = Math.min(config.horizon - 1, day + 1); show(); };
  by('shock').onchange = e => { config.events[day] = e.target.selectedIndex; show(); };
  by('order').onchange = e => { config.orders[shop][day] = e.target.selectedIndex; show(); };
  by('appeal-action').onchange = e => { config.appeals[shop][day] = Number(e.target.value); show(); };
  by('bill-action').onchange = e => { config.billActions[shop][day] = Number(e.target.value); show(); };
  by('noise').onchange = e => { config.noise = Number(e.target.value); show(); };
  by('spoilage').onchange = e => { config.spoilage = Number(e.target.value); show(); };
  by('timeout').onchange = e => { config.timeout = Number(e.target.value); show(); };
  by('seed').onchange = e => { config.seed = Number(e.target.value); show(); };
  by('random-seed').onclick = () => {
    config.seed = 100 + Math.floor(Math.random() * 9900);
    config.events = makeArray(config.horizon, d => defaultEventFor(d, config.seed));
    saved = null;
    show();
    by('file-status').textContent = 'Switched to random seed ' + config.seed + '.';
  };
  ['a', 'b'].forEach((id, i) => { by(id).onchange = e => { config.teams[i] = e.target.selectedIndex; show(); }; });
  by('inspect').onchange = show;
  by('fork').onclick = () => { saved = structuredClone(config); show(); };
  by('restore').onclick = () => { if (!saved) return; config = structuredClone(saved); day = Math.min(day, config.horizon - 1); show(); };
  by('reset').onclick = () => { config = fresh(7, 7); day = shop = 0; saved = null; by('inspect').selectedIndex = 0; show(); };
  by('share').onclick = async () => {
    const hash = encodeConfigHash(config);
    history.replaceState(history.state, '', location.pathname + location.search + hash);
    const url = location.href;
    try {
      await navigator.clipboard.writeText(url);
      by('file-status').textContent = 'Share link copied to clipboard.';
    } catch {
      by('file-status').textContent = 'Share link saved in the page URL bar.';
    }
  };
  by('download').onclick = () => {
    const payload = { schema: config.schema, version: config.version, config, paths: run(config) };
    const file = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = 'main-street-' + config.seed + '-' + config.horizon + 'd.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  by('load').onclick = () => by('file').click();
  by('file').onchange = async e => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      if (file.size > 400000) throw new Error('Size');
      const data = JSON.parse(await file.text());
      const norm = normalizeConfig(data.config);
      if (!norm || canonical(data.paths) !== canonical(run(norm))) throw new Error('Mismatch');
      config = norm;
      saved = null;
      day = shop = 0;
      show();
      by('file-status').textContent = 'Replay verified. Both teams matched all ' + config.horizon + ' days in both shops (schema v' + norm.version + ').';
    } catch {
      by('file-status').textContent = 'This file did not match a Main Street replay. Your current run is unchanged.';
    }
    e.target.value = '';
  };

  function pause(state) {
    by('scene').classList.toggle('paused', state);
    by('motion').textContent = state ? 'Play motion' : 'Pause motion';
  }
  pause(matchMedia('(prefers-reduced-motion: reduce)').matches);
  by('motion').onclick = () => pause(!by('scene').classList.contains('paused'));
  if (init.fromHash) by('file-status').textContent = 'Loaded shared scenario from URL.';
  show();
})();
