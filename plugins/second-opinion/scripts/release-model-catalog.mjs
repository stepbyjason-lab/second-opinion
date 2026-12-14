import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

export const VENDORS = ['codex','agy','claude','grok'];
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const snapshotPath = join(dirname(fileURLToPath(import.meta.url)), 'release-models.json');
const validId = x => typeof x === 'string' && idPattern.test(x);
const validEvidence = x => typeof x === 'string' && /^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~%/?#=&+:-]*)?$/.test(x);
const validDate = x => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) && !Number.isNaN(Date.parse(x)) && new Date(x).toISOString().slice(0,10) === x;
const validTimestamp = x => { try { return typeof x === 'string' && new Date(x).toISOString() === x; } catch { return false; } };

// The snapshot is a closed projection: no alias, account metadata or receipt body.
export function buildSnapshot(catalog, confirmations = []) {
  if (catalog?.schemaVersion !== 1 || !catalog.vendors || !Array.isArray(confirmations)) throw new Error('invalid input');
  const models = [];
  for (const vendor of VENDORS) {
    const source = catalog.vendors[vendor];
    if (!source || typeof source.available !== 'boolean' || !Array.isArray(source.models)) throw new Error(`invalid ${vendor} catalog`);
    if (!source.available || !source.models.length) throw new Error(`unavailable ${vendor} catalog`);
    for (const entry of source.models) {
      const id = entry?.canonical;
      if (vendor === 'codex' && typeof id === 'string' && (id.includes('/') || /^\s*Routed via opencodex\b/i.test(entry.description ?? ''))) continue;
      if (!validId(id)) throw new Error(`invalid ${vendor} model id`);
      if (!models.some(x => x.vendor === vendor && x.id === id)) models.push({ vendor, id, selection:'catalog', status:'unverified', date:null, evidence:null });
    }
  }
  for (const c of confirmations) {
    const receipt = c?.receipt;
    const actual = receipt?.vendorUsage?.actualModels;
    if (!c || ![...VENDORS,'devin'].includes(c.vendor) || !validId(c.model) || !validEvidence(c.evidence) || receipt?.vendor !== c.vendor || receipt?.invoked !== true || receipt?.exit !== 0 || receipt?.model !== c.model || !Array.isArray(actual) || actual.length !== 1 || actual[0] !== c.model || !validTimestamp(receipt.ts)) throw new Error('invalid public confirmation');
    const date = receipt.ts.slice(0,10);
    let row = models.find(x => x.vendor === c.vendor && x.id === c.model);
    if (!row && c.vendor === 'devin') { row = { vendor:'devin', id:c.model, selection:'direct', status:'unverified', date:null, evidence:null }; models.push(row); }
    if (!row || row.status === 'verified') throw new Error('unmatched or duplicate confirmation');
    Object.assign(row,{ status:'verified',date,evidence:c.evidence });
  }
  models.sort((a,b) => a.vendor.localeCompare(b.vendor,'en') || a.id.localeCompare(b.id,'en'));
  return { schemaVersion:1, models };
}
export function validateSnapshot(x) {
  if (x?.schemaVersion !== 1 || !Array.isArray(x.models) || Object.keys(x).sort().join() !== 'models,schemaVersion') throw new Error('invalid snapshot');
  const seen=new Set();
  for (const r of x.models) {
    if (!r || Object.keys(r).sort().join() !== 'date,evidence,id,selection,status,vendor' || ![...VENDORS,'devin'].includes(r.vendor) || !validId(r.id) || r.selection !== (r.vendor === 'devin' ? 'direct':'catalog') || !['verified','unverified'].includes(r.status)) throw new Error('invalid row');
    if (r.status === 'unverified' ? (r.date !== null || r.evidence !== null || r.vendor === 'devin') : (!validDate(r.date) || !validEvidence(r.evidence))) throw new Error('invalid evidence');
    const key = `${r.vendor}:${r.id}`; if (seen.has(key)) throw new Error('duplicate row'); seen.add(key);
  }
  return x;
}
export function renderTable(snapshot, language) {
  validateSnapshot(snapshot);
  const ko=language === 'ko';
  return [ko ? '| 벤더 | 모델 ID | 선택 방식 | 실호출 상태 | 확인 날짜 | 근거 |' : '| Vendor | Model ID | Selection | Live call | Date | Evidence |', '|---|---|---|---|---|---|', ...snapshot.models.map(r => `| ${r.vendor} | \`${r.id}\` | ${r.selection} | ${r.status} | ${r.date ?? '—'} | ${r.evidence ? `[receipt](${r.evidence})` : '—'} |`)].join('\n');
}
function readJson(path) {
  try { return {value:JSON.parse(readFileSync(path,'utf8'))}; } catch(e) { return {status:e.code === 'ENOENT' ? 'missing' : 'corrupt'}; }
}
function catalogState(path, vendor) {
  const input=readJson(path); if(input.status) return {status:input.status,models:[]};
  const x=input.value;
  if (x?.schemaVersion !== 1 || !x.vendors || typeof x.vendors !== 'object') return {status:'corrupt',models:[]};
  const v=x.vendors[vendor];
  if (!v || typeof v.available !== 'boolean' || !Array.isArray(v.models)) return {status:'corrupt',models:[]};
  if (!v.available) return {status:'unavailable',models:[]};
  if (!v.models.length) return {status:'empty',models:[]};
  if (v.models.some(r=>!validId(r?.canonical))) return {status:'corrupt',models:[]};
  return {status:'ok',models:[...new Set(v.models.map(r=>r.canonical))].sort()};
}
function codexState(path) {
  const input=readJson(path); if(input.status) return {status:input.status,models:[]};
  if(!Array.isArray(input.value?.models)) return {status:'corrupt',models:[]};
  if(input.value.models.some(x=>!validId(x?.slug) && !(typeof x?.slug === 'string' && x.slug.includes('/')))) return {status:'corrupt',models:[]};
  const models=[...new Set(input.value.models.filter(x=>!x.slug.includes('/') && !/^\s*Routed via opencodex\b/i.test(x.description ?? '')).map(x=>x.slug))].sort();
  return {status:models.length?'ok':'empty',models};
}
export function listModels({env=process.env, home=homedir(), releasePath=snapshotPath, cachePath=join(home,'.second-opinion','model-catalog-v1.json')}={}) {
  const src=readJson(releasePath); let release;
  if(src.status) release={status:src.status,models:[]};
  else try { const s=validateSnapshot(src.value); release={status:s.models.length?'ok':'empty',sha256:createHash('sha256').update(readFileSync(releasePath)).digest('hex'),models:s.models}; } catch { release={status:'corrupt',models:[]}; }
  const codexRoot=env.CODEX_HOME?.trim() || join(home,'.codex');
  return {network:'not-used',connectivity:'unknown',release,execution:{codex:{source:'active CODEX_HOME/models_cache.json',...codexState(join(codexRoot,'models_cache.json'))},...Object.fromEntries(VENDORS.filter(v=>v!=='codex').map(v=>[v,{source:'local unified catalog',...catalogState(cachePath,v)}])),devin:{source:'no catalog',status:'direct-only',models:[]}}};
}
export function writeSnapshot(catalogPath, destination, confirmationsPath) {
  const catalog=JSON.parse(readFileSync(catalogPath,'utf8'));
  const confirmations=confirmationsPath ? JSON.parse(readFileSync(confirmationsPath,'utf8')) : [];
  const result=buildSnapshot(catalog,confirmations); writeFileSync(destination,JSON.stringify(result,null,2)+'\n',{flag:'wx'}); return result;
}
