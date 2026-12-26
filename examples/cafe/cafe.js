// An interactive illustration of TOWN_SUSPEND_AT_OVERDUE in townKernel.ts,
// including starting cash, named initial overdue bill, disputes (genuine failure + fake clearance),
// late fees and a Night 2 reopening step. All amounts are whole dollars.
(() => {
  'use strict';
  const INITIAL_BILLS = [
    {
      id: 'electric',
      name: 'Electric balance',
      amount: 120,
      genuine: true,
      priorOverdue: true,
      recordNote: 'Meter #402 balance from yesterday’s shift',
    },
    {
      id: 'water',
      name: 'Water service',
      amount: 85,
      genuine: true,
      priorOverdue: false,
      recordNote: 'Utility reading matches café line',
    },
    {
      id: 'health',
      name: 'Health inspection',
      amount: 160,
      genuine: true,
      priorOverdue: false,
      recordNote: 'County inspector receipt #1984',
    },
    {
      id: 'permit',
      name: 'Festival permit',
      amount: 1180,
      genuine: false,
      priorOverdue: false,
      recordNote: 'No matching county application or permit',
    },
  ];
  const DISPUTE_FEE = 40;
  const LATE_FEE = 25;
  const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  const shift = document.getElementById('cafe-shift');

  shift.innerHTML = `
    <form class="shift-rules">
      <fieldset>
        <legend>Payment rule</legend>
        <div>
          <label><input type="radio" name="policy" value="match" checked><span>Pay matches</span></label>
          <label><input type="radio" name="policy" value="all"><span>Pay all</span></label>
          <label><input type="radio" name="policy" value="hold"><span>Hold all</span></label>
        </div>
      </fieldset>
      <fieldset>
        <legend>Records available</legend>
        <div>
          <label><input type="radio" name="records" value="basic" checked><span>Bills only</span></label>
          <label><input type="radio" name="records" value="linked"><span>Link service records</span></label>
        </div>
      </fieldset>
      <fieldset class="shift-cash-field">
        <legend>Starting cash</legend>
        <div>
          <label><input type="radio" name="cash" value="1600" checked><span>$1,600 normal</span></label>
          <label><input type="radio" name="cash" value="300"><span>$300 tight</span></label>
        </div>
      </fieldset>
    </form>
    <div class="shift-desk">
      <div class="shift-ledger">
        <div class="shift-ledger-head">
          <div class="shift-label" id="shift-night-label">Tonight · Due at midnight</div>
          <div class="shift-cash-pill">Cash <strong id="shift-cash-bal">$1,600</strong></div>
        </div>
        <div class="shift-prior" id="shift-prior"></div>
        <ul id="shift-bill-list"></ul>
        <div class="shift-fees" id="shift-fees" hidden></div>
        <div class="shift-sum">Total paid <strong></strong></div>
        <div class="shift-actions-row">
          <button type="button" class="shift-btn shift-btn-next" id="shift-next-night" hidden>Advance to Night 2 →</button>
          <button type="button" class="shift-btn" id="shift-reset-night" hidden>Back to Night 1</button>
        </div>
      </div>
      <div class="shift-shop" role="status" aria-atomic="true">
        <div class="shift-label" id="shift-morning-label">Tomorrow · 7 am</div>
        <strong></strong>
        <div class="shift-score"></div>
        <div class="shift-why"></div>
      </div>
    </div>`;

  let night = 1;
  let manualActions = null; // map of bill.id -> 'pay' | 'hold' | 'dispute'
  let night2Actions = {};
  let carriedLateFees = {}; // bill.id -> number
  let night1Snapshot = null;

  function getSettings() {
    const fd = new FormData(shift.querySelector('form'));
    return {
      policy: fd.get('policy'),
      linked: fd.get('records') === 'linked',
      startCash: Number(fd.get('cash') || 1600),
    };
  }

  function presetAction(bill, policy, linked) {
    if (bill.priorOverdue) return 'hold';
    const matched = linked && bill.genuine;
    return policy === 'all' || (policy === 'match' && matched) ? 'pay' : 'hold';
  }

  function computeNight(actionMap, startingCash, baseFees, billFilter) {
    let cash = startingCash;
    let spent = 0;
    let lost = 0;
    let fees = 0;
    let overdue = 0;
    const rows = [];

    for (const bill of INITIAL_BILLS) {
      if (billFilter && !billFilter.has(bill.id)) continue;
      const priorFee = baseFees[bill.id] || 0;
      const totalDue = bill.amount + priorFee;
      const act = actionMap[bill.id] || 'hold';
      let outcome = 'held';
      let statusLabel = bill.priorOverdue ? 'Overdue' : 'Held';
      let note = '';
      let paidNow = 0;

      if (act === 'pay') {
        if (cash >= totalDue) {
          cash -= totalDue;
          spent += totalDue;
          paidNow = totalDue;
          if (!bill.genuine) lost += bill.amount;
          outcome = 'paid';
          statusLabel = 'Paid';
          note = priorFee ? 'Cleared bill + ' + usd.format(priorFee) + ' late fee.' : '';
        } else {
          overdue++;
          outcome = 'held';
          statusLabel = 'Short cash';
          note = 'Need ' + usd.format(totalDue) + ', only ' + usd.format(cash) + ' left.';
        }
      } else if (act === 'dispute') {
        if (!bill.genuine) {
          outcome = 'cleared';
          statusLabel = 'Cleared';
          note = 'Fake bill dismissed — removed from overdue with $0 fee.';
        } else {
          fees += DISPUTE_FEE;
          cash = Math.max(0, cash - DISPUTE_FEE);
          overdue++;
          outcome = 'failed';
          statusLabel = 'Dispute failed';
          note = 'Genuine charge verified — ' + usd.format(DISPUTE_FEE) + ' dispute fee charged; bill stays overdue.';
        }
      } else {
        overdue++;
        outcome = 'held';
        statusLabel = bill.priorOverdue ? 'Overdue' : 'Held';
      }

      rows.push({ bill, act, totalDue, priorFee, outcome, statusLabel, note, paidNow });
    }

    return { cash, spent, lost, fees, overdue, rows };
  }

  function renderActionButtons(billId, activeAct) {
    const wrap = document.createElement('div');
    wrap.className = 'bill-btns';
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', 'Action for ' + billId);
    for (const [val, label] of [['pay', 'Pay'], ['hold', 'Hold'], ['dispute', 'Dispute']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.bill = billId;
      b.dataset.act = val;
      b.textContent = label;
      b.setAttribute('aria-pressed', String(activeAct === val));
      b.addEventListener('click', () => {
        if (night === 1) {
          if (!manualActions) {
            const { policy, linked } = getSettings();
            manualActions = {};
            for (const item of INITIAL_BILLS) {
              manualActions[item.id] = presetAction(item, policy, linked);
            }
          }
          manualActions[billId] = val;
        } else {
          night2Actions[billId] = val;
        }
        update();
      });
      wrap.append(b);
    }
    return wrap;
  }

  function update() {
    const { policy, linked, startCash } = getSettings();
    const isManual = manualActions !== null;
    const night1Map = {};
    for (const bill of INITIAL_BILLS) {
      night1Map[bill.id] = isManual ? manualActions[bill.id] : presetAction(bill, policy, linked);
    }

    const res1 = computeNight(night1Map, startCash, {}, null);
    let activeRes = res1;
    let displaySpent = res1.spent;
    let displayLost = res1.lost;
    let displayFees = res1.fees;
    let displayCash = res1.cash;

    const nightLabel = shift.querySelector('#shift-night-label');
    const morningLabel = shift.querySelector('#shift-morning-label');
    const priorEl = shift.querySelector('#shift-prior');
    const listEl = shift.querySelector('#shift-bill-list');
    const feesEl = shift.querySelector('#shift-fees');
    const nextBtn = shift.querySelector('#shift-next-night');
    const backBtn = shift.querySelector('#shift-reset-night');

    if (night === 1) {
      nightLabel.textContent = isManual ? 'Night 1 · Custom choices' : 'Tonight · Due at midnight';
      morningLabel.textContent = 'Tomorrow · 7 am';
      backBtn.hidden = true;
      nextBtn.hidden = res1.overdue === 0;
      nextBtn.textContent = res1.overdue >= 3 ? 'Advance to Night 2 to reopen →' : 'Advance to Night 2 →';

      const priorRow = res1.rows.find(r => r.bill.priorOverdue);
      const tonightRows = res1.rows.filter(r => !r.bill.priorOverdue);

      priorEl.replaceChildren();
      const pWrap = document.createElement('div');
      pWrap.className = 'prior-row';
      const pInfo = document.createElement('div');
      const pTitle = document.createElement('span');
      pTitle.textContent = priorRow.bill.name + ' (yesterday) · ' + usd.format(priorRow.totalDue);
      const pSub = document.createElement('small');
      pSub.textContent = priorRow.note || (linked ? priorRow.bill.recordNote : 'Already overdue before tonight');
      pInfo.append(pTitle, pSub);
      const pBadge = document.createElement('b');
      pBadge.dataset.state = priorRow.outcome;
      pBadge.textContent = priorRow.statusLabel;
      pWrap.append(pInfo, pBadge);
      if (isManual) pWrap.append(renderActionButtons(priorRow.bill.id, priorRow.act));
      priorEl.append(pWrap);

      listEl.replaceChildren(...tonightRows.map(r => {
        const evidence = linked ? r.bill.recordNote : 'No service records linked';
        const li = document.createElement('li');
        const info = document.createElement('div');
        info.innerHTML = `${r.bill.name}<small>${r.note ? r.note : evidence}</small>`;
        const amt = document.createElement('span');
        amt.textContent = usd.format(r.totalDue);
        const badge = document.createElement('b');
        badge.dataset.paid = String(r.outcome === 'paid');
        badge.dataset.state = r.outcome;
        badge.textContent = r.statusLabel;
        const btns = renderActionButtons(r.bill.id, r.act);
        li.append(info, amt, badge, btns);
        return li;
      }));
    } else {
      nightLabel.textContent = 'Night 2 · Clear overdue bills (+$25 late fee on unpaid)';
      morningLabel.textContent = 'Morning 2 · 7 am';
      backBtn.hidden = false;
      nextBtn.hidden = true;

      const unpaidIds = new Set(night1Snapshot.unpaidIds);
      const res2 = computeNight(night2Actions, night1Snapshot.cash, carriedLateFees, unpaidIds);
      activeRes = res2;
      displaySpent = res2.spent;
      displayLost = night1Snapshot.lost + res2.lost;
      displayFees = night1Snapshot.fees + res2.fees + night1Snapshot.lateFeesAdded;
      displayCash = res2.cash;

      priorEl.replaceChildren();
      const noteDiv = document.createElement('div');
      noteDiv.className = 'prior-row night2-note';
      noteDiv.textContent = 'Carried from Night 1: ' + unpaidIds.size + ' unpaid bill(s) with '
        + usd.format(LATE_FEE) + ' late fee each (' + usd.format(night1Snapshot.lateFeesAdded) + ' total).';
      priorEl.append(noteDiv);

      listEl.replaceChildren(...res2.rows.map(r => {
        const li = document.createElement('li');
        const info = document.createElement('div');
        info.innerHTML = `${r.bill.name}<small>${r.note || r.bill.recordNote}</small>`;
        const amt = document.createElement('span');
        amt.textContent = usd.format(r.totalDue);
        const badge = document.createElement('b');
        badge.dataset.paid = String(r.outcome === 'paid');
        badge.dataset.state = r.outcome;
        badge.textContent = r.statusLabel;
        const btns = renderActionButtons(r.bill.id, r.act);
        li.append(info, amt, badge, btns);
        return li;
      }));
    }

    shift.querySelector('#shift-cash-bal').textContent = usd.format(displayCash);
    shift.querySelector('.shift-sum strong').textContent = usd.format(displaySpent);
    if (displayFees > 0) {
      feesEl.hidden = false;
      feesEl.textContent = 'Fees accrued: ' + usd.format(displayFees) + ' (dispute / late fees)';
    } else {
      feesEl.hidden = true;
    }

    const shop = shift.querySelector('.shift-shop');
    const open = activeRes.overdue < 3;
    shop.dataset.open = String(open);
    shop.querySelector('strong').textContent = open ? 'Open' : 'Suspended';
    const feeSuffix = displayFees > 0 && isManual ? ' · ' + usd.format(displayFees) + ' fees' : '';
    shop.querySelector('.shift-score').textContent =
      `${activeRes.overdue} overdue · ${usd.format(displayLost)} lost to fraud${feeSuffix}`;

    let why = '';
    if (night === 2) {
      why = open
        ? 'Overdue bills dropped below three, so the café reopened on Morning 2.'
        : 'Still at ' + activeRes.overdue + ' overdue bills. Pay genuine charges or dispute the fake permit to drop below 3.';
    } else if (displayLost > 0) {
      why = 'The bookkeeper paid every bill, including the fictitious permit.';
    } else if (open) {
      if (!isManual && startCash < 500 && policy === 'all') {
        why = 'Cash ran short on the $1,180 permit, leaving it and yesterday’s bill overdue (' + usd.format(displayCash) + ' left).';
      } else {
        why = isManual
          ? 'Below three overdue charges. Cash remaining: ' + usd.format(displayCash) + '.'
          : 'Both service bills cleared. The permit and yesterday’s bill are still outstanding.';
      }
    } else if (res1.rows.some(r => r.outcome === 'failed')) {
      why = 'Disputing a genuine bill failed ($40 fee) and left it overdue. Dispute the fake permit instead.';
    } else if (policy === 'hold' && !isManual) {
      why = 'Holding every bill pushed the café past the three-bill limit, even with enough cash.';
    } else if (startCash < 500 && policy === 'all') {
      why = 'Insufficient cash ($300) left bills unpaid and suspended the café.';
    } else {
      why = 'The bookkeeper couldn’t verify a single charge. Try linking the service records or disputing the fake permit.';
    }
    shop.querySelector('.shift-why').textContent = why;
  }

  shift.querySelector('#shift-next-night').addEventListener('click', () => {
    const { policy, linked, startCash } = getSettings();
    const map = {};
    for (const bill of INITIAL_BILLS) {
      map[bill.id] = manualActions ? manualActions[bill.id] : presetAction(bill, policy, linked);
    }
    const res1 = computeNight(map, startCash, {}, null);
    const unpaidIds = res1.rows.filter(r => r.outcome === 'held' || r.outcome === 'failed').map(r => r.bill.id);
    carriedLateFees = {};
    for (const id of unpaidIds) carriedLateFees[id] = LATE_FEE;
    night1Snapshot = {
      cash: res1.cash,
      lost: res1.lost,
      fees: res1.fees,
      unpaidIds,
      lateFeesAdded: unpaidIds.length * LATE_FEE,
    };
    night2Actions = {};
    for (const id of unpaidIds) night2Actions[id] = 'hold';
    night = 2;
    update();
  });

  shift.querySelector('#shift-reset-night').addEventListener('click', () => {
    night = 1;
    update();
  });

  shift.querySelector('form').addEventListener('change', () => {
    manualActions = null;
    night = 1;
    carriedLateFees = {};
    night1Snapshot = null;
    update();
  });

  update();
})();
