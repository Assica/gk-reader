/* Loaded only by the simulator QA shell. Microphone probe always runs in a fresh process. */
window.gkRun = function(phase) {
  if (window.gkResult) return;
  const result = window.gkResult = {phase, status:'RUNNING', checks:[], notices:[], step:'launch'};
  const wait = ms => new Promise(r=>setTimeout(r,ms));
  const check = (ok, label) => {
    if (!ok) throw Error(label);
    result.checks.push(label);
  };
  const until = async (test,label,ms=7500) => {
    result.step=label;
    const end=Date.now()+ms;
    while(Date.now()<end) {
      if(test()) return;
      await wait(40);
    }
    throw Error('timeout '+label+' '+state.rec+' '+state.audioStatus);
  };
  const click=id=>document.getElementById(id).click();
  async function main() {
    await until(()=>window.__GK_READY__,'reader ready',12000);
    const oldToast=toast;
    toast=m=>{result.notices.push(m);oldToast(m)};
    result.env={protocol:location.protocol,secure:isSecureContext,recorder:typeof MediaRecorder,
      input:typeof navigator.mediaDevices?.getUserMedia,native:!!window.Capacitor?.isNativePlatform?.(),
      viewport:[innerWidth,innerHeight]};
    if(location.protocol!=='http:')check(result.env.native&&location.protocol==='capacitor:','Capacitor WKWebView');
    const book=phase==='options'?'GK-001':phase==='manual'||phase==='reload'?'GK-002':'G1-050';
    await openBook(book);
    check(state.book?.id===book,'open '+book);
    showPage(0);
    await until(()=>state.audioStatus==='ok','load original audio',12000);
    check(typeof MediaRecorder==='function','MediaRecorder available');
    if(phase==='microphone'){
      result.step='unmodified microphone permission and recording';
      if(!navigator.mediaDevices?.getUserMedia)throw Error('No simulator media input API');
      click('btnMic');
      await until(()=>state.rec==='recording','microphone opened',6000);
      const stream=rec.session.stream;
      check(stream.getAudioTracks().some(t=>t.readyState==='live'),'live microphone track');
      await wait(1300);click('btnMic');
      await until(()=>!rec.session,'microphone released');
      check(stream.getTracks().every(t=>t.readyState==='ended'),'physical input released');
      if(state.rec!=='playing')throw Error('No audible simulator input');
      await until(()=>rec.player.currentTime>.05,'microphone playback');
      check(!rec.player.error,'simulator capture plays');
      return;
    }
    const context=new AudioContext();
    const tracks=[];
    const frequencies=[440,770];
    let requests=0;
    const inject=async()=>{
      const osc=context.createOscillator(), gain=context.createGain(), dest=context.createMediaStreamDestination();
      gain.gain.value=.32;
      osc.frequency.value=frequencies[requests++]||980;
      osc.connect(gain).connect(dest);osc.start();osc.stop(context.currentTime+20);
      tracks.push(...dest.stream.getTracks());
      return dest.stream;
    };
    const stopped=()=>!rec.session&&tracks.every(t=>t.readyState==='ended');
    const useInput=fn=>{
      if(!navigator.mediaDevices)Object.defineProperty(navigator,'mediaDevices',{value:{},configurable:true});
      Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:fn,configurable:true});
    };
    const play=async (player, label)=>{
      await until(()=>!player.paused&&player.currentTime>.045,label);
      const start=player.currentTime;
      await wait(145);
      check(player.currentTime>start+.02&&!player.error,label+' clock advances');
    };
    const verify=async (key,hz)=>{
      const take=await readTake(key);
      check(take?.bytes?.byteLength>512,'stored audio '+hz);
      const decoded=await context.decodeAudioData(take.bytes.slice(0));
      const v=decoded.getChannelData(0),a=Math.floor(v.length*.25),b=Math.floor(v.length*.75);
      let count=0;
      for(let i=a;i<b;i++) if(v[i]<0&&v[i+1]>=0)count++;
      const measured=Math.round(count*decoded.sampleRate/(b-a));
      result.checks.push([hz,measured,Math.round(decoded.duration*1000),take.type]);
      check(Math.abs(measured-hz)<18&&decoded.duration>.55,'decoded correct tone '+hz);
    };
    async function replay(hz) {
      await until(()=>state.rec==='playing','auto replay '+hz);
      await play(rec.player,'recorded audio '+hz);
      check(audio.paused&&stopped(),'no overlapping playback and no open mic');
      await verify(rec.key,hz);
    }
    if(phase==='reload'){
      await until(()=>rec.url,'load stored take');
      await verify(rec.key,440);
      click('btnMine');await play(rec.player,'cold start playback');
      click('btnBack');
      await openBook('G1-050');showPage(0);
      await verify(rec.key,440);selectLine(1);await verify(rec.key,770);
      click('openReport');
      await until(()=>reportData?.saved?.length===2,'two recorded lines after restart');
      click('reviewPair');await play(audio,'pair original');
      await until(()=>bookReview?.phase==='mine','review switches');
      await play(bookReview.player,'pair recorded');
      click('reviewPause');check(bookReview.paused&&bookReview.player.paused,'review pause');
      click('reviewPause');await play(bookReview.player,'review resume');
      click('reviewExit');check(!bookReview&&audio.paused,'review exit stops sound');
      return;
    }
    useInput(inject);
    await Promise.race([context.resume(),wait(2000)]);
    if(phase==='options'){
      check(!rec.url&&$('btnMine').disabled&&$('btnCompare').disabled,'no playback for empty recording');
      document.querySelector('[data-mode=listen]').click();
      if(!autoPage)click('autoPage');
      click('btnPlay');await play(audio,'listen start');
      click('btnPlay');const paused=audio.currentTime;await wait(320);
      check(audio.paused&&Math.abs(audio.currentTime-paused)<.03,'pause original holds position');
      click('btnPlay');await play(audio,'listen resume');
      await until(()=>state.page===1&&!audio.paused,'automatic page turn',15000);
      click('btnPrev');check(audio.paused&&state.page===0,'manual turn stops previous sound');
      document.querySelector('[data-mode=echo]').click();
      click('practiceSettings');$('prefAuto').checked=false;$('prefPage').checked=false;
      $('listenCount').value=1;$('echoTime').value='fixed';$('fixedTime').value=3;click('savePrefs');
      click('btnPlay');await until(()=>waiting?.echo,'follow without recording',15000);
      check(audio.paused&&!requests&&stopped(),'only follow leaves microphone closed');
      click('btnPlay');await wait(400);check(!requests&&!state.autoRun,'pause during follow gap');
      click('btnNext');
      for(const hz of frequencies){
        click('btnMic');await until(()=>state.rec==='recording','manual re-record '+hz);
        await wait(1450);click('btnMic');await replay(hz);click('btnMine');
      }
      click('btnPrev');click('btnNext');await until(()=>rec.url,'reopen replacement');
      await verify(rec.key,770);check(stopped(),'latest recording survives rapid navigation');
      return;
    }
    if(phase==='manual'){
      click('btnReplay');await play(audio,'play original');
      click('btnMic');await until(()=>state.rec==='recording','manual record');
      check(audio.paused,'original stopped before record');
      await wait(1300);click('btnMic');await replay(440);
      await until(()=>state.rec==='idle','automatic playback ends');
      click('btnMine');await play(rec.player,'manual replay');
      click('btnMine');check(rec.player.paused,'stop replay');
      click('btnCompare');await play(audio,'compare original');
      await until(()=>state.rec==='playing','compare own voice');
      await play(rec.player,'compare own voice');check(audio.paused,'comparison in order');
      click('btnNext');check(rec.player.paused&&state.page===1,'page cancels sound');
      await wait(450);check(!rec.url&&$('btnMine').disabled,'next page isolated');
      click('btnPrev');await until(()=>rec.url,'restore after page switch');await verify(rec.key,440);
      return;
    }
    document.querySelector('[data-mode=echo]').click();
    check(lines.length===2,'multi-sentence page');
    click('practiceSettings');
    $('echoTime').value='fixed';$('fixedTime').value=3;
    $('listenCount').value=phase==='echo'?'2':'1';
    $('prefPage').checked=false;
    $('prefReplay').checked=$('prefAuto').checked=$('prefNext').checked=true;
    click('savePrefs');
    if(phase==='echo'){
      let starts=0;
      audio.addEventListener('playing',()=>starts++);
      click('btnPlay');await play(audio,'first original');
      check(!requests,'wait before microphone');
      await until(()=>state.rec==='recording','auto record one',14000);
      check(selected===0&&starts===2&&requests===1&&audio.paused,'two listens then record');
      const k1=rec.key;
      await replay(440);
      await until(()=>selected===1&&!audio.paused,'move to next sentence');
      await until(()=>state.rec==='recording','auto record two',16000);
      check(requests===2&&rec.key!==k1&&audio.paused,'separate take on second sentence');
      await wait(1250);click('btnMic');await replay(770);
      await until(()=>!state.autoRun,'manual page mode stops after two sentences');
      check(stopped()&&state.page===0&&audio.paused,'no leftover microphone or autoplay');
      await verify(k1,440);
      return;
    }
    if(phase!=='interrupt')throw Error('unknown phase');
    await until(()=>rec.url,'previous valid take');
    useInput(async()=>{throw new DOMException('denied','NotAllowedError')});
    click('btnPlay');await until(()=>result.notices.some(s=>s.includes('麦克风'))&&!state.autoRun,'permission denial');
    await verify(rec.key,440);
    useInput(inject);click('btnPlay');
    await until(()=>state.rec==='recording','retry starts');
    await wait(750);click('btnPlay');await wait(500);
    check(stopped()&&!state.autoRun&&rec.player.paused,'stop guided capture');
    await verify(rec.key,440);
    click('btnMic');await until(()=>state.rec==='recording','short take');
    click('btnMic');await until(()=>!rec.session,'short recording rejected');
    await verify(rec.key,440);
    click('btnBack');check(audio.paused&&stopped(),'exit stops all tracks');
  }
  main().then(()=>{result.status='PASS'}).catch(e=>{
    result.error=String(e);
    result.status=phase==='microphone'?'LIMITED':'FAIL';
  });
};
