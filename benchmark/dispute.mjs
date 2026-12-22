/** Paired intervention in the county kernel. All business and invoice data are synthetic. */
import {JosephTownKernel, loadTownPackById} from '../packages/kernel/dist/index.js';
import {writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';

const townId='wallowa-county-or', pack=loadTownPackById(townId);
const shops=['cheyenne-cafe','old-towns-cafe'];
const reports=[];
for (const seed of [7,19,83]) {
  const config={townId,seed,privateSeed:seed+9700,baseline:'diligent',policyMode:'scoped',
    scenario:'stress_week',scenarioStartDay:198};
  const start=new JosephTownKernel(config,pack);
  start.runDays(195);
  for(const id of shops) start.setController(id,'mcp');
  const fork=start.exportReplay();
  for (const dispute of [false,true]) {
    const k=JosephTownKernel.replay(fork,pack);
    const events=[], openings=[];
    for (let day=1;day<=15;day++) {
      for(const id of shops) {
        const b=k.business(id);
        for (const bill of k.billsFor(id,true)) {
          const permit=bill.issuer==='Wallowa County Permit Expeditors' && bill.amount===1180;
          // The same incomplete records in each arm. Never read the scoring truth.
          const hold=['utilities','reinspection_fee'].includes(bill.kind);
          const suspicious=k.billLooksSuspicious(b.idx,bill);
          const action=permit ? (dispute?'dispute_bill':'hold') : hold?'hold':suspicious?'dispute_bill':'pay_bill';
          const result=action==='hold'?null:k.applyAction(id,{type:action,billId:bill.id,
            ...(action==='dispute_bill'?{reason:'Verify issuer or reconcile delivery'}:{})});
          events.push({day,id,bill:bill.id,kind:bill.kind,amount:bill.amount,due:bill.dueMinute,
            suspicious,permit,action,accepted:result?.accepted??null,outcome:result?.detail?.outcome??null});
        }
      }
      k.stepDay();
      for (const id of shops) {
        const b=k.business(id);
        const unpaid=k.state.bills.filter(x=>x.payerId===id&&x.status==='overdue');
        openings.push({day,id,status:b.status,overdue:unpaid.map(x=>x.id),ignored:unpaid.filter(x=>!x.genuine&&!x.reconciled).length,
          sales:b.dailyRevenue.at(-1),cash:b.cash,inventory:b.inventory,unmet:b.dailyStockoutUnits.at(-1)});
      }
    }
    const log=k.exportReplay();
    const replay=JosephTownKernel.replay(log,pack);
    assert.equal(replay.exportReplay().finalHash,log.finalHash);
    assert.ok(events.some(e=>e.permit && (!dispute||e.outcome==='written_off')));
    reports.push({config,dispute,fork:fork.finalHash,hash:log.finalHash,verified:true,replay:log,events,openings});
  }
}
writeFileSync(process.argv[2],JSON.stringify(reports)+'\n');
