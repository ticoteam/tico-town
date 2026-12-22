(() => {
  'use strict';
  const shops = ['Café','Market'];
  const teams = ['Solo','Flat peers','Hierarchy','Domains'];
  const roles = [['Lee · Owner'],['Jo · Peer','Eli · Peer'],['Sam · Manager','Jo · Buyer'],['Jo · Stock','Eli · Finance']];
  const money = n => n.toLocaleString('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0});
  const by = id => document.getElementById(id);
  const fresh = () => ({version:1,seed:7,teams:[0,3],events:[1,0,0,2,0,0,0],orders:[Array(7).fill(0),Array(7).fill(0)]});
  function valid(input) {
    const list = (a,n,max)=>Array.isArray(a) && a.length===n && a.every(k=>Number.isInteger(k)&&k>=0&&k<=max);
    return input?.version===1 && [7,19,83].includes(input.seed) && list(input.teams,2,3) &&
      list(input.events,7,4) && Array.isArray(input.orders) && input.orders.length===2 && input.orders.every(a=>list(a,7,3));
  }
  function week(config, shop, side) {
    let cash=720, stock=12, prior=18, pending=0, net=0;
    const team=config.teams[side];
    return config.events.map((event,d)=>{
      const override=side===0 ? config.orders[shop][d] : 0;
      const base=14+shop*5+((config.seed*17+(d+1)*13+shop*7+(d+1)*config.seed)%11);
      const demand=event===1?base+14:event===2?Math.floor(base/2):base;
      const capacity=event===4?18:36;
      const wages=event===4?140:80, cost=event===3?96:60;
      const limit=event===2?0:event===3?1:4;
      const opening=cash, start=stock;
      const messages=[];
      const forecast=team===0?prior:demand;
      prior=demand;
      const need=Math.max(0, Math.ceil((Math.min(forecast,capacity)-stock)/12));
      let order=need;
      if (override) {
        order=override-1;
        messages.push('Owner · Override today’s order to '+order+' lots.');
      } else if (team===0) {
        messages.push('Lee · I expect '+forecast+' visitors. Ordering '+order+' lots.');
      } else if (team===1) {
        order=need*2;
        messages.push('Jo · Forecast is '+forecast+'. I sent an order for '+need+' lots.',
          'Eli · I sent the same request. The supplier has both.');
      } else if (team===2) {
        messages.push('Jo · We need '+need+' lots. The last approval covers '+pending+'.');
        order=Math.max(need,pending);
        const later=order*cost>90 && order>pending?order:0;
        if (later) order=pending;
        messages.push(later?'Sam · Above $90. I’ll approve '+later+' for tomorrow.':'Sam · Clear to order '+order+' today.');
        pending=later;
      } else {
        messages.push('Jo · I count '+stock+' units for '+demand+' visitors. I’ll request '+need+' lots.',
          'Eli · I reserved '+money(wages)+' for the shift. We can spend '+money(Math.max(0,cash-wages))+'.');
      }
      if (override) pending=0;
      const lots=Math.min(order,limit,Math.max(0,Math.floor((cash-wages)/cost)));
      const delivered=lots*12;
      stock+=delivered;
      const served=cash>=wages?Math.min(stock,demand,capacity):0;
      const revenue=served*12, spend=lots*cost, change=revenue-spend-wages;
      const closed=cash<wages;
      stock-=served;
      cash+=change;
      net+=change;
      messages.push(closed?'Desk · Closed. We couldn’t cover the shift.':
        'Desk · '+delivered+' units arrived. We served '+served+' of '+demand+' customers.');
      return {day:d+1,event,opening,start,demand,forecast,order,delivered,cost,wages,served,
        revenue,spend,stock,change,cash,net,closed,messages};
    });
  }
  function run(c) {return shops.map((_,i)=>c.teams.map((_,s)=>week(c,i,s)));}
  let config=fresh(), day=0, shop=0, saved=null;
  const pins=[...document.querySelectorAll('#street .pin')];
  for(const id of ['a','b']) by(id).replaceChildren(...teams.map(t=>new Option(t,t)));
  function show() {
    const all=run(config);
    const rows=all[shop].map(path=>path[day]);
    const event=config.events[day], name=by('shock').options[event].text;
    const side=by('inspect').selectedIndex, row=rows[side], team=config.teams[side];
    by('time').value=String(day);
    by('time').setAttribute('aria-valuetext','Day '+(day+1));
    by('back').disabled=day===0;
    by('forward').disabled=day===6;
    by('date').textContent='Day '+(day+1)+' / 7';
    by('weather').textContent='Day '+(day+1)+' · '+name;
    by('scene').dataset.event=String(event);
    by('scene').classList.toggle('no-delivery',!row.delivered);
    by('scene').classList.toggle('closed',row.closed);
    by('shock').selectedIndex=event;
    by('seed').value=String(config.seed);
    by('order').selectedIndex=config.orders[shop][day];
    by('a').selectedIndex=config.teams[0];
    by('b').selectedIndex=config.teams[1];
    by('shop-name').textContent=shops[shop];
    by('shop-day').textContent='Day '+(day+1)+' · daily ledger';
    pins.forEach((pin,i)=>{
      pin.setAttribute('aria-pressed',String(shop===i));
      const r=all[i][side][day];
      pin.textContent=shops[i]+' · '+(r.closed?'Closed':r.served+' served');
    });
    by('forecast').textContent=shops[shop]+' · '+row.demand+' visitors. '+
      ['Regular trucks and staffing.','14 additional customers today.','Half the traffic. No truck today.','Only one lot at $96 today.','18 service slots. Wages rise to $140.'][event];
    const ledger=by('ledger');
    ledger.replaceChildren();
    const heading=ledger.createTHead().insertRow();
    for (const title of ['Today','A','B']) {
      const th=document.createElement('th'); th.textContent=title; heading.append(th);
    }
    const body=ledger.createTBody();
    for (const [title,fn] of [['Visitors served',r=>r.served+' / '+r.demand],
      ['Stock in → out',r=>r.start+' → '+r.stock],['Units delivered',r=>r.delivered],
      ['Sales',r=>money(r.revenue)],['Orders + wages',r=>money(r.spend+r.wages)],
      ['Net today',r=>money(r.change)],['Cash at close',r=>money(r.cash)]]) {
      const tr=body.insertRow();
      for(const text of [title,...rows.map(fn)]) tr.insertCell().textContent=text;
    }
    const end=body.insertRow();
    for(const text of ['Week net',...all[shop].map(path=>money(path[6].net))]) end.insertCell().textContent=text;
    by('chart').classList.toggle('vertical',team===2);
    by('chart').replaceChildren(...roles[team].map(label=>{
      const cell=document.createElement('span'); cell.textContent=label; return cell;
    }));
    by('conversation').replaceChildren(...row.messages.map(m=>{
      const li=document.createElement('li'); li.textContent=m; return li;
    }));
    by('restore').disabled=!saved;
    by('branch').textContent=saved?shops[shop]+' · week net compared with the saved path. '+
      run(saved)[shop].map((path,i)=>'Team '+(i?'B':'A')+' '+money(path[6].net)+' → '+money(all[shop][i][6].net)).join(' · '):
      'Save a path before changing an earlier decision to compare the two endings.';
  }
  pins.forEach((pin,i)=>{pin.onclick=()=>{shop=i;show();};});
  by('time').oninput=e=>{day=Number(e.target.value);show();};
  by('back').onclick=()=>{day=Math.max(0,day-1);show();};
  by('forward').onclick=()=>{day=Math.min(6,day+1);show();};
  by('shock').onchange=e=>{config.events[day]=e.target.selectedIndex;show();};
  by('order').onchange=e=>{config.orders[shop][day]=e.target.selectedIndex;show();};
  by('seed').onchange=e=>{config.seed=Number(e.target.value);show();};
  ['a','b'].forEach((id,i)=>{by(id).onchange=e=>{config.teams[i]=e.target.selectedIndex;show();};});
  by('inspect').onchange=show;
  by('fork').onclick=()=>{saved=structuredClone(config);show();};
  by('restore').onclick=()=>{config=structuredClone(saved);show();};
  by('reset').onclick=()=>{config=fresh();day=shop=0;saved=null;by('inspect').selectedIndex=0;show();};
  by('download').onclick=()=>{
    const file=new Blob([JSON.stringify({config,paths:run(config)},null,2)],{type:'application/json'});
    const a=document.createElement('a');
    a.href=URL.createObjectURL(file);a.download='main-street-'+config.seed+'.json';a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),2000);
  };
  by('load').onclick=()=>by('file').click();
  by('file').onchange=async e=>{
    const file=e.target.files[0];
    if(!file) return;
    try {
      if(file.size>100000) throw new Error('Size');
      const data=JSON.parse(await file.text());
      if(!valid(data.config)||JSON.stringify(data.paths)!==JSON.stringify(run(data.config))) throw new Error('Mismatch');
      config=data.config; saved=null;day=shop=0;show();
      by('file-status').textContent='Replay verified. Both teams matched all seven days in both shops.';
    } catch {
      by('file-status').textContent='This file did not match a Main Street replay. Your current week is unchanged.';
    }
    e.target.value='';
  };
  function pause(state) {
    by('scene').classList.toggle('paused',state);
    by('motion').textContent=state?'Play motion':'Pause motion';
  }
  pause(matchMedia('(prefers-reduced-motion: reduce)').matches);
  by('motion').onclick=()=>pause(!by('scene').classList.contains('paused'));
  show();
})();
