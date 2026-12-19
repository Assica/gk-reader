/* 小书虫 GK —— 阅读器
 *
 * 设计约束（为了能原样塞进 Capacitor/WKWebView）：
 *   1. 不依赖 HTTP Range  —— 音频取成 Blob 再播，WKWebView 里也能 seek
 *   2. 不依赖固定路径     —— 自动在 ./library/ 和 ../library/ 之间探测
 *   3. 不依赖构建工具     —— 纯 ES5+ 语法，直接丢进 www/ 就能跑
 */
const RATES = [0.75, 0.9, 1, 1.25];
const $ = (id) => document.getElementById(id);
const noPad3 = (n) => String(n).padStart(3, '0');

let LIB = '../library/';           // 启动时探测后覆盖

const state = {
  manifest: [],
  series: [],
  book: null,
  page: 0,
  filter: 'all',
  autoRun: false,
  raf: 0,
  stopAt: null,
  rangeB: null,
  rangeDone: null,
  rate: 1, mode: 'listen', loop: false, complete: false,
  audioFile: null,
  audioStatus: 'none',        // none | loading | ok | failed
  audioSrcKind: null,         // blob | direct
  rec: 'idle',                // idle | recording | playing
};

const audio = new Audio();
audio.preload = 'auto';
let audioUrl = null;               // 当前书的 Blob URL
let audioReady = Promise.resolve();  // 音频就绪的 promise

/* ───────────────────── 小工具 ───────────────────── */
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 1600);
}
// Only today's bookmark can resume. Older entries remain in the journal.
function todayKey() { return dayKey(new Date(Date.now())); }
function progress() {
  try {
    if (localStorage.getItem('gk-progress-day') !== todayKey()) return {};
    return JSON.parse(localStorage.getItem('gk-progress')) || {};
  } catch { return {}; }
}
function saveProgress(id, page) {
  const marks = progress();
  marks[id] = page;
  localStorage.setItem('gk-progress', JSON.stringify(marks));
  localStorage.setItem('gk-progress-day', todayKey());
}

/* ───────────────────── 资源定位 ───────────────────── */
/** 开发时在 web/ 下（../library/），打包进 www/ 后是同级的 ./library/ */
async function resolveLib() {
  for (const base of ['../library/', 'library/']) {
    try {
      const r = await fetch(base + 'manifest.json');
      if (r.ok) return base;
    } catch { /* 试下一个 */ }
  }
  return null;
}

/* ───────────────────── 语速 ───────────────────── */
function applyRate() {
  audio.preservesPitch = true;
  audio.mozPreservesPitch = true;
  audio.webkitPreservesPitch = true;
  const fast = state.book?.pages[state.page]?.quick;
  const speed = fast && state.rate===1 && !manualRate ? .85 : state.rate;
  audio.playbackRate = speed;
  const b = $('btnRate');
  if (b) b.textContent = speed!==state.rate ? '慢 0.85×' : speed+'×';
}
let manualRate = false;
function initRate() {
  manualRate = localStorage.getItem('gk-rate-choice')==='fixed';
  const saved = parseFloat(localStorage.getItem('gk-rate'));
  state.rate = RATES.includes(saved) ? saved : 1;
  applyRate();
}

/* ───────────────────── 书架 ───────────────────── */
// 首次升级从两代阅读器导入。即使清空全部勾选，也保留空数组，避免下次从历史恢复。
const marksKey = 'gk-read-marks-v1';
let readMarks = new Set();
const statusesKey = 'gk-status-v2';
let statuses = {};
function saveStatus() {
  try { localStorage.setItem(statusesKey,JSON.stringify(statuses)); }
  catch { toast('阅读状态未保存'); }
}
function markReading(finished=false) {
  if(bookReview)return;
  if (!state.book) return;
  const id=state.book.id;
  if (finished) {
    if (!readMarks.has(id)) updateMarks(new Set(readMarks).add(id));
    statuses[id]='done';
  } else if (!statuses[id] && !readMarks.has(id)) statuses[id]='reading';
  else return;
  saveStatus();
}
function badge(id) {
  if (readMarks.has(id)) return '<span class="done">'+(statuses[id]==='done'?'✓ 已读完':'✓ 读过')+'</span>';
  return statuses[id]==='reading'?'<span class="reading">阅读中</span>':'';
}
function initMarks() {
  try {
    statuses=JSON.parse(localStorage.getItem(statusesKey)||'{}')||{};
    const saved = localStorage.getItem(marksKey);
    if (saved !== null) {
      readMarks = new Set(JSON.parse(saved));
      return;
    }
    const legacy = JSON.parse(localStorage.getItem('gk-progress') || '{}');
    const ids = new Set(Object.keys(legacy || {}));
    for (const day of Object.values(readJournal())) {
      Object.keys(day || {}).forEach(id => ids.add(id));
    }
    readMarks = new Set(state.manifest.filter(b => ids.has(b.id)).map(b => b.id));
    localStorage.setItem(marksKey, JSON.stringify([...readMarks]));
  } catch { toast('无法读取或保存已读标记'); }
}
function updateMarks(next) {
  try {
    localStorage.setItem(marksKey, JSON.stringify([...next]));
    readMarks = next;
    return true;
  } catch {
    toast('已读标记未保存，请检查可用空间');
    return false;
  }
}

let clearing = null;
let clearScope='marks';
function recordedBooks(){
  const ids=new Set([...readMarks,...Object.keys(statuses),...Object.keys(progress())]);
  for(const day of Object.values(readJournal())) for(const id of Object.keys(day)) ids.add(id);
  return state.manifest.filter(b=>ids.has(b.id));
}
function filterBooks(){
  const query=$('bookQuery').value.toLowerCase().trim().replace(/[- ]+/g,'');
  const rows=recordedBooks().filter(b=>[b.id,b.series+b.no,b.title].some(s=>s.toLowerCase().replace(/[- ]+/g,'').includes(query)));
  $('markList').replaceChildren(...rows.map(b=>{
    const row=document.createElement('div'),label=document.createElement('span'),button=document.createElement('button');
    label.textContent=b.series+' '+b.no+' · '+b.title;
    button.dataset.book=b.id;
    button.textContent='清除';
    row.append(label,button);return row;
  }));
  if(!rows.length)$('markList').textContent=query?'没有匹配的阅读记录':'还没有阅读记录';
}
$('bookQuery').oninput=filterBooks;
$('manageModes').onclick=e=>{
  const mode=e.target.closest('[data-clear]')?.dataset.clear;
  if(mode){clearScope=mode;showMarkList()}
};
function showMarkList() {
  clearing = null;
  $('manageModes').hidden=false;
  for(const b of $('manageModes').children)b.setAttribute('aria-pressed',String(b.dataset.clear===clearScope));
  $('manageNote').textContent=clearScope==='marks'?'只清除书架标记，保留历史、页码和录音。':'清除所选'+(clearScope==='grade'?'级别':'书本')+'的所有日期记录、页码和书架标记。保留录音。';
  $('bookQuery').hidden=clearScope!=='book';
  $('markConfirm').hidden = true;
  $('markList').hidden = false;
  if(clearScope==='book'){filterBooks();return}
  const records=clearScope==='grade'?recordedBooks():null;
  $('markList').innerHTML = state.series.map(({key,label}) => {
    const books = state.manifest.filter(b => b.series === key);
    if(records){
      const n=records.filter(b=>b.series===key).length;
      return `<div><strong>${label}</strong><span>有记录 ${n} 本</span><button data-grade="${key}" ${n?'':'disabled'}>清除整级</button></div>`;
    }
    const count = books.filter(b => (readMarks.has(b.id)||statuses[b.id])).length;
    return `<div><strong>${label}</strong><span>已读 ${count} / ${books.length} 本</span>
      <button data-series="${key}" aria-label="清除 ${label} 已读标记" ${count?'':'disabled'}>清除标记</button></div>`;
  }).join('');
  $('closeManage').focus();
}
function closeManager() {
  clearing = null;
  $('manager').hidden = true;
  $('shelf').inert = false;
  $('manage').focus();
}
$('manage').onclick = () => {
  if (state.book) return;
  $('shelf').inert = true;
  $('manager').hidden = false;
  clearScope='marks';$('bookQuery').value='';
  showMarkList();
};
$('closeManage').onclick = closeManager;
$('manager').onclick = e => { if (e.target === $('manager')) closeManager(); };
$('markList').onclick = e => {
  const button = e.target.closest('button');
  if (!button || button.disabled) return;
  const series = button.dataset.series;
  if(series){
    clearing = state.manifest.filter(b => b.series === series && (readMarks.has(b.id)||statuses[b.id]));
    $('confirmText').textContent = `确定清除 ${series} 的 ${clearing.length} 本已读标记吗？`;
  }else{
    clearing=recordedBooks().filter(b=>b.id===button.dataset.book || b.series===button.dataset.grade);
    if(!clearing.length)return;
    const first=clearing[0];
    const label=button.dataset.grade?first.series+' 整级（'+clearing.length+' 本）':first.id+'《'+first.title+'》';
    $('confirmText').textContent='确定清除 '+label+' 的全部阅读记录吗？清除后无法恢复。';
  }
  $('manageModes').hidden=$('bookQuery').hidden=true;
  $('markList').hidden = true;
  $('markConfirm').hidden = false;
  $('cancelClear').focus();
};
$('cancelClear').onclick = showMarkList;
$('confirmClear').onclick = () => {
  if (!clearing || !clearing.length) return;
  if(clearScope!=='marks'){
    // Compute all changes first. Never replace a malformed journal with {}.
    const backup=[];
    try{
      const keys=[journalKey,'gk-progress',statusesKey,marksKey];
      const [days,marks,flags]=keys.map(key=>{
        const value=localStorage.getItem(key);
        backup.push([key,value]);return JSON.parse(value??'{}');
      });
      const next=new Set(readMarks);
      for(const b of clearing){
        next.delete(b.id);delete flags[b.id];delete marks[b.id];
        for(const day of Object.values(days))delete day[b.id];
      }
      for(const key of Object.keys(days))if(!Object.keys(days[key]).length)delete days[key];
      const values=[days,marks,flags,[...next]].map(v=>JSON.stringify(v));
      keys.forEach((key,i)=>localStorage.setItem(key,values[i]));
      statuses=flags;readMarks=next;
    }catch{
      for(const [key,value] of backup.reverse()){
        try{if(value===null)localStorage.removeItem(key);else localStorage.setItem(key,value)}catch{}
      }
      toast('清除失败，请检查本机存储');return;
    }
    toast('已清除 '+clearing.length+' 本书的阅读记录，录音已保留');
    showMarkList();renderGrid();return;
  }
  const next = new Set(readMarks);
  clearing.forEach(b => next.delete(b.id));
  if (!updateMarks(next)) return;
  clearing.forEach(b=>delete statuses[b.id]);saveStatus();
  toast(`已清除 ${clearing[0].series} 的 ${clearing.length} 个标记`);
  showMarkList();
  renderGrid();
};

function renderTabs() {
  const keys = ['all', ...state.series.map((s) => s.key)];
  const el = $('tabs');
  el.innerHTML = keys.map((k) => {
    const n = k === 'all' ? state.manifest.length
      : state.manifest.filter((b) => b.series === k).length;
    const label = k === 'all' ? '全部' : (state.series.find((s) => s.key === k) || {}).label || k;
    return `<button class="tab ${k === state.filter ? 'on' : ''}" data-l="${k}">${label}<i>${n}</i></button>`;
  }).join('');
  el.insertAdjacentHTML('beforeend', '<button class="tab ' + (state.filter === 'history' ? 'on' : '') + '" data-l="history">阅读历史</button>');
  el.onclick = (e) => {
    const b = e.target.closest('.tab');
    if (!b) return;
    state.filter = b.dataset.l;
    renderTabs();
    renderGrid();
    $('grid').scrollTop=0;
  };
}

function renderGrid() {
  if (state.filter === 'history') return renderHistory();
  $('grid').classList.remove('journal');
  const list = state.manifest.filter((b) => state.filter === 'all' || b.series === state.filter);
  $('grid').innerHTML = list.map((b) => `
    <div class="card" data-id="${b.id}">
      <img loading="lazy" src="${LIB}${b.cover}" alt="">
      <div class="cap"><span class="ttl">${b.no} ${b.title}</span>
        <em>· ${b.level}</em>${b.hasAudio === false ? ' <span class="mute">只看图</span>' : ''}${
        badge(b.id)}</div>
    </div>`).join('');
  $('grid').onclick = (e) => {
    const c = e.target.closest('.card');
    if (c) openBook(c.dataset.id);
  };
}

/* ───────────────────── 打开 / 关闭 ───────────────────── */
let bookRequest = 0;
async function openBook(id, historyDay) {
  const request = ++bookRequest;
  const meta = state.manifest.find((b) => b.id === id);
  if (!meta) { toast('找不到这本书'); return; }
  // 注意：404 会拿到 Response，但断网/请求被拦会 reject —— 两种都要落到"打不开"
  const book = await fetch(`${LIB}books/${meta.series}/${noPad3(meta.no)}.json`)
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  if (request !== bookRequest) return;
  if (!book) { toast('这本书打不开'); return; }

  if (state.book) { resetBookTools();logTime(); lastTick = 0; cancelPractice(); stopAuto(); }
  if (!$('manager').hidden) closeManager();
  state.book = book;
  state.complete=false;
  hideFinish();
  setLoop(false);
  // 进度值可能被写坏（非数字/越界）→ 不校验会得到 NaN，showPage(NaN) 直接 return，
  // 结果书架已隐藏、阅读器是空白的，翻页也没反应
  const savedRaw = historyDay && historyDay !== todayKey() ? 0 : progress()[id];
  const entry=readJournal()[todayKey()]?.[id];
  const saved = Number.isInteger(savedRaw) && !(entry?.finishedHere && savedRaw===book.pageCount-1) ? savedRaw : 0;
  state.page = Math.min(Math.max(saved, 0), book.pageCount - 1);

  $('rTitle').textContent = `${book.series} ${book.no} · ${book.title}`;
  $('dots').innerHTML = '<i></i>'.repeat(book.pageCount);
  $('shelf').classList.add('hidden');
  $('reader').classList.remove('hidden');
  $('btnPlay').disabled = book.hasAudio === false;
  $('btnReplay').disabled = book.hasAudio === false;

  showPage(state.page);

  if (book.hasAudio === false || !book.audio) {
    releaseAudio();
    return;
  }

  audioReady = loadBookAudio(book);
  await audioReady;
}

// A URL alone does not mean that WebKit has accepted the audio. Keep the
// current playback request queued until the media element parses the track.
let cancelMetadata = null;
function releaseAudio(){
  if(cancelMetadata)cancelMetadata();
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  if(audioUrl){URL.revokeObjectURL(audioUrl);audioUrl=null}
  state.audioFile=null;
  state.audioSrcKind=null;
  state.audioStatus='none';
}
function audioFailure(book,reason){
  if(!book || state.book!==book || state.audioStatus==='failed')return;
  const kind=state.audioSrcKind;
  stopAuto();
  if(bookReview)pauseReview();
  setLoop(false);
  endComparison();
  releaseAudio();
  state.audioStatus='failed';
  state.audioIssue=book.id+' 音频'+reason+(kind==='direct'?' · 直读':'');
  $('rSub').textContent=state.audioIssue;
  toast(state.audioIssue);
  console.warn('[GK]',state.audioIssue,book.audio);
}
function attachTrack(book,url){
  return new Promise(resolve=>{
    function finish(){
      clearTimeout(timer);
      audio.removeEventListener('loadedmetadata',ready);
      cancelMetadata=null;
      resolve();
    }
    function ready(){
      if(state.book!==book || audio.readyState<1)return;
      const end=book.pages[book.pages.length-1].audio?.[1]||0;
      if(!Number.isFinite(audio.duration)||audio.duration+.15<end){
        audioFailure(book,'时长异常');
        return;
      }
      state.audioStatus='ok';
      applyRate();
      finish();
    }
    const timer=setTimeout(()=>audioFailure(book,'读取超时'),12000);
    cancelMetadata=finish;
    audio.addEventListener('loadedmetadata',ready);
    audio.src=url;
    audio.load();
    if(audio.readyState>=1)ready();
  });
}
async function loadBookAudio(book){
  releaseAudio();
  state.audioStatus='loading';
  state.audioIssue='';
  const url=LIB+book.audio;
  const native=window.Capacitor?.isNativePlatform?.() || location.protocol==='capacitor:' || window.__GK_FORCE_NATIVE===true;
  let data;
  try{
    const response=await fetch(url);
    // A native WKURLSchemeHandler response can have status 0 and valid bytes.
    if(response.status>=400){
      audioFailure(book,'读取失败 HTTP '+response.status);
      return;
    }
    const blob=await response.blob();
    if(!blob.size)throw new Error('empty response');
    data=await blob.arrayBuffer();
  }catch(err){
    if(state.book!==book)return;
    // Preserve the existing native file URL behavior for inaccessible fetch
    // bodies. Both paths refer to the very same installed M4A.
    if(!native){audioFailure(book,'读取失败');return}
    state.audioFile=book.audio;
    state.audioSrcKind='direct';
    return attachTrack(book,url);
  }
  if(state.book!==book)return;
  const bytes=new Uint8Array(data);
  if(bytes.length<1024 || (book.audioBytes && bytes.length!==book.audioBytes)){
    audioFailure(book,'长度异常 '+bytes.length+'/'+(book.audioBytes||'?'));
    return;
  }
  if(String.fromCharCode(...bytes.subarray(4,8))!=='ftyp'){
    audioFailure(book,'文件头异常');
    return;
  }
  // Use a typed, in-memory MP4, independent of the scheme handler's MIME guess.
  audioUrl=URL.createObjectURL(new Blob([data],{type:'audio/mp4'}));
  state.audioFile=book.audio;
  state.audioSrcKind='blob';
  return attachTrack(book,audioUrl);
}

function closeBook() {
  resetBookTools();
  hideFinish();
  bookRequest++;
  logTime();
  lastTick = 0;
  cancelPractice();
  stopAuto();
  state.book = null;
  releaseAudio();
  $('reader').classList.add('hidden');
  $('shelf').classList.remove('hidden');
  renderGrid();
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
}

/* ───────────────────── 渲染一页 ───────────────────── */
function showPage(i, autoplay = false, preview = false) {
  if(!autoplay&&!preview)fillQueue=null;
  if (!state.book) return;
  stopPlayback();
  const p = state.book.pages[i];
  if (!p) return;
  if (!autoplay) { state.autoRun = false;setLoop(false); }
  resetZoom();
  hideFinish();
  logTime();
  cancelPractice();
  state.page = i;
  state.complete=false;
  if(i>0&&!preview) markReading();
  applyRate();
  const final=i===state.book.pageCount-1;
  $('btnNext').classList.toggle('last',final);
  $('btnNext').innerHTML=final?'读完':nextIcon;
  $('btnNext').setAttribute('aria-label',final?'读完这本书':'下一页');
  $('btnPrev').disabled=i===0;
  state.readingDay = todayKey();
  if(!preview){
    try { saveProgress(state.book.id, i); } catch { toast('空间不足，进度未保存'); }
    logTime(true);
  }
  $('btnReplay').disabled = !p.audio || state.book.hasAudio === false;

  $('rSub').textContent = `Level ${state.book.level} · 第 ${i + 1} / ${state.book.pageCount} 页`;
  [...$('dots').children].forEach((d, k) => d.classList.toggle('on', k === i));

  const words = pageWords(p);
  $('sentence').scrollTop = 0;
  $('sentence').innerHTML = words.map((w, k) => `<span class="w" data-k="${k}">${w}</span>`).join(' ');

  preparePractice(p);
  if(state.audioStatus==='failed' && state.audioIssue?.startsWith(state.book.id))$('rSub').textContent=state.audioIssue;
  if (p.narration === 'synthetic') $('rSub').textContent += ' · 补录（美式英语合成朗读）';
  if (!p.audio) $('rSub').textContent += ' · 本页无原音，可跟读录音';
  const img = $('pageImg');
  // 图片 load 之后布局可能还要一两帧才稳定（首开会差 17px），所以连排两帧
  img.onload = () => requestAnimationFrame(() => {
    layoutOverlay(p);
    requestAnimationFrame(() => layoutOverlay(p));
  });
  // 首开时 .screen 有一个 220ms 的 scale 过渡，过渡期间读到的矩形还没到最终尺寸，
  // 造成 overlay 与页图错位 8–17px（翻页后反而正常）。
  // transitionend 可能因为元素初始就是可见而不触发，所以再加一个 300ms 兜底。
  setTimeout(() => {
    if (state.book) {resetZoom();layoutOverlay(state.book.pages[state.page]);}
  }, 300);
  // 页图加载失败时 onload 永不触发，overlay 就永远不布局 —— 表现为"点图没反应"。
  // 明确提示，别让它变成无声的坏页。
  img.onerror = () => {
    toast(`第 ${i + 1} 页图片加载失败`);
    console.warn('[GK] 页图加载失败', p.image);
  };
  img.src = `${LIB}${p.image}`;
  if (img.complete && img.naturalWidth) {
    requestAnimationFrame(() => {
      layoutOverlay(p);
      requestAnimationFrame(() => layoutOverlay(p));
    });
  }

  if (autoplay) startMode();
}

function pageWords(p) {
  return p.wordBoxes ? p.wordBoxes.words : String(p.text || '').split(/\s+/).filter(Boolean);
}

/** 图层：句子框 + 逐词热区（视觉参考），点击由 handleTap 统一做"就近吸附"。
 *
 * 为什么改成吸附：
 *   - 词框宽度受邻居限制，窄词（如 "I"）只有 20–23px，达不到 44pt 的可点尺寸；
 *   - 把高度撑到 44px 又会让相邻两行在纵向重叠（1194 视口 37/544 页，iPad 6 上 112/544 页）；
 *   - 两条要求在矩形模型下互相冲突。改用"点到哪个词中心最近就是哪个词"后，
 *     每个词的有效命中区是它的 Voronoi 单元，既不会重叠，也不再受字宽限制。
 *   - 视觉矩形保留为调试参考（pointer-events: none），不参与命中。
 */
const SNAP_R = 40;             // 吸附半径（CSS px，约 9mm）

function layoutOverlay(p) {
  const img = $('pageImg');
  const stage = $('stage');
  const ov = $('overlay');
  if (!state.book || state.book.pages[state.page]!==p) return;
  ov.innerHTML = '';
  if (!img.naturalWidth) return;

  const ir = img.getBoundingClientRect();
  const sr = $('paper').getBoundingClientRect();
  const w=ir.width/zoom, h=ir.height/zoom;
  ov.style.cssText='left:'+((ir.left-sr.left)/zoom)+'px;top:'+((ir.top-sr.top)/zoom)+'px;width:'+w+'px;height:'+h+'px';

  if (p.textBox) {
    const [x0, y0, x1, y1] = p.textBox;
    const box = document.createElement('div');
    box.className = 'sent-box';
    box.style.cssText = `left:${x0 * w}px;top:${y0 * h}px;width:${(x1 - x0) * w}px;height:${(y1 - y0) * h}px;`;
    ov.appendChild(box);
  }

  state.wordCenters = [];
  state.textBox = p.textBox || null;
  state.wordBoxes = p.wordBoxes ? p.wordBoxes.boxes : null;
  if (p.wordBoxes) {
    p.wordBoxes.boxes.forEach((b, k) => {
      state.wordCenters.push({ k, x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2 });
    });
    // 调试描边（不参与命中）
    const heights = p.wordBoxes.boxes.map((b) => b[3] - b[1]).sort((a, b) => a - b);
    const medH = heights[Math.floor(heights.length / 2)] || 0.05;
    const order = p.wordBoxes.boxes.map((_, k) => k)
      .sort((a, bb) => (p.wordBoxes.boxes[a][1] + p.wordBoxes.boxes[a][3]) - (p.wordBoxes.boxes[bb][1] + p.wordBoxes.boxes[bb][3]));
    const lines = [];
    for (const k of order) {
      const bx = p.wordBoxes.boxes[k];
      const cy = (bx[1] + bx[3]) / 2;
      const last = lines[lines.length - 1];
      if (last && Math.abs(last.cy - cy) <= medH * 0.65) {
        last.items.push(k);
        last.cy = (last.cy * (last.items.length - 1) + cy) / last.items.length;
      } else {
        lines.push({ cy, items: [k] });
      }
    }
    for (const line of lines) {
      line.items.sort((a, bb) => p.wordBoxes.boxes[a][0] - p.wordBoxes.boxes[bb][0]);
      line.items.forEach((k, i) => {
        const [x0, y0, x1, y1] = p.wordBoxes.boxes[k];
        const prev = i > 0 ? p.wordBoxes.boxes[line.items[i - 1]] : null;
        const next = i < line.items.length - 1 ? p.wordBoxes.boxes[line.items[i + 1]] : null;
        const L = Math.max(0, prev ? (prev[2] + x0) / 2 : x0 - 0.004);
        const R = Math.min(1, next ? (x1 + next[0]) / 2 : x1 + 0.004);
        const d = document.createElement('div');
        d.className = 'hit word';
        d.dataset.k = k;
        d.style.cssText = `left:${L * w}px;top:${y0 * h}px;width:${Math.max(4, (R - L) * w)}px;height:${(y1 - y0) * h}px;`;
        ov.appendChild(d);
      });
    }
  }

  if(activeIndex>=0)ov.querySelector('.word[data-k="'+activeIndex+'"]')?.classList.add('lit');
  ov.onclick = handleTap;
}

/** 点到哪个词中心最近就播哪个词；不在吸附半径内则交给句子区，再不行就忽略。
 *  坐标以**图片当前矩形**为准，而不是 overlay 缓存下来的位置——
 *  图片刚加载完时布局可能还没稳定（实测首开会差 17px）。
 */
function handleTap(e) {
  if(bookReview)return;
  if (!state.book) return;
  const p = state.book.pages[state.page];
  const img = $('pageImg');
  const r = img.getBoundingClientRect();
  const px = e.clientX - r.left;
  const py = e.clientY - r.top;

  const k = nearestWord(px, py, r.width, r.height);
  if (k >= 0) { tapWord(k); return; }

  if (state.mode!=='echo' && p.textBox) {
    const [x0, y0, x1, y1] = p.textBox;
    const m = 12;
    if (px >= x0 * r.width - m && px <= x1 * r.width + m &&
        py >= y0 * r.height - m && py <= y1 * r.height + m) {
      if(allowOriginal()){stopAuto();setLoop(false);playSentence()}
    }
  }
}

function nearestWord(px, py, w, h) {
  // 1) 落在某个词的文字框内 → 一定归这个词（宽词边缘也不会跑掉）
  const boxes = state.wordBoxes;
  if (boxes) {
    let hit = -1;
    let hitD = Infinity;
    for (let k = 0; k < boxes.length; k++) {
      const b = boxes[k];
      if (px >= b[0] * w && px <= b[2] * w && py >= b[1] * h && py <= b[3] * h) {
        const dx = ((b[0] + b[2]) / 2) * w - px;
        const dy = ((b[1] + b[3]) / 2) * h - py;
        const d = dx * dx + dy * dy;
        if (d < hitD) { hitD = d; hit = k; }
      }
    }
    if (hit >= 0) return hit;
  }

  // 2) 在词框之外 → 就近吸附（文字区内放宽半径，消除词间死区）
  let best = -1;
  let bestD = Infinity;
  for (const c of state.wordCenters || []) {
    const dx = c.x * w - px;
    const dy = c.y * h - py;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d < bestD) { bestD = d; best = c.k; }
  }
  if (best < 0) return -1;
  let limit = SNAP_R;
  const tb = state.textBox;
  if (tb) {
    const m = 16;
    if (px >= tb[0] * w - m && px <= tb[2] * w + m && py >= tb[1] * h - m && py <= tb[3] * h + m) {
      limit = SNAP_R * 1.8;
    }
  }
  return bestD <= limit ? best : -1;
}

/* ───────────────────── 播放 ───────────────────── */
// 挂在 window 上的"当前区间"状态：timeupdate 只注册一次，永远读这里，
// 避免每次 playRange 都 add 一个闭包（旧闭包会调用旧 done → 高亮残留/连播链断）。
let pendingMeta = null;

function clearPendingMeta() {
  if (pendingMeta) {
    audio.removeEventListener('loadedmetadata', pendingMeta);
    pendingMeta = null;
  }
}

function finishRange() {
  const b = state.rangeB;
  if (b === null || state.stopAt !== b) return;
  cancelAnimationFrame(state.raf);
  state.raf = 0;
  state.stopAt = null;
  state.rangeB = null;
  audio.pause();
  clearPendingMeta();
  const done = state.rangeDone;
  state.rangeDone = null;
  setPlayIcon(false);clearHighlights();
  if (done) done();
}

// rAF 在 iOS 切后台/锁屏时可能停摆，只靠它 stopAt 不会触发；
// timeupdate 由媒体管线驱动，前台与部分后台场景都会来，作为兜底。
audio.addEventListener('timeupdate', () => {
  if (state.stopAt === null || audio.seeking || !state.raf) return;
  if (audio.currentTime >= state.stopAt || audio.ended) finishRange();
});

// 媒体层失败（文件缺失、解码失败、scheme 不支持）以前是**完全静默**的：
// 点词不响、高亮挂着、也没有任何提示。这里统一收口并给出可读原因。
audio.addEventListener('error', () => {
  if(!state.book || !audio.error || !audio.hasAttribute('src'))return;
  const code=audio.error.code;
  const stage=state.audioStatus==='loading'?'解析':'播放';
  const reason=({1:'中断',2:'读取失败',3:'解码失败',4:'无法识别'})[code]||'异常';
  audioFailure(state.book,stage+reason+' E'+code);
});

let autoTimer, waiting=null, resumeClip=null, serial=0, activeIndex=-1;
const nextIcon=$('btnNext').innerHTML;
function waitFor(ms,fn,echo=false){
  clearTimeout(autoTimer);
  waiting={ms,fn,echo,until:performance.now()+ms};
  setPlayIcon(true);
  $('btnPlay').classList.toggle('wait',echo);
  if(echo)$('btnPlay').setAttribute('aria-label','轮到你，点按暂停');
  autoTimer=setTimeout(()=>{waiting=null;setPlayIcon(false);fn()},ms);
}
function pauseClip(){
  const seq=state.autoRun;
  const pending=waiting;
  if(pending){
    const left=Math.max(0,pending.until-performance.now());
    stopPlayback();
    resumeClip=()=>{state.autoRun=seq;waitFor(left,pending.fn,pending.echo)};
  } else if(state.stopAt!==null){
    const end=state.stopAt, at=audio.paused?state.rangeStart:Math.max(state.rangeStart,Math.min(audio.currentTime,end));
    const done=state.rangeDone,follow=state.follow;
    stopPlayback();
    resumeClip=()=>{state.autoRun=seq;playRange(at,end,done,follow)};
  }
  state.autoRun=false;
  setPlayIcon(false);
}
function illuminate(k){
  if (k===activeIndex) return;
  clearHighlights();
  activeIndex=k;
  const word=$('sentence').children[k];
  if(!word)return;
  word.classList.add('on');
  $('overlay').querySelector('.word[data-k="'+k+'"]')?.classList.add('lit');
  const view=$('sentence');
  if(word.offsetTop<view.scrollTop||word.offsetTop+word.offsetHeight>view.scrollTop+view.clientHeight)
    view.scrollTop=Math.max(0,word.offsetTop-view.clientHeight*.36);
}
function syncWord(){
  if(!state.book||!state.follow)return;
  const p=state.book.pages[state.page],t=audio.currentTime-p.audio[0],times=p.wordTimes;
  if(!times?.length)return;
  let lo=state.follow.first,hi=state.follow.last;
  while(lo<hi){
    const m=(lo+hi+1)>>1;
    if(times[m][0]<=t)lo=m;else hi=m-1;
  }
  illuminate(lo);
}
function stopPlayback() {
  ++serial;resumeClip=null;waiting=null;state.follow=null;
  stopWordAudio();
  echoTurn=null;
  echoHint();
  clearTimeout(autoTimer);
  cancelAnimationFrame(state.raf);
  state.raf = 0;
  state.stopAt = null;
  state.rangeB = null;
  state.rangeDone = null;
  clearPendingMeta();
  audio.pause();
  clearHighlights();
  setPlayIcon(false);
}
function stopAuto() { fillQueue=null;state.autoRun = false; stopPlayback(); }

function clearHighlights() {
  activeIndex=-1;
  document.querySelectorAll('.lit').forEach((n) => n.classList.remove('lit'));
  document.querySelectorAll('.sentence .w.on').forEach((n) => n.classList.remove('on'));
}

function setPlayIcon(on) {
  $('btnPlay').classList.remove('wait');
  $('btnPlay').setAttribute('aria-label',on?'暂停':resumeClip?'继续播放':'播放');
  $('playIcon').innerHTML = on
    ? '<rect x="7" y="5" width="4.6" height="14" rx="1.6"/><rect x="13.4" y="5" width="4.6" height="14" rx="1.6"/>'
    : '<path d="M8 5 L19 12 L8 19 Z"/>';
}

/** 播放 [a,b]；结束（或被打断）时回调 done。 */
function playRange(a, b, done, follow=null) {
  const token=++serial;
  resumeClip=null;
  state.rangeStart=a;
  state.follow=follow;
  setPlayIcon(true);
  cancelAnimationFrame(state.raf);
  clearPendingMeta();
  // 音频没加载成功时不要进入"等元数据"分支：那个事件永远不会来，
  // 结果是高亮和播放键永久卡住（点词亮着但没声音，播放键显示成暂停）。
  // 注意只能用 failed/none：loading 时必须继续排队等 audioReady，
  // 否则弱网首屏点词会被误判成"音频不可用"而丢失。
  if (state.audioStatus === 'failed' || state.audioStatus === 'none') {
    state.stopAt = null;
    state.rangeB = null;
    state.rangeDone = null;
    clearHighlights();
    setPlayIcon(false);
    endComparison();
    toast(state.audioIssue||'这本书的音频不可用');
    return;
  }
  state.stopAt = b;
  state.rangeB = b;
  state.rangeDone = done || null;
  audioReady.then(() => {
    if(token!==serial)return;
    if (state.audioStatus === 'failed') { endComparison(); stopAuto(); return; }
    if (token!==serial || state.stopAt !== b) return;                  // 期间又被别的点击打断
    const start = () => {
      // 元数据晚到时可能已经翻页/换词了，这里必须再确认一次，
      // 否则会在翻页之后突然开始播，而且没有任何停止条件
      if (token!==serial || state.stopAt !== b) return;
      applyRate();
      try { audio.currentTime = a; } catch { /* ignore */ }
      audio.play().then(()=>{if(token===serial)markReading()}).catch(e => { if (token===serial && e.name !== 'AbortError' && state.stopAt === b) { endComparison(); stopAuto(); if(bookReview)pauseReview(); toast('再点一次试试'); } });
      state.raf = requestAnimationFrame(tick);
    };
    const tick = () => {
      if (token!==serial || state.stopAt !== b) return;
      if (audio.seeking) {state.raf=requestAnimationFrame(tick);return}
      if (audio.currentTime >= b || audio.ended) { finishRange(); return; }
      syncWord();
      state.raf = requestAnimationFrame(tick);
    };
    if (audio.readyState >= 1) start();
    else {
      pendingMeta = start;
      audio.addEventListener('loadedmetadata', start, { once: true });
    }
  });
}

// 切后台/锁屏时立刻停：既不打扰别人，也避免回来时状态错乱
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    suspendReading();
  } else {
    resumeReading();
  }
});

function hideFinish(){
  reportVersion++;
  $('finished').hidden=true;
  $('reader').inert=false;
}
function finishBook(){
  if(!state.book||state.page!==state.book.pageCount-1)return;
  stopAuto();setLoop(false);cancelPractice();
  state.complete=true;
  markReading(true);logTime();lastTick=0;
  showReport(true);
}
$('again').onclick=()=>{hideFinish();showPage(0)};
$('home').onclick=closeBook;
function setLoop(on){
  state.loop=on;
  $('repeat').setAttribute('aria-pressed',String(on));
  $('repeat').textContent=on?'停止循环':'单句循环';
}
function selectLine(i,scroll=false){
  if(!lines[i]||rec.session)return;
  cancelPractice();
  selected=i;
  $('chooseLine').value=String(i);
  loadTake();
  if(scroll){
    const word=$('sentence').children[lines[i].first];
    if(word)$('sentence').scrollTop=Math.max(0,word.offsetTop-12);
  }
}
function advance(){
  if(!state.autoRun)return;
  if(state.page+1===state.book.pageCount){finishBook();return}
  if(!autoPage){stopAuto();toast('本页读完，点右箭头翻页');return}
  waitFor(650,()=>{if(state.autoRun)showPage(state.page+1,true)});
}
function startMode(){
  if(state.mode==='echo' && !$('repeat').disabled) practiceLine();
  else playSentence();
}
let autoPage=true,autoRecord=true,echoTurn=null;
function echoHint(text){
  $('echoGuide').hidden=state.mode!=='echo';
  $('reader').classList.toggle('echoing',state.mode==='echo'&&!bookReview);
  $('reader').classList.toggle('capturing',state.rec==='recording');
  $('echoStep').textContent=text || (autoRecord?(practicePrefs.replay?'点播放 · 听一句、录一句、回听':'点播放 · 听一句、录一句'):'点播放 · 听一句，自己跟读');
  $('echoStep').classList.toggle('recording',!!echoTurn&&state.rec==='recording');
}
$('autoPage').onclick=()=>{
  autoPage=!autoPage;
  $('autoPage').setAttribute('aria-pressed',String(autoPage));
  savePractice();
};
$('echoRecord').onclick=()=>{
  if(!allowOriginal())return;
  stopAuto();setLoop(false);
  autoRecord=!autoRecord;
  savePractice();
  echoHint();
};
function nextLine(){
  if(fillQueue){advanceFill();return}
  if(state.loop){practiceLine();return}
  if(!state.autoRun)return;
  if(!practicePrefs.next){stopAuto();echoHint('点下一句，或再读一次');return}
  if(selected+1===lines.length){advance();return}
  selectLine(selected+1,true);
  practiceLine();
}
function practiceLine(pass=1){
  if(!state.book||!allowOriginal())return;
  const p=state.book.pages[state.page],line=lines[selected];
  if(!p.audio)return;
  const base=p.audio[0];
  const guided=state.mode==='echo'&&(autoRecord||fillQueue!==null)&&state.autoRun;
  echoHint((fillQueue?'补读 · ':'')+'听原音 '+pass+' / '+practicePrefs.count+(guided?' · 听完自动录音':''));
  illuminate(line.first);
  playRange(base+line.start,base+line.end,()=>{
    if(pass<practicePrefs.count){waitFor(380,()=>practiceLine(pass+1));return}
    if(!state.loop && !state.autoRun){echoHint();return}
    const seconds=practiceSeconds((line.end-line.start)/audio.playbackRate);
    const delay=seconds*1000;
    if(guided){
      echoHint('准备跟读');
      waitFor(350,()=>{
        if(!state.autoRun||document.hidden||rec.session)return;
        echoTurn={seconds,fill:!!fillQueue};
        echoHint('正在准备麦克风');
        setPlayIcon(true);
        recToggle(echoTurn);
      });
    }else{
      echoHint('轮到你了 · 跟着读一遍');
      waitFor(delay,nextLine,true);
    }
  },line);
}
function playSentence(){
  if(!state.book||!allowOriginal())return;
  const p=state.book.pages[state.page];
  const running=state.autoRun;
  stopPlayback();
  if(!p.audio||!pageWords(p).length){
    if(running)waitFor(3200,advance);
    else toast(p.audio?'这一页只有图画':'本页没有原音，可以自己录音');
    return;
  }
  if (p.wordTimes?.length) illuminate(0);
  else for(const w of $('sentence').children)w.classList.add('on');
  playRange(p.audio[0],p.audio[1],()=>{
    if(state.autoRun)advance();
  },{first:0,last:pageWords(p).length-1});
}
function tapWord(k){
  if(!state.book||rec.session||bookReview)return;
  const index=lines.findIndex(l=>k>=l.first&&k<=l.last);
  if(index<0)return;
  stopAuto();setLoop(false);
  if(index!==selected||state.rec==='playing')selectLine(index);
  playWord(k);
}
let wordPlayer=null;
function stopWordAudio(){
  if($('toast').textContent.endsWith(' · 合成发音'))$('toast').classList.remove('show');
  if(!wordPlayer)return;
  const player=wordPlayer;
  wordPlayer=null;
  player.onended=player.onerror=null;
  player.pause();
  URL.revokeObjectURL(player.src);
  player.removeAttribute('src');
}
async function playIsolatedWord(id,k,original) {
  const token=serial;
  const fallback=()=>{
    if(serial!==token)return;
    stopWordAudio();
    original();
  };
  try{
    const response=await fetch('words/'+id+'.wav');
    if(response.status>=400)throw Error('missing word');
    const bytes=await response.arrayBuffer();
    if(token!==serial)return;
    if(bytes.byteLength<512)throw Error('empty word');
    const player=wordPlayer=new Audio();
    player.onended=()=>{if(token===serial){stopWordAudio();clearHighlights()}};
    player.onerror=fallback;
    player.src=URL.createObjectURL(new Blob([bytes],{type:'audio/wav'}));
    player.playbackRate=Math.min(1,audio.playbackRate);
    await player.play();
    if(token===serial){
      markReading();
      toast(pageWords(state.book.pages[state.page])[k]+' · 合成发音');
    }
  }catch{fallback()}
}
function playWord(k){
  if(!state.book||bookReview||!allowOriginal())return;
  stopAuto();setLoop(false);
  const p=state.book.pages[state.page];
  const cut=window.wordCuts?.[state.book.id]?.[state.page]?.[k];
  const edge=p.wordTimes?.[k];
  if(!p.audio||(!cut&&!edge)){toast('这个词暂时没有独立发音');return}
  illuminate(k);
  const play=(from,to)=>playRange(p.audio[0]+from,p.audio[0]+to,clearHighlights,{first:k,last:k});
  if(Number.isInteger(cut))return playIsolatedWord(cut,k,()=>{
    if(edge)play(...edge);
    else{clearHighlights();toast('这个词暂时没有独立发音')}
  });
  if(Array.isArray(cut))return play(cut[0]/1000,cut[1]/1000);
  play(...edge);
}
$('btnBack').onclick=closeBook;
$('btnPrev').onclick=()=>{if(state.book&&state.page>0)showPage(state.page-1)};
$('btnNext').onclick=()=>{
  if(!state.book)return;
  if(state.page===state.book.pageCount-1)finishBook();
  else showPage(state.page+1);
};
$('btnReplay').onclick=()=>{
  if(rec.session)return;
  if(state.mode==='echo')return playOriginal(false);
  stopAuto();setLoop(false);playSentence();
};
$('btnLine').onclick=()=>playOriginal(false);
$('repeat').onclick=()=>{
  if(!state.book||!allowOriginal())return;
  const on=!state.loop;
  stopAuto();setLoop(on);
  if(on)practiceLine();
};
for(const button of document.querySelectorAll('[data-mode]')){
  button.onclick=()=>{
    if(!allowOriginal())return;
    stopAuto();setLoop(false);
    state.mode=button.dataset.mode;
    echoHint();updateLineUI();
    requestAnimationFrame(()=>{if(state.book)layoutOverlay(state.book.pages[state.page])});
    for(const node of document.querySelectorAll('[data-mode]'))node.setAttribute('aria-pressed',String(node===button));
    toast({listen:'按播放键听读',echo:autoRecord?'按播放键开始逐句录音，回听后自动继续':'听完原音，留出时间跟读',tap:'点单词听发音，按播放键只听本页'}[state.mode]);
  };
}
$('btnPlay').onclick=()=>{
  if(echoTurn){
    stopAuto();setLoop(false);
    cancelPractice();loadTake();
    toast('跟读已停止');return;
  }
  if(!state.book||!allowOriginal())return;
  if(waiting||state.stopAt!==null){pauseClip();return}
  if(resumeClip){const go=resumeClip;resumeClip=null;go();return}
  state.autoRun=state.mode!=='tap';
  startMode();
};

const journalKey = 'gk-journal-v1';
function dayKey(d) {
  return [d.getFullYear(), d.getMonth()+1, d.getDate()].map(v => String(v).padStart(2,'0')).join('-');
}
function readJournal() {
  try { return JSON.parse(localStorage.getItem(journalKey)) || {}; } catch { return {}; }
}
let lastTick = 0;
function logTime(start = false) {
  const now = Date.now();
  const book = state.book;
  if (bookReview||!book || (start && document.hidden) || (!lastTick && !start)) return;
  // Split an active interval at local midnight. Ignore long gaps after sleep.
  let from = !start && now >= lastTick && now-lastTick < 30000 ? lastTick : now;
  lastTick = now;
  const days = readJournal();
  do {
    const d = new Date(from);
    const key = dayKey(d);
    const until = Math.min(now, d.setHours(24,0,0,0));
    const day = days[key] || (days[key] = {});
    const entry = day[book.id] || (day[book.id] = {ms:0, seenPages:[]});
    // A bookmark can move backwards. Keep the distinct pages for this book/day
    // independently of both the last position and the completed flag.
    if (!Array.isArray(entry.seenPages)) {
      entry.seenPages = Number.isInteger(entry.page) ? [entry.page] : [];
      entry.partialPages = true;
    }
    if (!entry.seenPages.includes(state.page)) entry.seenPages.push(state.page);
    entry.ms = (entry.ms || 0) + until-from;
    entry.page = state.page;
    entry.done = !!(entry.done || (state.complete && key===state.readingDay));
    entry.finishedHere=state.complete && key===state.readingDay;
    entry.time = until;
    from = until;
  } while (from < now);
  try { localStorage.setItem(journalKey, JSON.stringify(days)); }
  catch { toast('阅读历史保存失败，请检查可用空间'); }
}
let historyDayShown = '';
setInterval(() => {
  if (document.hidden) return;
  if (state.book) logTime();
  else if (state.filter==='history' && historyDayShown!==todayKey()) renderHistory();
}, 5000);
function suspendReading() {
  if(bookReview)pauseReview();
  logTime();
  lastTick = 0;
  cancelPractice();
  stopAuto();
  setLoop(false);
}
function resumeReading() {
  if (state.book) {
    if (bookReview||!$('prefs').hidden||!$('finished').hidden) return;
    if (state.readingDay !== todayKey()) {
      showPage(0);
      return;
    }
    logTime(true);
    loadTake();
  } else if (state.manifest.length) renderGrid();
}
window.addEventListener('pagehide', suspendReading);
window.addEventListener('pageshow', e => { if (e.persisted) resumeReading(); });

function readingDuration(ms) {
  const seconds=Math.floor(ms/1000);
  if (!seconds) return ms>0 ? '不到 1 秒' : '0 秒';
  const h=Math.floor(seconds/3600), m=Math.floor(seconds/60)%60, s=seconds%60;
  return [h && h+' 小时',m && m+' 分',s && s+' 秒'].filter(Boolean).join(' ');
}
function readingPages(entries) {
  let count=0, partial=false;
  for (const entry of entries) {
    if (!Array.isArray(entry.seenPages)) {
      partial=true;
      continue;
    }
    count+=entry.seenPages.length;
    if (entry.partialPages) partial=true;
  }
  if (!count && partial) return '页数未记录';
  return (partial?'至少 ':'')+count+' 页';
}
function renderHistory() {
  const days = readJournal(), grid = $('grid');
  grid.classList.add('journal');
  historyDayShown=todayKey();
  const midnight = Date.parse(historyDayShown);
  const books = new Map(state.manifest.map(b => [b.id,b]));
  grid.innerHTML = Object.keys(days).sort().reverse().map(key => {
    const ago = (midnight-Date.parse(key))/86400000;
    const label = ['今天','昨天','前天','3 天前','4 天前','5 天前','6 天前','一周前'][ago] || '';
    const entries = Object.entries(days[key]).filter(([id]) => books.has(id)).sort((a,b)=>b[1].time-a[1].time);
    if (!entries.length) return '';
    const records=entries.map(([,v])=>v);
    const time=readingDuration(records.reduce((sum,v)=>sum+(v.ms||0),0));
    const recent=ago>=0 && ago<3;
    const date=label ? `${label} <small>${key}</small>` : key;
    const heading=`<h2 class="${recent?'recent':'summary'}"><strong>${date}</strong>
      <span>${entries.length} 本 · ${readingPages(records)} · ${time}</span></h2>`;
    // Older entries remain intact for upgrades and the series manager.
    if (!recent) return heading;
    return heading+entries.map(([id,v]) => {
        const b = books.get(id);
        return `<button data-id="${id}" data-day="${key}"><img loading="lazy" src="${LIB+b.cover}" alt="">
          <span class="history-book"><b>${b.series} ${b.no} · ${b.title}</b>
          <small>${v.done?'已读完':'读到第 '+(v.page+1)+' 页'}${v.practice?.length?' · 跟读 '+v.practice.length+' / '+v.lineTotal+' 句':''}</small></span>
          <span class="history-stats">${readingPages([v])} · ${readingDuration(v.ms||0)}</span>
          <i aria-hidden="true">›</i></button>`;
      }).join('');
  }).join('') || '<p>还没有阅读记录，去书架挑一本书吧。</p>';
  grid.onclick = e => {
    const row = e.target.closest('button[data-id]');
    if (row) openBook(row.dataset.id, row.dataset.day);
  };
}

// Each selection owns its own recording, permission request and playback.
const rec = { player: new Audio(), key: '', url: '', session: null, revision: 0 };
// A suspended WebView may lose its IndexedDB connection. Never reuse a
// rejected open, a closed connection, or a pending request past its deadline.
let voiceConnection;
function dropVoiceDB(connection) {
  if (voiceConnection===connection) voiceConnection=null;
  connection.db?.close();
}
function openVoiceDB() {
  if (voiceConnection) return voiceConnection;
  const connection={};
  connection.ready=new Promise((resolve,reject)=>{
    const req=indexedDB.open('gk-voice');
    const timer=setTimeout(()=>reject(new DOMException('Voice open','TimeoutError')),2000);
    req.onupgradeneeded=()=>{
      if (!req.result.objectStoreNames.contains('takes')) req.result.createObjectStore('takes');
    };
    req.onerror=()=>{clearTimeout(timer);reject(req.error)};
    req.onsuccess=()=>{
      clearTimeout(timer);
      const db=connection.db=req.result;
      if (voiceConnection!==connection) {db.close();return}
      db.onversionchange=db.onclose=()=>dropVoiceDB(connection);
      resolve(db);
    };
  });
  return voiceConnection=connection;
}
async function voiceDB(key,value,retry=true) {
  const connection=openVoiceDB();
  try {
    const db=await connection.ready;
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction('takes',value?'readwrite':'readonly');
      const store=tx.objectStore('takes');
      const req=value?store.put(value,key):store.get(key);
      const timer=setTimeout(()=>{
        try { tx.abort(); } catch {}
        reject(new DOMException('Voice transaction','TimeoutError'));
      },2000);
      tx.oncomplete=()=>{clearTimeout(timer);resolve(req.result)};
      tx.onabort=()=>{clearTimeout(timer);reject(tx.error || req.error || new Error('Voice aborted'))};
    });
  } catch (e) {
    dropVoiceDB(connection);
    if (retry && !['TimeoutError','QuotaExceededError'].includes(e?.name)) {
      return voiceDB(key,value,false);
    }
    throw e;
  }
}

// Keep a bounded reserve for short takes when IndexedDB is unavailable.
// Never evict an existing take or use the space reserved for the journal.
const voicePrefix='gk-take-v1:';
function reserveTake(name,value) {
  const bytes=new Uint8Array(value.bytes);
  let raw='';
  for (let i=0;i<bytes.length;i+=8192) raw+=String.fromCharCode(...bytes.subarray(i,i+8192));
  const text=JSON.stringify({type:value.type,audio:btoa(raw)});
  let voices=name.length+text.length, total=voices;
  for (let i=0;i<localStorage.length;i++) {
    const k=localStorage.key(i);
    if (!k || k===name) continue;
    const size=k.length+(localStorage.getItem(k)||'').length;
    if (k.startsWith(voicePrefix)) voices+=size;
    total+=size;
  }
  if (voices>1000000 || total>2000000) throw new DOMException('Voice reserve','QuotaExceededError');
  localStorage.setItem(name,text);
}
const voiceWrites=new Map();
function saveTake(key,value,migrating=false) {
  // A detached recording and a new take can finish on the same sentence.
  const pending=voiceWrites.get(key) || Promise.resolve();
  const write=pending.catch(()=>{}).then(async()=>{
    const name=voicePrefix+key;
    try { await voiceDB(key,value); }
    catch {
      if (!migrating) reserveTake(name,value);
      return;
    }
    try { localStorage.removeItem(name); } catch {}
  }).finally(()=>{if(voiceWrites.get(key)===write)voiceWrites.delete(key)});
  voiceWrites.set(key,write);
  return write;
}
async function readTake(key) {
  if (voiceWrites.has(key)) await voiceWrites.get(key);
  // A reserve copy supersedes a previous recording of the same sentence.
  try {
    const raw=localStorage.getItem(voicePrefix+key);
    if (raw) {
      const {type,audio}=JSON.parse(raw);
      const value={type,bytes:Uint8Array.from(atob(audio),c=>c.charCodeAt(0)).buffer};
      // Keep the reserve copy until the main database commits the take.
      saveTake(key,value,true).catch(()=>{});
      return value;
    }
  } catch { /* Independent stores: still try the main database. */ }
  return voiceDB(key);
}

let lines = [], selected = 0;
function splitLines(p) {
  const words = pageWords(p),lines=[];
  let first = 0;
  words.forEach((word,i) => {
    const attribution = /[!?]["”]$/.test(word) && /^[A-Z][a-z]+$/.test(words[i+1]||'') &&
      /^(said|says|asked|asks|cried|shouted|replied)\.$/i.test(words[i+2]||'');
    if (i+1 < words.length && (attribution || !/[.!?]["'”’)]*$/.test(word) ||
        /^(Mr|Mrs|Ms|Dr|St)\.$/i.test(word) || /^["'”’]*[a-z]/.test(words[i+1]))) return;
    lines.push({first,last:i,text:words.slice(first,i+1).join(' ')});
    first = i+1;
  });
  return lines;
}
function preparePractice(p) {
  const words=pageWords(p);
  lines=splitLines(p);
  $('repeat').disabled=!words.length || !p.audio;
  if (!lines.length) lines.push({first:0,last:0,text:'本页'});
  const chooser = $('chooseLine');
  chooser.hidden = lines.length === 1;
  $('btnLine').hidden = chooser.hidden || $('btnReplay').disabled;
  const label = p.narration === 'synthetic' ? '补录' : '原音';
  $('btnLine').textContent = label;
  $('btnReplay').setAttribute('aria-label', '播放整页' + label);
  $('replayLabel').textContent = chooser.hidden ? label : '整页';
  chooser.replaceChildren(...lines.map((line,i) => new Option('第 '+(i+1)+' 句 · '+line.text,i)));
  selected = 0;
  const times = p.wordTimes;
  const timed = times && times.length === words.length && times.every(t=>t && Number.isFinite(t[0]+t[1]));
  const duration = p.audio ? p.audio[1]-p.audio[0] : 0;
  const cuts = [0];
  for (const line of lines.slice(1)) {
    const k = line.first;
    const mid = timed ? (times[k-1][1]+times[k][0])/2 : 0;
    cuts.push(mid > cuts[cuts.length-1] && mid < duration ? mid : duration*k/words.length);
  }
  cuts.push(duration);
  lines.forEach((line,i) => {
    line.start = cuts[i];
    line.end = cuts[i+1];
  });
  if (!timed && lines.length > 1 && duration) refinePauses(lines,p);
  loadTake();
}

// For pages without word alignment, prefer nearby speech pauses to a word-count cut.
let decodedBook, decoded;
async function refinePauses(group,p) {
  try {
    const book = state.book;
    await Promise.resolve(); // openBook assigns audioReady after rendering
    await audioReady;
    if (book !== state.book || lines !== group) return;
    if (decodedBook !== book) {
      decodedBook = book;
      const ctx = new OfflineAudioContext(1,1,16000);
      decoded = fetch(audio.src).then(r=>r.arrayBuffer()).then(bytes=>ctx.decodeAudioData(bytes));
    }
    const data = (await decoded).getChannelData(0);
    if (lines !== group) return;
    for (let i=1;i<group.length;i++) {
      const prev = group[i-1], cur = group[i];
      const span = Math.min(1.8,(cur.end-cur.start)*.55,(cur.start-prev.start)*.55);
      let best = Infinity, cut = cur.start;
      for (let dt=-span;dt<=span;dt+=.02) {
        const center = Math.round((p.audio[0]+cur.start+dt)*16000);
        let energy = 0;
        for (let j=center-1600;j<center+1600;j+=4) energy += data[j]*data[j];
        const score = Math.log(energy+.0001)+3*dt*dt;
        if (score < best) { best = score; cut = cur.start+dt; }
      }
      prev.end = cur.start = cut;
    }
  } catch { /* Keep proportional bounds if decoding is unavailable. */ }
}
$('chooseLine').onchange = e => {
  if(rec.session)return;
  stopAuto();setLoop(false);selectLine(Number(e.target.value),true);
};
function setTake(blob) {
  rec.player.pause();
  rec.player.removeAttribute('src');
  if (rec.url) URL.revokeObjectURL(rec.url);
  rec.url = blob ? URL.createObjectURL(blob) : '';
  if (rec.url) rec.player.src = rec.url;
  renderPractice();
}
async function loadTake() {
  const rev = ++rec.revision;
  const line = lines[selected];
  rec.key = takeKey(state.book,state.page,selected,line);
  setTake(null);
  [...$('sentence').children].forEach((w,i) =>
    w.classList.toggle('chosen',lines.length>1 && i>=line.first && i<=line.last));
  updateLineUI();
  if(bookReview)return;
  try {
    const data = await readTake(rec.key);
    // A pending permission prompt may be cancelled. Keep the previous take
    // available underneath it. A successful replacement increments revision.
    if (rec.revision === rev && data) setTake(new Blob([data.bytes],{type:data.type}));
  } catch (e) {
    // Automatic page/line selection is not a failed recording.
    console.warn('录音读取失败',e?.name);
  }
}

function renderPractice(mode = state.rec) {
  state.rec = mode;
  const busy = ['recording','asking','saving'].includes(mode);
  const mic = $('btnMic');
  mic.classList.toggle('rec-on',mode==='recording');
  mic.disabled = mode==='saving';
  $('micLabel').textContent = ({asking:'取消',saving:'保存中',recording:'停止'})[mode] || (rec.url?'重录':'录音');
  mic.setAttribute('aria-label',$('micLabel').textContent);
  $('btnMine').disabled = busy || !rec.url;
  $('btnCompare').disabled = busy || !rec.url || $('btnReplay').disabled;
  $('btnMine').textContent = mode==='playing'?'停止回放':'我的录音';
  $('btnCompare').textContent = mode==='comparing'?'停止'+$('btnLine').textContent:'对比';
  $('btnMine').classList.toggle('active',mode==='playing');
  $('btnCompare').classList.toggle('active',mode==='comparing');
  $('chooseLine').disabled = busy;
  updateLineUI();
}
function releaseSession(s) {
  clearInterval(s.timer);
  if (s.mr && s.mr.state==='recording') {
    s.duration=performance.now()-s.start;
    if(s.save&&!s.settled){
      const pending=new Promise(resolve=>{s.settled=resolve});
      captureWrites.add(pending);
      pending.then(()=>captureWrites.delete(pending));
    }
    s.mr.stop();
  }
  if (s.stream) s.stream.getTracks().forEach(t=>t.stop());
}
function cancelPractice() {
  rec.revision++;
  const s = rec.session;
  rec.session = null;
  if(s && !s.save){
    if(!s.turn && s.mr?.state==='recording' && performance.now()-s.start>=350) {
      s.save=true;s.detached=true;
    }
    releaseSession(s);
  }
  setTake(null);
  renderPractice('idle');
}
function endComparison() {
  if (state.rec==='comparing') renderPractice('idle');
}
function allowOriginal() {
  if (rec.session) { toast('请先结束录音'); return false; }
  rec.player.pause();
  renderPractice('idle');
  return true;
}
function playOriginal(compare,pass=1) {
  if (!state.book || rec.session) return;
  const wasComparing = state.rec==='comparing';
  stopAuto();setLoop(false);
  allowOriginal();
  if (compare && wasComparing) return;
  const line = lines[selected], p = state.book.pages[state.page];
  if (!p.audio) return;
  if (compare) renderPractice('comparing');
  illuminate(line.first);
  playRange(p.audio[0]+line.start,p.audio[0]+line.end,()=>{
    clearHighlights();
    if (compare && state.rec==='comparing') playMine();
    else if(!compare&&pass<practicePrefs.count)waitFor(380,()=>playOriginal(false,pass+1));
  },line);
}
function playMine(turn=null) {
  if (!rec.url || rec.session) return;
  if(!turn){stopAuto();setLoop(false)}
  else echoHint('听听自己的声音');
  rec.player.pause();
  if (state.rec==='playing') { renderPractice('idle'); return; }
  rec.player.currentTime = 0;
  renderPractice('playing');
  const rev = rec.revision;
  rec.player.play().then(()=>{
    if(rev===rec.revision)markReading();
  }).catch(e=>{
    if (rev===rec.revision && e.name!=='AbortError') {
      if(turn)stopAuto();
      renderPractice('idle');
      toast('请点「我的录音」再听一次');
    }
  });
}
rec.player.onended = () => {
  if(state.rec!=='playing')return;
  renderPractice('idle');
  if(echoTurn&&state.autoRun){
    finishTurn(echoTurn);
  }
};
rec.player.onerror=()=>{
  if(!rec.url||!rec.player.error||state.rec!=='playing')return;
  stopAuto();renderPractice('idle');toast('回放失败，请重新录音');
};

// Only reject confirmed digital silence. A platform may play a recording
// even if its offline decoder cannot read that container.
async function silentTake(bytes) {
  let timer;
  try {
    const ctx=new OfflineAudioContext(1,1,16000);
    const clip=await Promise.race([
      ctx.decodeAudioData(bytes.slice(0)),
      new Promise(resolve=>{timer=setTimeout(resolve,1500)})
    ]);
    if (!clip) return false;
    for (let c=0;c<clip.numberOfChannels;c++) {
      if (clip.getChannelData(c).some(sample=>Math.abs(sample)>0.00001)) return false;
    }
    return true;
  } catch { return false; }
  finally { clearTimeout(timer); }
}
let takeNumber=0;
const latestTake=new Map();
async function recToggle(turn=null) {
  if (rec.session) {
    const s = rec.session;
    if (state.rec==='asking') {
      if(s.turn)stopAuto();
      rec.session = null;
      renderPractice('idle');
    } else if (state.rec==='recording') {
      s.save = true;
      if(s.turn)echoHint('正在保存');
      renderPractice('saving');
      releaseSession(s);
    }
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    if(turn)stopAuto();
    toast('无法使用麦克风，请检查系统版本和录音权限');
    return;
  }
  if(!turn){stopAuto();setLoop(false)}
  rec.player.pause();
  const s = {key:rec.key, chunks:[],number:++takeNumber,turn,book:state.book,page:state.page,line:selected,day:todayKey()};
  rec.session = s;
  renderPractice('asking');
  const fail = msg => {
    if (rec.session!==s) return;
    rec.session = null;
    if(turn)stopAuto();
    releaseSession(s);
    renderPractice('idle');
    toast(msg);
  };
  try {
    s.stream = await navigator.mediaDevices.getUserMedia({audio:true});
    if (rec.session!==s) { releaseSession(s); return; }
    const mimeType = ['audio/mp4','audio/webm;codecs=opus','audio/webm'].find(t=>MediaRecorder.isTypeSupported?.(t));
    const mr = s.mr = new MediaRecorder(s.stream,mimeType?{mimeType}:undefined);
    mr.ondataavailable = e=>{ if (e.data.size) s.chunks.push(e.data); };
    mr.onerror = () => { s.save = false; fail('录音中断，请重试'); };
    mr.onstop = async () => {
      try {
      releaseSession(s);
      if (!s.save || !(s.duration>=350)) return fail('录音太短或已中断，请重录');
      const blob = new Blob(s.chunks,{type:mr.mimeType || s.chunks[0]?.type});
      if (blob.size<256) return fail('没有录到声音，请重录');
      try {
        const bytes = await blob.arrayBuffer();
        if (await silentTake(bytes)) return fail('没有录到声音，请重录');
        // Stopping and encoding can finish out of order after a quick return
        // to the same sentence. Only a newer valid recording may replace it.
        if (latestTake.get(s.key)>s.number) return;
        latestTake.set(s.key,s.number);
        await saveTake(s.key,{bytes,type:blob.type});
        notePractice(s);
        if(turn)turn.saved=true;
        if(s.detached && state.book && !document.hidden)toast('上一句录音已保存');
        if (rec.session!==s && !rec.session && rec.key===s.key && state.book && !document.hidden) loadTake();
      } catch {
        toast(rec.session===s?'录音未保存，请在离开本句前回听':'上一句录音未保存');
      }
      if (rec.session!==s) return;
      rec.session = null;
      rec.revision++;
      setTake(blob);
      if(turn&&!practicePrefs.replay)finishTurn(turn);
      else playMine(turn);
      } finally { s.settled?.() }
    };
    mr.start();
    s.start = performance.now();
    markReading();renderPractice('recording');
    const countdown=()=>{
      const seconds = Math.floor((performance.now()-s.start)/1000);
      const remaining=(turn?.seconds||30)-seconds;
      if(turn)echoHint('轮到你读 · 还剩 '+Math.max(0,remaining)+' 秒');
      $('micLabel').textContent = turn?'读好了':'停止 '+seconds+'s';
      if (remaining<=0) recToggle();
    };
    countdown();s.timer=setInterval(countdown,200);
  } catch (e) {
    fail(e.name==='NotAllowedError'?'请在设置中允许使用麦克风':'麦克风启动失败，请重试');
  }
}
$('btnMic').onclick = ()=>recToggle();
$('btnMine').onclick = ()=>playMine();
$('btnCompare').onclick = () => playOriginal(true);

$('sentence').onclick = (e) => {
  const w = e.target.closest('.w');
  if (w) tapWord(+w.dataset.k); else if(state.mode!=='echo'&&!rec.session&&!bookReview){stopAuto();setLoop(false);playSentence();}
};
$('btnRate').onclick = () => {
  const i = RATES.indexOf(state.rate);
  const auto=audio.playbackRate===.85;
  state.rate = auto?1:RATES[(i + 1) % RATES.length];
  manualRate=true;localStorage.setItem('gk-rate-choice','fixed');
  localStorage.setItem('gk-rate', String(state.rate));
  applyRate();
  toast(`语速 ${state.rate}×`);
};

let zoom=1, shiftX=0,shiftY=0,gesture=null,ignoreTapUntil=0,lastTouch=null;
const stage=$('stage');
function transformPage(scale,x,y){
  zoom=Math.max(1,Math.min(4,scale));
  const limit=(value,range)=>Math.max(-range,Math.min(range,value));
  shiftX=limit(x,Math.max(0,($('pageImg').offsetWidth*zoom-stage.clientWidth)/2));
  shiftY=limit(y,Math.max(0,($('pageImg').offsetHeight*zoom-stage.clientHeight)/2));
  $('paper').style.transform='translate('+shiftX+'px,'+shiftY+'px) scale('+zoom+')';
  $('resetZoom').hidden=zoom===1;
}
function resetZoom(){gesture=null;lastTouch=null;transformPage(1,0,0)}
$('resetZoom').onclick=resetZoom;
stage.ondblclick=resetZoom;
function position(t){
  const a=t[0],b=t[1]||a,r=stage.getBoundingClientRect();
  return {x:(a.clientX+b.clientX-r.left-r.right)/2,y:(a.clientY+b.clientY-r.top-r.bottom)/2,
    distance:Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY)};
}
function anchor(t){
  gesture={...position(t),zoom,shiftX,shiftY,moved:t.length>1};
}
stage.addEventListener('touchstart',e=>{
  if(e.target===$('resetZoom'))return;
  anchor(e.touches);
  if(e.touches.length>1){lastTouch=null;e.preventDefault()}
},{passive:false});
stage.addEventListener('touchmove',e=>{
  if(!gesture||(!gesture.distance && zoom===1))return;
  const a=gesture,b=position(e.touches);
  if(!a.moved&&Math.hypot(b.x-a.x,b.y-a.y)<5)return;
  a.moved=true;e.preventDefault();
  const z=Math.min(4,Math.max(1,a.distance?a.zoom*b.distance/a.distance:a.zoom));
  transformPage(z,b.x-(a.x-a.shiftX)*z/a.zoom,b.y-(a.y-a.shiftY)*z/a.zoom);
},{passive:false});
stage.addEventListener('touchend',e=>{
  if(!gesture)return;
  const now=performance.now();
  if(gesture.moved){
    ignoreTapUntil=now+320;lastTouch=null;
    if(e.cancelable)e.preventDefault();
  }else if(zoom>1&&lastTouch&&now-lastTouch.time<320&&Math.hypot(gesture.x-lastTouch.x,gesture.y-lastTouch.y)<30){
    e.preventDefault();ignoreTapUntil=now+320;resetZoom();return;
  }else lastTouch={...gesture,time:now};
  gesture=null;
  if(e.touches.length){anchor(e.touches);gesture.moved=true}
},{passive:false});
stage.addEventListener('touchcancel',()=>{gesture=null;lastTouch=null});
stage.addEventListener('click',e=>{
  if(performance.now()<ignoreTapUntil&&e.target!==$('resetZoom'))e.stopPropagation();
},true);

document.addEventListener('keydown', (e) => {
  if (!$('prefs').hidden) { if(e.key==='Escape')closePrefs();return; }
  if (!$('finished').hidden) { if(e.key==='Escape')returnFromReport();return; }
  if(bookReview){
    if(e.key==='Escape')endReview();
    if(e.key===' '){e.preventDefault();$('reviewPause').click()}
    return;
  }
  if (!$('manager').hidden) {
    if (e.key === 'Escape') clearing ? showMarkList() : closeManager();
    if (e.key === 'Tab') {
      const buttons = [...$('manager').querySelectorAll('button:enabled,input')].filter(b => b.offsetWidth);
      const first = buttons[0], last = buttons[buttons.length-1];
      if (document.activeElement === (e.shiftKey ? first : last)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    }
    return;
  }
  if (!state.book || $('reader').classList.contains('hidden')) return;
  if(e.target?.matches?.('button,select,input') && e.key===' ')return;
  if (e.key === 'ArrowLeft') $('btnPrev').click();
  else if (e.key === 'ArrowRight') $('btnNext').click();
  else if (e.key === ' ') { e.preventDefault(); $('btnPlay').click(); }
  else if (e.key === 'Escape') closeBook();
});

window.addEventListener('resize', () => {
  if (state.book) {resetZoom();layoutOverlay(state.book.pages[state.page]);}
});

/* ───────────────────── 路由 ───────────────────── */
function route() {
  // 系列代号可能是 GK/G1/G2 —— 第二位是数字，所以用 [A-Z0-9]{2}
  const m = (location.hash || '').match(/^#\/b\/([A-Z0-9]{2}-\d{3})$/);
  if (!m) return;
  const id = m[1];
  if (!state.manifest.some((b) => b.id === id)) return;
  if (state.book && state.book.id === id) return;
  openBook(id);
}
window.addEventListener('hashchange', route);

/* ───────────────────── 启动 ───────────────────── */
window.__GK = {
  state, audio, showPage, playWord, playSentence, openBook, getLib: () => LIB,
  get recPlayer() { return rec.player; }, recToggle,
  /** 测试用：把"点击坐标"解析成词序号（-1 表示没吸附到词） */
  snap: (px, py) => {
    const r = $('overlay').getBoundingClientRect();
    return nearestWord(px, py, r.width, r.height);
  },
  snapR: SNAP_R,
};

(async function boot() {
  if (new URLSearchParams(location.search).has('debug')) document.body.classList.add('debug');
  initRate();initBookTools();

  const base = await resolveLib();
  if (!base) {
    $('grid').innerHTML =
      '<p style="color:#968a7e;line-height:1.7">找不到 <code>library/</code>。<br>' +
      '请用 <code>python tools/serve.py</code> 打开本页面，不要直接双击 HTML。</p>';
    return;
  }
  LIB = base;

  try {
    const r = await fetch(`${LIB}manifest.json`);
    const data = await r.json();
  state.manifest = data.books;
  state.series = data.series || [];
  } catch {
    $('grid').innerHTML = '<p style="color:#968a7e">书架数据读取失败。</p>';
    return;
  }
  initMarks();
  renderTabs();
  renderGrid();
  window.__GK_READY__ = true;
  route();
})();
