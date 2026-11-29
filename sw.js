// Gilder service worker, registered by the boot loader with scope /ipfs/ on the gateway's origin, or by a static
// host's start page for its folder (boot/index.html: scope /boot/, serving /boot/ipfs/…).
//
// 1. Cross-origin isolation: it re-serves same-origin responses with COOP/COEP/CORP headers, so the boot loader
//    page (and the apps and workers it starts) get crossOriginIsolated, which wasm-git's threads need. Same idea
//    as coi-serviceworker.
// 2. App files: /ipfs/_gilder/<manifest cid>/<path> is a file of a multi-file app, assembled from the chunks in
//    the boot loader's OPFS cache (gilder/blocks/<cid>). Every chunk is checked against its CID and the whole file
//    against the manifest's SHA-256, so a file is served only if it's exactly what the manifest names.
// 3. Drafts: /ipfs/_gilder/draft-<id>/<path> serves files a page handed over with postMessage
//    ({ t: "draft", id, files: { path: Uint8Array } }), for previews of unpublished edits. Kept in memory only.
// 4. Node apps: /ipfs/_gilder/pod-<id>/<port>/<path> is a request to an HTTP server running in Nodepod in the page
//    that registered pod <id> ({ t: "pod", id }). The request goes to that page ({ t: "podreq", … } with a reply
//    port), which hands it to Nodepod and answers { status, statusText, headers, body }.
const ISOLATION = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin" };
const MIME = {
  js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", json: "application/json", css: "text/css; charset=utf-8",
  html: "text/html; charset=utf-8", wasm: "application/wasm", txt: "text/plain; charset=utf-8", svg: "image/svg+xml", png: "image/png",
};
// The /ipfs/ path this worker serves: /ipfs/ on the gateway (scope /ipfs/); <scope>ipfs/ on a static host that
// registered it for its own folder (github.com/arsenum/boot: scope /boot/ → /boot/ipfs/).
const SCOPE = new URL(self.registration.scope).pathname;
const IPFS = SCOPE.endsWith("/ipfs/") ? SCOPE : `${SCOPE}ipfs/`;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const POD = new RegExp(`^${esc(IPFS)}_gilder/pod-([\\w-]+)/(\\d{1,5})(/.*)?$`);
const APPFILE = new RegExp(`^${esc(IPFS)}_gilder/([^/]+)/(.+)$`);
const RAW = new RegExp(`^${esc(IPFS)}(b[a-z2-7]{50,110})$`);
const drafts = new Map();   // id → Map(path → Uint8Array)
const pods = new Map();     // pod id → the client (page) running it

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("message", (e) => {
  const m = e.data;
  if (m?.t === "draft" && typeof m.id === "string" && m.files) {
    drafts.set(m.id, new Map(Object.entries(m.files)));
    if (drafts.size > 20) drafts.delete(drafts.keys().next().value);
    // Also into Cache Storage: the browser stops an idle service worker (about 30 s) and its memory goes with it,
    // while a preview keeps importing the draft's files long after. Answered once stored.
    e.waitUntil(keepDraft(m.id, m.files).catch(() => {}).then(() => e.ports[0]?.postMessage({ ok: true })));
  }
  if (m?.t === "pod" && typeof m.id === "string" && e.source?.id) { pods.set(m.id, e.source.id); e.ports[0]?.postMessage({ ok: true }); }
});

// Drafts in Cache Storage ("gilder-drafts"), keyed by a URL per file; the 20 newest drafts are kept.
const DRAFTS = "gilder-drafts";
const draftUrl = (id, path) => new URL(`${IPFS}_gilder/draft-${id}/${path}`, self.location.origin).href;
async function keepDraft(id, files) {
  const c = await caches.open(DRAFTS);
  await Promise.all(Object.entries(files).map(([path, bytes]) => c.put(draftUrl(id, path), new Response(bytes))));
  const ids = [];
  for (const r of await c.keys()) { const x = /\/_gilder\/draft-([^/]+)\//.exec(new URL(r.url).pathname)?.[1]; if (x && !ids.includes(x)) ids.push(x); }
  const old = ids.slice(0, Math.max(0, ids.length - 20));
  if (old.length) for (const r of await c.keys()) if (old.some((x) => r.url.includes(`/_gilder/draft-${x}/`))) await c.delete(r);
}
async function draftFile(id, path) {
  const r = await (await caches.open(DRAFTS)).match(draftUrl(id, path));
  return r ? new Uint8Array(await r.arrayBuffer()) : null;
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (b) => hex(await crypto.subtle.digest("SHA-256", b));
function digestOfCid(cid) {
  if (typeof cid !== "string" || !/^b[a-z2-7]{50,110}$/.test(cid)) return null;
  const A = "abcdefghijklmnopqrstuvwxyz234567", out = [];
  let bits = 0, v = 0;
  for (const c of cid.slice(1)) { v = ((v << 5) | A.indexOf(c)) & 0xffff; bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } }
  if (out.length !== 36 || out[0] !== 0x01 || out[1] !== 0x55 || out[2] !== 0x12 || out[3] !== 0x20) return null;
  return hex(out.slice(4));
}

async function block(cid) {
  const root = await navigator.storage.getDirectory();
  const dir = await (await root.getDirectoryHandle("gilder")).getDirectoryHandle("blocks");
  const b = new Uint8Array(await (await (await dir.getFileHandle(cid)).getFile()).arrayBuffer());
  if ((await sha256(b)) !== digestOfCid(cid)) throw new Error(`cached ${cid} doesn't match its CID`);
  return b;
}

const manifests = new Map();   // cid → manifest (checked)
async function manifest(cid) {
  if (manifests.has(cid)) return manifests.get(cid);
  const m = JSON.parse(new TextDecoder().decode(await block(cid)));
  if (m?.type !== "gilder-app" || typeof m.files !== "object") throw new Error("not a gilder-app manifest");
  manifests.set(cid, m);
  return m;
}

function respond(bytes, path, status = 200) {
  const ext = path.split(".").pop().toLowerCase();
  return new Response(bytes, { status, headers: { "Content-Type": MIME[ext] ?? "application/octet-stream", "Cache-Control": "no-store", ...ISOLATION } });
}
const notFound = (why) => new Response(`${why}\n`, { status: 404, headers: { "Content-Type": "text/plain", ...ISOLATION } });

async function appFile(cid, path) {
  const m = await manifest(cid);
  const f = m.files[path];
  if (!f) return notFound(`${path} isn't in app ${cid}`);
  const parts = [];
  for (const c of f.chunks) parts.push(await block(c));
  const bytes = new Uint8Array(f.size);
  let o = 0;
  for (const p of parts) { bytes.set(p, o); o += p.length; }
  if (o !== f.size || (await sha256(bytes)) !== f.sha256) return notFound(`${path} doesn't match the manifest`);
  return respond(bytes, path);
}

async function isolate(req) {
  const r = await fetch(req);
  if (r.type === "opaque" || r.type === "opaqueredirect" || r.status === 0) return r;
  const h = new Headers(r.headers);
  for (const [k, v] of Object.entries(ISOLATION)) h.set(k, v);
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
}

async function podRequest(id, port, path, req) {
  const client = pods.has(id) ? await self.clients.get(pods.get(id)) : null;
  if (!client) return notFound("the page running this app is gone; reload it");
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
  const ch = new MessageChannel();
  const reply = new Promise((resolve) => {
    ch.port1.onmessage = (e) => resolve(e.data);
    setTimeout(() => resolve({ status: 504, statusText: "Gateway Timeout", headers: { "content-type": "text/plain" }, body: new TextEncoder().encode("the app didn't answer in 30 s").buffer }), 30_000);
  });
  client.postMessage({ t: "podreq", id, port, method: req.method, url: path, headers: Object.fromEntries(req.headers), body }, [ch.port2, ...(body ? [body] : [])]);
  const r = await reply;
  const h = new Headers();
  for (const [k, v] of Object.entries(r.headers ?? {})) { try { h.set(k, Array.isArray(v) ? v.join(", ") : String(v)); } catch {} }
  for (const [k, v] of Object.entries(ISOLATION)) h.set(k, v);
  h.delete("content-length");
  const empty = [101, 204, 205, 304].includes(r.status) || req.method === "HEAD";
  return new Response(empty ? null : r.body, { status: r.status || 200, statusText: r.statusText || "", headers: h });
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  const pod = POD.exec(url.pathname);
  if (pod) return e.respondWith(podRequest(pod[1], Number(pod[2]), (pod[3] || "/") + url.search, e.request).catch((err) => notFound(err.message)));
  // <ipfs>/<raw cid>: from the OPFS cache when it's there (checked), else the network (the gateway has it; a static
  // host doesn't, so its start page puts the boot loader and its files in the cache first). Opened as a page, it's
  // the boot loader itself: HTML.
  const raw = RAW.exec(url.pathname);
  if (raw) return e.respondWith(block(raw[1]).then((b) => e.request.mode === "navigate" ? respond(b, "index.html") : respond(b, "bin"), () => isolate(e.request)));
  const m = APPFILE.exec(url.pathname);
  if (!m) return e.respondWith(isolate(e.request));
  const [, id, rawPath] = m;
  const path = decodeURIComponent(rawPath);
  if (id.startsWith("draft-")) {
    const b = drafts.get(id.slice(6))?.get(path);
    if (b) return e.respondWith(respond(b, path));
    return e.respondWith(draftFile(id.slice(6), path).then((k) => (k ? respond(k, path) : notFound(`no draft file ${path}`)), () => notFound(`no draft file ${path}`)));
  }
  e.respondWith(appFile(id, path).catch((err) => notFound(err.message)));
});
