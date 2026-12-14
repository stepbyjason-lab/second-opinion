import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildSnapshot, listModels, renderTable, validateSnapshot, snapshotPath, writeSnapshot } from './release-model-catalog.mjs';
import { executeCli } from './dispatch.mjs';
const vendors=['codex','agy','claude','grok'];
const fixture=()=>({schemaVersion:1,vendors:Object.fromEntries(vendors.map(v=>[v,{available:true,models:[{canonical:`${v}-test-1`,aliases:['private'],account:'private'}]}]))});
test('snapshot closed projection, deterministic and separate live evidence',()=>{
  const c=fixture(); c.vendors.claude.models.push({...c.vendors.claude.models[0]});
  const a=buildSnapshot(c); assert.deepEqual(a,buildSnapshot(c)); assert.equal(a.models.length,4); assert.ok(!JSON.stringify(a).includes('private'));
  assert.ok(a.models.every(r=>r.status==='unverified'&&r.date===null&&r.evidence===null));
  const confirmation={vendor:'devin',model:'devin-test-1',evidence:'https://example.com/receipt',receipt:{vendor:'devin',model:'devin-test-1',invoked:true,exit:0,ts:'2026-12-01T00:00:00.000Z',vendorUsage:{actualModels:['devin-test-1']}}};
  assert.equal(buildSnapshot(c,[confirmation]).models.find(x=>x.vendor==='devin').status,'verified');
  for(const bad of [{...confirmation,receipt:{...confirmation.receipt,vendorUsage:{}}},{...confirmation,receipt:{...confirmation.receipt,vendorUsage:{actualModels:['different']}}},{...confirmation,receipt:{...confirmation.receipt,ts:undefined}},{...confirmation,evidence:undefined}]) assert.throws(()=>buildSnapshot(c,[bad]));
  assert.throws(()=>validateSnapshot({...a,secret:'no'}));
});
test('both readme tables equal the 3-column supported model snapshot without status columns',()=>{
  const s=validateSnapshot(JSON.parse(readFileSync(snapshotPath,'utf8')));
  const enTable=renderTable(s,'en'), koTable=renderTable(s,'ko');
  assert.ok(enTable.startsWith('| Vendor | Model ID | Selection |\n|---|---|---|\n'));
  assert.ok(koTable.startsWith('| 벤더 | 모델 ID | 선택 방식 |\n|---|---|---|\n'));
  for(const [file,rendered] of [['README.md',enTable],['README.ko.md',koTable]]) {
    const text=readFileSync(file,'utf8');
    const match=text.match(/<!-- release-models:start -->\r?\n([\s\S]*?)\r?\n<!-- release-models:end -->/);
    assert.ok(match);
    assert.equal(match[1].replaceAll('\r\n','\n'),rendered);
  }
});
test('offline sources retain independent statuses and active Codex home',async()=>{
  const root=mkdtempSync(join(tmpdir(),'so-catalog-test-'));
  try {
    const home=join(root,'home'), codex=join(root,'other'), cache=join(root,'cache.json'), release=join(root,'snapshot.json'); mkdirSync(home); mkdirSync(codex);
    writeFileSync(cache,JSON.stringify(fixture())); writeFileSync(release,JSON.stringify(buildSnapshot(fixture())));
    const options={home,cachePath:cache,releasePath:release,env:{CODEX_HOME:codex}};
    let report=listModels(options); assert.equal(report.execution.codex.status,'missing'); assert.equal(report.execution.grok.status,'ok'); assert.equal(report.connectivity,'unknown');
    writeFileSync(join(codex,'models_cache.json'),'{'); assert.equal(listModels(options).execution.codex.status,'corrupt');
    writeFileSync(join(codex,'models_cache.json'),JSON.stringify({models:[]})); assert.equal(listModels(options).execution.codex.status,'empty');
    writeFileSync(join(codex,'models_cache.json'),JSON.stringify({models:[{slug:'real-codex'}, {slug:'proxy/model'}]})); report=listModels(options); assert.deepEqual(report.execution.codex.models,['real-codex']); assert.notDeepEqual(report.release.models.map(x=>x.id),report.execution.codex.models);
    const f=fixture(); f.vendors.grok.available=false; writeFileSync(cache,JSON.stringify(f)); assert.equal(listModels(options).execution.grok.status,'unavailable');
    f.vendors.grok={available:true,models:[]}; writeFileSync(cache,JSON.stringify(f)); assert.equal(listModels(options).execution.grok.status,'empty');
    f.vendors.grok.models=[{}]; writeFileSync(cache,JSON.stringify(f)); assert.equal(listModels(options).execution.grok.status,'corrupt');
    writeFileSync(cache,'broken'); assert.equal(listModels(options).execution.agy.status,'corrupt');
    rmSync(cache); assert.equal(listModels(options).execution.agy.status,'missing');
    writeFileSync(cache,JSON.stringify(fixture())); let output=''; let spawns=0; const before=readFileSync(cache,'utf8'); const fetchBefore=globalThis.fetch; globalThis.fetch=()=>{throw Error('network access')};
    let exit; try { exit=await executeCli(['--list-models'],{...options,stdout:{write:x=>output+=x},spawn:()=>{spawns++;throw Error('spawn')},spawnSync:()=>{spawns++;throw Error('spawn')}}); } finally { globalThis.fetch=fetchBefore; }
    assert.equal(exit,0); assert.equal(spawns,0); assert.equal(readFileSync(cache,'utf8'),before); assert.equal(JSON.parse(output).network,'not-used');
    assert.equal(await executeCli(['--list-models','extra'],{stderr:{write(){}}}),2);
    writeFileSync(release,'broken'); assert.equal(listModels(options).release.status,'corrupt');
    writeFileSync(release,JSON.stringify({schemaVersion:1,models:[]})); assert.equal(listModels(options).release.status,'empty');
    rmSync(release); assert.equal(listModels(options).release.status,'missing');
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('generator will not overwrite an existing output',()=>{
  const root=mkdtempSync(join(tmpdir(),'so-snapshot-test-'));
  try { const input=join(root,'input.json'), out=join(root,'out.json'); writeFileSync(input,JSON.stringify(fixture())); writeSnapshot(input,out); const original=readFileSync(out,'utf8'); assert.throws(()=>writeSnapshot(input,out)); assert.equal(readFileSync(out,'utf8'),original); } finally { rmSync(root,{recursive:true,force:true}); }
});

test('help and skill document offline statuses and exit codes',()=>{
  const out=[]; return executeCli(['--help'],{stdout:{write:x=>out.push(x)}}).then(code=>{ assert.equal(code,0); const help=out.join(''); assert.match(help,/--list-models/); assert.match(help,/connectivity is unknown/); const skill=readFileSync(new URL('../skills/second-opinion/SKILL.md',import.meta.url),'utf8'); assert.match(skill,/--list-models/); assert.match(skill,/direct-only/); });
});

test('receipt timestamps must match the dispatcher ISO timestamp exactly',()=>{
  const c=fixture(), receipt={vendor:'devin',model:'devin-test-1',invoked:true,exit:0,ts:'2026-12-01T12:34:56.000Z',vendorUsage:{actualModels:['devin-test-1']}};
  const confirm={vendor:'devin',model:'devin-test-1',evidence:'https://example.com/receipt',receipt};
  assert.equal(buildSnapshot(c,[confirm]).models.find(x=>x.vendor==='devin').date,'2026-12-01');
  for(const ts of ['2026-12-01','2026-12-01garbage','2026-12-01T25:00:00.000Z','2026-12-01T12:34:56Z','2026-12-01T12:34:56.000+00:00','2026-02-30T00:00:00.000Z']) assert.throws(()=>buildSnapshot(c,[{...confirm,receipt:{...receipt,ts}}]),ts);
});

test('generator excludes opencodex descriptions with leading whitespace',()=>{
  const c=fixture(); c.vendors.codex.models.push({canonical:'proxy-test-1',description:'  Routed via opencodex → provider'});
  assert.ok(!buildSnapshot(c).models.some(x=>x.id==='proxy-test-1'));
});

test('Orchestrator support rows are the three catalogued exact IDs',()=>{
  const c=fixture(); for(const canonical of ['gemini-pro-orchestrator','gemini-pro-orchestrator-argon','gemini-pro-orchestrator-neon']) c.vendors.agy.models.push({canonical});
  const ids=buildSnapshot(c).models.filter(x=>x.vendor==='agy'&&x.id.startsWith('gemini-pro-orchestrator')).map(x=>x.id);
  assert.deepEqual(ids,['gemini-pro-orchestrator','gemini-pro-orchestrator-argon','gemini-pro-orchestrator-neon']);
  const snapshot=JSON.parse(readFileSync(snapshotPath,'utf8')); assert.deepEqual(snapshot.models.filter(x=>x.vendor==='agy'&&x.id.startsWith('gemini-pro-orchestrator')).map(x=>x.id),ids);
});

test('both README introductions describe supported models, account permissions, and Devin direct selection',()=>{
  const en=readFileSync('README.md','utf8'), ko=readFileSync('README.ko.md','utf8');
  assert.match(en,/The table below lists supported models; call availability follows each vendor account's permissions\./);
  assert.match(en,/name the desired model slug explicitly/);
  assert.match(ko,/아래 표는 지원하는 모델 목록이며, 호출 가능 여부는 각 벤더 계정 권한을 따른다\./);
  assert.match(ko,/원하는 모델 슬러그를 직접 지명한다/);
});

test('public READMEs contain no unverified/untested disclaimers or removed status columns',()=>{
  const forbidden=[
    /\bunverified\b/i,
    /\buntested\b/i,
    /미확인/,
    /미검증/,
    /\bLive call\b/i,
    /실호출 상태/,
    /확인 날짜/,
    /does not guarantee access/i,
    /실호출 성공이나 계정 권한을 보장하지/,
  ];
  for(const file of ['README.md','README.ko.md']) {
    const text=readFileSync(file,'utf8');
    for(const pattern of forbidden) assert.doesNotMatch(text,pattern,`${file} must not match ${pattern}`);
  }
});
