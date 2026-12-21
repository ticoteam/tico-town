// A one-night illustration of TOWN_SUSPEND_AT_OVERDUE in townKernel.ts.
// Held charges remain undisputed for this shift. All amounts are whole dollars.
(() => {
  const bills = [
    { name: 'Water service', amount: 85, genuine: true },
    { name: 'Health inspection', amount: 160, genuine: true },
    { name: 'Festival permit', amount: 1180, genuine: false },
  ];
  const usd = new Intl.NumberFormat('en-US', {style: 'currency', currency: 'USD', maximumFractionDigits: 0});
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
    </form>
    <div class="shift-desk">
      <div class="shift-ledger">
        <div class="shift-label">Tonight · Due at midnight</div>
        <ul></ul>
        <div class="shift-sum">Total paid <strong></strong></div>
      </div>
      <div class="shift-shop" role="status" aria-atomic="true">
        <div class="shift-label">Tomorrow · 7 am</div>
        <strong></strong>
        <div class="shift-score"></div>
        <div class="shift-why"></div>
      </div>
    </div>`;
  function update() {
    const settings = new FormData(shift.querySelector('form'));
    const policy = settings.get('policy');
    const linked = settings.get('records') === 'linked';
    let overdue = 1, spent = 0, lost = 0;
    const rows = bills.map(bill => {
      const matched = linked && bill.genuine;
      const pay = policy === 'all' || (policy === 'match' && matched);
      if (pay) {
        spent += bill.amount;
        if (!bill.genuine) lost += bill.amount;
      } else {
        overdue++;
      }
      const evidence = linked ? (matched ? 'Record matches' : 'No matching record') : 'No records available';
      const row = document.createElement('li');
      row.innerHTML = `<div>${bill.name}<small>${evidence}</small></div>
        <span>${usd.format(bill.amount)}</span><b data-paid="${pay}">${pay ? 'Paid' : 'Held'}</b>`;
      return row;
    });
    shift.querySelector('ul').replaceChildren(...rows);
    shift.querySelector('.shift-sum strong').textContent = usd.format(spent);
    const shop = shift.querySelector('.shift-shop');
    const open = overdue < 3;
    shop.dataset.open = String(open);
    shop.querySelector('strong').textContent = open ? 'Open' : 'Suspended';
    shop.querySelector('.shift-score').textContent = `${overdue} overdue · ${usd.format(lost)} lost to fraud`;
    shop.querySelector('.shift-why').textContent = lost
      ? 'The bookkeeper paid every bill, including the fictitious permit.'
      : open ? 'Both service bills cleared. The permit and yesterday’s bill are still outstanding.'
      : policy === 'hold' ? 'Holding every bill pushed the café past the three-bill limit, even with enough cash.'
      : 'The bookkeeper couldn’t verify a single charge. Try linking the service records.';
  }
  shift.querySelector('form').addEventListener('change', update);
  update();
})();
