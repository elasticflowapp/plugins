// packages/ef-share-plugin/src/lib/preview.ts
//
// A picture of a result page, taken on the author's machine when they publish
// it — so a reader of the session sees what the result IS before they run it.
//
// Where and how the picture is taken matters:
//   - here, the page is the author's own and the browser is theirs; nothing of
//     it runs in a reader's browser until the reader presses Run, and the
//     server never has to execute a page it was sent;
//   - the page is served to the browser by a local server that hands out ONLY
//     the files the result publishes, with the response policy the site will
//     apply (viewer/lib/results/headers.ts). A file:// page would be a
//     different page: module scripts and fetch do not load from file://, and a
//     reference to a file that is not published would resolve;
//   - that server answers only a request that carries its token — a random
//     first path segment made for this one picture. The framed page has no
//     origin of its own, so its files must be readable across origins
//     (`Access-Control-Allow-Origin: *`); without the token any page open in the
//     person's own browser, and any program that found the port, could read the
//     result's files while the picture was being taken (release review
//     2026-11-20, note 8). What the token does NOT close: it is part of the
//     address on the browser's command line, so a program that can read that
//     command line — any of the person's own, which can read the files on disk
//     anyway; another user's, where the system shows it — has it for the seconds
//     the capture runs (review of 0.12.1, R1-5). A file is handed out only while
//     it still holds what prepare listed (its digest; note 9);
//   - the browser is pointed at a WRAPPER page that holds the result in a
//     sandboxed frame, the way the session page does, and that wrapper allows
//     the frame this local origin only (`frame-src`). A result page that
//     navigates itself away is stopped there exactly as it is on the site —
//     opened as the top-level page it would take the browser wherever it
//     liked, and the picture of THAT page would be published (review
//     2026-11-16, C-1: a page that set `location.href` got a picture of a
//     service on the author's own machine).
//
// The picture is the page as it looks once it has loaded and its first few
// seconds of timers have run, in a 1024 px wide window, in the light colour
// scheme. An animation is caught near its start. A reader's frame has its own
// width and their browser is their own, so it is a picture of the result, not
// a promise of every pixel.
//
// It needs a Chromium-family browser (Chrome, Edge, Chromium, Brave). When
// there is none, or it does not produce a picture in time, the result is
// published without one and the caller is told why. Nothing here throws.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { RESULT_MIME } from "./result-types.js";
import { isFlatPng, trimPngBottom } from "./png.js";
export const PREVIEW = {
    // Near the width a reader's frame has on a desktop, not a full desktop window: the page lays
    // out much as it will for them, and its text is still legible when the picture is drawn small
    // (review 2026-11-16, U-7: a 1280 px picture shown 394 px wide had 4 px text).
    width: 1024,
    height: 640,
    /** what the server takes for one preview (viewer/lib/uploads/staged-upload.ts UPLOAD_LIMITS.resultPreviewBytes) */
    maxBytes: 3 * 1024 * 1024,
    /** the server's bounds for a side, in pixels (viewer/lib/results/png.ts PREVIEW_PIXELS) */
    minPixels: 64,
    maxPixels: 4096,
    /** blank rows at the bottom of the window are cut — never below this height, with this margin under the last row that differs */
    minHeight: 336,
    bottomMargin: 48,
    /** time the page gets to draw itself (virtual: its timers run ahead and what it fetches is waited for; an animation is caught near its start) */
    settleMs: 4000,
    /** a page still loading after this (a stream, a host that never answers) is photographed as it stands */
    stopLoadingMs: 8000,
    /** wall-clock limit for ONE result's picture, every attempt included */
    timeoutMs: 20_000,
    /** wall-clock limit for all the pictures of one upload (the upload ticket lives 300 s) */
    totalMs: 60_000,
};
/** How the session page frames a result (viewer/lib/results/url.ts RESULT_SANDBOX). */
export const RESULT_SANDBOX = "allow-scripts allow-pointer-lock";
/** The wrapper page's path on the local server. `!` cannot be in a result file's name, so it never collides with one. */
export const FRAME_PATH = "!frame.html";
/** First-party runtime asset & opaque-origin storage shim path on the local preview server (`UFB-543`). */
export const RUNTIME_PATH = "!result-runtime.js";
/** The file a capture puts into the browser profile it makes, so that a later run can tell the profile is one of its own. */
export const PROFILE_MARKER = ".ef-share-preview";
/** The name mkdtemp gave a profile: the prefix and six letters or digits. */
const LEGACY_PROFILE_NAME = /^ef-share-preview-[A-Za-z0-9]{6}$/;
const MAC_APPS = [
    ["Google Chrome.app", "Google Chrome"],
    ["Chromium.app", "Chromium"],
    ["Microsoft Edge.app", "Microsoft Edge"],
    ["Brave Browser.app", "Brave Browser"],
];
const LINUX_NAMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"];
const WINDOWS_PATHS = [
    ["Google", "Chrome", "Application", "chrome.exe"],
    ["Microsoft", "Edge", "Application", "msedge.exe"],
    ["Chromium", "Application", "chrome.exe"],
    ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
];
/** `EF_SHARE_PREVIEW=off` turns the pictures off. */
export function previewsOff(env = process.env) {
    return (env["EF_SHARE_PREVIEW"] ?? "").toLowerCase() === "off";
}
/**
 * A Chromium-family browser on this machine, or null. `EF_SHARE_BROWSER` names
 * one explicitly; `EF_SHARE_PREVIEW=off` turns the picture off.
 */
export function findBrowser(env = process.env, platform = process.platform, exists = fs.existsSync, home = os.homedir()) {
    if (previewsOff(env))
        return null;
    const named = env["EF_SHARE_BROWSER"];
    if (named)
        return exists(named) ? named : null;
    const candidates = [];
    if (platform === "darwin") {
        for (const root of ["/Applications", path.join(home, "Applications")]) {
            for (const [app, bin] of MAC_APPS)
                candidates.push(path.join(root, app, "Contents", "MacOS", bin));
        }
    }
    else if (platform === "win32") {
        for (const root of [env["PROGRAMFILES"], env["PROGRAMFILES(X86)"], env["LOCALAPPDATA"]]) {
            if (root)
                for (const parts of WINDOWS_PATHS)
                    candidates.push(path.win32.join(root, ...parts));
        }
    }
    else {
        for (const dir of (env["PATH"] ?? "").split(":")) {
            if (dir)
                for (const name of LINUX_NAMES)
                    candidates.push(path.join(dir, name));
        }
    }
    return candidates.find((c) => exists(c)) ?? null;
}
/** Why `findBrowser` came back empty — the true reason, since the advice differs for each. */
export function whyNoBrowser(env = process.env) {
    if (previewsOff(env))
        return "preview pictures are turned off (EF_SHARE_PREVIEW=off)";
    const named = env["EF_SHARE_BROWSER"];
    if (named)
        return `EF_SHARE_BROWSER names ${named}, which does not exist`;
    return "no Chrome, Edge, Chromium or Brave was found on this machine (set EF_SHARE_BROWSER to the browser's path)";
}
/** Width and height of a PNG, or null when `buf` is not one. */
export function pngSize(buf) {
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (buf.length < 24 || sig.some((b, i) => buf[i] !== b))
        return null;
    if (String.fromCharCode(buf[12], buf[13], buf[14], buf[15]) !== "IHDR")
        return null;
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (view.getUint32(8) !== 13)
        return null; // an IHDR is 13 bytes; anything else is not a header to read a size from
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    return width > 0 && height > 0 ? { width, height } : null;
}
/** The policy the site sends with every result file, for this local origin. */
export function previewPolicy(origin, remoteHosts) {
    const declared = remoteHosts.filter((h) => /^[A-Za-z0-9.-]{1,253}(?::\d{1,5})?$/.test(h)).slice(0, 20).map((h) => `https://${h}`);
    const sources = ["'self'", origin, ...declared, "data:", "blob:", "'unsafe-inline'", "'unsafe-eval'"].join(" ");
    return [`sandbox ${RESULT_SANDBOX}`, `default-src ${sources}`, "object-src 'none'", "base-uri 'none'", "form-action 'none'"].join("; ");
}
/** The wrapper: one sandboxed frame holding the entry page, filling the window. `prefix`: the path the files are served under. */
export function framePage(entry, prefix = "") {
    // encodeURIComponent leaves nothing that could end a double-quoted attribute
    const src = prefix + "/" + entry.split("/").map(encodeURIComponent).join("/");
    return "<!doctype html><html><head><meta charset=\"utf-8\"><title>Result preview</title>" +
        "<style>html,body{margin:0;height:100%;background:#fff;overflow:hidden}iframe{display:block;border:0;width:100%;height:100%}</style></head>" +
        `<body><iframe src="${src}" sandbox="${RESULT_SANDBOX}" referrerpolicy="no-referrer" allow=""></iframe></body></html>`;
}
function encodePreviewRel(rel) {
    return rel.split("/").map(encodeURIComponent).join("/");
}
function decodePreviewHtmlAttr(value) {
    if (!value.includes("&"))
        return value;
    const named = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
    return value.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,30}));/g, (whole, dec, hex, name) => {
        if (dec !== undefined || hex !== undefined) {
            const cp = dec !== undefined ? Number(dec) : Number.parseInt(hex, 16);
            try {
                return String.fromCodePoint(cp);
            }
            catch {
                return whole;
            }
        }
        return (name ? named[name] : undefined) ?? whole;
    });
}
function resolvePreviewRootRef(rawRef, knownByNfc, rootPrefix) {
    const trimmed = rawRef.trim();
    if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith(rootPrefix))
        return null;
    const qIdx = trimmed.search(/[?#]/);
    const pathPart = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed;
    const suffix = qIdx >= 0 ? trimmed.slice(qIdx) : "";
    const stripped = pathPart.replace(/^\/+/, "");
    if (!stripped)
        return null;
    let decoded;
    try {
        decoded = decodeURIComponent(stripped);
    }
    catch {
        decoded = stripped;
    }
    const segs = decoded.split("/");
    if (segs.some((s) => !s || s === "." || s === ".."))
        return null;
    const canonical = knownByNfc.get(decoded.normalize("NFC"));
    return canonical ? `${rootPrefix}${encodePreviewRel(canonical)}${suffix}` : null;
}
function rewritePreviewCss(css, knownByNfc, rootPrefix) {
    if (knownByNfc.size === 0 || !css.includes("/"))
        return css;
    let out = css.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi, (whole, dq, sq, uq) => {
        const q = dq !== undefined ? '"' : sq !== undefined ? "'" : "";
        const resolved = resolvePreviewRootRef(dq ?? sq ?? uq ?? "", knownByNfc, rootPrefix);
        return resolved ? `url(${q}${resolved}${q})` : whole;
    });
    out = out.replace(/(@import\s+)(?:"([^"]*)"|'([^']*)')/gi, (whole, lead, dq, sq) => {
        const q = dq !== undefined ? '"' : "'";
        const resolved = resolvePreviewRootRef(dq ?? sq ?? "", knownByNfc, rootPrefix);
        return resolved ? `${lead}${q}${resolved}${q}` : whole;
    });
    return out;
}
function rewritePreviewJs(js, knownByNfc, rootPrefix) {
    if (knownByNfc.size === 0 || !js.includes("/"))
        return js;
    return js.replace(/(["'`])(\/(?!\/)[^"'`\r\n\\]{1,400})\1/g, (whole, q, inner) => {
        if (q === "`" && inner.includes("${"))
            return whole;
        const resolved = resolvePreviewRootRef(inner, knownByNfc, rootPrefix);
        return resolved ? `${q}${resolved}${q}` : whole;
    });
}
function rewritePreviewTagAttrs(tag, attrs, knownByNfc, rootPrefix) {
    if (!attrs || !attrs.includes("/"))
        return attrs;
    const lowerTag = tag.toLowerCase();
    const allowHref = lowerTag === "link" || lowerTag === "image" || lowerTag === "use";
    return attrs.replace(/(\b(?:src|poster|data|href|srcset|style)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi, (whole, prefix, dq, sq, uq) => {
        const attrName = prefix.trim().replace(/\s*=$/, "").toLowerCase();
        if (attrName === "href" && !allowHref)
            return whole;
        const q = dq !== undefined ? '"' : sq !== undefined ? "'" : "";
        const rawVal = dq ?? sq ?? uq ?? "";
        if (attrName === "style") {
            const dec = decodePreviewHtmlAttr(rawVal);
            const nextCss = rewritePreviewCss(dec, knownByNfc, rootPrefix);
            if (nextCss === dec)
                return whole;
            return q === "'" ? `${prefix}'${nextCss.replace(/'/g, "&#39;")}'` : `${prefix}"${nextCss.replace(/"/g, "&quot;")}"`;
        }
        if (attrName === "srcset") {
            let changed = false;
            const parts = rawVal.split(",").map((entry) => {
                const body = entry.trim();
                if (!body)
                    return entry;
                const sp = body.search(/\s/);
                const tok = sp >= 0 ? body.slice(0, sp) : body;
                const desc = sp >= 0 ? body.slice(sp) : "";
                const resolved = resolvePreviewRootRef(decodePreviewHtmlAttr(tok), knownByNfc, rootPrefix);
                if (!resolved)
                    return entry;
                changed = true;
                return `${resolved}${desc}`;
            });
            if (!changed)
                return whole;
            return q ? `${prefix}${q}${parts.join(", ")}${q}` : `${prefix}"${parts.join(", ")}"`;
        }
        const resolved = resolvePreviewRootRef(decodePreviewHtmlAttr(rawVal), knownByNfc, rootPrefix);
        if (!resolved)
            return whole;
        return q ? `${prefix}${q}${resolved}${q}` : `${prefix}${resolved}`;
    });
}
function rewritePreviewHtml(html, knownByNfc, rootPrefix) {
    if (knownByNfc.size === 0 || !html.includes("/"))
        return html;
    const rewriteChunk = (chunk) => chunk.includes("/")
        ? chunk.replace(/<([A-Za-z][A-Za-z0-9:-]*)(\s[^<>]*?)?(\/?)>/g, (whole, tag, attrs, sc) => {
            if (!attrs)
                return whole;
            const next = rewritePreviewTagAttrs(tag, attrs, knownByNfc, rootPrefix);
            return next === attrs ? whole : `<${tag}${next}${sc ?? ""}>`;
        })
        : chunk;
    const blockRe = /<(script|style)\b([^<>]*)>([\s\S]*?)<\/\1\s*>/gi;
    let out = "";
    let last = 0;
    for (const m of html.matchAll(blockRe)) {
        const idx = m.index ?? 0;
        if (idx > last)
            out += rewriteChunk(html.slice(last, idx));
        const tag = m[1];
        const attrs = m[2] ?? "";
        const body = m[3] ?? "";
        const closeTag = /<\/(?:script|style)\s*>$/i.exec(m[0])?.[0] ?? `</${tag}>`;
        const nextAttrs = rewritePreviewTagAttrs(tag, attrs, knownByNfc, rootPrefix);
        let nextBody = body;
        if (tag.toLowerCase() === "style")
            nextBody = rewritePreviewCss(body, knownByNfc, rootPrefix);
        else if (!/(?:^|\s)src\s*=/i.test(attrs)) {
            const tm = /(?:^|\s)type\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
            const mime = (tm ? (tm[1] ?? tm[2] ?? tm[3] ?? "") : "").trim().toLowerCase().split(";")[0].trim();
            if (mime === "" || mime === "module" || mime === "text/javascript" || mime === "application/javascript") {
                nextBody = rewritePreviewJs(body, knownByNfc, rootPrefix);
            }
        }
        out += `<${tag}${nextAttrs}>${nextBody}${closeTag}`;
        last = idx + m[0].length;
    }
    if (last < html.length)
        out += rewriteChunk(html.slice(last));
    return out;
}
function injectPreviewRuntime(html, runtimeSrc, runtimeAbsUrl) {
    const safeRe = /^https?:\/\/[^\s;"'<>]+\/!result-runtime\.js$/;
    let withCsp = html;
    if (safeRe.test(runtimeAbsUrl)) {
        withCsp = html.replace(/<meta\b[^>]*http-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy)[^>]*>/gi, (metaTag) => metaTag.replace(/(\bcontent\s*=\s*)(?:"([^"]*)"|'([^']*)')/i, (_m, pfx, dq, sq) => {
            const q = dq !== undefined ? '"' : "'";
            const raw = dq ?? sq ?? "";
            const parts = raw.split(";").map((p) => p.trim()).filter(Boolean);
            let hasScript = false;
            let hasDefault = false;
            const next = parts.map((dir) => {
                const mm = /^([A-Za-z0-9-]+)(?:\s+([\s\S]*))?$/.exec(dir);
                if (!mm)
                    return dir;
                const n = mm[1].toLowerCase();
                const v = (mm[2] ?? "").trim();
                if (n === "default-src")
                    hasDefault = true;
                if (n === "script-src" || n === "script-src-elem") {
                    hasScript = true;
                    const toks = v.split(/\s+/).filter(Boolean);
                    if (toks.includes(runtimeAbsUrl))
                        return dir;
                    return `${mm[1]} ${toks.filter((t) => t.toLowerCase() !== "'none'").concat(runtimeAbsUrl).join(" ")}`;
                }
                return dir;
            });
            if (!hasScript && hasDefault)
                next.push(`script-src ${runtimeAbsUrl}`);
            return `${pfx}${q}${next.join("; ")}${q}`;
        }));
    }
    if (/<script\b[^>]*!result-runtime\.js/i.test(withCsp))
        return withCsp;
    const tag = `<script src="${runtimeSrc}"></script>`;
    const hm = /<head\b[^>]*>/i.exec(withCsp);
    if (hm && hm.index !== undefined) {
        const after = hm.index + hm[0].length;
        const hc = withCsp.toLowerCase().indexOf("</head>", after);
        const maxEnd = hc >= 0 ? Math.min(hc, after + 1024) : after + 1024;
        const rawSlice = withCsp.slice(after, maxEnd);
        const fsIdx = /<script\b/i.exec(rawSlice)?.index;
        const headSlice = fsIdx !== undefined ? rawSlice.slice(0, fsIdx) : rawSlice;
        const cm = /<meta\b[^>]*\bcharset\s*=\s*[^>]*>/i.exec(headSlice);
        const at = cm && cm.index !== undefined ? after + cm.index + cm[0].length : after;
        return withCsp.slice(0, at) + tag + withCsp.slice(at);
    }
    const dm = /^(\s*<!doctype[^>]*>)/i.exec(withCsp);
    return dm ? withCsp.slice(0, dm[0].length) + tag + withCsp.slice(dm[0].length) : tag + withCsp;
}
function buildPreviewKnownMap(files, entry) {
    const map = new Map();
    for (const f of files) {
        const k = f.rel.normalize("NFC");
        if (k && !map.has(k))
            map.set(k, f.rel);
    }
    if (entry && entry.includes("/")) {
        const entryNfc = entry.normalize("NFC");
        const entryDir = entryNfc.slice(0, entryNfc.lastIndexOf("/") + 1);
        if (entryDir) {
            for (const f of files) {
                const nfc = f.rel.normalize("NFC");
                if (nfc.startsWith(entryDir)) {
                    const sub = nfc.slice(entryDir.length);
                    if (sub && !map.has(sub))
                        map.set(sub, f.rel);
                }
            }
        }
    }
    return map;
}
function buildPreviewRuntimeJs(knownByNfc, rootPrefix) {
    const entries = [...knownByNfc.entries()].map(([k, r]) => [k, encodePreviewRel(r)]);
    const entriesJson = JSON.stringify(entries).replace(/<\//g, "<\\/");
    const prefixJson = JSON.stringify(rootPrefix).replace(/<\//g, "<\\/");
    return `(function(){if(window.__efResultRuntimeInit)return;window.__efResultRuntimeInit=true;` +
        `function memStore(){var m=new Map(),a={get length(){return m.size},clear:function(){m.clear()},getItem:function(k){var s=String(k);return m.has(s)?m.get(s):null},key:function(i){var n=Number(i)>>>0,x=0,it=m.keys();for(var st=it.next();!st.done;st=it.next())if(x++===n)return st.value;return null},removeItem:function(k){m.delete(String(k))},setItem:function(k,v){m.set(String(k),String(v))}};return typeof Proxy==="function"?new Proxy(a,{get:function(t,p){return p in t?t[p]:typeof p==="string"&&m.has(p)?m.get(p):undefined},set:function(t,p,v){if(p in t)return false;m.set(String(p),String(v));return true},deleteProperty:function(t,p){if(p in t)return false;m.delete(String(p));return true},has:function(t,p){return p in t||(typeof p==="string"&&m.has(p))},ownKeys:function(){return Array.from(m.keys())},getOwnPropertyDescriptor:function(t,p){return typeof p==="string"&&m.has(p)?{value:m.get(p),writable:true,enumerable:true,configurable:true}:undefined}}):a}` +
        `["localStorage","sessionStorage"].forEach(function(p){var b=false;try{void window[p]}catch(_){b=true}if(b){var s=memStore();try{Object.defineProperty(window,p,{configurable:true,enumerable:true,get:function(){return s}})}catch(_){}}});` +
        `var entries=${entriesJson};if(entries.length<=1)return;var rootPrefix=${prefixJson},known=new Map(entries),orig="";try{if(document.currentScript&&document.currentScript.src)orig=new URL(document.currentScript.src).origin}catch(_){}var base=orig?orig+rootPrefix:rootPrefix;` +
        `function look(p){if(!p||p.charAt(0)!=="/"||p.charAt(1)==="/"||p.indexOf(rootPrefix)===0)return null;var s=p.replace(/^\\/+/, "");if(!s)return null;var d=s;try{d=decodeURIComponent(s)}catch(_){}var g=d.split("/");for(var i=0;i<g.length;i++)if(!g[i]||g[i]==="."||g[i]==="..")return null;return known.get(d.normalize("NFC"))||null}` +
        `function res(r){if(typeof r!=="string"||!r)return r;var s=r.trim();if(s.charAt(0)==="/"&&s.charAt(1)!=="/"){var q=s.search(/[?#]/),pp=q>=0?s.slice(0,q):s,sf=q>=0?s.slice(q):"",e=look(pp);return e?base+e+sf:r}if(orig&&(s.indexOf("http://")===0||s.indexOf("https://")===0)){try{var u=new URL(s);if(u.origin===orig&&u.pathname.indexOf(rootPrefix)!==0){var e2=look(u.pathname);if(e2)return base+e2+u.search+u.hash}}catch(_){}}return r}` +
        `function resSet(v){if(typeof v!=="string"||v.indexOf("/")===-1)return v;var ch=false,ps=v.split(",").map(function(e){var b=e.trim();if(!b)return e;var sp=b.search(/\\s/),t=sp>=0?b.slice(0,sp):b,rs=sp>=0?b.slice(sp):"",nx=res(t);if(nx===t)return e;ch=true;return nx+rs});return ch?ps.join(", "):v}` +
        `var setA=Element.prototype.setAttribute;function cors(el,u){if(el&&el.tagName==="IMG"&&(u.indexOf(rootPrefix)===0||(orig&&u.indexOf(orig+rootPrefix)===0))&&!el.hasAttribute("crossorigin"))try{setA.call(el,"crossorigin","anonymous")}catch(_){}}` +
        `function patch(P,k,isSet){if(!P)return;var d=Object.getOwnPropertyDescriptor(P,k);if(!d||typeof d.set!=="function")return;Object.defineProperty(P,k,{configurable:true,enumerable:true,get:d.get,set:function(v){var s=String(v),n=isSet?resSet(s):res(s);if(!isSet)cors(this,n);return d.set.call(this,n)}})}` +
        `patch(window.HTMLImageElement&&HTMLImageElement.prototype,"src",false);patch(window.HTMLImageElement&&HTMLImageElement.prototype,"srcset",true);patch(window.HTMLScriptElement&&HTMLScriptElement.prototype,"src",false);patch(window.HTMLLinkElement&&HTMLLinkElement.prototype,"href",false);patch(window.HTMLMediaElement&&HTMLMediaElement.prototype,"src",false);patch(window.HTMLSourceElement&&HTMLSourceElement.prototype,"src",false);patch(window.HTMLSourceElement&&HTMLSourceElement.prototype,"srcset",true);patch(window.HTMLVideoElement&&HTMLVideoElement.prototype,"poster",false);patch(window.HTMLObjectElement&&HTMLObjectElement.prototype,"data",false);` +
        `Element.prototype.setAttribute=function(n,v){var l=String(n).toLowerCase(),s=String(v);if(l==="src"||l==="poster"||l==="data"){var nx=res(s);if(l==="src")cors(this,nx);return setA.call(this,n,nx)}if(l==="href"&&(this.tagName==="LINK"||this.tagName==="IMAGE"||this.tagName==="USE"||this.tagName==="image"||this.tagName==="use"))return setA.call(this,n,res(s));if(l==="srcset")return setA.call(this,n,resSet(s));return setA.call(this,n,v)};` +
        `if(typeof window.Audio==="function"&&typeof Proxy==="function"){var OA=window.Audio;window.Audio=new Proxy(OA,{construct:function(T,a){if(a.length>0&&typeof a[0]==="string")a=[res(a[0])].concat(a.slice(1));return Reflect.construct(T,a)},apply:function(T,_,a){if(a.length>0&&typeof a[0]==="string")a=[res(a[0])].concat(a.slice(1));return Reflect.construct(T,a)}})}` +
        `if(typeof window.Request==="function"&&typeof Proxy==="function"){var OR=window.Request;window.Request=new Proxy(OR,{construct:function(T,a,nT){if(a.length>0){if(typeof a[0]==="string")a=[res(a[0])].concat(a.slice(1));else if(typeof URL==="function"&&a[0]instanceof URL)a=[res(a[0].href)].concat(a.slice(1))}return Reflect.construct(T,a,nT)}})}` +
        `if(typeof window.fetch==="function"){var of=window.fetch;window.fetch=function(i,init){if(typeof i==="string")i=res(i);else if(typeof URL==="function"&&i instanceof URL)i=res(i.href);else if(typeof Request==="function"&&i instanceof Request){var nu=res(i.url);if(nu!==i.url)i=new Request(nu,i)}return of.call(this,i,init)}}` +
        `if(window.XMLHttpRequest&&XMLHttpRequest.prototype){var oo=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){var a=Array.prototype.slice.call(arguments);if(typeof u==="string")a[1]=res(u);else if(typeof URL==="function"&&u instanceof URL)a[1]=res(u.href);return oo.apply(this,a)}}` +
        `if(typeof window.FontFace==="function"&&typeof Proxy==="function"){var OF=window.FontFace;window.FontFace=new Proxy(OF,{construct:function(T,a,nT){if(a.length>1&&typeof a[1]==="string"&&a[1].indexOf("/")!==-1){var rw=a[1].replace(/url\\(\\s*(?:"([^"]*)"|'([^']*)'|([^)"'\\s]+))\\s*\\)/gi,function(w,dq,sq,uq){var q=dq!==undefined?'"':sq!==undefined?"'":"",r=dq!==undefined?dq:sq!==undefined?sq:(uq||""),n=res(r);return n===r?w:"url("+q+n+q+")"});a=[a[0],rw].concat(a.slice(2))}return Reflect.construct(T,a,nT)}})}` +
        `function fixN(nd){if(!nd||nd.nodeType!==1)return;var ck=function(el){var as=["src","poster","data","srcset","href"];for(var i=0;i<as.length;i++){var a=as[i];if(!el.hasAttribute(a))continue;if(a==="href"&&el.tagName!=="LINK"&&el.tagName!=="IMAGE"&&el.tagName!=="USE"&&el.tagName!=="image"&&el.tagName!=="use")continue;var c=el.getAttribute(a);if(!c||c.indexOf("/")===-1)continue;var nx=a==="srcset"?resSet(c):res(c);if(nx!==c){if(a==="src")cors(el,nx);setA.call(el,a,nx)}}};ck(nd);if(nd.querySelectorAll){var ls=nd.querySelectorAll("[src],[poster],[data],[srcset],link[href],image[href],use[href]");for(var j=0;j<ls.length;j++)ck(ls[j])}}` +
        `if(typeof MutationObserver==="function"&&document.documentElement){new MutationObserver(function(rs){for(var i=0;i<rs.length;i++){var ad=rs[i].addedNodes;for(var j=0;j<ad.length;j++)fixN(ad[j])}}).observe(document.documentElement,{childList:true,subtree:true})}` +
        `})();`;
}
/**
 * Serve exactly `files` on a loopback port, as the site will serve them, under
 * a token of this server's own: `<origin>/<token>/<file>`. A request for
 * anything else — a file that is not published, any path without the token — is
 * 404, with no header that would let another origin read the answer. With
 * `entry`, the wrapper page is served at `<token>/FRAME_PATH`. Returns the
 * origin, `base` (the origin with the token: what the files are under) and a
 * function to stop.
 */
export async function serveResultFiles(files, remoteHosts, entry) {
    const byRel = new Map(files.map((f) => [f.rel.normalize("NFC"), f]));
    const knownByNfc = buildPreviewKnownMap(files, entry);
    const token = crypto.randomBytes(16).toString("hex");
    const rootPrefix = `/${token}/`;
    let origin = "";
    const notFound = (res) => { res.writeHead(404, { "Content-Type": "text/plain" }); res.end("Not found"); };
    const server = http.createServer((req, res) => {
        let asked;
        try {
            asked = decodeURIComponent((req.url ?? "/").split(/[?#]/)[0]).replace(/^\/+/, "").normalize("NFC");
        }
        catch {
            asked = "";
        }
        if (req.method !== "GET" && req.method !== "HEAD") {
            notFound(res);
            return;
        }
        // the token first: whoever does not have it learns nothing, not even which files there are
        if (!asked.startsWith(token + "/")) {
            notFound(res);
            return;
        }
        const rel = asked.slice(token.length + 1);
        if (entry !== undefined && rel === FRAME_PATH) {
            res.writeHead(200, {
                "Content-Type": "text/html; charset=utf-8",
                // the frame may hold this origin and nothing else, now and after any navigation of it
                "Content-Security-Policy": `default-src 'none'; frame-src ${origin}; style-src 'unsafe-inline'`,
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "no-referrer",
                "Cache-Control": "no-store",
            });
            res.end(req.method === "HEAD" ? undefined : framePage(entry, `/${token}`));
            return;
        }
        if (entry !== undefined && (rel === RUNTIME_PATH || rel.endsWith(`/${RUNTIME_PATH}`))) {
            res.writeHead(200, {
                "Content-Type": "text/javascript; charset=utf-8",
                "Content-Security-Policy": previewPolicy(origin, remoteHosts),
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "no-referrer",
                "Access-Control-Allow-Origin": "*",
                "Cache-Control": "no-store",
            });
            res.end(req.method === "HEAD" ? undefined : buildPreviewRuntimeJs(knownByNfc, rootPrefix));
            return;
        }
        const file = byRel.get(rel);
        if (!file) {
            notFound(res);
            return;
        }
        let data;
        try {
            data = fs.readFileSync(file.abs);
        }
        catch {
            notFound(res);
            return;
        }
        // the picture is of the files that were listed, or of nothing: a file changed since is not handed out
        if (file.sha256 !== undefined && crypto.createHash("sha256").update(data).digest("hex") !== file.sha256) {
            notFound(res);
            return;
        }
        const extLower = path.extname(rel).toLowerCase();
        const mime = RESULT_MIME[extLower] ?? "application/octet-stream";
        let outBody = data;
        if (extLower === ".html" || extLower === ".htm") {
            let html = knownByNfc.size > 1 ? rewritePreviewHtml(data.toString("utf-8"), knownByNfc, rootPrefix) : data.toString("utf-8");
            if (entry !== undefined && req.headers["sec-fetch-dest"] === "iframe") {
                const dirPrefix = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/") + 1) : "";
                html = injectPreviewRuntime(html, `./${RUNTIME_PATH}`, `${origin}/${token}/${dirPrefix}${RUNTIME_PATH}`);
            }
            outBody = Buffer.from(html, "utf-8");
        }
        else if (knownByNfc.size > 1 && extLower === ".css") {
            const cssText = data.toString("utf-8");
            const nextCss = rewritePreviewCss(cssText, knownByNfc, rootPrefix);
            if (nextCss !== cssText)
                outBody = Buffer.from(nextCss, "utf-8");
        }
        else if (knownByNfc.size > 1 && (extLower === ".js" || extLower === ".mjs")) {
            const jsText = data.toString("utf-8");
            const nextJs = rewritePreviewJs(jsText, knownByNfc, rootPrefix);
            if (nextJs !== jsText)
                outBody = Buffer.from(nextJs, "utf-8");
        }
        res.writeHead(200, {
            "Content-Type": /^text\/|javascript|json/.test(mime) ? `${mime}; charset=utf-8` : mime,
            "Content-Security-Policy": previewPolicy(origin, remoteHosts),
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-store",
        });
        res.end(req.method === "HEAD" ? undefined : outBody);
    });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    return { origin, base: `${origin}/${token}`, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }) };
}
const live = new Set();
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
function killTree(pid) {
    if (!pid)
        return;
    if (process.platform === "win32") {
        try {
            spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        }
        catch { /* already gone */ }
        return;
    }
    try {
        process.kill(-pid, "SIGKILL");
    }
    catch { /* no such group: already gone */ }
    try {
        process.kill(pid, "SIGKILL");
    }
    catch { /* already gone */ }
}
function reap(c) {
    killTree(c.pid);
    killTree(c.reaper);
    c.reaper = undefined;
    try {
        fs.rmSync(c.profile, { recursive: true, force: true });
    }
    catch { /* the browser may still hold a file for a moment */ }
}
/**
 * Something that ends the browser when this process cannot. Killed outright (SIGKILL — a
 * runner's hard timeout) this process runs no handler, and a page that never yields keeps the
 * browser's own stop from firing: the whole tree then ran on, one renderer at full load
 * (verification 2026-11-17, V-7). So a small shell waits out the limit in a process group of
 * its own and kills the browser's group — after checking that the group's leader is still a
 * browser started for a preview, since a process id can be given to something else. A capture
 * that ends normally ends the reaper first.
 */
export function startReaper(pid, seconds) {
    if (process.platform === "win32" || !pid || !Number.isInteger(pid) || pid < 2)
        return undefined;
    const wait = Math.max(1, Math.ceil(seconds));
    const script = `sleep ${wait}; if ps -o command= -p ${pid} 2>/dev/null | grep -q -- "ef-share-preview-"; then kill -9 -${pid} 2>/dev/null; kill -9 ${pid} 2>/dev/null; fi`;
    try {
        const reaper = spawn("/bin/sh", ["-c", script], { stdio: "ignore", detached: true });
        reaper.once("error", () => { });
        reaper.unref();
        return reaper.pid;
    }
    catch {
        return undefined;
    }
}
function reapAll() { for (const c of live)
    reap(c); }
const onSignal = (signal) => {
    reapAll();
    for (const s of SIGNALS)
        process.removeListener(s, onSignal);
    // hand the signal back, now with nothing of ours listening: the default action ends the process
    process.kill(process.pid, signal);
};
function watch(c) {
    if (live.size === 0) {
        process.on("exit", reapAll);
        for (const s of SIGNALS)
            process.on(s, onSignal);
    }
    live.add(c);
}
function unwatch(c) {
    live.delete(c);
    if (live.size === 0) {
        process.removeListener("exit", reapAll);
        for (const s of SIGNALS)
            process.removeListener(s, onSignal);
    }
}
/**
 * A run that is killed outright (SIGKILL) cannot clean up: its browser is ended by the reaper
 * (startReaper), but the profile directory stays. The next capture removes those left for
 * over an hour — never a younger one, which may belong to a capture running now.
 *
 * Only what a capture of this tool left: a directory of that name which is the person's own
 * and holds the marker a capture writes into its profile (PROFILE_MARKER, a plain file) — or
 * holds nothing at all, which is removed as an empty directory is. 0.12.0 wrote no marker: a
 * profile it left is known by the name mkdtemp gave it and the browser's own `Local State`
 * file in it (review of 0.12.1, R1-10). Until 0.12.1 any `ef-share-preview-*` directory was
 * emptied unseen, in a temp folder that can be shared (release review 2026-11-20, note 7).
 * `uid` is injected in tests.
 */
export function sweepStaleProfiles(tmp = os.tmpdir(), now = Date.now(), uid = typeof process.getuid === "function" ? process.getuid() : null) {
    let removed = 0;
    let names;
    try {
        names = fs.readdirSync(tmp);
    }
    catch {
        return 0;
    }
    for (const name of names) {
        if (!name.startsWith("ef-share-preview-"))
            continue;
        const dir = path.join(tmp, name);
        try {
            const st = fs.lstatSync(dir);
            if (!st.isDirectory() || now - st.mtimeMs < 3_600_000)
                continue;
            if (process.platform !== "win32" && uid !== null && st.uid !== uid)
                continue;
            if (fs.readdirSync(dir).length === 0) {
                fs.rmdirSync(dir);
            }
            else {
                const plainFile = (file) => { try {
                    return fs.lstatSync(path.join(dir, file)).isFile();
                }
                catch {
                    return false;
                } };
                const ours = plainFile(PROFILE_MARKER) || (LEGACY_PROFILE_NAME.test(name) && plainFile("Local State"));
                if (!ours)
                    continue;
                fs.rmSync(dir, { recursive: true, force: true });
            }
            removed++;
        }
        catch { /* gone, or not ours to remove */ }
    }
    return removed;
}
function runBrowser(browser, args, timeoutMs, capture) {
    return new Promise((resolve) => {
        let done = false;
        let timer;
        const finish = (v) => {
            if (done)
                return;
            done = true;
            if (timer)
                clearTimeout(timer);
            // whatever is left of the tree goes with it — a helper can outlive the process that started it
            killTree(capture.pid);
            capture.pid = undefined;
            killTree(capture.reaper);
            capture.reaper = undefined;
            resolve(v);
        };
        let child;
        try {
            child = spawn(browser, args, { stdio: "ignore", detached: process.platform !== "win32", windowsHide: true });
        }
        catch {
            finish("failed");
            return;
        }
        capture.pid = child.pid;
        capture.reaper = startReaper(child.pid, timeoutMs / 1000 + 10);
        timer = setTimeout(() => finish("timeout"), Math.max(1, timeoutMs));
        child.once("error", () => finish("failed"));
        child.once("exit", () => finish("exited"));
    });
}
/**
 * Take the picture of one result: `entry` is the page's path relative to its
 * folder, `files` everything the result publishes (the entry included).
 * Returns the picture or the reason there is none; it does not throw.
 */
export async function captureResultPreview(opts) {
    const browser = opts.browser === undefined ? findBrowser() : opts.browser;
    if (!browser)
        return { ok: false, reason: opts.browser === undefined ? whyNoBrowser() : "no browser was given" };
    const started = Date.now();
    const limit = opts.timeoutMs ?? PREVIEW.timeoutMs;
    const capture = { pid: undefined, profile: "" };
    let served = null;
    const drop = () => { try {
        fs.rmSync(opts.outFile, { force: true });
    }
    catch { /* nothing to remove */ } };
    try {
        sweepStaleProfiles();
        capture.profile = fs.mkdtempSync(path.join(os.tmpdir(), "ef-share-preview-"));
        fs.writeFileSync(path.join(capture.profile, PROFILE_MARKER), "", { mode: 0o600 }); // ours: sweepStaleProfiles looks for it
        watch(capture);
        served = await serveResultFiles(opts.files, opts.remoteHosts, opts.entry);
        fs.mkdirSync(path.dirname(opts.outFile), { recursive: true, mode: 0o700 });
        drop();
        const common = [
            // no GPU process, and software WebGL in its place: a 3D result draws the same on every machine
            "--disable-gpu", "--enable-unsafe-swiftshader",
            // Keep the framed page in the wrapper's process. Chrome gives a sandboxed frame a process of its
            // own, and the time the page is given to draw itself (--virtual-time-budget) is the top-level
            // page's: the wrapper had nothing to wait for, so the picture was taken a fraction of a second
            // into the result's run — before a 100 ms timer, before data fetched after load (verification
            // 2026-11-16, V-1). The frame is as confined as before: its sandbox and both policies are
            // unchanged, and the profile is thrown away.
            "--disable-features=IsolateSandboxedIframes",
            // the picture does not depend on whether the author's system is in dark mode
            "--blink-settings=preferredColorScheme=1",
            "--hide-scrollbars", "--mute-audio", "--no-first-run", "--no-default-browser-check",
            "--disable-extensions", "--disable-sync", "--disable-component-update",
            // the browser is here to load one local page: none of the services it runs for itself in the
            // background (update and safe-browsing checks, metrics, hints) has a request to make
            "--disable-background-networking",
            `--user-data-dir=${capture.profile}`, `--window-size=${PREVIEW.width},${PREVIEW.height}`,
            `--virtual-time-budget=${PREVIEW.settleMs}`, `--timeout=${PREVIEW.stopLoadingMs}`, `--screenshot=${opts.outFile}`,
        ];
        const url = `${served.base}/${encodeURIComponent(FRAME_PATH)}`;
        // "new" headless is the one current browsers ship. An old one only knows the plain flag and
        // exits at once without a file — only then is the plain flag tried, and never after a timeout:
        // one limit covers every attempt.
        let how = "failed";
        for (const mode of ["--headless=new", "--headless"]) {
            const left = limit - (Date.now() - started);
            if (left <= 0) {
                how = "timeout";
                break;
            }
            how = await runBrowser(browser, [mode, ...common, url], left, capture);
            if (fs.existsSync(opts.outFile) || how !== "exited")
                break;
        }
        const seconds = ((Date.now() - started) / 1000).toFixed(0);
        if (!fs.existsSync(opts.outFile)) {
            return {
                ok: false,
                reason: how === "timeout" ? `the page was still not drawn after ${seconds} s` : how === "failed" ? "the browser could not be started" : "the browser did not produce a picture",
            };
        }
        let data = fs.readFileSync(opts.outFile);
        if (!pngSize(data)) {
            drop();
            return { ok: false, reason: "the browser wrote something that is not a PNG picture" };
        }
        // one flat colour says nothing about the result (a page that hangs, or draws only after a click)
        if (isFlatPng(data)) {
            drop();
            return { ok: false, reason: "the page had drawn nothing when the picture was taken" };
        }
        // a short page leaves the bottom of the window blank: those rows are cut
        let trimmed = data;
        try {
            trimmed = trimPngBottom(data, { minHeight: PREVIEW.minHeight, pad: PREVIEW.bottomMargin });
        }
        catch { /* an unusual PNG is kept as it came */ }
        // re-encoding can come out larger than the browser's own file: never lose the picture to that
        if (trimmed !== data && pngSize(trimmed) && !(trimmed.length > PREVIEW.maxBytes && data.length <= PREVIEW.maxBytes)) {
            fs.writeFileSync(opts.outFile, trimmed);
            data = trimmed;
        }
        const size = pngSize(data);
        if (data.length > PREVIEW.maxBytes) {
            drop();
            return { ok: false, reason: `the picture is ${(data.length / 1048576).toFixed(1)} MB, over the ${(PREVIEW.maxBytes / 1048576).toFixed(0)} MB a preview may be` };
        }
        if ([size.width, size.height].some((n) => n < PREVIEW.minPixels || n > PREVIEW.maxPixels)) {
            drop();
            return { ok: false, reason: `the picture is ${size.width}×${size.height} pixels; a preview is between ${PREVIEW.minPixels} and ${PREVIEW.maxPixels} a side` };
        }
        try {
            fs.chmodSync(opts.outFile, 0o600);
        }
        catch { /* a file system without modes */ }
        return { ok: true, file: opts.outFile, bytes: data.length, width: size.width, height: size.height, ms: Date.now() - started };
    }
    catch (e) {
        drop();
        return { ok: false, reason: `the picture could not be taken: ${e.message}` };
    }
    finally {
        if (served)
            await served.close().catch(() => undefined);
        if (capture.profile)
            reap(capture);
        unwatch(capture);
    }
}
