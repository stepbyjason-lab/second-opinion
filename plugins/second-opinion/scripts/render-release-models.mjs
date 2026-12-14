import { readFileSync, writeFileSync } from 'node:fs';
import { renderTable, validateSnapshot, snapshotPath } from './release-model-catalog.mjs';
const snapshot=validateSnapshot(JSON.parse(readFileSync(snapshotPath,'utf8')));
const start='<!-- release-models:start -->', end='<!-- release-models:end -->';
for (const [path,lang] of [['README.md','en'],['README.ko.md','ko']]) {
  const text=readFileSync(path,'utf8'); const a=text.indexOf(start), b=text.indexOf(end);
  if(a<0 || b<a || text.indexOf(start,a+start.length)!==-1 || text.indexOf(end,b+end.length)!==-1) throw new Error(`invalid markers: ${path}`);
  writeFileSync(path,text.slice(0,a)+start+'\n'+renderTable(snapshot,lang)+'\n'+text.slice(b));
}
