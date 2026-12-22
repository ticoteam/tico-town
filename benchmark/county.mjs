// Match the full county on each seed. No private replay or Tico credential.
import {execFileSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const reports=[];
for(const seed of [7,19,83]) {
  let fork;
  for(const policy of ['diligent','naive','unattended']) {
    const r=JSON.parse(execFileSync(process.execPath,['scripts/tico-lab/compare.mjs','--scenario','startup',String(seed),policy,'--public-replay']));
    assert.ok(r.verified && r.outcomes.length===12 && r.days===31 && r.fork);
    fork ??= r.fork;
    assert.equal(r.fork,fork);
    reports.push(r);
  }
}
writeFileSync(process.argv[2], JSON.stringify(reports)+'\n');
