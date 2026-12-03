const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
// Run: node scripts/test-site.cjs
// Optional: TEST_BROWSER_PATH points to a Chromium browser executable.
const root = path.resolve(__dirname, '..');
process.chdir(root);
const artifacts = path.join(root, 'node_modules', '.tmp-site-qa');
fs.mkdirSync(artifacts, {recursive:true});
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
for (const [, script] of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) new vm.Script(script);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const requests = [];
const server = http.createServer((req, res) => {
  let file;
  try { file = path.resolve(root, '.' + decodeURIComponent(new URL(req.url, 'http://localhost').pathname)); }
  catch { res.writeHead(400).end(); return; }
  if (file === root) file = path.join(root, 'index.html');
  requests.push(file);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404).end(); return;
  }
  const size = fs.statSync(file).size;
  const type = {'.html':'text/html; charset=utf-8','.mp4':'video/mp4','.webp':'image/webp','.woff2':'font/woff2','.png':'image/png','.jpg':'image/jpeg'}[path.extname(file).toLowerCase()] || 'application/octet-stream';
  let start = 0, end = size - 1;
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  if (range) { start = +range[1]; if (range[2]) end = Math.min(+range[2], end); }
  if (start >= size) { res.writeHead(416, {'Content-Range':`bytes */${size}`}).end(); return; }
  const headers = {'Content-Type':type,'Accept-Ranges':'bytes','Content-Length':end-start+1,'Cache-Control':'no-store'};
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  res.writeHead(range ? 206 : 200, headers);
  const stream = fs.createReadStream(file, {start, end});
  stream.pipe(res);
  res.on('close', () => stream.destroy());
});

(async () => {
  const executable = process.env.TEST_BROWSER_PATH || [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].find(file=>fs.existsSync(file));
  assert(executable && fs.existsSync(executable), 'Set TEST_BROWSER_PATH to a Chromium browser executable');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const browser = spawn(executable, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=9357', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync',
    `--user-data-dir=${path.join(artifacts, 'browser')}`, 'about:blank'
  ], {windowsHide:true, stdio:'ignore'});
  let ws;
  try {
    let tabs;
    for (let i = 0; i < 100; i++) {
      try { tabs = await fetch('http://127.0.0.1:9357/json').then(r => r.json()); if (tabs.some(t => t.type === 'page')) break; } catch {}
      await sleep(100);
    }
    assert(tabs, 'Chrome debugging available');
    ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {ws.onopen = resolve; ws.onerror = reject;});
    let id = 0;
    const pending = new Map(), errors = [];
    ws.onmessage = ({data}) => {
      const message = JSON.parse(data);
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails);
      if (message.id && pending.has(message.id)) {
        const callback = pending.get(message.id); pending.delete(message.id); clearTimeout(callback.timer);
        message.error ? callback.reject(new Error(JSON.stringify(message.error))) : callback.resolve(message.result);
      }
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const n = ++id;
      const timer = setTimeout(() => { pending.delete(n); reject(new Error(`Timeout: ${method}`)); }, 20000);
      pending.set(n, {resolve,reject,timer}); ws.send(JSON.stringify({id:n,method,params}));
    });
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', {expression,returnByValue:true,awaitPromise:true,userGesture:true});
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const until = async (expression, message) => {
      for (let i = 0; i < 150; i++) { if (await evaluate(expression)) return; await sleep(100); }
      throw new Error(`Timed out: ${message}: ${await evaluate('JSON.stringify([...document.querySelectorAll("#projectModal video")].map(v=>({src:v.src,ready:v.readyState,error:v.error?.message,time:v.currentTime,paused:v.paused})))')}`);
    };
    const v = 'document.querySelector("#projectModal video")';
    const q = 'document.querySelector(".video-quality-select")';
    const change = quality => evaluate(`${q}.value=${JSON.stringify(quality)}; ${q}.dispatchEvent(new Event('change'))`);
    await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
    await send('Network.setBlockedURLs', {urls:['*fonts.googleapis.com*','*fonts.gstatic.com*']});
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    await send('Page.navigate',{url:`http://127.0.0.1:${server.address().port}/`});
    await until('window._projectHintsReady', 'page ready');
    await evaluate('Object.defineProperty(navigator,"connection",{configurable:true,value:{downlink:10,effectiveType:"4g",saveData:false}}); localStorage.removeItem("video-quality"); setLanguage("th"); jumpToCategory("motion"); document.querySelector("#cat-motion").scrollIntoView({behavior:"instant"})');
    await sleep(500);
    assert.equal(requests.filter(file => file.endsWith('.mp4')).length, 0, 'No video downloads before hover or open');
    await evaluate('document.querySelector(\'.portrait[data-index="33"]\').dispatchEvent(new MouseEvent("mouseenter"))');
    await until('document.querySelector(\'.portrait[data-index="33"] video\').currentTime > 0', 'preview playing');
    assert(await evaluate('document.querySelector(\'.portrait[data-index="33"] video\').src.includes("/optimized/preview/")'));
    await evaluate('document.querySelector(\'.portrait[data-index="33"]\').click()');
    await until(`${v}?.readyState >= 3 && ${v}.currentTime > 0`, 'modal playing');
    assert.equal(await evaluate(`${q}.value`), '720p');
    assert(await evaluate('Array.from(document.querySelectorAll(".portrait video")).every(v=>v.paused&&!v.hasAttribute("src"))'));
    assert.equal(await evaluate('document.querySelector(".video-quality-label span").textContent'), 'ความคมชัด');
    await evaluate(`${v}.pause(); ${v}.currentTime=2; ${v}.playbackRate=1.25; ${v}.volume=0.35; ${v}.muted=true`);
    await until(`${v}.currentTime >= 1.99 && !${v}.seeking`, 'seek before switch');
    await change('480p');
    await until(`${v}.readyState>=3 && !${v}.seeking`, '480p ready');
    assert.equal(await evaluate(`${v}.paused`), true, 'paused state preserved');
    assert(Math.abs(await evaluate(`${v}.currentTime`) - 2) < 0.2, 'position preserved');
    assert.equal(await evaluate(`${v}.playbackRate`), 1.25);
    assert(Math.abs(await evaluate(`${v}.volume`) - 0.35) < 0.01);
    assert.equal(await evaluate(`${v}.muted`),true);
    await evaluate(`${v}.play()`);
    await change('original');
    await until(`${v}.readyState>=3 && !${v}.paused && ${v}.currentTime > 2`, 'original resumes');
    await evaluate(`${v}.pause(); ${v}.currentTime=3`);
    await change('720p'); await change('480p'); await change('720p');
    await until(`${v}.readyState>=3 && !${v}.seeking`, 'rapid switching');
    assert(Math.abs(await evaluate(`${v}.currentTime`) - 3) < 0.2, 'rapid changes preserve position');
    await evaluate('closeModal()');
    assert(await evaluate(`${v}.paused && !${v}.hasAttribute('src')`));
    await evaluate('openModal(37)');
    await until(`${v}.readyState>=3`, 'next video');
    assert.equal(await evaluate(`${q}.value`), '720p', 'quality preference remembered');
    const videoIndices = await evaluate('projectData.flatMap((project, index) => project.videoSrc ? [index] : [])');
    for (const index of videoIndices) {
      await evaluate(`openModal(${index})`);
      await until(`${v}.readyState>=3 && ${v}.videoWidth>0`, `video ${index} decodes`);
    }
    console.log(`PASS: all ${videoIndices.length} videos decode; no eager video requests; lightweight hover preview; quality choices; timeline/rate/volume/pause preserved; rapid switching; preference persisted; close cancels source.`);
    for (const width of [1440,768,390,320,667]) {
      await evaluate('closeModal(); localStorage.removeItem("video-quality")');
      await send('Emulation.setDeviceMetricsOverride',{width,height:width===667?375:width<=390?844:1000,deviceScaleFactor:1,mobile:width<=667});
      await evaluate(`openModal(${videoIndices.at(-1)})`); await until(`${v}.readyState>=3`, 'responsive playback');
      assert.equal(await evaluate(`${q}.value`),width<=768?'480p':'720p');
      const geometry=await evaluate(`(()=>{const p=document.querySelector('.video-player').getBoundingClientRect(),s=${q}.getBoundingClientRect(),m=document.querySelector('.modal-container').getBoundingClientRect();return {ok:s.left>=0&&s.right<=innerWidth&&s.bottom<=innerHeight&&m.bottom<=innerHeight&&p.left>=0, width:innerWidth,player:p.toJSON(),select:s.toJSON(),modal:m.toJSON()}})()`);
      assert(geometry.ok,JSON.stringify(geometry));
      assert(await evaluate('document.documentElement.scrollWidth<=innerWidth'));
      if(width!==768) {
        const shot=await send('Page.captureScreenshot',{format:'png'});
        fs.writeFileSync(path.join(artifacts, `video-${width}.png`),Buffer.from(shot.data,'base64'));
      }
    }
    await evaluate('closeModal(); localStorage.removeItem("video-quality"); setLanguage("en"); openModal(33)');
    await until(`${v}.readyState>=3`, 'English ready');
    assert.equal(await evaluate('document.querySelector(".video-quality-label span").textContent'), 'Quality');
    await send('Network.setBlockedURLs',{urls:['*/optimized/720p/*','*fonts.googleapis.com*','*fonts.gstatic.com*']});
    await change('720p');
    await until(`${q}.value==='480p' && ${v}.readyState>=3 && !${v}.paused`, 'fallback on unavailable quality resumes playback');
    await evaluate(`${v}.pause()`);
    await change('720p');
    await until(`${q}.value==='480p' && ${v}.readyState>=3`, 'fallback while paused');
    assert(await evaluate(`${v}.paused`),'Fallback preserves a deliberate pause');
    await send('Network.setBlockedURLs',{urls:['*fonts.googleapis.com*','*fonts.gstatic.com*']});
    await evaluate('closeModal(); openModal(0)');
    assert(await evaluate('document.querySelectorAll("#projectModal .modal-image-item").length>0'));
    await evaluate('closeModal(); localStorage.removeItem("video-quality")');
    assert.deepEqual(errors,[],'No runtime exceptions');
    console.log('PASS: desktop/tablet/mobile controls fit; mobile defaults to 480p; English/Thai labels; missing-quality fallback; image gallery unchanged; no runtime exceptions.');
    const assetPaths = await evaluate(`Array.from(new Set([
      ...Array.from(document.querySelectorAll('[src],[poster],[data-src],a[href]')).flatMap(el=>['src','poster','data-src','href'].map(attr=>el.getAttribute(attr))).filter(value=>value?.startsWith('assets/')),
      ...projectData.flatMap(p=>[p.image,p.poster,p.videoSrc,...(p.images||[]),...(p.videos||[]).map(v=>v.src)]).filter(Boolean)
    ]))`);
    const missing = assetPaths.filter(file=>!fs.existsSync(path.join(root,decodeURIComponent(file))));
    console.log('Asset audit:', assetPaths.length, 'references;', missing.length, 'missing');
    if(missing.length) console.log('Missing:',JSON.stringify(missing));
    assert.deepEqual(missing,[],'Referenced assets exist');
    await evaluate('openModal(37)');
    await until(`${v}.readyState>=3 && !${v}.paused`, 'playing before pause race');
    await send('Network.emulateNetworkConditions',{offline:false,latency:600,downloadThroughput:200000,uploadThroughput:100000});
    await change('720p');
    await evaluate(`${v}.pause()`);
    await change('480p');
    await until(`${v}.readyState>=3`, 'loaded after pause while buffering');
    assert(await evaluate(`${v}.paused`),'Pause while loading must remain paused after metadata');
    await evaluate(`${v}.play()`);
    await change('720p');
    await evaluate('Object.defineProperty(document,"hidden",{configurable:true,value:true}); document.dispatchEvent(new Event("visibilitychange"))');
    await until(`${v}.readyState>=3`, 'backgrounded while loading');
    assert(await evaluate(`${v}.paused`),'Backgrounding during a quality switch must not restart playback');
    await evaluate('delete document.hidden');
    await send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1});
    console.log('PASS: pause during buffering, change quality while paused and buffering, and background during buffering stay paused.');
    await evaluate('closeModal()');
    for (const index of videoIndices) {
      await evaluate(`openModal(${index})`);
      for (const quality of ['480p','720p','original']) {
        await change(quality);
        await until(`${v}.readyState>=3 && ${v}.videoWidth>0`, `video ${index}/${quality}`);
        assert(await evaluate(`${v}.currentSrc.endsWith(encodeURI(getVideoVariant(projectData[${index}].videoSrc,${JSON.stringify(quality)})))`), `Source matches ${index}/${quality}`);
        await evaluate(`${v}.pause(); ${v}.currentTime=0.5`);
        await until(`${v}.currentTime>=0.49 && !${v}.seeking`, `seeking ${index}/${quality}`);
      }
    }
    console.log(`PASS: all ${videoIndices.length * 3} video/quality combinations decode and seek.`);
    await evaluate('closeModal(); localStorage.removeItem("video-quality"); navigator.connection.saveData=true');
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    await evaluate('openModal(33)');
    assert.equal(await evaluate(`${q}.value`),'480p','Data saver chooses 480p on desktop');
    await evaluate('closeModal(); navigator.connection.saveData=false; navigator.connection.effectiveType="2g"; openModal(33)');
    assert.equal(await evaluate(`${q}.value`),'480p','Slow connection chooses 480p');
    await evaluate('closeModal(); navigator.connection.effectiveType="4g"; localStorage.removeItem("video-quality")');
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('[id]')).map(el=>el.id).filter((id,i,ids)=>ids.indexOf(id)!==i)`),[],'Unique HTML IDs');
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('a[href^="#"]')).map(a=>a.getAttribute('href')).filter(href=>href.length>1&&!document.getElementById(href.slice(1)))`),[],'Anchor targets exist');
    for (const category of await evaluate('Array.from(document.querySelectorAll(".filter-btn")).map(btn=>btn.dataset.filter)')) {
      await evaluate(`document.querySelector('.filter-btn[data-filter="${category}"]').click()`);
      assert(await evaluate(`Array.from(document.querySelectorAll('.portfolio-category-block')).every(block=>block.classList.contains('is-hidden')!==(${JSON.stringify(category)}==='all'||block.dataset.category===${JSON.stringify(category)}))`),`Filter ${category}`);
    }
    await evaluate('document.querySelector(\'.filter-btn[data-filter="all"]\').click()');
    const projectCount = await evaluate('projectData.length');
    for(let index=0; index<projectCount; index++) {
      await evaluate(`openModal(${index})`);
      assert(await evaluate(`projectModal.classList.contains('is-open') && projectModal.querySelector('img,video') && !projectModal.querySelector('img[src="undefined"]')`),`Project ${index} opens`);
    }
    await evaluate('closeModal(); jumpToCategory("motion"); document.querySelector(\'.portrait[data-index="33"]\').focus()');
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    assert(await evaluate('projectModal.classList.contains("is-open")'),'Keyboard opens video');
    await until(`${v}.readyState>=3`, 'keyboard playback');
    await evaluate(`${q}.focus()`);
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
    assert(await evaluate('document.activeElement===modalClose'),'Tab stays inside dialog');
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    assert(await evaluate('!projectModal.classList.contains("is-open") && document.activeElement.dataset.index==="33"'),'Escape closes and restores focus');
    await evaluate('openModal(33); closeModal(); openModal(34)');
    await sleep(500);
    assert(await evaluate('projectModal.classList.contains("is-open") && !!projectModal.querySelector("video")'),'Rapid close/reopen does not erase the new player');
    await evaluate('closeModal()');
    for(const language of ['th','en']) {
      await evaluate(`setLanguage(${JSON.stringify(language)})`);
      assert.equal(await evaluate('document.documentElement.lang'),language);
      await evaluate('document.querySelector(".theme-toggle-btn").click()');
      assert.equal(await evaluate('document.documentElement.classList.contains("light-theme")'),await evaluate('localStorage.getItem("selected-theme")==="light"'));
    }
    console.log(`PASS: data saver/slow network defaults; all category filters; ${projectCount} project dialogs; anchors/IDs; keyboard and focus; rapid reopen; language/theme switches.`);
    await evaluate('window.__qaVideoSrc=projectData[33].videoSrc; projectData[33].videoSrc="assets/Motion Graphics/qa-missing-video.mp4"; openModal(33)');
    await until('document.querySelector(".video-playback-status").textContent.includes("Unable to load")','All sources unavailable shows a final error');
    const finalRequestCount = requests.filter(file=>file.endsWith('.mp4')).length;
    await sleep(300);
    assert.equal(requests.filter(file=>file.endsWith('.mp4')).length,finalRequestCount,'Failed sources do not retry forever');
    await evaluate('closeModal(); projectData[33].videoSrc=window.__qaVideoSrc; delete window.__qaVideoSrc');
    console.log('PASS: all sources unavailable shows an error and stops retrying.');
    // Simulate API responses locally; no test email is sent.
    await evaluate(`window.__realFetch=window.fetch; window.fetch=async()=>new Response(JSON.stringify({success:true}),{headers:{'Content-Type':'application/json'}}); document.querySelector('#clientName').value='QA Test'; document.querySelector('#clientEmail').value='qa@example.com'; document.querySelector('#clientMsg').value='Local form test'; contactForm.dispatchEvent(new Event('submit',{cancelable:true}))`);
    await until('formResponse.classList.contains("success")','simulated form success');
    assert(await evaluate('!contactForm.querySelector(".submit-btn").disabled'));
    await evaluate(`window.fetch=async()=>{throw new Error('Simulated network failure')}; contactForm.dispatchEvent(new Event('submit',{cancelable:true}))`);
    await until('formResponse.classList.contains("error")','simulated form error');
    assert(await evaluate('!contactForm.querySelector(".submit-btn").disabled'));
    await evaluate('window.fetch=window.__realFetch; delete window.__realFetch; localStorage.removeItem("video-quality")');
    assert.deepEqual(errors,[],'No runtime exceptions during the complete suite');
    console.log('PASS: local form success/error handling with simulated responses; no emails sent; JavaScript syntax and runtime checks.');
    await send('Browser.close');
  } finally {
    ws?.close(); browser.kill(); server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
