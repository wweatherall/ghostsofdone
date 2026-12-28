// worker.js: a Web Worker that runs the slim FreeCAD wasm build with Napkin's worker inside.
// Files beside this script: FreeCADCmd.js, FreeCADCmd.wasm, python.data(.js), freecad.data(.js).
// Napkin's own Python is NOT in the build: it is fetched at start-up from ../worker/ using ../worker/files.json,
// a JSON array of paths relative to ../worker/ (e.g. ["serve.py", "scenario/context.py", "../materials/x.json"]);
// each lands at /napkin/worker/<path> in the wasm file system (so "../materials/..." lands in /napkin/materials/).
//
// Messages, page -> worker: one JSON request line as a string ("{...}\n").
// Messages, worker -> page: {ready: true} once; {path, bytes} for each new or changed file under a model's
// folder (sent before the reply that names it; bytes is a Uint8Array whose buffer is transferred);
// "<one JSON reply>\n" for each reply. Errors starting up arrive as {error: "..."}.
// Optional: ?watch=/out on this script's URL adds a folder to send files from (requests' outdir and the model's
// folder are watched automatically).
const here = new URL('../../../freecad/', self.location.href).href;   // the live /napkin/ page's FreeCAD (Pips)
const napkin = new URL('../worker/', self.location.href).href;
const params = new URL(self.location.href).searchParams;
self.Module = {
  locateFile: (p) => here + p,
  print: (t) => console.log(t),
  printErr: (t) => console.warn(t),
  preRun: [(M) => {
    M.ENV.FREECAD_WASM_KERNEL = '1';  // MainCmd.cpp: stay alive after start-up, driven by freecad_run_python
    M.ENV.PYTHONHOME = '/';           // python.data mounts the stdlib at /lib/python3.14
    M.ENV.HOME = '/home/web';
  }],
};
importScripts(here + 'python.data.js', here + 'freecad.data.js', here + 'FreeCADCmd.js');

let M = null;
let ready = false;
const waiting = [];
const run = (code) => M.ccall('freecad_run_python', 'number', ['string'], [code]);

function mkdirs(path) {
  let cur = '';
  for (const part of path.split('/').slice(1, -1)) {
    cur += '/' + part;
    try { M.FS.mkdir(cur); } catch (e) { /* exists */ }
  }
}

function normalize(path) {
  const out = [];
  for (const part of path.split('/')) {
    if (part === '..') out.pop(); else if (part && part !== '.') out.push(part);
  }
  return '/' + out.join('/');
}

function drain() {
  const items = JSON.parse(M.FS.readFile('/tmp/outbox.json', { encoding: 'utf8' }));
  for (const item of items) {
    if (item.file) {
      let bytes;
      try { bytes = M.FS.readFile(item.file); } catch (e) { continue; }   // written then removed
      const copy = bytes.slice();                                          // its own buffer, safe to transfer
      self.postMessage({ path: item.file, bytes: copy }, [copy.buffer]);
    } else if (item.line !== undefined) {
      self.postMessage(item.line);
    }
  }
}

function feed(line) {
  M.FS.writeFile('/tmp/in.json', line);
  run('napkin_web.feed_file("/tmp/in.json")');
  drain();
}

self.onmessage = (e) => {
  if (typeof e.data !== 'string') return;
  if (ready) feed(e.data); else waiting.push(e.data);
};

(async () => {
  try {
    const t0 = performance.now();
    const mod = M = await createFreeCAD(self.Module);
    const list = await (await fetch(napkin + 'files.json', { cache: 'no-cache' })).json();
    const files = Array.isArray(list) ? list : list.files;
    await Promise.all(files.map(async (p) => {
      const r = await fetch(napkin + p, { cache: 'no-cache' });
      if (!r.ok) throw new Error(`could not fetch ../worker/${p}: ${r.status}`);
      const dest = normalize('/napkin/worker/' + p);
      mkdirs(dest);
      mod.FS.writeFile(dest, new Uint8Array(await r.arrayBuffer()));
    }));
    mod.FS.writeFile('/tmp/napkin_web.json', JSON.stringify({ watch: params.getAll('watch') }));
    if (run('import json, napkin_web; napkin_web.start(json.load(open("/tmp/napkin_web.json")))') !== 0) {
      throw new Error('napkin_web.start failed (see console)');
    }
    console.log(`[napkin worker] FreeCAD and ${files.length} Napkin files ready in ${Math.round(performance.now() - t0)} ms`);
    ready = true;
    self.postMessage({ ready: true });
    for (const line of waiting.splice(0)) feed(line);
    setInterval(() => { run('napkin_web.tick()'); drain(); }, 500);   // idle saves, like serve.py's timer
  } catch (err) {
    self.postMessage({ error: String(err && err.message || err) });
  }
})();
