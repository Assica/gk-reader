// Settings, sentence navigation and book-level practice. All audio stays on device.
const practiceKey='gk-practice-settings-v1';
const practicePrefs={count:1,factor:2,seconds:8,next:true,replay:true};
let bookReview=null,fillQueue=null,reportVersion=0,reportData=null;
function initBookTools(){
  try {
    const saved=JSON.parse(localStorage.getItem(practiceKey)||'{}');
    if([1,2,3].includes(saved.count))practicePrefs.count=saved.count;
    if([1.5,2,3,'fixed'].includes(saved.factor))practicePrefs.factor=saved.factor;
    if(Number.isInteger(saved.seconds)&&saved.seconds>=3&&saved.seconds<=30)practicePrefs.seconds=saved.seconds;
    for(const k of ['next','replay'])practicePrefs[k]=saved[k]!==false;
    autoPage=saved.autoPage!==false;
    autoRecord=saved.autoRecord!==false;
  }catch{}
  savePractice(false);
  $('prevLine').onclick=()=>stepSentence(-1);
  $('nextLine').onclick=()=>stepSentence(1);
  $('practiceSettings').onclick=openPrefs;
  $('echoTime').onchange=$('fixedTime').oninput=updateTimeUI;
  $('cancelPrefs').onclick=closePrefs;
  $('savePrefs').onclick=()=>{
    Object.assign(practicePrefs,{count:+$('listenCount').value,
      factor:$('echoTime').value==='fixed'?'fixed':+$('echoTime').value,
      seconds:+$('fixedTime').value,replay:$('prefReplay').checked,next:$('prefNext').checked});
    autoRecord=$('prefAuto').checked;autoPage=$('prefPage').checked;
    savePractice();closePrefs();
  };
  $('openReport').onclick=()=>{if(state.book&&!rec.session)showReport(false)};
  $('returnRead').onclick=returnFromReport;
  $('reviewOriginal').onclick=()=>startReview('original');
  $('reviewMine').onclick=()=>startReview('mine');
  $('reviewPair').onclick=()=>startReview('pair');
  $('reviewPrev').onclick=()=>playReviewSlot(bookReview.pos-1);
  $('reviewNext').onclick=()=>playReviewSlot(bookReview.pos+1);
  $('reviewExit').onclick=()=>endReview();
  $('reviewPause').onclick=()=>bookReview.paused?resumeReview():pauseReview();
  $('fillAll').onclick=()=>startFill(reportData.missing);
}
function savePractice(persist=true){
  $('autoPage').textContent=autoPage?'自动翻页':'手动翻页';
  $('autoPage').setAttribute('aria-pressed',String(autoPage));
  $('echoRecord').textContent=autoRecord?'自动录音':'只跟读';
  $('echoRecord').setAttribute('aria-pressed',String(autoRecord));
  if(persist)try{localStorage.setItem(practiceKey,JSON.stringify({...practicePrefs,autoPage,autoRecord}))}
  catch{toast('本次设置已生效，未能保存')}
}
function practiceSeconds(length){
  return practicePrefs.factor==='fixed'?practicePrefs.seconds:Math.max(3,Math.min(30,Math.ceil(length*practicePrefs.factor)));
}
function updateTimeUI(){
  $('fixedRow').hidden=$('echoTime').value!=='fixed';
  $('fixedValue').textContent=$('fixedTime').value+' 秒';
}
function openPrefs(){
  if(!state.book||!allowOriginal())return;
  stopAuto();setLoop(false);logTime();lastTick=0;
  $('listenCount').value=practicePrefs.count;
  $('echoTime').value=practicePrefs.factor;
  $('fixedTime').value=practicePrefs.seconds;
  $('prefAuto').checked=autoRecord;$('prefPage').checked=autoPage;
  $('prefReplay').checked=practicePrefs.replay;$('prefNext').checked=practicePrefs.next;
  updateTimeUI();
  $('prefs').hidden=false;$('reader').inert=true;$('listenCount').focus();
}
function closePrefs(){
  $('prefs').hidden=true;$('reader').inert=false;
  echoHint();$('practiceSettings').focus();resumeReading();
}
function updateLineUI(){
  const busy=!!rec.session;
  const label=$('btnLine').textContent;
  $('replayLabel').textContent=state.mode==='echo'||lines.length===1?label:'整页';
  $('btnReplay').setAttribute('aria-label','播放'+(state.mode==='echo'?'本句':'整页')+label);
  $('prevLine').disabled=busy||(!selected&&!state.page);
  $('nextLine').disabled=busy||(selected===lines.length-1&&state.page===state.book?.pageCount-1);
  $('lineNumber').textContent=lines.length?(selected+1)+' / '+lines.length:'';
  $('sentence').classList.toggle('multiple',lines.length>1);
  $('reader').classList.toggle('capturing',state.rec==='recording');
  $('openReport').disabled=$('practiceSettings').disabled=busy;
  $('echoRecord').disabled=busy;
}
function stepSentence(delta){
  if(!state.book||rec.session||bookReview)return;
  stopAuto();setLoop(false);
  let i=selected+delta;
  if(i<0||i>=lines.length){
    let p=state.page+delta;
    while(state.book.pages[p]&&!pageWords(state.book.pages[p]).length)p+=delta;
    if(!state.book.pages[p]){toast(delta<0?'已经是第一句':'已经是最后一句');return}
    showPage(p);
    i=delta<0?lines.length-1:0;
  }
  selectLine(i,true);
  $('sentence').scrollTop=0;
  playOriginal(false);
}
function finishTurn(turn){
  if(echoTurn!==turn)return;
  echoTurn=null;
  if(turn.fill&&!turn.saved){stopAuto();toast('本句还没保存，补读已暂停');return}
  echoHint('准备下一句');
  waitFor(500,nextLine);
}

function takeKey(book,page,index,line){return [book.id,page,index,line.text].join(':')}
const catalogues=new WeakMap();
function bookSentences(book){
  if(!catalogues.has(book)){
    const entries=[];
    book.pages.forEach((p,page)=>splitLines(p).forEach((line,index)=>{
      entries.push({page,index,text:line.text,key:takeKey(book,page,index,line)});
    }));
    catalogues.set(book,entries);
  }
  return catalogues.get(book);
}
function notePractice(s){
  try{
    const days=readJournal(),entry=days[s.day]?.[s.book.id];
    if(!entry||!s.book.pages[s.page].text.trim())return;
    const id=s.page+'-'+s.line;
    entry.practice=entry.practice||[];
    if(!entry.practice.includes(id))entry.practice.push(id);
    entry.lineTotal=bookSentences(s.book).length;
    localStorage.setItem(journalKey,JSON.stringify(days));
  }catch{toast('录音已保存，今日跟读统计未更新')}
}
async function recordedKeys(book){
  const prefix=book.id+':',found=new Set();
  // Only fetch identifiers here. Load one audio buffer at a time during replay.
  let complete=true;
  try{
    await Promise.all([...voiceWrites].filter(([k])=>k.startsWith(prefix)).map(([,w])=>w));
    const conn=openVoiceDB();
    try{
      const db=await conn.ready;
      const keys=await new Promise((resolve,reject)=>{
        const tx=db.transaction('takes','readonly');
        const req=tx.objectStore('takes').getAllKeys(IDBKeyRange.bound(prefix,prefix+'\uffff'));
        const timer=setTimeout(()=>reject(Error('index timeout')),2500);
        tx.oncomplete=()=>{clearTimeout(timer);resolve(req.result)};
        tx.onabort=()=>{clearTimeout(timer);reject(tx.error)};
      });
      keys.forEach(k=>found.add(k));
    }catch(e){dropVoiceDB(conn);throw e}
  }catch{complete=false}
  try{
    for(let n=0;n<localStorage.length;n++){
      const k=localStorage.key(n);
      if(k?.startsWith(voicePrefix+prefix))found.add(k.slice(voicePrefix.length));
    }
  }catch{complete=false}
  return {found,complete};
}
async function showReport(finished){
  const book=state.book;
  if(!book)return;
  stopAuto();setLoop(false);cancelPractice();logTime();lastTick=0;
  const version=++reportVersion;
  reportData={finished,page:state.page,line:selected,wasComplete:state.complete};
  $('finishHeading').textContent=finished?'读完啦！':'阅读报告与回听';
  $('finishTitle').textContent=book.series+' '+book.no+' · '+book.title;
  const entry=readJournal()[todayKey()]?.[book.id];
  $('reportTime').textContent=readingDuration(entry?.ms||0);
  $('reportPages').textContent=entry?readingPages([entry]):'0 页';
  $('reportCount').textContent='…';
  $('reportNote').textContent='正在查找本机录音…';
  $('gaps').open=false;$('gaps').hidden=$('fillAll').hidden=true;
  $('gapList').replaceChildren();
  $('reviewOriginal').disabled=$('reviewMine').disabled=$('reviewPair').disabled=true;
  $('again').hidden=!finished;$('returnRead').hidden=finished;
  $('finished').hidden=false;$('reader').inert=true;
  (finished?$('again'):$('returnRead')).focus();
  const all=bookSentences(book);
  // A user may finish a page while the recorder is still flushing a take.
  const pending=[...captureWrites];
  if(pending.length)await Promise.race([Promise.allSettled(pending),new Promise(r=>setTimeout(r,5500))]);
  const {found,complete}=await recordedKeys(book);
  if(version!==reportVersion||book!==state.book)return;
  const saved=all.filter(s=>found.has(s.key)),missing=all.filter(s=>!found.has(s.key));
  Object.assign(reportData,{all,saved,missing});
  const known=complete&&!captureWrites.size;
  $('reportCount').textContent=(known?'':'至少 ')+saved.length+' / '+all.length+' 句';
  $('reviewOriginal').disabled=!all.length||state.audioStatus==='failed';
  $('reviewMine').disabled=!saved.length;
  $('reviewPair').disabled=!saved.length||$('reviewOriginal').disabled;
  $('reportNote').textContent=!known?'部分录音暂时无法确认。请稍后重新打开报告。':
    !missing.length?'每句都有录音了！':'还有 '+missing.length+' 句未录。回听和对比会跳过未录的句子。';
  if(!known||!missing.length)return;
  $('fillAll').hidden=$('gaps').hidden=false;
  $('fillAll').textContent='自动录音补读 '+missing.length+' 句';
  $('fillAll').disabled=$('reviewOriginal').disabled;
  for(const s of missing){
    const button=document.createElement('button');
    button.textContent='第 '+(s.page+1)+' 页 · 第 '+(s.index+1)+' 句   '+s.text;
    button.disabled=$('fillAll').disabled;
    button.onclick=()=>startFill([s]);
    $('gapList').append(button);
  }
}
function returnFromReport(){
  if(reportData?.finished){closeBook();return}
  hideFinish();resumeReading();
}
function startFill(items){
  if(!items?.length)return;
  hideFinish();stopAuto();setLoop(false);
  state.mode='echo';
  for(const node of document.querySelectorAll('[data-mode]'))node.setAttribute('aria-pressed',String(node.dataset.mode==='echo'));
  fillQueue=items.slice();advanceFill();
}
function advanceFill(){
  const item=fillQueue.shift();
  if(!item){fillQueue=null;showReport(false);return}
  const remaining=fillQueue;
  showPage(item.page);fillQueue=remaining;
  selectLine(item.index,true);
  state.autoRun=true;
  practiceLine();
}
const captureWrites=new Set();
function startReview(kind){
  const items=kind==='original'?reportData.all:reportData.saved;
  if(!items?.length)return;
  hideFinish();
  bookReview={kind,items,pos:0,token:0,player:new Audio(),paused:false};
  $('reader').classList.add('reviewing');$('reviewBar').hidden=false;
  playReviewSlot(0);
}
function clearReviewSound(r){
  r.token++;clearTimeout(r.timer);
  r.player.onended=r.player.onerror=null;
  r.player.pause();
  if(r.url){URL.revokeObjectURL(r.url);r.url=null}
  r.player.removeAttribute('src');
  stopPlayback();
}
function resetBookTools(){
  if(bookReview)clearReviewSound(bookReview);
  bookReview=null;reportData=null;reportVersion++;
  $('reader').classList.remove('reviewing');$('reviewBar').hidden=true;
  $('prefs').hidden=true;$('reader').inert=false;
}
function endReview(){
  if(!bookReview)return;
  const saved=reportData;
  resetBookTools();
  showPage(saved.page,false,true);selectLine(saved.line,true);
  state.complete=saved.wasComplete;
  showReport(saved.finished);
}
function pauseReview(){
  const r=bookReview;
  if(!r||r.paused)return;
  r.paused=true;
  if(r.phase==='original'&&state.stopAt!==null)pauseClip();
  else if(r.phase==='mine')r.player.pause();
  else {clearReviewSound(r);r.phase='restart'}
  $('reviewPause').textContent='继续';
}
function resumeReview(){
  const r=bookReview;
  if(!r||!r.paused)return;
  r.paused=false;$('reviewPause').textContent='暂停';
  if(r.phase==='original'&&resumeClip){const go=resumeClip;resumeClip=null;go()}
  else if(r.phase==='mine'&&r.url){
    const token=r.token;
    r.player.play().catch(()=>{if(r===bookReview&&token===r.token&&!r.paused)pauseReview()});
  }else playReviewSlot(r.pos);
}
function playReviewSlot(pos){
  const r=bookReview;
  if(!r)return;
  if(pos>=r.items.length){endReview();return}
  if(pos<0)return;
  clearReviewSound(r);
  r.paused=false;r.pos=pos;
  const token=r.token,item=r.items[pos];
  const valid=()=>r===bookReview&&token===r.token&&!r.paused;
  $('reviewPause').textContent='暂停';
  $('reviewPrev').disabled=pos===0;
  $('reviewNext').disabled=pos+1===r.items.length;
  if(state.page!==item.page||pos===0)showPage(item.page,false,true);
  selectLine(item.index,true);
  const line=lines[item.index],p=state.book.pages[item.page];
  const caption=text=>{$('reviewLabel').textContent=(pos+1)+' / '+r.items.length+' · '+text};
  const done=()=>{
    if(!valid())return;
    r.phase='gap';
    r.timer=setTimeout(()=>{if(valid())playReviewSlot(pos+1)},480);
  };
  const fail=()=>{
    if(!valid())return;
    clearReviewSound(r);r.paused=true;r.phase='restart';
    caption('本句播放失败');$('reviewPause').textContent='重试';
  };
  const mine=async()=>{
    if(!valid())return;
    r.phase='loading';caption('我的录音');
    try{
      const data=await readTake(item.key);
      if(!valid())return;
      if(!data?.bytes){fail();return}
      r.url=URL.createObjectURL(new Blob([data.bytes],{type:data.type}));
      r.player.src=r.url;
      r.phase='mine';r.player.onended=done;r.player.onerror=fail;
      await r.player.play();
    }catch{fail()}
  };
  if(r.kind==='mine'){mine();return}
  if(!p.audio||state.audioStatus==='failed'){fail();return}
  r.phase='original';
  caption(p.narration==='synthetic'?'补录':'原音');
  illuminate(line.first);
  playRange(p.audio[0]+line.start,p.audio[0]+line.end,()=>{
    if(!valid())return;
    if(r.kind==='pair'){r.phase='gap';r.timer=setTimeout(mine,250)}
    else done();
  },line);
}
