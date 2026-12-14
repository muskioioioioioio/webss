import test from 'node:test';
import assert from 'node:assert/strict';
import {indexAnswers,replaceDecision,ambiguousInputs} from '../js/integrity.js';
import {mergeTabCollections, parseImportFileContent as parse} from '../js/importer.js';
import {prepareCompactTabItem as compact} from '../js/rate-limiter.js';
import {interpretTabBatchDecision as interpret, interpretSubcategoryBatchDecision as sub} from '../js/decisions-api.js';
import {buildNetscapeBookmarkHtml as html} from '../js/organizer.js';
import {normalizeUrl} from '../js/scanner.js';
import {sessionQueue} from '../js/session-queue.js';
import {portableTabs} from '../js/portable.js';
import * as R from '../js/rounds.js';
import * as B from '../js/bookmarks-store.js';
import {normalizeCategories} from '../js/categories.js';
const url='https://x.test/a', categories=normalizeCategories([{key:'a',label:'技术',children:[{key:'b',label:'前端',children:[{key:'c',label:'工具'}]}]}]);
const decision={status:'done',categoryConfidence:0.9,finalCategory:'a',predictedCategory:'a',finalCategoryPath:['a','b','c'],finalSubcategory:'b'};
const tab={url,title:'页面',decision,sourceLabel:'配置 1',index:9,pinned:true,offline:{windowId:123},manualTags:['tag']};
const json=(tabs,tree=categories)=>parse('webss_backup.json',JSON.stringify({tabs,categories:tree}),{targetCategories:categories,includeInternal:true}).tabs;
test('原生备份逐行来源、窗口、图标、位置与重复项',()=>{
 const a=json([tab,{...tab,sourceLabel:'配置 2',discarded:true}]);
 assert.deepEqual(a.map(t=>t.sourceLabel),['配置 1','配置 2']);
 assert.equal(a[1].chromeTabId,null);assert.equal(a[1].discarded,true);
 assert.deepEqual(a[0].offline,tab.offline);assert.equal(a[0].index,9);
 assert.equal(mergeTabCollections([],a).duplicateCount,1);assert.equal(a[0].pinned,true);
});
test('相同键不同语义或失效子路径不直接复用',()=>{
 for(const t of [json([tab],[{key:'a',label:'生活'}])[0],json([{...tab,decision:{...decision,finalCategoryPath:['a','x']}}])[0]]){
 assert(!t.decision);assert.equal(t.archivedDecision.finalCategory,'a');
 }
});
test('不同手工决策合并后仍独立',()=>{
 const a=json(['a','other'].map(finalCategory=>({url,decision:{status:'done',manualOverride:true,finalCategory}})));
 mergeTabCollections([],a); assert.deepEqual(a.map(t=>t.decision.finalCategory),['a','other']);
});
test('保留语义参数与路径，过滤追踪参数',()=>{
 for(const q of ['ref','source','feature','from','id'])assert.notEqual(normalizeUrl(url+'?'+q+'=1'),normalizeUrl(url));
 assert.notEqual(normalizeUrl(url+'/'),normalizeUrl(url));assert.equal(normalizeUrl(url+'?utm_source=x'),url);
 assert.notEqual(compact({url:url+'#/one'},0).url,compact({url:url+'#/two'},0).url);
 assert.equal(compact({url:url+'?id=2&token=private'},0).url,'x.test/a?id=2');
 assert.equal(compact({...tab,description:'private'},0).context,undefined);
});
test('极端模型响应全部进入缺项逻辑',()=>{
 for(const confidence of [undefined,null,NaN,Infinity,1.1,-1,'bad',true,'0.9']){
 const result=interpret({answers:{c_t0:{choice:'a',confidence},v_t0:{score:2}}},[tab],categories);
 assert.deepEqual(result.missingIndices,[0]);assert.equal(result.resultsByIndex.size,0);
 }
 for(const score of [undefined,null,'2',4,NaN])assert.deepEqual(interpret({answers:{c_t0:{choice:'a',confidence:1},v_t0:{score}}},[tab],categories).missingIndices,[0]);
 assert.deepEqual(interpret({answers:{c_t0:{choice:'wrong',confidence:1},v_t0:{score:2}}},[tab],categories).missingIndices,[0]);
});
test('ID 冲突、倒序和缺项不会错位',()=>{
 const out=indexAnswers([{id:'t2'},{id:'t0'},{idx:0},{id:'t1',idx:3}],['t0','t1','t2']);
 assert.deepEqual([...out.keys()],[2]);
});
test('重验失败保留旧决策，成功再替换',()=>{
 const a=structuredClone(tab);assert(!replaceDecision(a,{status:'error'},'x'));assert.deepEqual(a.decision,decision);
 assert(a.retryNeeded);assert(replaceDecision(a,decision,'new'));assert(!a.retryNeeded);
 assert.equal(a.decision.categoriesFingerprint,'new');
});
test('不可区分的输入强制复核',()=>{
 const a=[{url:url+'?token=1',title:'t'},{url:url+'?token=2',title:'t'}];
 assert.equal(ambiguousInputs(a,compact).size,2);
 a[0].ambiguousInput=true;replaceDecision(a[0],decision,'x');assert.equal(a[0].decision.finalCategory,'__review__');
});
test('存储失败启用单槽恢复，成功后清除，串行保存',async()=>{
 let saved,backup,ok=false;
 const q=sessionQueue(async s=>{if(ok)saved=s;return ok},async(op,data)=>{if(op==='get')return backup;backup=data});
 assert.equal(await q.save({n:1}),'recovery');assert.equal((await q.load({n:0})).n,1);
 ok=true;await Promise.all([q.save({n:2}),q.save({n:3})]);assert.equal(saved.n,3);assert(!backup);
 await q.clear(async()=>{saved=null});assert(!saved);
});
test('三级目录和备注在书签中保留',()=>{
 const store=B.createEmptyBookmarksState();const description='a'.repeat(400);
 B.importClassifiedTabsIntoState(store,[{...tab,description}],categories);
 assert.equal(store.bookmarks[0].folderPath,'技术 / 前端 / 工具');assert.equal(store.bookmarks[0].note,description);
 assert(store.tags.some(t=>t.name==='工具'));
});
test('逐轮深层兜底同步到主目录并导回',()=>{
 const s=R.createRoundsState();const a=R.addNode(s,{label:'技术'}),b=R.addNode(s,{label:'前端',parentId:a.id});
 R.addNode(s,{label:'工具',parentId:b.id});const f=R.ensureLevelFallback(s,b.id);
 R.assignTabs(s,[url],f.id,{source:R.SOURCE_HUMAN,confidence:1});
 const out=R.exportRoundsToMainState(s,[tab]);const d=out.assignmentsByKey[url];assert.equal(d.finalCategoryPath[2],'other');
 const dest=R.createRoundsState();R.importMainCategoriesIntoRounds(dest,out.categories,[{url,decision:{...d,status:'done'}}]);
 assert(R.getNode(dest,dest.assignments[url].nodeId).isFallback);
});
test('图标仅走扩展本地缓存，HTML 重复条目与图标回读',async()=>{
 const runtime={id:'abc',getURL:p=>'chrome-extension://abc/'+p};let calls=0;
 const a=await portableTabs([tab,tab],runtime,async u=>{assert(u.startsWith('chrome-extension://abc/'));calls++;return new Response(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFgAJ/l6L9WQAAAABJRU5ErkJggg==','base64'))});
 assert.equal(calls,1);const rows=parse('a.html',html(a,categories,{deduplicate:false})).tabs;
 assert.equal(rows.length,2);assert(rows.every(t=>t.favIconUrl.startsWith('data:image/png;')));
});

test('默认分类小型人工标注基准，验证请求与回包对齐，不估计在线模型准确率', async()=>{
 const {DEFAULT_CATEGORIES:cats}=await import('../js/categories.js');
 const {buildTabBatchDecisionRequest}=await import('../js/decisions-api.js');
 const labels=[
 ['大语言模型提示词设计','ai_llm'],
 ['JavaScript 数组方法手册','dev_code'],
 ['在线团队日历','work_productivity'],
 ['Figma 字体与图标模板','design_media'],
 ['学术论文检索与阅读','learning_research'],
 ['科技行业新闻快讯','news_social'],
 ['音乐流媒体歌单','video_entertainment'],
 ['股票财务报告分析','finance_business'],
 ['旅行酒店价格对比','shopping_life'],
 ['未命名网页','other']
 ];
 const items=labels.map(([title],i)=>({title,url:'https://benchmark.invalid/page?id='+i}));
 const {body,idMap}=buildTabBatchDecisionRequest(items,cats);
 const modelInput=JSON.parse(body.input.split('[tabs]\n').at(-1));
 assert.deepEqual(modelInput.map(t=>t.title),items.map(t=>t.title));
 const answers={};
 for(let i=items.length-1;i>=0;i--){
   answers['c_t'+i]={choice:labels[i][1],confidence:0.86};
   answers['v_t'+i]={score:2};
 }
 const result=interpret({answers},items,cats,0.7,idMap);
 assert.deepEqual(result.missingIndices,[]);
 for(let [i,d] of result.resultsByIndex)assert.equal(d.finalCategory,i===9?'__review__':labels[i][1]);
});
test('备注仅主动启用时发送，排除敏感字串',()=>{
 const prev=globalThis.document;
 try {
  globalThis.document={getElementById:()=>({checked:true})};
  const a=compact({...tab,description:'文档 token=PRIVATE https://private.test'},'x');
  assert(a.context.includes('文档'));assert(!a.context.includes('PRIVATE'));assert(!a.context.includes('private.test'));
 } finally { if(prev) globalThis.document=prev; else delete globalThis.document; }
});
test('子分类无效置信度单独重试',()=>{
 const result=sub({answers:{s_s0:{choice:'b',confidence:-0.1}}},[tab],categories[0].children);
 assert.deepEqual(result.missingIndices,[0]);
});
test('保留缺图项，缓存失败时不向网页请求',async()=>{
 const tabs=await portableTabs([tab],{id:'x',getURL:()=>url},async()=>{throw Error()});
 assert.equal(tabs.length,1);assert(!tabs[0].favIconUrl);
});
