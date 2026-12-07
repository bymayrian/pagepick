'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {parseHTML} = require('linkedom');
const source = fs.readFileSync(require.resolve('../popup'), 'utf8');
const html = fs.readFileSync(require.resolve('../popup.html'), 'utf8');

async function popup({saved = null, restricted = false, statusResponses = null} = {}) {
  const {document, window} = parseHTML(html);
  // linkedom omits live form-control state; supply browser-compatible values.
  for (const select of document.querySelectorAll('select')) {
    let chosen = select.querySelector('[selected]')?.getAttribute('value') || select.querySelector('option')?.getAttribute('value') || '';
    Object.defineProperty(select, 'value', {get() { return [...select.options].some(o => o.value === chosen) ? chosen : select.options[0]?.value || ''; },set(v) { chosen = v; }});
    Object.defineProperty(select, 'selectedOptions', {get() { return [...select.options].filter(o => o.value === select.value); }});
  }
  for (const input of document.querySelectorAll('input[type=checkbox]')) input.checked = input.hasAttribute('checked');
  const calls = [], tabs = [], jobs = [];
  let statusIndex = 0;
  const capture = {sourceUrl:'https://www.bilibili.com/video/BVtest/',title:'示例视频',assets:[
    {id:'hd',kind:'video',url:'https://cdn.example/hd.mp4',audioUrl:'https://cdn.example/audio.m4a',height:1080,width:1920,groupId:'p1'},
    {id:'sd',kind:'video',url:'https://cdn.example/sd.mp4',audioUrl:'https://cdn.example/audio.m4a',height:720,width:1280,groupId:'p1'},
    {id:'audio',kind:'audio',url:'https://cdn.example/audio.m4a',groupId:'audio'},
    {id:'link',kind:'page-video',url:'https://www.bilibili.com/video/BVtest/'},
  ],warnings:[],article:{title:'示例视频',text:'完整正文。',markdown:'完整正文。'}};
  const local = {};
  const timers = new Set();
  const context = vm.createContext({document,window,URL,Blob,TextEncoder,navigator:{clipboard:{writeText:async()=>{}}},
    setTimeout(fn,delay) { const timer=setTimeout(fn,delay);timer.unref();timers.add(timer);return timer; },clearTimeout,
    chrome:{storage:{local:{get:async key=>({[key]:local[key]}),set:async data=>Object.assign(local,data)}},
      tabs:{query:async()=>[restricted ? {id:9} : {id:9,url:capture.sourceUrl,title:capture.title}],create:async options=>tabs.push(options)},
      runtime:{sendMessage:async data=>{calls.push(data);switch(data.action){
        case 'capture-load':return {state:saved}; case 'capture-save':return {saved:true}; case 'collect':return {capture};
        case 'status':return statusResponses ? statusResponses[Math.min(statusIndex++, statusResponses.length - 1)] : {online:true};
        case 'parts-status':return {running:false};
        case 'submit-job':case 'submit-page':{const job={id:'job1',title:capture.title,status:'done',stage:'已完成',files:[{id:'file1',name:'示例视频.mp4',path:'/tmp/网页素材/示例视频.mp4',size:1048576}]};jobs.push(job);return {job};}
        case 'library-jobs':return {jobs};case 'reveal-file':return {ok:true};case 'browser-download':return {submitted:1,failed:0,skipped:0};default:throw Error(data.action);
      }}},downloads:{download:async()=>1}},
  });
  vm.runInContext(source,context);
  for(let n=0;n<40;n++){await new Promise(resolve=>setImmediate(resolve));if(vm.runInContext('capture !== null && !busy',context))break;}
  return {document,calls,tabs,context,capture,cleanup(){for(const timer of timers)clearTimeout(timer);}};
}

test('popup chooses one real quality, submits in place and renders progress without a workbench tab',async t=>{
  const app=await popup();t.after(app.cleanup);
  assert.equal(vm.runInContext('[...selected].join(",")',app.context),'hd');
  assert.equal(app.document.querySelector('#saveButtonText').textContent,'下载所选（1）');
  app.document.querySelector('#quality').value='720';vm.runInContext('chooseBest()',app.context);
  assert.equal(vm.runInContext('[...selected].join(",")',app.context),'sd');
  await vm.runInContext('submit()',app.context);
  const request=app.calls.find(c=>c.action==='submit-job');
  assert.equal(JSON.stringify(request.assetIds),'["sd"]');assert.equal(request.options.quality,'720');
  assert.equal(app.document.querySelector('#historyPanel').hidden,false);
  assert.match(app.document.querySelector('#jobs').textContent,/已完成/);
  assert.deepEqual(app.tabs,[]);
});

test('reopening the popup restores explicit deselection and uses original-audio options',async t=>{
  const first=await popup();first.cleanup();
  const app=await popup({saved:{capture:first.capture,selection:['sd'],mode:'media',settings:{audioOnly:true,mediaFormat:'original'}}});t.after(app.cleanup);
  assert.equal(app.calls.filter(c=>c.action==='collect').length,0);
  assert.equal(vm.runInContext('[...selected].join(",")',app.context),'sd');
  const options=vm.runInContext('optionsFor("media")',app.context);
  assert.equal(options.audioOnly,true);assert.equal(options.format,'original');
});

test('MHTML capture is delegated to background; article saving remains in the popup',async t=>{
  const app=await popup();t.after(app.cleanup);
  vm.runInContext('setMode("page")',app.context);await vm.runInContext('submit()',app.context);
  assert.equal(app.calls.find(c=>c.action==='submit-page').tabId,9);
  vm.runInContext('setMode("article")',app.context);await vm.runInContext('submit()',app.context);
  const request=app.calls.find(c=>c.action==='submit-job');
  assert.equal(request.mode,'article');assert.equal(request.options.exportFormat,'markdown');
  assert.equal(request.options.audioOnly,false);assert.deepEqual(app.tabs,[]);
});
test('restricted Chrome page without a URL still allows connection and history',async t=>{
  const app=await popup({restricted:true});t.after(app.cleanup);
  assert.match(app.document.querySelector('#feedback').textContent,/切到要保存的网站/);
  assert.doesNotMatch(app.document.querySelector('#feedback').textContent,/Cannot read/);
  assert.equal(app.calls.filter(call=>call.action==='collect').length,0);
  await vm.runInContext('showHistory()',app.context);
  assert.equal(app.document.querySelector('#historyPanel').hidden,false);
});

test('transcript submission refreshes video and subtitle capture without requiring media selection or using article text',async t=>{
  const stale = {sourceUrl:'https://www.bilibili.com/video/BVtest/',title:'缓存视频',assets:[],article:{text:'旧网页正文',markdown:'旧网页正文'}};
  const app=await popup({saved:{capture:stale,selection:[],mode:'transcript'}});t.after(app.cleanup);
  app.document.querySelector('#includeVideos').checked=false;
  assert.equal(app.document.querySelector('#saveButtonText').textContent,'提取文字文稿');
  assert.equal(app.document.querySelector('#saveButton').disabled,false);
  assert.equal(app.document.querySelector('#transcriptPanel').hidden,false);
  assert.equal(app.document.querySelector('#articlePanel').hidden,true);
  assert.doesNotMatch(app.document.querySelector('#transcriptPanel').textContent,/旧网页正文/);
  await vm.runInContext('submit()',app.context);
  const collected=app.calls.find(c=>c.action==='collect');
  assert.deepEqual(JSON.parse(JSON.stringify(collected.options)),{images:false,videos:true,backgrounds:false,subtitles:true});
  const request=app.calls.find(c=>c.action==='submit-job');
  assert.equal(request.mode,'transcript');
  assert.equal(request.capture.title,'示例视频');
  assert.equal(request.assetIds,undefined);
  assert.equal(request.options.transcriptOriginal,true);
  assert.equal(request.options.transcriptReading,false);
  assert.equal(request.options.transcriptFormat,'text');
  assert.equal(request.options.transcriptTimestamps,true);
  assert.equal(request.options.transcribeFallback,true);
  assert.equal(request.options.exportFormat,undefined);
  assert.ok(app.calls.indexOf(collected)<app.calls.indexOf(request));
  assert.equal(app.document.querySelector('#historyPanel').hidden,false);
  assert.doesNotMatch(app.document.querySelector('#transcriptPanel').textContent,/完整正文/);
  assert.deepEqual(app.tabs,[]);
});

test('transcript preferences retain export format, timestamps, fallback and destination across reopening',async t=>{
  const first=await popup();first.cleanup();
  const app=await popup({saved:{capture:first.capture,selection:[],mode:'transcript',settings:{transcriptFormat:'markdown',transcriptTimestamps:false,transcribeFallback:false,saveTarget:'custom',directory:'/tmp/文稿',filename:'本期完整口播'}}});t.after(app.cleanup);
  const options=vm.runInContext('optionsFor("transcript")',app.context);
  assert.equal(options.transcriptFormat,'markdown');
  assert.equal(options.transcriptTimestamps,false);
  assert.equal(options.transcribeFallback,false);
  assert.equal(options.directory,'/tmp/文稿');
  assert.equal(options.filename,'本期完整口播');
  assert.match(app.document.querySelector('#transcriptStrategy').textContent,/不进行音频转写/);
  app.document.querySelector('#transcriptFormat').value='srt';
  vm.runInContext('updateSelection()',app.context);
  assert.equal(app.document.querySelector('#transcriptTimestamps').disabled,true);
  assert.match(app.document.querySelector('#settingsSummary').textContent,/SRT/);
  assert.equal(vm.runInContext('settings().transcriptFormat',app.context),'srt');
  vm.runInContext('setMode("article")',app.context);
  assert.equal(app.document.querySelector('#saveButtonText').textContent,'保存图文');
  assert.equal(app.document.querySelector('#transcriptPanel').hidden,true);
});

test('reading-only submission saves and restores its edition choice while hiding original format',async t=>{
  const first=await popup();t.after(first.cleanup);
  vm.runInContext('setMode("transcript")',first.context);
  first.document.querySelector('#transcriptOriginal').checked=false;
  first.document.querySelector('#transcriptReading').checked=true;
  first.document.querySelector('#transcriptFormat').value='srt';
  first.document.querySelector('#transcriptTimestamps').checked=false;
  vm.runInContext('updateSelection()',first.context);
  assert.equal(first.document.querySelector('#transcriptFormatField').hidden,true);
  assert.equal(first.document.querySelector('#transcriptTimestamps').disabled,false);
  assert.match(first.document.querySelector('#settingsSummary').textContent,/整理稿 Markdown/);
  assert.doesNotMatch(first.document.querySelector('#settingsSummary').textContent,/原文|SRT/);
  await vm.runInContext('submit()',first.context);
  const request=first.calls.find(c=>c.action==='submit-job');
  assert.equal(request.options.transcriptOriginal,false);
  assert.equal(request.options.transcriptReading,true);
  assert.equal(request.options.transcriptTimestamps,false);
  const saved=first.calls.filter(c=>c.action==='capture-save').at(-1);
  const reopened=await popup({saved:{...saved,capture:first.capture}});t.after(reopened.cleanup);
  assert.equal(reopened.document.querySelector('#transcriptOriginal').checked,false);
  assert.equal(reopened.document.querySelector('#transcriptReading').checked,true);
  assert.equal(reopened.document.querySelector('#transcriptFormatField').hidden,true);
});

test('both editions submit together and reading timestamps remain editable with an SRT original',async t=>{
  const app=await popup();t.after(app.cleanup);
  vm.runInContext('setMode("transcript")',app.context);
  app.document.querySelector('#transcriptReading').checked=true;
  app.document.querySelector('#transcriptFormat').value='srt';
  app.document.querySelector('#transcriptTimestamps').checked=false;
  vm.runInContext('updateSelection()',app.context);
  assert.equal(app.document.querySelector('#transcriptTimestamps').disabled,false);
  assert.equal(app.document.querySelector('#transcriptFormatField').hidden,false);
  assert.match(app.document.querySelector('#settingsSummary').textContent,/原文 SRT \+ 整理稿 Markdown/);
  await vm.runInContext('submit()',app.context);
  const options=app.calls.find(c=>c.action==='submit-job').options;
  assert.equal(options.transcriptOriginal,true);
  assert.equal(options.transcriptReading,true);
  assert.equal(options.transcriptFormat,'srt');
  assert.equal(options.transcriptTimestamps,false);
});

test('no transcript edition blocks saving before capture or job submission with a visible explanation',async t=>{
  const app=await popup();t.after(app.cleanup);
  vm.runInContext('setMode("transcript")',app.context);
  app.document.querySelector('#transcriptOriginal').checked=false;
  app.document.querySelector('#transcriptReading').checked=false;
  vm.runInContext('updateSelection()',app.context);
  const collects=app.calls.filter(c=>c.action==='collect').length;
  assert.equal(app.document.querySelector('#saveButton').disabled,true);
  assert.equal(app.document.querySelector('#transcriptSelectionHint').hidden,false);
  await assert.rejects(vm.runInContext('submit()',app.context),/至少勾选/);
  assert.equal(app.calls.filter(c=>c.action==='collect').length,collects);
  assert.equal(app.calls.filter(c=>c.action==='submit-job').length,0);
  app.document.querySelector('#transcriptPageCopy').checked=true;
  vm.runInContext('updateSelection()',app.context);
  assert.equal(app.document.querySelector('#saveButton').disabled,false);
  assert.equal(app.document.querySelector('#saveButtonText').textContent,'保存页面文案');
  await vm.runInContext('submit()',app.context);
  const copyOnly=app.calls.find(c=>c.action==='submit-job');
  assert.equal(copyOnly.options.transcriptOriginal,false);
  assert.equal(copyOnly.options.transcriptReading,false);
  assert.equal(copyOnly.options.transcriptPageCopy,true);
  vm.runInContext('setMode("article")',app.context);
  assert.equal(app.document.querySelector('#saveButton').disabled,false);
});

test('completed job card renders Finder reveal button and sends reveal-file request',async t=>{
  const app=await popup();t.after(app.cleanup);
  await vm.runInContext('submit()',app.context);
  const revealButton=[...app.document.querySelectorAll('#jobs button')].find(btn=>btn.textContent.includes('在访达中显示'));
  assert.ok(revealButton,'expected Finder reveal button');
  revealButton.click();
  await new Promise(resolve=>setImmediate(resolve));
  const revealCall=app.calls.find(c=>c.action==='reveal-file');
  assert.deepEqual(JSON.parse(JSON.stringify(revealCall)),{action:'reveal-file',jobId:'job1',fileId:'file1'});
});

test('popup silently wakes sleeping service into minimal green dot and only warns on real failure',async t=>{
  const woken=await popup({statusResponses:[{online:false},{online:true}]});t.after(woken.cleanup);
  const statusCalls=woken.calls.filter(c=>c.action==='status');
  assert.deepEqual(JSON.parse(JSON.stringify(statusCalls)),[{action:'status',start:false},{action:'status',start:true}]);
  assert.equal(woken.document.querySelector('#status').className,'ready');
  assert.equal(woken.document.querySelector('#status').textContent,'');
  assert.equal(woken.document.querySelector('#offlineHelp').hidden,true);
  assert.equal(woken.document.querySelector('#reconnect').hidden,true);

  const failed=await popup({statusResponses:[{online:false},{online:false,error:'端口 5179 被占用'}]});t.after(failed.cleanup);
  assert.equal(failed.document.querySelector('#status').className,'offline');
  assert.equal(failed.document.querySelector('#status').textContent,'未连接');
  assert.equal(failed.document.querySelector('#reconnect').hidden,false);
  assert.equal(failed.document.querySelector('#offlineHelp').hidden,false);
  assert.match(failed.document.querySelector('#offlineHelp').textContent,/端口 5179 被占用/);
});

test('error feedback surfaces one-click diagnostic ticket link without leaking private URL query strings',async t=>{
  const app=await popup();t.after(app.cleanup);
  app.capture.sourceUrl='https://www.bilibili.com/video/BVtest/?sessdata=secret_token';
  vm.runInContext('message("解析视频音轨失败", true)',app.context);
  const reportBtn=app.document.querySelector('#feedbackReport');
  assert.equal(reportBtn.hidden,false);
  reportBtn.click();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(app.tabs.length,1);
  const issueUrl=new URL(app.tabs[0].url);
  assert.equal(`${issueUrl.origin}${issueUrl.pathname}`,'https://github.com/bymayrian/pagepick/issues/new');
  assert.equal(issueUrl.searchParams.get('template'),'bug_report.yml');
  assert.equal(issueUrl.searchParams.get('site'),'www.bilibili.com');
  assert.match(issueUrl.searchParams.get('diagnostics'),/解析视频音轨失败/);
  assert.doesNotMatch(app.tabs[0].url,/secret_token/);
});
