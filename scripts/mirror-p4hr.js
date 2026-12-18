#!/usr/bin/env node
/**
 * mirror-p4hr.js (v2 — full static site generator)
 *
 * Replaces the old mirror-p4hr.js + generate-seo.js.
 * Fetches pilotsforhimsreform.org SPA content and generates
 * complete static HTML pages with working navigation, SEO, and local assets.
 *
 * Environment:
 *   MIRROR_DOMAIN  (default: himsprogram.info)
 *   SOURCE_DOMAIN  (default: pilotsforhimsreform.org)
 */
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const MIRROR_DOMAIN = process.env.MIRROR_DOMAIN || 'himsprogram.info';
const SOURCE_DOMAIN = process.env.SOURCE_DOMAIN || 'pilotsforhimsreform.org';
const SOURCE_URL = `https://${SOURCE_DOMAIN}`;
const MIRROR_URL = `https://${MIRROR_DOMAIN}`;
const BUILD_NUMBER = process.env.GITHUB_RUN_NUMBER || '0';
const BUILD_TIME = new Date().toISOString();
const DISPLAY_TIME = new Date().toLocaleString('en-US', {
  timeZone: 'UTC', year:'numeric', month:'numeric', day:'numeric',
  hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false
});
const FETCH_DELAY = 500;

console.log('═══════════════════════════════════════════════════════════');
console.log(`  P4HR Mirror Generator — ${MIRROR_DOMAIN}`);
console.log(`  Source: ${SOURCE_DOMAIN} | Build #${BUILD_NUMBER}`);
console.log(`  Time: ${DISPLAY_TIME} UTC`);
console.log('═══════════════════════════════════════════════════════════\n');

// ─── Utilities ──────────────────────────────────────────────────────────────

// Every fetch goes straight to the source over HTTPS. Earlier versions fell
// back to three public relay services (pubproxy.com, corsproxy.io and
// api.allorigins.win) when a direct fetch failed. A relay sees each request
// and can change the response, and whatever it returned was published here as
// if it had come from the source. Without them, a page that cannot be fetched
// keeps its last good copy (step 7).
//
// curl and wget run through execFileSync with an argument list, so no shell
// ever parses a URL or a file name.
const CURL_BASE = [
  '--silent', '--show-error', '--location', '--fail',
  '--proto', '=https', '--proto-redir', '=https',
  '--connect-timeout', '10',
];
const XHR_HEADER = 'X-Requested-With: XMLHttpRequest';

function run(bin, args, opts = {}) {
  return execFileSync(bin, args, Object.assign({
    encoding: 'utf-8', maxBuffer: 5 * 1024 * 1024, timeout: 30000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }, opts));
}

function fetchText(url, xhr = false) {
  const methods = [
    { bin: 'curl', label: 'curl',
      args: [...CURL_BASE, '--max-time', '20', ...(xhr ? ['-H', XHR_HEADER] : []), url] },
    { bin: 'curl', label: 'curl http/1.1',
      args: [...CURL_BASE, '--max-time', '20', '--http1.1', ...(xhr ? ['-H', XHR_HEADER] : []), url] },
    { bin: 'wget', label: 'wget',
      args: ['-q', '-O', '-', '--timeout=20', '--max-redirect=5', ...(xhr ? [`--header=${XHR_HEADER}`] : []), url] },
  ];
  let firstErr = '';
  for (let i = 0; i < methods.length; i++) {
    try {
      const result = run(methods[i].bin, methods[i].args);
      if (result && result.length > 200) {
        if (i > 0) console.log(`   (fetch ok via ${methods[i].label})`);
        return result;
      }
      if (!firstErr) firstErr = `${methods[i].label}: short response (${result ? result.length : 0} bytes)`;
    } catch (e) {
      const msg = String((e && (e.stderr || e.message)) || e).trim().split('\n').pop();
      if (!firstErr) firstErr = `${methods[i].label}: ${msg}`;
    }
    if (i < methods.length - 1) sleep(2000);
  }
  if (firstErr) process.stdout.write(`(${firstErr.slice(0, 140)}) `);
  return null;
}

function fetchBinary(url, dest) {
  try {
    run('curl', [...CURL_BASE, '--max-time', '30', '-o', dest, url], { encoding: 'buffer', timeout: 40000 });
    return fs.statSync(dest).size > 0;
  } catch (e) { return false; }
}

// Wait without starting a process.
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
function sleep(ms) { Atomics.wait(SLEEP_CELL, 0, 0, ms); }

// Page names come from remote content — loadPage() calls scraped out of the
// P4HR shell and the keys of page-meta.json. They become part of a URL handed
// to curl and a write path in step 7. No shell is involved any more (see
// fetchText), but a name containing ".." could still write outside the
// repository, and quotes in a name would land inside generated HTML
// attributes. Neither is reachable today, but nothing upstream guarantees
// that. Unicode is allowed (page titles carry
// curly apostrophes); shell metacharacters and traversal are not.
const UNSAFE_NAME = /["'`$;|&<>\\\n\r\t*?(){}\[\]!~]/;
function isSafePageName(p) {
  if (typeof p !== 'string' || !p) return false;
  if (!p.toLowerCase().endsWith('.html')) return false;
  if (p.length > 200) return false;
  if (p.startsWith('/') || p.startsWith('.')) return false;
  if (p.includes('..') || p.includes('//')) return false;
  if (UNSAFE_NAME.test(p)) return false;
  return true;
}
function esc(s) { return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
// JSON for <script type="application/ld+json">. Escaping <, > and & keeps a
// title that contains "</script>" from closing the block early.
function ldJson(v) { return JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026'); }

// Fetch related-links.json once at build time for static Related Articles
let RELATED_DATA = null;
function loadRelatedLinks() {
  if (RELATED_DATA !== null) return RELATED_DATA;
  try {
    const raw = fetchText(`${SOURCE_URL}/related-links.json`);
    RELATED_DATA = raw ? JSON.parse(raw) : {};
    // Same reason as page-meta.json: the homepage's SPA script reads it.
    if (raw && Object.keys(RELATED_DATA.related || {}).length) fs.writeFileSync('related-links.json', raw);
    console.log(`   Related-links loaded: ${Object.keys(RELATED_DATA.related || {}).length} pages`);
  } catch (e) {
    console.log(`   Related-links FAILED: ${e.message}`);
    RELATED_DATA = {};
  }
  return RELATED_DATA;
}


// ─── Original framing: per-page editorial notes (mirror-only content) ───────
// Populate page-notes.json in the repo root:  { "faq.html": "Original text…" }
// Pages without an entry get nothing — boilerplate repeated across 177 pages
// would itself read as duplicate content.
let PAGE_NOTES = {};
try {
  if (fs.existsSync('page-notes.json')) {
    PAGE_NOTES = JSON.parse(fs.readFileSync('page-notes.json', 'utf-8')) || {};
    console.log(`   Page notes loaded: ${Object.keys(PAGE_NOTES).length} pages with original framing`);
  }
} catch (e) { console.log(`   page-notes.json parse failed: ${e.message}`); }

function buildEditorialNote(pageName) {
  const note = PAGE_NOTES[pageName];
  if (!note || note.trim().length < 40) return '';
  // Emitted as <section>, NOT <aside>: P4HR styles its nav sidebar with a bare
  // `aside` selector (width:250px; height:100vh; position:sticky), which any
  // <aside> we emit inherits wholesale. Using <aside> also made the note's
  // links match the mobile nav handler's closest('aside a') selector.
  return `\n<section class="mirror-note" role="note" aria-label="Editorial context">\n  <h2>Context</h2>\n  <p>${note}</p>\n</section>\n`;
}

// Build static Related Articles HTML for a page
function buildRelatedArticles(pageName) {
  const data = loadRelatedLinks();
  const rel = (data.related || {})[pageName];
  if (!rel || !rel.length) return '';
  const stand = data.standalone_titles || {};
  // Upstream related-links.json changed schema on 2026-08-26: "related" lists
  // now carry {slug, title} objects instead of bare filename strings. The old
  // string-only code passed the object through `|| rp` into .replace() and
  // crashed the whole build (TypeError: label.replace is not a function),
  // freezing the mirror at the 2026-08-26T20:21Z deploy. Accept both forms.
  const items = rel.map(function(entry) {
    const isObj = entry && typeof entry === 'object';
    const rp = String((isObj ? entry.slug : entry) || '');
    if (!rp || rp === pageName) return '';
    let label = (isObj && typeof entry.title === 'string' && entry.title)
             || stand[rp] || (pageMeta[rp] && pageMeta[rp].title) || rp;
    if (typeof label !== 'string') label = rp;
    label = label.replace(/\s*\|\s*(Pilots for HIMS Reform|P4HR)\s*$/, '');
    return `    <li><a href="/${rp}">${esc(label)}</a></li>`;
  }).filter(Boolean);
  if (!items.length) return '';
  return `\n<nav class="related-articles" aria-label="Related articles">\n  <h2>Related Articles</h2>\n  <ul>\n${items.join('\n')}\n  </ul>\n</nav>\n`;
}

// ─── Repeated removal ───────────────────────────────────────────────────────
// Removes every match of re, again and again, until the text stops changing.
// A single pass can leave a new match behind when one sits inside another
// (for example "<scr<script></script>ipt>"); repeating cannot. CodeQL's
// "incomplete multi-character sanitization" check recommends this form.
function removeAll(text, re) {
  let out = text;
  let previous;
  do {
    previous = out;
    out = out.replace(re, '');
  } while (out !== previous);
  return out;
}

// ─── Element boundaries ─────────────────────────────────────────────────────
// The main site's markup is plain hand-written HTML, so finding where one
// element ends needs no parser: count the start and end tags of its name and
// step over comments and <script> and <style> bodies, whose text is not
// markup. Tag names match in any letter case.
function tagAt(html, pos, name) {
  if (html.substr(pos, name.length).toLowerCase() !== name) return false;
  const c = html.charAt(pos + name.length);
  return c === '' || c === '>' || c === '/' || /\s/.test(c);
}

// For a comment, <script> or <style> that starts at i (a "<"): where its body
// starts, where its end tag starts and the index just past it. null otherwise.
function opaqueAt(html, i) {
  if (html.startsWith('<!--', i)) {
    const e = html.indexOf('-->', i + 4);
    const close = e < 0 ? html.length : e;
    return { bodyStart: i + 4, closeStart: close, end: e < 0 ? html.length : e + 3 };
  }
  for (const name of ['script', 'style']) {
    if (!tagAt(html, i + 1, name)) continue;
    const gt = html.indexOf('>', i);
    if (gt < 0) return { bodyStart: html.length, closeStart: html.length, end: html.length };
    let j = gt + 1;
    while ((j = html.indexOf('</', j)) !== -1) {
      if (tagAt(html, j + 2, name)) {
        const endGt = html.indexOf('>', j);
        return { bodyStart: gt + 1, closeStart: j, end: endGt < 0 ? html.length : endGt + 1 };
      }
      j += 2;
    }
    return { bodyStart: gt + 1, closeStart: html.length, end: html.length };
  }
  return null;
}

// How deep the given tag nesting stands at the end of `html`, starting from
// `depth`. Stray end tags never take it below zero.
function tagDepthAfter(html, tagName, depth) {
  const name = tagName.toLowerCase();
  let i = 0;
  while ((i = html.indexOf('<', i)) !== -1) {
    const opaque = opaqueAt(html, i);
    if (opaque) { i = opaque.end; continue; }
    const closing = html.charAt(i + 1) === '/';
    const at = i + (closing ? 2 : 1);
    if (!tagAt(html, at, name)) { i++; continue; }
    const gt = html.indexOf('>', at);
    if (gt < 0) break;
    if (closing) depth = Math.max(0, depth - 1);
    else if (html.charAt(gt - 1) !== '/') depth++;
    i = gt + 1;
  }
  return depth;
}

// Index of the "<" of the end tag that closes the element whose start tag
// ends at `from`, or -1 when it never closes.
function closingTagIndex(html, tagName, from) {
  const name = tagName.toLowerCase();
  let depth = 1;
  let i = from;
  while ((i = html.indexOf('<', i)) !== -1) {
    const opaque = opaqueAt(html, i);
    if (opaque) { i = opaque.end; continue; }
    const closing = html.charAt(i + 1) === '/';
    const at = i + (closing ? 2 : 1);
    if (!tagAt(html, at, name)) { i++; continue; }
    const gt = html.indexOf('>', at);
    if (gt < 0) return -1;
    if (closing) {
      if (--depth === 0) return i;
    } else if (html.charAt(gt - 1) !== '/') {
      depth++;
    }
    i = gt + 1;
  }
  return -1;
}

// Splits markup into its <script> elements and everything else.
function takeScripts(html) {
  const scripts = [];
  let markup = '';
  let last = 0;
  let i = 0;
  while ((i = html.indexOf('<', i)) !== -1) {
    const opaque = opaqueAt(html, i);
    if (!opaque) { i++; continue; }
    if (tagAt(html, i + 1, 'script')) {
      scripts.push({
        open: html.slice(i, opaque.bodyStart),
        body: html.slice(opaque.bodyStart, opaque.closeStart),
      });
      markup += html.slice(last, i);
      last = opaque.end;
    }
    i = opaque.end;
  }
  return { markup: markup + html.slice(last), scripts };
}

// ─── Title and description for pages outside page-meta.json ────────────────
// A standalone page carries its own <title> and meta description. A fragment
// has neither, so its first heading and first real paragraph stand in. The
// result is plain text; buildPage() escapes it.
const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '\u2014', ndash: '\u2013',
  rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201d', ldquo: '\u201c', hellip: '\u2026',
};
function plainText(html) {
  return String(html)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') {
        const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
      }
      const k = e.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, k) ? NAMED_ENTITIES[k] : m;
    })
    .replace(/\s+/g, ' ')
    .trim();
}
function metaFromDocument(raw, pageName) {
  const pick = (re) => { const m = raw.match(re); return m ? plainText(m[1]) : ''; };
  let title = pick(/<title[^>]*>([\s\S]*?)<\/title>/i) || pick(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  title = title.replace(/^[\p{Extended_Pictographic}\uFE0F\u200D\s]+/u, '');
  if (!title) title = pageName.replace(/\.html$/, '').replace(/[-_]+/g, ' ');
  if (!title.includes('|')) title += ' | Pilots for HIMS Reform';
  let desc = pick(/<meta\s+name=["']description["']\s+content=["']([^"']*)["']/i)
          || pick(/<meta\s+content=["']([^"']*)["']\s+name=["']description["']/i);
  if (!desc) {
    for (const m of raw.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
      const text = plainText(m[1]);
      if (text.length >= 60) { desc = text; break; }
    }
  }
  if (desc.length > 160) desc = desc.slice(0, 157).replace(/\s+\S*$/, '') + '\u2026';
  return { title, description: desc || `FAA HIMS program information: ${title.split('|')[0].trim()}.` };
}

// ─── Google tag removal ─────────────────────────────────────────────────────
// Removes the gtag.js loader, its standard inline config block and the
// "Google tag" comment. Step 12 reports any gtag call that survives.
const GOOGLE_TAG_PATTERNS = [
  /<!--\s*Google tag \(gtag\.js\)\s*-->\s*/gi,
  /<script\b[^>]*\bsrc=["'][^"']*googletagmanager\.com[^"']*["'][^>]*>\s*<\/script>\s*/gi,
  /<script\b[^>]*>\s*window\.dataLayer\s*=\s*window\.dataLayer\s*\|\|\s*\[\];?(?:(?!<\/script>)[\s\S])*?<\/script>\s*/gi,
  /<noscript>(?:(?!<\/noscript>)[\s\S])*?googletagmanager\.com(?:(?!<\/noscript>)[\s\S])*?<\/noscript>\s*/gi,
];
function stripGoogleTag(html) {
  let out = html;
  for (const re of GOOGLE_TAG_PATTERNS) out = removeAll(out, re);
  return out;
}

// ─── Source footer boilerplate removal ──────────────────────────────────────
// Both patterns are constrained to a SINGLE <p> element via (?:(?!<\/p>)[\s\S])*?.
// The earlier lazy [\s\S]*? form began matching at the FIRST <p> in the
// document, so whenever the <footer> strip below failed to fire (disclaimer not
// wrapped in <footer>), it deleted the entire article body along with it.
const P_COPYRIGHT  = /<p[^>]*>(?:(?!<\/p>)[\s\S])*?©\s*20\d{2} Pilots for HIMS Reform(?:(?!<\/p>)[\s\S])*?<\/p>/gi;
const P_DISCLAIMER = /<p[^>]*>(?:(?!<\/p>)[\s\S])*?Disclaimer:(?:(?!<\/p>)[\s\S])*?not constitute legal(?:(?!<\/p>)[\s\S])*?<\/p>/gi;

// ─── Page CSS scoping ───────────────────────────────────────────────────────
// P4HR pages ship <style> blocks that style kickers, badges, meta lines and CTA
// buttons. Deleting them wholesale left naked text on 21 pages — e.g. the
// "P4HR — Oversight & Accountability" eyebrow above the H1 on
// submit-faa-complaint-dot-oig.html, and the "PDF" badges in the library pages.
//
// Rather than delete, every selector is rewritten under #main-content so page
// CSS cannot reach the shell's nav <aside>, .container or banner. Rules anchored
// on html/body/:root are dropped (they cannot be meaningfully scoped), and
// position:fixed|sticky is stripped because a fixed element escapes its
// container no matter how its selector is scoped — that is precisely how the
// editorial note ended up overlaying the page.
const CSS_SCOPE = '#main-content';

function scopeSelector(sel) {
  sel = sel.trim();
  if (!sel) return null;
  if (/^(from|to|\d+(\.\d+)?%)$/i.test(sel)) return sel;   // @keyframes stop — never scope
  if (/^(html|body|:root)\b/i.test(sel)) return null;      // shell-level — drop
  if (sel.indexOf(CSS_SCOPE) === 0) return sel;            // already scoped
  return CSS_SCOPE + ' ' + sel;
}

function scopeCssRules(css) {
  let out = '';
  let i = 0;
  while (i < css.length) {
    if (css.startsWith('/*', i)) {
      const e = css.indexOf('*/', i + 2);
      i = e < 0 ? css.length : e + 2;
      continue;
    }
    const brace = css.indexOf('{', i);
    if (brace < 0) break;
    const prelude = css.slice(i, brace).replace(/\/\*[\s\S]*?\*\//g, '').trim();
    let depth = 1, j = brace + 1;
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') depth--;
      j++;
    }
    const body = css.slice(brace + 1, j - 1);
    i = j;

    if (prelude.startsWith('@')) {
      const at = prelude.split(/[\s({]/)[0].toLowerCase();
      if (at === '@media' || at === '@supports') {
        const inner = scopeCssRules(body);            // recurse: scope the rules inside
        if (inner.trim()) out += prelude + ' {\n' + inner + '}\n';
      } else if (at === '@keyframes' || at === '@-webkit-keyframes' || at === '@font-face') {
        out += prelude + ' {' + body + '}\n';         // stops/descriptors pass through
      }
      continue;                                        // @import/@charset/@page dropped
    }

    const sels = prelude.split(',').map(scopeSelector).filter(Boolean);
    if (!sels.length) continue;
    const cleanBody = body.replace(/(^|;)\s*position\s*:\s*(fixed|sticky)\s*(?=;|$)/gi, '$1');
    if (!cleanBody.replace(/[;\s]/g, '')) continue;
    out += sels.join(', ') + ' {' + cleanBody + '}\n';
  }
  return out;
}

// Pull every <style> block out of the content and return the scoped equivalent.
function scopePageStyles(content) {
  const blocks = [];
  // A single pass can be defeated by nesting: removing the inner block of
  // "<sty<style></style>le>…</style>" reassembles an outer <style> that then
  // reaches the output unscoped. Repeat until the content stops changing.
  // Each pass that matches strictly shortens the string, so this terminates.
  let prev;
  do {
    prev = content;
    content = content.replace(/<style[^>]*>([\s\S]*?)<\/style>/gi, function (_m, css) {
      blocks.push(css);
      return '';
    });
  } while (content !== prev);
  if (!blocks.length) return { content: content, css: '' };
  const raw = blocks.join('\n').replace(/@(import|charset)[^;]*;/gi, '');
  return { content: content, css: scopeCssRules(raw) };
}

/**
 * FIX 3 — Strip embedded <head> blocks from page content.
 * Preserves page-specific <style> rules (FAQ accordion, etc.) while
 * removing body/html/container-level CSS that conflicts with mirror shell.
 */
function cleanPageContent(raw, pageName) {
  let content = raw;

  // Standalone pages (articles the main site also publishes as complete
  // documents) mark their article body with data-p4hr-main-fragment. The main
  // site shows only that element's content inside its own layout, and so does
  // the mirror. The rest of such a document is the standalone page's own
  // header bar and footer, which earlier builds carried into 31 pages here.
  const fragment = /<([a-z][a-z0-9-]*)\b[^>]*\sdata-p4hr-main-fragment\b[^>]*>/i.exec(content);
  if (fragment) {
    const start = fragment.index + fragment[0].length;
    const end = closingTagIndex(content, fragment[1], start);
    if (end !== -1) content = content.substring(start, end);
  }

  // Strip sticky-subscribe button — renders unstyled after CSS stripping
  content = content.replace(/<a class="sticky-subscribe"[\s\S]*?<\/a>/gi, '');

  // ─── Runs on ALL content, fragment or full document ───
  // P4HR serves most pages as bare fragments with no <head>, so these used to
  // be skipped by the early return below — leaving GA reinjected and the
  // source footer intact on every fragment page.
  content = stripGoogleTag(content);
  content = removeAll(content, /<script>\s*window\.dataLayer[\s\S]*?<\/script>/gi);
  content = content.replace(/<footer[\s\S]*?<\/footer>/gi, '');
  // Pages that bring their own footer fill in its year from a script. With
  // the footer gone that lookup finds nothing and the script throws, so let
  // it tolerate a missing element.
  content = content.replace(/document\.getElementById\((['"])([\w-]+)\1\)\.textContent\s*=\s*new Date\(\)\.getFullYear\(\)/g,
    "(document.getElementById('$2') || {}).textContent = new Date().getFullYear()");
  content = content.replace(P_COPYRIGHT, '');
  content = content.replace(P_DISCLAIMER, '');

  // Extract and scope page CSS BEFORE the branch below. This has to happen
  // ahead of the <head> strip, because fragments that do carry a <head> keep
  // their <style> inside it — stripping the head first would discard the CSS.
  const styled = scopePageStyles(content);
  content = styled.content;
  const cleanedStyles = styled.css.trim().length > 20
    ? '<style id="mirror-page-css">\n' + styled.css + '</style>\n'
    : '';

  const trimmed = content.trimStart();
  const isFullDoc = trimmed.startsWith('<!DOCTYPE') || trimmed.startsWith('<!doctype') ||
      trimmed.startsWith('<html') || trimmed.startsWith('<head');
  const hasEmbeddedHead = content.includes('<head>') || content.includes('<head ');

  if (!isFullDoc && !hasEmbeddedHead) {
    return cleanedStyles + content;
  }

  if (isFullDoc) {
    var bodyStart = content.indexOf('<body');
    var bodyTagEnd = bodyStart > -1 ? content.indexOf('>', bodyStart) + 1 : -1;
    var bodyClose = content.lastIndexOf('</body>');
    if (bodyTagEnd > 0 && bodyClose > bodyTagEnd) {
      content = content.substring(bodyTagEnd, bodyClose);
    } else {
      content = content.replace(/<head[\s\S]*?<\/head>/gi, '');
      content = content.replace(/<\/?html[^>]*>/gi, '');
      content = content.replace(/<\/?body[^>]*>/gi, '');
      content = content.replace(/^<!(DOCTYPE|doctype)[^>]*>/m, '');
    }
    console.log('(full-doc cleaned) ');
  }

  // Strip remaining <head> sections (styles are already extracted above)
  content = content.replace(/<head[\s\S]*?<\/head>/gi, '');

  return cleanedStyles + content;
}

// ═══════════════════════════════════════════════════════════════════════════
// STEP 1: Download images, favicons, logos locally
// ═══════════════════════════════════════════════════════════════════════════

console.log('1. Downloading images & favicons...');
const imagesDir = path.join(process.cwd(), 'images');
if (!fs.existsSync(imagesDir)) fs.mkdirSync(imagesDir, { recursive: true });

const ASSETS = [
  'P4HR-Newest-Logo-Medium.png',
  'fb.png',
  'x.jpg',
  'truthsocial.png',
  'favicon.ico',
  'favicon.svg',
  'favicon-96x96.png',
  'apple-touch-icon.png',
  'web-app-manifest-192x192.png',
  'web-app-manifest-512x512.png',
  'site.webmanifest',
];

// Assets are fetched on every build and replaced only when the download passes
// a format check and differs from the committed copy. The old rule (skip any
// file younger than 24 hours) never fired in CI, because a fresh checkout
// stamps every file with the current time, so the logo here had drifted from
// the main site's.
const ASSET_CHECKS = {
  '.png': (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  '.jpg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  '.ico': (b) => b.length > 4 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0,
  '.svg': (b) => /<svg[\s>]/i.test(b.subarray(0, 4096).toString('utf-8')),
  '.webmanifest': (b) => { try { JSON.parse(b.toString('utf-8')); return true; } catch (e) { return false; } },
};
const localManifest = (text) => text.replace(/https?:\/\/pilotsforhimsreform\.org\/images\//g, '/images/');
for (const asset of ASSETS) {
  const dest = path.join(imagesDir, asset);
  const tmp = `${dest}.download`;
  const check = ASSET_CHECKS[path.extname(asset).toLowerCase()] || ((b) => b.length > 0);
  let status = '✗ download failed, kept existing';
  if (fetchBinary(`${SOURCE_URL}/images/${asset}`, tmp)) {
    let fresh = fs.readFileSync(tmp);
    if (asset === 'site.webmanifest') fresh = Buffer.from(localManifest(fresh.toString('utf-8')), 'utf-8');
    if (!check(fresh)) status = '✗ failed format check, kept existing';
    else if (fs.existsSync(dest) && fresh.equals(fs.readFileSync(dest))) status = '· unchanged';
    else { fs.writeFileSync(dest, fresh); status = '✓ updated'; }
  }
  try { fs.unlinkSync(tmp); } catch (e) { /* nothing to remove */ }
  console.log(`   ${status}: ${asset}`);
}

// Fix the web manifest to reference our local paths
const manifestPath = path.join(imagesDir, 'site.webmanifest');
if (fs.existsSync(manifestPath)) {
  try {
    let manifest = fs.readFileSync(manifestPath, 'utf-8');
    // Rewrite any absolute P4HR paths to local
    manifest = manifest.replace(/https?:\/\/pilotsforhimsreform\.org\/images\//g, '/images/');
    fs.writeFileSync(manifestPath, manifest);
    console.log('   ✓ site.webmanifest paths updated');
  } catch (e) { /* ignore */ }
}
console.log('');

// ═══════════════════════════════════════════════════════════════════════════
// STEP 2: Fetch the SPA shell
// ═══════════════════════════════════════════════════════════════════════════
console.log('2. Fetching SPA shell...');
const shell = fetchText(SOURCE_URL);
if (!shell) {
  try {
    const dbg = spawnSync('curl', ['-v', '-sS', '-L', '-o', '/dev/null', '--connect-timeout', '20', '--max-time', '30', SOURCE_URL], { encoding: 'utf-8', timeout: 40000 });
    console.log('DEBUG curl output:\n' + String(dbg.stderr || '').split('\n').slice(0, 50).join('\n'));
  } catch(e) { console.log('DEBUG error: ' + e.message); }
  console.error('FATAL: Could not fetch shell'); process.exit(1);
}

// ═══════════════════════════════════════════════════════════════════════════
// STEP 3: Extract PAGE_META (SEO titles + descriptions for every page)
// ═══════════════════════════════════════════════════════════════════════════

console.log('3. Extracting PAGE_META...');
let pageMeta = {};
// P4HR moved PAGE_META to external page-meta.json — fetch it directly
try {
  const metaRaw = fetchText(`${SOURCE_URL}/page-meta.json`);
  if (metaRaw) pageMeta = JSON.parse(metaRaw) || {};
  // The homepage keeps the main site's SPA script, which fetches
  // /page-meta.json on load. Serve the same file here so that request works.
  if (metaRaw && Object.keys(pageMeta).length) fs.writeFileSync('page-meta.json', metaRaw);
} catch (e) {
  console.log(`   page-meta.json fetch failed: ${e.message}`);
}
// Fallback: legacy inline PAGE_META block
if (Object.keys(pageMeta).length === 0) {
  const metaBlock = shell.match(/const PAGE_META\s*=\s*\{([\s\S]*?)\n\s*\};/);
  if (metaBlock) {
    const re = /'([^']+)':\s*\{\s*title:\s*'((?:[^'\\]|\\.)*)'\s*,\s*description:\s*'((?:[^'\\]|\\.)*)'\s*\}/g;
    let m;
    while ((m = re.exec(metaBlock[1])) !== null) {
      pageMeta[m[1]] = {
        title: m[2].replace(/\\'/g, "'"),
        description: m[3].replace(/\\'/g, "'")
      };
    }
  }
}
console.log(`   OK ${Object.keys(pageMeta).length} page meta entries\n`);

// ═══════════════════════════════════════════════════════════════════════════
// STEP 4: Build the complete page list
// ═══════════════════════════════════════════════════════════════════════════

console.log('4. Building page list...');
const allPages = new Set();

// From navigation
const navRe = /loadPage\('([^']+)'\)/g;
let nm;
while ((nm = navRe.exec(shell)) !== null) allPages.add(nm[1]);

// From PAGE_META
Object.keys(pageMeta).forEach(p => allPages.add(p));

// Known extra pages referenced in homepage content
['emergency-toolkit.html', 'hims-voices-project.html', 'subscribe.html',
  'p4hr-act-2026.html', 'wings-of-reform-launch.html',
  'bio-mike-danford.html', 'bio-maurice-macewen.html', 'bio-diego-garcia.html'
].forEach(p => allPages.add(p));

// The main site's sitemap lists SPA pages as /?page=X.html and standalone
// pages as /X.html. Links back to the main site use the form it lists. A page
// it does not list gets /X.html, which the main site serves directly or
// redirects to /?page=X.html, so that form works for both kinds.
const SOURCE_SPA = new Set();
const SOURCE_STANDALONE = new Set();
{
  const sm = fetchText(`${SOURCE_URL}/sitemap.xml`) || '';
  const root = `${SOURCE_URL}/`;
  let listed = 0;
  for (const m of sm.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
    listed++;
    const loc = m[1].replace(/&amp;/g, '&');
    if (!loc.startsWith(root)) continue;
    const rest = loc.slice(root.length);
    try {
      if (rest.startsWith('?page=')) SOURCE_SPA.add(decodeURIComponent(rest.slice(6)));
      else if (/^[^?#]+\.html$/i.test(rest)) SOURCE_STANDALONE.add(decodeURIComponent(rest));
    } catch (e) { /* skip a malformed entry */ }
  }
  console.log(`   Main-site sitemap: ${listed} URLs, ${SOURCE_SPA.size} SPA pages, ${SOURCE_STANDALONE.size} standalone pages`);
}
function sourceUrlFor(pageName) {
  return SOURCE_SPA.has(pageName)
    ? `${SOURCE_URL}/?page=${encodeURIComponent(pageName)}`
    : `${SOURCE_URL}/${encodeURI(pageName)}`;
}

// The main site now publishes most new articles as standalone pages, which
// never appear in page-meta.json. The mirror takes them from the sitemap
// instead. Pages that only work on, or belong to, the main site stay there:
// donations, the two submission forms, the Evaluator Transparency Compass
// pages, and the terms and privacy notices. A standalone page that turns out
// to contain a form is left on the main site as well (step 7).
const SOURCE_ONLY = new Set([
  'donate.html', 'share-your-experience.html', 'submit-concern.html',
  'compass.html', 'browse-providers.html', 'do-not-fly.html',
  'evaluator-transparency.html', 'methodology.html',
  'terms.html', 'p4hr-privacy-anonymity-polished.html',
]);
const FROM_SITEMAP = new Set([...SOURCE_STANDALONE].filter(p => !SOURCE_ONLY.has(p) && !allPages.has(p)));
FROM_SITEMAP.forEach(p => allPages.add(p));

// Pages the main site serves but lists nowhere, though mirrored pages link to
// them (stories.html links the first two).
['to-ask-for-help-is-brave.html', 'harley-lowe-story.html', 'mission.html',
  'vision.html', 'president-trump-letter.html'
].forEach(p => allPages.add(p));

// Remove externals and special pages
['donate.html'].forEach(p => allPages.delete(p));
SOURCE_ONLY.forEach(p => allPages.delete(p));
[...allPages].filter(p => p.includes('://')).forEach(p => allPages.delete(p));

// Drop anything that could break out of the fetch command or escape the repo
const rejected = [...allPages].filter(p => !isSafePageName(p));
rejected.forEach(p => allPages.delete(p));
if (rejected.length) {
  console.log(`   ! ${rejected.length} page name(s) rejected as unsafe:`);
  rejected.forEach(p => console.log(`     - ${JSON.stringify(p)}`));
}

console.log(`   ✓ ${allPages.size} pages to generate\n`);

// ═══════════════════════════════════════════════════════════════════════════
// STEP 5: Prepare the shell template
// ═══════════════════════════════════════════════════════════════════════════

console.log('5. Preparing template...');

/**
 * Rewrite all internal links from SPA format to static file format.
 * Also rewrites image paths to local /images/ directory.
 */
function rewriteLinks(html) {
  let r = html;

  // Nav links: ?page=X.html and /?page=X.html → /X.html
  r = r.replace(/href="\/?\?page=\/*([^"]+)"/g, 'href="/$1"');

  // Remove SPA onclick handlers (href already works for navigation)
  r = r.replace(/ onclick="loadPage\('[^']+'\);\s*window\.history\.pushState\(\{\},\s*'',\s*'\?page=[^']+'\);\s*return false;"/g, '');

  // Images: /images/X → /images/X (keep local — they're downloaded)
  // No rewrite needed for /images/ since we download them locally.

   // Content images not in our local /images/ set → absolute P4HR URL
  r = r.replace(/src="images\//g, `src="${SOURCE_URL}/images/`);
  r = r.replace(/src="\/images\/(?!P4HR-Newest|fb\.|x\.|truthsocial|favicon|apple-touch|web-app|site\.web)/g, `src="${SOURCE_URL}/images/`);
  
  // Files (PDFs, etc.): /files/X → absolute P4HR URL (not mirrored)
  r = r.replace(/href="\/files\//g, `href="${SOURCE_URL}/files/`);
  // Also catch relative file links (no leading slash) in content fragments
  r = r.replace(/href="files\//g, `href="${SOURCE_URL}/files/`);

  // Remaining loadPage JS calls → direct navigation
  r = r.replace(/loadPage\('\/*([^']+)'\)/g, "window.location.href='/$1'");

  // onclick ?page= → direct
  r = r.replace(/window\.location\.href='\?page=\/*([^']*)'/g, "window.location.href='/$1'");

  // Any remaining href="?page=X" or "/?page=X" in content
  r = r.replace(/href="\/?\?page=\/*([^"]+)"/g, 'href="/$1"');

  // The main site's search box (site-search.js and site-search.css) loads
  // /search-index.json from whatever site it runs on. The mirror does not
  // carry that index, so here the script could only fail.
  r = r.replace(/<link\b[^>]*\bhref=["']\/?site-search\.css[^"']*["'][^>]*>\s*/gi, '');
  r = removeAll(r, /<script\b[^>]*\bsrc=["']\/?site-search\.js[^"']*["'][^>]*>\s*<\/script>\s*/gi);

  return r;
}

// Split shell at the main-content boundary. Since the main site's redesign on
// 2026-12-16 the tag carries role and aria-label attributes, and the exact
// string '<div id="main-content">' this used to look for no longer occurs, so
// every build from #1103 on stopped here. Match the id, whatever else the tag
// carries, and find the element's real end by counting tags: the homepage
// content and the shell's closing part are cut there.
const MC_OPEN_RE = /<div\s(?:[^>]*?\s)?id\s*=\s*(["'])main-content\1[^>]*>/i;
const mcMatch = MC_OPEN_RE.exec(shell);
if (!mcMatch) { console.error('FATAL: No main-content div found in shell'); process.exit(1); }
const mcIdx = mcMatch.index;
const mcEnd = mcIdx + mcMatch[0].length;
const mcClose = closingTagIndex(shell, 'div', mcEnd);
if (mcClose === -1) { console.error('FATAL: main-content div never closes in the shell'); process.exit(1); }

// Shell BEFORE main-content: <html><head>...<body><nav>...<div id="main-content">
let shellBefore = rewriteLinks(shell.substring(0, mcEnd));

// Remove the main site's Google tag. Swapping in a dummy measurement ID (the
// earlier approach) still loaded gtag.js from googletagmanager.com on every
// page, so every visit here still sent a request to Google.
shellBefore = stripGoogleTag(shellBefore);

// Remove the original canonical (we inject per-page)
shellBefore = shellBefore.replace(/<link\s+rel="canonical"\s+href="[^"]*"\s*\/?\s*>/g, '');

// ─── Strip P4HR duplicate meta tags that conflict with per-page SEO ──────
shellBefore = shellBefore.replace(/<meta\s+content="[^"]*"\s+name="description"\s*\/?>/g, '');
shellBefore = shellBefore.replace(/<meta\s+content="[^"]*"\s+name="keywords"\s*\/?>/g, '');
shellBefore = shellBefore.replace(/<meta\s+content="[^"]*"\s+name="author"\s*\/?>/g, '');
shellBefore = shellBefore.replace(/<meta\s+name="twitter:[^"]*"\s+content="[^"]*"\s*\/?>/g, '');
shellBefore = shellBefore.replace(/<meta\s+content="[^"]*"\s+property="og:image"\s*\/?>/g, '');
// Width, height, type and alt text of the main site's sharing image. Each page
// here names its own og:image, which these would misdescribe.
shellBefore = shellBefore.replace(/<meta\s+property="og:image:[a-z]+"\s+content="[^"]*"\s*\/?>/g, '');
shellBefore = shellBefore.replace(/<meta\s+content="[^"]*"\s+property="og:image:[a-z]+"\s*\/?>/g, '');
shellBefore = shellBefore.replace(/<meta\s+content="[^"]*"\s+property="og:type"\s*\/?>/g, '');
shellBefore = shellBefore.replace(/<meta\s+content="[^"]*"\s+property="og:locale"\s*\/?>/g, '');
shellBefore = shellBefore.replace(/<meta\s+name="robots"\s+content="[^"]*"\s*\/?>/g, '');
shellBefore = removeAll(shellBefore, /<script type="application\/ld\+json">\s*\{[^}]*"@type"\s*:\s*"Organization"[\s\S]*?<\/script>/g);
shellBefore = removeAll(shellBefore, /<script type="application\/ld\+json">\s*\{[^}]*"@type"\s*:\s*"WebSite"[\s\S]*?<\/script>/g);
shellBefore = shellBefore.replace(/<meta\s+property="og:site_name"\s+content="[^"]*"\s*\/?>/g, '');
shellBefore = shellBefore.replace(/<meta\s+name="application-name"\s+content="[^"]*"\s*\/?>/g, '<meta name="application-name" content="FAA HIMS Program Information">');

// ─── Inject CSS for fixed resource network panel (CSS-only, no DOM changes) ─
const mirrorCSS = `
<style id="mirror-enhancements">
  /* FIX 1: Hamburger + close buttons — hidden on desktop, positioned on mobile */
  #hamburger-toggle,
  #close-menu-toggle {
    display: none !important;
  }
  @media (max-width: 768px) {
    #hamburger-toggle {
      display: flex !important;
      z-index: 10001 !important;
      top: 52px !important;
      position: fixed !important;
      right: 15px !important;
    }
    #close-menu-toggle {
      z-index: 10001 !important;
      top: 52px !important;
      position: fixed !important;
      right: 15px !important;
    }
  }
  /* Fixed resource network panel — right side, doesn't scroll with content */
  #mirror-resource-network {
    position: fixed;
    top: 48px;
    right: 0;
    width: 320px;
    bottom: 0;
    overflow-y: auto;
    z-index: 9000;
    scrollbar-width: thin;
    scrollbar-color: #2a3f55 transparent;
  }
  #mirror-resource-network::-webkit-scrollbar { width: 5px; }
  #mirror-resource-network::-webkit-scrollbar-track { background: transparent; }
  #mirror-resource-network::-webkit-scrollbar-thumb { background: #2a3f55; border-radius: 3px; }

  /* Constrain entire layout to leave room for the fixed panel */
  .container {
    width: calc(100vw - 320px) !important;
    max-width: calc(100vw - 320px) !important;
  }
  body {
    overflow-x: hidden;
  }
  main {
    max-width: 100% !important;
    overflow-x: hidden !important;
  }
  /* FIX 4: Prevent content from running under resource panel.
     .container is display:flex in the P4HR shell, so #main-content is a
     flex item. Without flex-grow it shrink-to-fits its content and the
     column collapses. min-width:0 lets it shrink below intrinsic width
     instead of overflowing on long URLs and wide tables. */
  #main-content {
    flex: 1 1 auto !important;
    min-width: 0 !important;
    max-width: 100% !important;
    overflow: hidden !important;
    box-sizing: border-box !important;
    padding-right: 16px !important;
  }
  #main-content > * {
    max-width: 100% !important;
    overflow-wrap: break-word !important;
    word-wrap: break-word !important;
  }
  /* Force page-level footers to flow normally (not float/overlap) */
  #main-content footer {
    clear: both !important;
    float: none !important;
    position: static !important;
    width: 100% !important;
  }

  /* Resource card styles */
  .rn-card {
    display: block;
    background: #162332;
    padding: 12px 14px;
    border-radius: 8px;
    text-decoration: none;
    color: #fff;
    border: 1px solid #2a3f55;
    transition: transform 0.2s ease, border-color 0.2s ease;
    margin-bottom: 8px;
  }
  .rn-card:hover {
    transform: translateY(-2px);
    border-color: #4a90d9;
  }
  .rn-card strong { display: block; margin-bottom: 3px; font-size: 0.88rem; }
  .rn-card small  { color: #8899aa; font-size: 0.78rem; line-height: 1.3; }
  .rn-card--active {
    border-color: #4a90d9;
    background: #1a2d42;
  }
  .rn-card--active strong { color: #7cb9ff; }

  /* Responsive: collapse panel below 1080px */
  @media (max-width: 1080px) {
    #mirror-resource-network {
      position: static;
      width: 100%;
      max-height: unset;
      overflow-y: visible;
    }
    .container {
      width: 100% !important;
      max-width: 100% !important;
    }
    #main-content {
      padding-right: 0 !important;
    }
  }

  /* Editorial context block — mirror-only original content.
     Class-only selector, with explicit resets. P4HR styles its nav sidebar
     with a bare 'aside' selector: width:250px; height:100vh; position:sticky.
     max-width cannot override an explicit width, so an <aside> note rendered
     as a 250px x 100vh column and pushed page content to y=1187 — below the
     fold on a 1100px viewport. The resets stay as belt-and-braces even though
     the note is now emitted as <section>. */
  .mirror-note {
    width: auto !important;
    height: auto !important;
    min-height: 0 !important;
    position: static !important;
    overflow: visible !important;
    max-width: 900px; margin: 1.5rem auto 2rem; padding: 1rem 1.25rem;
    border-left: 4px solid #4a90d9; background: rgba(74,144,217,.07);
    border-radius: 6px; box-sizing: border-box;
  }
  .mirror-note h2 { font-size: 1rem; margin: 0 0 .5rem; letter-spacing: .02em; }
  .mirror-note p { margin: 0; line-height: 1.6; }

  /* Related Articles styling (page CSS is stripped, so style here) */
  nav.related-articles {
    margin: 2.5rem auto 1rem;
    padding: 1.25rem 20px 0;
    border-top: 1px solid rgba(128,128,128,.35);
    max-width: 900px;
  }
  nav.related-articles h2 { font-size: 1.15rem; margin: 0 0 .6rem; }
  nav.related-articles ul { margin: 0; padding-left: 1.2rem; }
  nav.related-articles li { margin: .35rem 0; }

  /* Push page TOC sidebars left of the resource network panel */
  #toc-sidebar {
    right: 340px !important;
  }
  button#toc-toggle,
  button[onclick*="toc-sidebar"],
  button[style*="position:fixed"][style*="right:20px"] {
    right: 340px !important;
  }
  @media (max-width: 1080px) {
    #toc-sidebar {
      right: 20px !important;
    }
    button#toc-toggle,
    button[onclick*="toc-sidebar"] {
      right: 20px !important;
    }
  }

  /* FAQ accordion styles (stripped from page content, re-added here) */
  .faq-accordion { max-width: 800px; margin: 0 auto; }
  .faq-item { margin-bottom: 10px; border: 1px solid #ddd; border-radius: 8px; overflow: hidden; }
  .faq-question { padding: 16px 20px; cursor: pointer; display: flex; justify-content: space-between; align-items: center; font-weight: 600; background: #fff; }
  .faq-question:hover { background: #f0f4f8; }
  .faq-answer { display: none; padding: 16px 20px; background: #f9f9f9; border-top: 1px solid #eee; line-height: 1.6; }

  /* The main site's sticky Subscribe and Donate buttons sit at the bottom
     right, under the fixed panel; on wide screens move them left of it. */
  @media (min-width: 1081px) {
    .sticky-subscribe, .sticky-donate { right: 340px !important; }
  }

  /* Mobile: hide panel entirely (nav sidebar takes priority) */
  @media (max-width: 768px) {
    #mirror-resource-network {
      display: none;
    }
  }
</style>`;
shellBefore = shellBefore.replace('</head>', mirrorCSS + '\n</head>');

// Shell AFTER content: extract real P4HR scripts + add network footer
const YEAR = new Date().getFullYear();

// Everything the main site puts after main-content: the sticky Subscribe and
// Donate buttons with their styles, the menu button styles, and its scripts.
// The markup comes along as it is. Each script is carried whole, chosen by
// what it does. Earlier builds cut the menu script from its toggleSection()
// onward, and since the redesign toggleSection() calls helpers defined above
// it in the same block, so every menu click would have thrown.
const bodyCloseIdx = shell.lastIndexOf('</body>');
const shellTail = takeScripts(shell.substring(mcClose + '</div>'.length,
  bodyCloseIdx > mcClose ? bodyCloseIdx : shell.length));
const tailMarkup = rewriteLinks(stripGoogleTag(shellTail.markup)).trim();
// The main site leaves its .container div open to the end of the page.
// Browsers close it at </body>; close it there explicitly, so the pages
// validate. Counted, not assumed, in case the main site starts closing it.
const openShellDivs = tagDepthAfter(tailMarkup, 'div', tagDepthAfter(shell.substring(0, mcIdx), 'div', 0));

// The main site's navigation script reads the page name from ?page=X.html and
// marks the matching /?page= link in the menu; on the mirror each page is its
// own file. p4MirrorPage() and p4MirrorLinkPage() (defined in shellAfter)
// give it the same answers here. Its three standard footer links go to the
// main site, which carries those pages.
function mirrorNavScript(body) {
  const swaps = [
    ["new URLSearchParams(location.search).get('page')", 'p4MirrorPage()'],
    ["new URL(a.href,location.href).searchParams.get('page')", 'p4MirrorLinkPage(a.href)'],
    ['a[href^="/?page="]', 'a[href$=".html"]'],
    ["'/?page=", `'${SOURCE_URL}/?page=`],
  ];
  let out = body;
  for (const [from, to] of swaps) {
    if (out.includes(from)) out = out.split(from).join(to);
    else console.warn(`   ⚠ navigation script no longer contains ${from}`);
  }
  return out;
}

let p4hrScripts = '';
const carried = [];
const leftBehind = [];
for (const s of shellTail.scripts) {
  const srcAttr = s.open.match(/\ssrc\s*=\s*["']?([^"'\s>]+)/i);
  if (srcAttr) { leftBehind.push(srcAttr[1]); continue; }      // site-search.js
  const body = s.body;
  if (/function\s+toggleSection\b/.test(body)) {
    p4hrScripts += `<script>${body}</script>\n`;
    carried.push('menus and appearance');
  } else if (/function\s+bindTocToggle\b/.test(body)) {
    p4hrScripts += `<script>${body}</script>\n`;
    carried.push('table of contents');
  } else if (/function\s+(syncNavigation|p4DecoratePage)\b/.test(body)) {
    p4hrScripts += `<script>${mirrorNavScript(body)}</script>\n`;
    carried.push('page styling and menu highlight');
  } else if (/function\s+loadPage\b/.test(body)) {
    leftBehind.push('page loader (loadPage)');                // in-page navigation
  } else if (/script\.google\.com|FORM_ENDPOINT/.test(body)) {
    leftBehind.push('form submission');                        // forms stay on the main site
  } else {
    leftBehind.push(`unrecognized script (${body.trim().slice(0, 40).replace(/\s+/g, ' ')}…)`);
  }
}
console.log(`   ✓ Scripts carried: ${carried.join(', ') || 'none'}`);
if (leftBehind.length) console.log(`   · Scripts left on the main site: ${leftBehind.join('; ')}`);
if (!carried.includes('menus and appearance')) {
  console.warn('   ⚠ No menu script found in the shell: the menus will not open');
}

const shellAfter = `
</div><!-- /main-content -->

<!-- ═══ Fixed Resource Network Panel (CSS position:fixed, no DOM restructuring) ═══ -->
<div id="mirror-resource-network">
  <div style="background:#0d1b2a;color:#ccc;padding:20px 16px;font-family:'Arimo',sans-serif;min-height:100%;">
    <h2 style="color:#fff;text-align:center;margin:0 0 6px;font-size:1.1rem;font-weight:700;">Comprehensive HIMS Resource Network</h2>
    <p style="text-align:center;color:#aaa;margin:0 0 16px;font-size:0.8rem;line-height:1.3;">
      Complete ecosystem of pilot advocacy, community support, and reform resources.
    </p>

    <a class="rn-card rn-card--active" href="/">
      <strong>Program Information</strong>
      <small>Comprehensive FAA HIMS program details, requirements, and advocacy resources</small>
    </a>
    <a class="rn-card" href="https://faahims.wiki/">
      <strong>FAA HIMS Wiki</strong>
      <small>Sourced reference article on the HIMS program, with a searchable archive of the primary documents</small>
    </a>
    <a class="rn-card" href="https://faahims.rehab/">
      <strong>HIMS Claims and the Record</strong>
      <small>The program's success claims, quoted from their sources and set beside the record</small>
    </a>
    <a class="rn-card" href="https://hims-victims.freeforums.net/">
      <strong>Pilot Forum</strong>
      <small>Independent forum where pilots compare notes on HIMS AMEs, testing, costs and timelines</small>
    </a>
    <a class="rn-card" href="https://faahimsprogram.com/">
      <strong>HIMS Program Resource Center</strong>
      <small>How the HIMS process works, from treatment and certification to monitoring, with reform and pilots' rights</small>
    </a>
    <a class="rn-card" href="https://aeromedicalcompass.org">
      <strong>Aeromedical Compass</strong>
      <small>Independent AME directory and aeromedical guidance for pilots and controllers</small>
    </a>
    <a class="rn-card" href="https://pilotsforhimsreform.org">
      <strong style="color:#7cb9ff;">★ Reform Advocacy (Main Site)</strong>
      <small>Official Pilots for HIMS Reform organization leading policy change efforts</small>
    </a>

    <div style="text-align:center;margin-top:16px;font-size:0.75rem;">
      <div style="margin-bottom:6px;">
        <strong style="color:#4a90d9;">6 HR</strong> Update Frequency &nbsp;·&nbsp;
        <strong style="color:#4a90d9;">7</strong> Linked Sites
      </div>
      <div>
        <strong style="color:#4a90d9;">24/7</strong> Information Access
      </div>
    </div>

    <div style="text-align:center;padding-top:16px;margin-top:16px;border-top:1px solid #2a3f55;">
      <p style="font-size:0.75rem;color:#778;margin:0 0 4px;">
        &copy; ${YEAR} Pilots for HIMS Reform. All rights reserved. |
        <a href="${sourceUrlFor('terms.html')}" style="color:#4a90d9;">Terms</a> |
        <a href="${sourceUrlFor('privacy.html')}" style="color:#4a90d9;">Privacy</a>
      </p>
      <p style="font-size:0.72rem;margin:0 0 4px;">
        <a href="/site-index.html" style="color:#4a90d9;">Complete page index</a>
      </p>
      <p style="font-size:0.68rem;color:#556;margin:0;">
        Not affiliated with the FAA or official HIMS Program.
      </p>
    </div>
  </div>
</div>

${tailMarkup}

<script>
// Page names for the main site's navigation script (see mirrorNavScript in
// scripts/mirror-p4hr.js): here a page is its own file, /about.html, where the
// main site uses /?page=about.html.
function p4MirrorPage() {
  var q = new URLSearchParams(location.search).get('page');
  if (q) return q;
  var f = location.pathname.replace(/^[/]+/, '');
  try { f = decodeURIComponent(f); } catch (e) { /* keep it encoded */ }
  return f && f !== 'index.html' ? f : null;
}
function p4MirrorLinkPage(href) {
  try {
    var u = new URL(href, location.href);
    if (u.origin !== location.origin) return null;
    var f = decodeURIComponent(u.pathname.replace(/^[/]+/, ''));
    return f && f !== 'index.html' ? f : null;
  } catch (e) { return null; }
}
</script>
${p4hrScripts}
<script>
// Keep the menu buttons below the banner, which wraps to two lines on
// phones. The main site's stylesheet pins their position with !important,
// so it is set the same way here.
function placeMenuButtons() {
  var banner = document.getElementById('mirror-banner');
  var top = (banner ? banner.offsetHeight : 44) + 8;
  ['hamburger-toggle', 'close-menu-toggle'].forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.style.setProperty('top', top + 'px', 'important');
  });
}
placeMenuButtons();
window.addEventListener('resize', placeMenuButtons);

// Fix TOC button and sidebar position below banner
var tocBtn = document.getElementById('toc-toggle');
if (tocBtn) tocBtn.style.top = '52px';
var tocSidebar = document.getElementById('toc-sidebar');
if (tocSidebar) { tocSidebar.style.top = '90px'; tocSidebar.style.right = '340px'; }

// Close TOC when clicking a link inside it
if (tocSidebar) {
  tocSidebar.addEventListener('click', function(e) {
    if (e.target.tagName === 'A') {
      tocSidebar.style.display = 'none';
    }
  });
}

// FIX 2: Close mobile nav sidebar after selecting a link
document.addEventListener('click', function(e) {
  var link = e.target.closest('aside a');
  if (!link) return;
  var href = link.getAttribute('href');
  // Checking javascript: alone left data: and vbscript: through — both also
  // execute script. Leading whitespace and control characters are stripped by
  // the URL parser, so the test tolerates them too. The backslashes are
  // doubled because this script sits inside a JavaScript template literal:
  // single ones wrote a raw NUL byte into every page, and every browser then
  // rejected this whole script block as an invalid regular expression.
  if (href && href !== '#' && !/^[\\u0000-\\u0020]*(?:javascript|data|vbscript):/i.test(href)) {
    var aside = document.querySelector('aside');
    if (aside && aside.classList.contains('active')) {
      aside.classList.remove('active');
      document.body.classList.remove('menu-open');
      var h = document.getElementById('hamburger-toggle');
      var c = document.getElementById('close-menu-toggle');
      if (h) h.style.display = 'flex';
      if (c) c.style.display = 'none';
    }
  }
});

// The main site's page loader is not carried (static mirror: each page is a
// file). Any loadPage() call left in page content navigates instead.
window.loadPage = function(p) { window.location.href = '/' + String(p).replace(/^[/]+/, ''); };
// Also close on sub-nav link clicks (handles onclick handlers)
document.addEventListener('DOMContentLoaded', function() {
  var subLinks = document.querySelectorAll('aside nav ul li ul li a');
  subLinks.forEach(function(link) {
    link.addEventListener('click', function() {
      var aside = document.querySelector('aside');
      if (aside) {
        aside.classList.remove('active');
        document.body.classList.remove('menu-open');
        var h = document.getElementById('hamburger-toggle');
        var c = document.getElementById('close-menu-toggle');
        if (h) h.style.display = 'flex';
        if (c) c.style.display = 'none';
      }
    });
  });
});
</script>
<script>
// Collapse any grid in the content column that does not fit it into a single
// column. Only grids that overflow are touched.
(function () {
  function fit() {
    var mc = document.getElementById('main-content');
    if (!mc) return;
    var limit = mc.getBoundingClientRect().right + 2;
    mc.querySelectorAll('div, section, article, aside, figure, ul, ol, main').forEach(function (el) {
      if (el.getAttribute('data-mirror-collapsed')) return;
      var d = getComputedStyle(el).display;
      if (d !== 'grid' && d !== 'inline-grid') return;
      var over = el.scrollWidth > el.clientWidth + 2;
      for (var i = 0; !over && i < el.children.length; i++) {
        if (el.children[i].getBoundingClientRect().right > limit) over = true;
      }
      if (over) {
        el.style.gridTemplateColumns = '1fr';
        el.setAttribute('data-mirror-collapsed', '1');
      }
    });
  }
  window.addEventListener('load', fit);
  window.addEventListener('resize', fit);
})();
</script>
${'</div>'.repeat(openShellDivs)}
</body>
</html>`;

// Homepage content: everything inside main-content, which ends at mcClose.
// (The earlier cut-off guessed the end from where scripts began, and took the
// shell's scripts into the homepage a second time. The edits that followed it
// rewrote the old homepage's network grid, which the redesign removed.)
const homepageContent = rewriteLinks(shell.substring(mcEnd, mcClose));

console.log(`   ✓ Template ready`);
console.log(`     Shell before: ${shellBefore.length} bytes`);
console.log(`     Shell after:  ${shellAfter.length} bytes`);
console.log(`     Homepage:     ${homepageContent.length} bytes\n`);

// ═══════════════════════════════════════════════════════════════════════════
// Page builder function
// ═══════════════════════════════════════════════════════════════════════════

// modified: YYYY-MM-DD of the last content change (from sitemap state), or
// undefined for pages that carry no date (404).
function buildPage(pageName, content, meta, modified) {
  const title = meta?.title || `${pageName.replace(/[-_]/g, ' ').replace('.html', '')} | FAA HIMS Program Information`;
  const desc = meta?.description || 'FAA HIMS program information and pilot advocacy resources.';
  const canonical = pageName === 'index.html' ? MIRROR_URL + '/' : `${MIRROR_URL}/${encodeURI(pageName)}`;
  const p4hrLink = ['index.html', '404.html', 'site-index.html'].includes(pageName)
    ? `${SOURCE_URL}/` : sourceUrlFor(pageName);
  const updatedTag = modified ? `\n    <meta property="og:updated_time" content="${modified}"/>` : '';
  const webPage = { '@context': 'https://schema.org', '@type': 'WebPage', name: title, description: desc, url: canonical };
  if (modified) webPage.dateModified = modified;
  webPage.isPartOf = { '@type': 'WebSite', name: 'FAA HIMS Program Information', url: MIRROR_URL, alternateName: 'HIMS Program Info' };

  // The main site's script puts an article's publication date under its
  // title, from page-meta.json. Only this page's date is needed, so it is
  // written into the page rather than fetched.
  const pageDates = {};
  const pm = pageMeta[pageName];
  if (pm && /^\d{4}-\d{2}-\d{2}$/.test(pm.datePublished || '')) pageDates[pageName] = { datePublished: pm.datePublished };

  // SEO meta block
  // FAQPage schema for FAQ page — rich results eligibility
  let faqSchema = '';
  if (pageName === 'faq.html') {
    const faqPairs = [];
    const qRe = /<div class="faq-question"[^>]*>\s*<span>([\s\S]*?)<\/span>/g;
    const aRe = /<div class="faq-answer"[^>]*>([\s\S]*?)<\/div>/g;
    const questions = []; const answers = [];
    let qm, am;
    while ((qm = qRe.exec(content)) !== null) questions.push(qm[1].trim());
    while ((am = aRe.exec(content)) !== null) answers.push(removeAll(am[1], /<[^>]*>/g).trim().substring(0, 300));
    for (let fi = 0; fi < Math.min(questions.length, answers.length); fi++) {
      faqPairs.push({"@type":"Question","name":questions[fi],"acceptedAnswer":{"@type":"Answer","text":answers[fi]}});
    }
    if (faqPairs.length > 2) {
      faqSchema = `\n    <script type="application/ld+json">\n    ${ldJson({"@context":"https://schema.org","@type":"FAQPage","mainEntity":faqPairs})}\n    </script>`;
    }
  }
  const seo = `
    <!-- Mirror SEO: ${MIRROR_DOMAIN} -->
    <title>${esc(title)}</title>
    <meta name="description" content="${esc(desc)}"/>
    <meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large"/>
    <link rel="canonical" href="${canonical}"/>
    <link rel="alternate" hreflang="en" href="${canonical}"/>
    <link rel="alternate" hreflang="x-default" href="${canonical}"/>
    <link rel="preload" as="image" href="/images/P4HR-Newest-Logo-Medium.png" fetchpriority="high"/>
    <meta property="og:title" content="${esc(title)}"/>
    <meta property="og:description" content="${esc(desc)}"/>
    <meta property="og:type" content="website"/>
    <meta property="og:url" content="${canonical}"/>
    <meta property="og:site_name" content="FAA HIMS Program Information"/>
    <meta property="og:image" content="${MIRROR_URL}/images/P4HR-Newest-Logo-Medium.png"/>
    <meta name="twitter:image" content="${MIRROR_URL}/images/P4HR-Newest-Logo-Medium.png"/>${updatedTag}
    <meta name="twitter:card" content="summary"/>
    <meta name="twitter:title" content="${esc(title)}"/>
    <meta name="twitter:description" content="${esc(desc)}"/>
    <script type="application/ld+json">
    ${ldJson(webPage)}
    </script>
    <script type="application/ld+json">
    {"@context":"https://schema.org","@type":"WebSite","name":"FAA HIMS Program Information","alternateName":["HIMS Program Info","FAA HIMS Program","himsprogram.info"],"url":"${MIRROR_URL}"}
    </script>
    <script type="application/ld+json">
    {"@context":"https://schema.org","@type":"BreadcrumbList","itemListElement":[{"@type":"ListItem","position":1,"name":"Home","item":"${MIRROR_URL}/"}${pageName === 'index.html' ? '' : `,{"@type":"ListItem","position":2,"name":${ldJson(title.split('|')[0].trim())},"item":"${canonical}"}`}]}
    </script>
    <script type="application/ld+json">
    {"@context":"https://schema.org","@type":"Organization","name":"FAA HIMS Program Information","url":"${MIRROR_URL}","logo":"${MIRROR_URL}/images/P4HR-Newest-Logo-Medium.png","parentOrganization":{"@type":"Organization","name":"Pilots for HIMS Reform","url":"${SOURCE_URL}"}}
    </script>${faqSchema}
    <script>var PAGE_META = ${ldJson(pageDates)}; var METetaReady = Promise.resolve(PAGE_META);</script>`;
  
  // Mirror identification banner
  const banner = `<div id="mirror-banner" style="background:linear-gradient(135deg,#1a3a5c,#2563eb);color:#fff;text-align:center;padding:8px 16px;font-size:0.82rem;font-family:'Arimo',sans-serif;position:sticky;top:0;z-index:10000;box-shadow:0 2px 4px rgba(0,0,0,0.2);">
    <strong>FAA HIMS Program Information</strong> — A
    <a href="${SOURCE_URL}" style="color:#a5d8ff;text-decoration:underline;">Pilots for HIMS Reform</a> network site
    <span style="margin-left:8px;">|</span>
    <a href="${p4hrLink}" style="color:#a5d8ff;text-decoration:underline;margin-left:8px;">View on main site →</a>
  </div>`;
  
  // Start with the shell (head + nav)
  let head = shellBefore;

  // The main site's stylesheet styles some pages by the name its script puts
  // on main-content (data-p4hr-page). Write the name into the page as well,
  // so those rules apply before any script runs.
  const pageKey = pageName === 'index.html' ? 'home' : pageName;
  head = head.replace(MC_OPEN_RE, (tag) => tag.replace(/\s*>$/, ` data-p4hr-page="${esc(pageKey)}">`));

  // Strip original meta tags that we're replacing
  head = head.replace(/<title>[^<]*<\/title>/g, '');
  head = head.replace(/<meta\s+content="[^"]*"\s+property="og:title"\s*\/?\s*>/g, '');
  head = head.replace(/<meta\s+content="[^"]*"\s+property="og:description"\s*\/?\s*>/g, '');
  head = head.replace(/<meta\s+content="[^"]*"\s+property="og:url"\s*\/?\s*>/g, '');
  head = head.replace(/<meta\s+name="description"\s+content="[^"]*"\s*\/?\s*>/g, '');
  head = head.replace(/<meta\s+property="og:title"\s+content="[^"]*"\s*\/?\s*>/g, '');
  head = head.replace(/<meta\s+property="og:description"\s+content="[^"]*"\s*\/?\s*>/g, '');
  head = head.replace(/<meta\s+property="og:url"\s+content="[^"]*"\s*\/?\s*>/g, '');

  // Inject our SEO block after <meta charset>
  const charsetPos = head.indexOf('<meta charset');
  if (charsetPos > 0) {
    const afterCharset = head.indexOf('/>', charsetPos);
    if (afterCharset > 0) {
      head = head.substring(0, afterCharset + 2) + seo + head.substring(afterCharset + 2);
    }
  } else {
    head = head.replace(/<head([^>]*)>/, (match) => match + seo);
  }

  // Inject banner after <body>
  const bodyMatch = head.match(/<body[^>]*>/);
  if (bodyMatch) {
    const bodyEnd = head.indexOf(bodyMatch[0]) + bodyMatch[0].length;
    head = head.substring(0, bodyEnd) + '\n' + banner + '\n' + head.substring(bodyEnd);
  }

  // Rewrite the content links + append static Related Articles
  const rewrittenContent = buildEditorialNote(pageName) + rewriteLinks(content) + buildRelatedArticles(pageName);

  return `${head}\n${rewrittenContent}\n${shellAfter}\n`;
}

// ═══════════════════════════════════════════════════════════════════════════
// Page dates: sitemap lastmod, og:updated_time and dateModified
// ═══════════════════════════════════════════════════════════════════════════
// A page's date advances only when its mirrored CONTENT changes. Hashes are
// taken before the shell is added, so nothing build-specific can move them.
// Previous state lives in sitemap-state.json; absent or corrupt state makes
// every page's date today, once.
const crypto = require('crypto');
const contentHash = (x) => crypto.createHash('sha1').update(String(x)).digest('hex').slice(0, 16);
const today = BUILD_TIME.split('T')[0];
const STATE_FILE = 'sitemap-state.json';
let smState = {};
try { smState = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')); } catch (e) { smState = {}; }
const newState = {};
const pageHashes = {};
const lastmodFor = (p) => {
  const h = pageHashes[p] || '';
  const prev = smState[p];
  const m = (prev && prev.h === h && /^\d{4}-\d{2}-\d{2}$/.test(prev.m)) ? prev.m : today;
  newState[p] = { h, m };
  return m;
};

// ═══════════════════════════════════════════════════════════════════════════
// STEP 6: Generate index.html (homepage)
// ═══════════════════════════════════════════════════════════════════════════

console.log('6. Generating index.html...');
const indexMeta = {
  title: `FAA HIMS Program Information & Reform | Pilot Advocacy Resource ${YEAR}`,
  description: 'Independent FAA HIMS program information center. Pilot medical certification, HIMS requirements, reform advocacy. A Pilots for HIMS Reform network resource.'
};
pageHashes['index.html'] = contentHash(homepageContent);
const indexHtml = buildPage('index.html', homepageContent, indexMeta, lastmodFor('index.html'));
fs.writeFileSync('index.html', indexHtml);
console.log(`   ✓ index.html (${(indexHtml.length / 1024).toFixed(0)}K)\n`);

// ═══════════════════════════════════════════════════════════════════════════
// STEP 7: Generate all content pages
// ═══════════════════════════════════════════════════════════════════════════

console.log(`7. Generating ${allPages.size} content pages...\n`);
let okCount = 0, failCount = 0, keptCount = 0, skippedCount = 0;
const generated = ['index.html'];
const sortedPages = [...allPages].sort();

// The main site links new articles from its news and library pages before
// they reach its sitemap or page-meta.json (two of them on 2026-12-17). A page
// linked from a listed page is mirrored too, one level deep, so the mirror
// does not trail the main site until its lists catch up. Such a page that
// cannot be fetched is skipped without counting as a failure: a broken link
// on the main site must not hold up the orphan sweep (step 7b) for good.
const DISCOVERED = new Set();
const MAX_DISCOVERED = 60;
const listedCount = sortedPages.length;
function linkedPageNames(html, fromPage) {
  const names = [];
  for (const m of html.matchAll(/\shref\s*=\s*(["'])([^"'<>]*)\1/gi)) {
    let u;
    try { u = new URL(m[2].replace(/&amp;/g, '&'), `${SOURCE_URL}/${fromPage}`); } catch (e) { continue; }
    if (u.origin !== SOURCE_URL) continue;
    let name = u.searchParams.get('page');
    if (!name) {
      try { name = decodeURIComponent(u.pathname.replace(/^\/+/, '')); } catch (e) { continue; }
    }
    if (/\.html$/i.test(name)) names.push(name);
  }
  return names;
}
function discoverFrom(html, fromPage) {
  for (const name of linkedPageNames(html, fromPage)) {
    if (DISCOVERED.size >= MAX_DISCOVERED) return;
    if (allPages.has(name) || SOURCE_ONLY.has(name) || name === 'index.html' || !isSafePageName(name)) continue;
    allPages.add(name);
    DISCOVERED.add(name);
    sortedPages.push(name);
  }
}

for (let i = 0; i < sortedPages.length; i++) {
  const pageName = sortedPages[i];
  if (pageName === 'index.html') continue;

  const shortName = pageName.length > 55 ? pageName.substring(0, 52) + '...' : pageName;
  process.stdout.write(`   [${i + 1}/${sortedPages.length}] ${shortName} `);

  const content = fetchText(`${SOURCE_URL}/${pageName}`, true);

  // Validate the response. A page that fails keeps its last good copy and its
  // place in the sitemap and site index. Dropping it from both on one bad
  // fetch told search engines the page had gone.
  let failure = '';
  if (!content || content.length < 50) failure = 'empty';
  else if (content.includes('404: Page not found') && content.length < 500) failure = '404';
  else if (MC_OPEN_RE.test(content)) failure = 'site shell returned instead of the page';
  if (failure && DISCOVERED.has(pageName)) {
    if (fs.existsSync(pageName)) {
      generated.push(pageName);
      pageHashes[pageName] = (smState[pageName] && smState[pageName].h) || '';
      keptCount++;
      console.log(`· ${failure}, found only through a link (kept last good copy)`);
    } else {
      console.log(`· ${failure}, found only through a link (skipped)`);
    }
    sleep(FETCH_DELAY); continue;
  }
  if (failure) {
    failCount++;
    if (fs.existsSync(pageName)) {
      generated.push(pageName);
      pageHashes[pageName] = (smState[pageName] && smState[pageName].h) || '';
      keptCount++;
      console.log(`✗ ${failure} (kept last good copy)`);
    } else {
      console.log(`✗ ${failure}`);
    }
    sleep(FETCH_DELAY); continue;
  }

  // A standalone page picked up from the sitemap that contains a form only
  // works on the main site, where the form posts. Leave it there.
  if ((FROM_SITEMAP.has(pageName) || DISCOVERED.has(pageName)) && /<form\b/i.test(content)) {
    console.log('· contains a form, left on the main site');
    skippedCount++; sleep(FETCH_DELAY); continue;
  }

  if (i < listedCount) discoverFrom(content, pageName);

  const pageContent = cleanPageContent(content, pageName);

  // Get SEO meta: page-meta.json first. Pages outside it (the standalone
  // articles and the few unlisted pages) carry their own title and summary.
  const meta = pageMeta[pageName] || metaFromDocument(content, pageName);
  if (!pageMeta[pageName]) pageMeta[pageName] = meta;

  pageHashes[pageName] = contentHash(pageContent);
  const html = buildPage(pageName, pageContent, meta, lastmodFor(pageName));
  // P4HR now publishes pages inside folders (articles/…). writeFileSync will
  // not create a missing parent, so make it before writing.
  const outDir = path.dirname(pageName);
  if (outDir && outDir !== '.') fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(pageName, html);
  generated.push(pageName);
  okCount++;
  console.log(`✓ (${(html.length / 1024).toFixed(0)}K)`);
  sleep(FETCH_DELAY);
}
console.log(`\n   Result: ${okCount} generated, ${failCount} failed (${keptCount} kept from the last build), ${skippedCount} left on the main site`);
if (DISCOVERED.size) {
  console.log(`   ${DISCOVERED.size} page(s) found only through links from listed pages${DISCOVERED.size >= MAX_DISCOVERED ? ' (limit reached)' : ''}:`);
  [...DISCOVERED].sort().forEach(p => console.log(`     + ${p}`));
}
console.log('');

// ═══════════════════════════════════════════════════════════════════════════
// STEP 7b: Orphan sweep — delete root .html files this build did not generate
// ═══════════════════════════════════════════════════════════════════════════
console.log('7b. Sweeping orphaned pages...');
{
  if (failCount > 0) {
    console.log(`   SKIPPED — ${failCount} page(s) failed to fetch this build;`);
    console.log(`   sweeping now could delete valid pages.\n`);
  } else {
    const keep = new Set(generated.concat(['404.html', 'site-index.html']));
    let removed = 0;
    // Sweep the root plus only those folders this build actually wrote pages
    // into, so images/, .github/ and friends are never touched.
    const sweepDirs = new Set(['.']);
    for (const g of generated) {
      const dd = path.dirname(g);
      if (dd && dd !== '.') sweepDirs.add(dd);
    }
    for (const dir of sweepDirs) {
      let entries = [];
      try { entries = fs.readdirSync(dir); } catch (e) { continue; }
      for (const f of entries) {
        if (!f.endsWith('.html')) continue;
        const rel = dir === '.' ? f : `${dir}/${f}`;
        if (keep.has(rel)) continue;
        try { fs.unlinkSync(rel); removed++; console.log(`   - removed orphan: ${rel}`); }
        catch (e) { console.log(`   ! could not remove ${rel}: ${e.message}`); }
      }
    }
    console.log(`   ${removed} orphan page(s) removed\n`);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// STEP 7c: HTML site index — link equity + crawl discovery for every page
// ═══════════════════════════════════════════════════════════════════════════
console.log('7c. Generating site-index.html...');
{
  const rows = generated
    .filter(p => p !== 'index.html' && p !== '404.html')
    .sort()
    .map(p => {
      const label = (pageMeta[p] && pageMeta[p].title
        ? pageMeta[p].title.split('|')[0].trim()
        : p.replace(/[-_]/g, ' ').replace(/\.html$/, ''));
      return `    <li><a href="/${encodeURI(p)}">${esc(label)}</a></li>`;
    }).join('\n');
  const body = `
<section style="max-width:900px;margin:0 auto;padding:24px 20px;">
  <h1>Complete page index</h1>
  <p>Every page on this site, linked in one place &mdash; ${generated.length - 1} pages covering the
  FAA HIMS program, pilot and controller rights, legal cases, and reform efforts.
  For the full advocacy site, see <a href="${SOURCE_URL}">Pilots for HIMS Reform</a>.</p>
  <ul style="columns:2;column-gap:32px;line-height:1.9;">
${rows}
  </ul>
</section>`;
  pageHashes['site-index.html'] = contentHash(rows);
  const html = buildPage('site-index.html', body, {
    title: `Complete Page Index | FAA HIMS Program Information`,
    description: `Full directory of all ${generated.length - 1} pages on himsprogram.info covering FAA HIMS program requirements, pilot rights, legal cases, and reform advocacy.`
  }, lastmodFor('site-index.html'));
  fs.writeFileSync('site-index.html', html);
  generated.push('site-index.html');
  console.log(`   OK site-index.html (${generated.length - 1} links)\n`);
}

// ═══════════════════════════════════════════════════════════════════════════
// STEP 8: Generate 404.html
// ═══════════════════════════════════════════════════════════════════════════

console.log('8. Generating 404.html...');
const notFoundContent = `
<section style="text-align:center;padding:80px 20px;font-family:'Arimo',sans-serif;">
  <h1 style="font-size:4rem;color:#e74c3c;margin-bottom:0;">404</h1>
  <h2 style="margin-top:8px;">Page Not Found</h2>
  <p style="font-size:1.1rem;color:#666;max-width:600px;margin:20px auto;">
    This page doesn't exist on this mirror. Try the
    <a href="${SOURCE_URL}">main Pilots for HIMS Reform site</a>.
  </p>
  <p id="nf-source" style="font-size:1rem;margin:0 auto 10px;"></p>
  <div style="margin-top:30px;">
    <a href="/" style="display:inline-block;padding:14px 28px;background:#1a3a5c;color:#fff;border-radius:6px;text-decoration:none;margin:8px;font-weight:600;">← Home</a>
    <a href="${SOURCE_URL}" style="display:inline-block;padding:14px 28px;background:#2563eb;color:#fff;border-radius:6px;text-decoration:none;margin:8px;font-weight:600;">Visit Main Site →</a>
  </div>
  <div style="margin-top:40px;">
    <h3>Popular Pages</h3>
    <p>
      <a href="/faq.html">FAQ</a> ·
      <a href="/about.html">About</a> ·
      <a href="/entering-hims.html">New Pilot Guide</a> ·
      <a href="/emergency-toolkit.html">Emergency Toolkit</a> ·
      <a href="/stories.html">Stories</a> ·
      <a href="/news.html">News</a>
    </p>
  </div>
</section>
<script>
(function () {
  var el = document.getElementById('nf-source');
  if (!el || location.pathname === '/404.html') return;
  var a = document.createElement('a');
  a.href = '${SOURCE_URL}' + location.pathname + location.search + location.hash;
  a.textContent = 'Try this address on ${SOURCE_DOMAIN}';
  el.appendChild(a);
})();
</script>`;
const nfHtml = buildPage('404.html', notFoundContent, {
  title: 'Page Not Found | FAA HIMS Program Information',
  description: 'The requested page was not found.'
});
fs.writeFileSync('404.html', nfHtml);
generated.push('404.html');
console.log('   ✓ 404.html\n');

// ═══════════════════════════════════════════════════════════════════════════
// STEP 9: Generate sitemap.xml
// ═══════════════════════════════════════════════════════════════════════════

console.log('9. Generating sitemap.xml...');
// Dates come from lastmodFor() (see "Page dates" above step 6).

const smPages = generated.filter(p => p !== '404.html');
const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${smPages.map(p => {
    const loc = p === 'index.html' ? MIRROR_URL + '/' : `${MIRROR_URL}/${encodeURI(p)}`;
    return `  <url><loc>${loc}</loc><lastmod>${lastmodFor(p)}</lastmod></url>`;
  }).join('\n')}
</urlset>`;
fs.writeFileSync('sitemap.xml', sitemapXml);
fs.writeFileSync(STATE_FILE, JSON.stringify(newState, null, 0));
const changedCount = smPages.filter(p => newState[p].m === today).length;
console.log(`   ✓ sitemap.xml (${smPages.length} URLs, ${changedCount} with lastmod=today)`);

// sitemap-index.xml is no longer emitted. An index is only for sites that
// exceed 50,000 URLs or split across several files; this one wrapped a single
// 20KB sitemap. Worse, Search Console reports the URL count of whatever file
// you submit, and an index contains no page URLs — so submitting the index
// showed "Success, 0 discovered pages" and looked like a failure. One sitemap,
// one row, one honest number. Remove any leftover file so it cannot be served
// stale or resubmitted by mistake.
try {
  if (fs.existsSync('sitemap-index.xml')) {
    fs.unlinkSync('sitemap-index.xml');
    console.log('   ✓ removed obsolete sitemap-index.xml');
  }
} catch (e) { console.log(`   ! could not remove sitemap-index.xml: ${e.message}`); }

// llms.txt (llmstxt.org): a plain index of the site for AI assistants, from
// the same page list and titles as the sitemap. It changes only when a page
// is added, removed or retitled.
{
  const oneLine = (v) => String(v || '').replace(/\s+/g, ' ').trim();
  const rows = smPages.filter(p => p !== 'index.html' && p !== 'site-index.html').sort().map(p => {
    const m = pageMeta[p] || {};
    const title = oneLine(m.title || p).replace(/\s*\|\s*(Pilots for HIMS Reform|P4HR)\s*$/, '').replace(/[\[\]]/g, '');
    const desc = oneLine(m.description);
    return `- [${title}](${MIRROR_URL}/${encodeURI(p)})${desc ? ': ' + desc : ''}`;
  });
  fs.writeFileSync('llms.txt', `# FAA HIMS Program Information (himsprogram.info)

> A mirror of Pilots for HIMS Reform (pilotsforhimsreform.org), the pilot advocacy organization working to reform the FAA's HIMS program. It is refreshed from the main site every six hours, and each page links to its original there.

- [Home](${MIRROR_URL}/)
- [Complete page index](${MIRROR_URL}/site-index.html)
- [Pilots for HIMS Reform, main site](${SOURCE_URL}/)
- [FAA HIMS Wiki](https://faahims.wiki/): Sourced reference article on the HIMS program, with the primary documents

## Pages

${rows.join('\n')}
`);
  console.log(`   ✓ llms.txt (${rows.length} pages)`);
}
console.log('');

// ═══════════════════════════════════════════════════════════════════════════
// STEP 10: Generate robots.txt
// ═══════════════════════════════════════════════════════════════════════════

console.log('10. Generating robots.txt...');
// Every search engine and AI assistant may read the whole site. The named
// crawlers share the one group, so the same few repository paths stay out
// for all of them; naming them only makes the welcome explicit.
fs.writeFileSync('robots.txt',
`# ${MIRROR_DOMAIN}: Pilots for HIMS Reform network
# Open to every search engine and AI crawler.

User-agent: *
User-agent: Googlebot
User-agent: Googlebot-Image
User-agent: Bingbot
User-agent: Slurp
User-agent: DuckDuckBot
User-agent: Applebot
User-agent: YandexBot
User-agent: Baiduspider
User-agent: PetalBot
User-agent: SeznamBot
User-agent: Yeti
User-agent: MojeekBot
User-agent: Qwantbot
User-agent: AhrefsBot
User-agent: GPTBot
User-agent: OAI-SearchBot
User-agent: ChatGPT-User
User-agent: ClaudeBot
User-agent: Claude-SearchBot
User-agent: Claude-User
User-agent: anthropic-ai
User-agent: PerplexityBot
User-agent: Perplexity-User
User-agent: Google-Extended
User-agent: Applebot-Extended
User-agent: CCBot
User-agent: Amazonbot
User-agent: meta-externalagent
User-agent: cohere-ai
User-agent: MistralAI-User
User-agent: DeepSeekBot
User-agent: Bytespider
User-agent: YouBot
User-agent: DuckAssistBot
User-agent: ia_archiver
User-agent: archive.org_bot
Allow: /
Disallow: /.github/
Disallow: /scripts/
Disallow: /node_modules/
Disallow: /page-notes.json

Sitemap: ${MIRROR_URL}/sitemap.xml
`);
console.log('   ✓ robots.txt\n');

// ═══════════════════════════════════════════════════════════════════════════
// STEP 11: Write CNAME & IndexNow key
// ═══════════════════════════════════════════════════════════════════════════

fs.writeFileSync('CNAME', MIRROR_DOMAIN);
console.log(`11. CNAME → ${MIRROR_DOMAIN}`);

// IndexNow verification key file
fs.writeFileSync('79cfaa07ffd0a57d6d8add4207f5d8bd.txt', '79cfaa07ffd0a57d6d8add4207f5d8bd\n');
console.log('    IndexNow key file written\n');

// ═══════════════════════════════════════════════════════════════════════════
// STEP 12: Point links to anything the mirror does not carry at the main site
// ═══════════════════════════════════════════════════════════════════════════
// Mirrored pages link to main-site pages that are never mirrored (donate.html
// and the standalone articles), to media under /files/ and /documents/, and to
// the main site's own stylesheets. On this domain each of those was a 404. This
// pass runs last, once every file of this build exists, checks each internal
// href, src, poster, action and data-src target, and points the ones that are
// missing here at the main site, which serves all of them.
console.log('12. Pointing missing targets at the main site...');
{
  const REF_RE = /(\s(?:href|src|poster|action|data-src)\s*=\s*)(["'])([^"'<>]*)\2/gi;
  const JSNAV_RE = /(window\.location\.href\s*=\s*')([^'<>]*)(')/g;
  const seen = new Map();
  const localExists = (absPath) => {
    if (seen.has(absPath)) return seen.get(absPath);
    let p;
    try { p = decodeURIComponent(absPath); } catch (e) { p = absPath; }
    const rel = p.replace(/^\/+/, '');
    let ok;
    if (rel === '' || rel.split('/').includes('..')) ok = true;   // root, or odd: leave alone
    else if (p.endsWith('/')) ok = fs.existsSync(path.join(rel, 'index.html'));
    else ok = (fs.existsSync(rel) && fs.statSync(rel).isFile()) || fs.existsSync(path.join(rel, 'index.html'));
    seen.set(absPath, ok);
    return ok;
  };
  const toSource = (value, fromPage) => {
    const v = value.trim();
    if (!v || v.startsWith('#') || v.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(v) || v.includes('${')) return null;
    const m = v.match(/^([^?#]*)([\s\S]*)$/);
    let p = m[1];
    const tail = m[2];
    if (!p) return null;
    if (!p.startsWith('/')) p = path.posix.join('/', path.posix.dirname(fromPage), p);
    if (localExists(p)) return null;
    if (/\.html?$/i.test(p) && !tail.startsWith('?')) {
      let name;
      try { name = decodeURIComponent(p.slice(1)); } catch (e) { name = p.slice(1); }
      return sourceUrlFor(name) + tail;
    }
    return SOURCE_URL + p + tail;
  };
  // Pages kept from an earlier build still carry what older versions of this
  // script wrote: the footer build stamp, the trailing build comment and the
  // raw NUL byte. Clean those too.
  const legacyCleanup = (html) => html
    .replace(/\s*<p style="font-size:0\.64rem;color:#445;margin:0;font-family:monospace;">\s*Build #\d+ \| [^<]*UTC\s*<\/p>/g, '')
    .replace(/\n?<!-- Build #\d+ \| [^>]* -->\s*$/, '\n')
    .split('[\u0000- ]').join('[\\u0000-\\u0020]');
  const counts = new Map();
  let refs = 0, filesChanged = 0;
  const leftovers = [];
  for (const page of new Set(generated)) {
    let html;
    try { html = fs.readFileSync(page, 'utf-8'); } catch (e) { continue; }
    const before = html;
    html = legacyCleanup(stripGoogleTag(html));
    const swap = (val) => {
      const to = toSource(val, page);
      if (to) { refs++; counts.set(val, (counts.get(val) || 0) + 1); }
      return to;
    };
    // A space is not allowed in a URL. Browsers mend it; validators and some
    // crawlers do not, so absolute and root-relative links get %20.
    const mend = (v) => (/^(?:https?:\/\/|\/)/i.test(v) ? v.replace(/ /g, '%20') : v);
    html = html.replace(REF_RE, (whole, pre, q, val) => {
      const out = mend(swap(val) || val);
      return out !== val ? pre + q + out + q : whole;
    });
    html = html.replace(JSNAV_RE, (whole, pre, val, post) => { const to = swap(val); return to ? pre + to + post : whole; });
    if (/googletagmanager\.com|\bgtag\s*\(/.test(html)) leftovers.push(page);
    if (html.includes('\u0000')) leftovers.push(`${page} (NUL byte)`);
    if (html !== before) { fs.writeFileSync(page, html); filesChanged++; }
  }
  console.log(`   ${refs} reference(s) in ${filesChanged} file(s) now point at ${SOURCE_DOMAIN}`);
  [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
    .forEach(([v, n]) => console.log(`     ${String(n).padStart(4)}  ${v}`));
  if (leftovers.length) {
    console.log(`   ! still present after cleanup (Google tag or NUL byte): ${leftovers.length} file(s)`);
    leftovers.slice(0, 10).forEach(p => console.log(`     - ${p}`));
  }
  console.log('');
}

// ═══════════════════════════════════════════════════════════════════════════
// DONE
// ═══════════════════════════════════════════════════════════════════════════

console.log('═══════════════════════════════════════════════════════════');
console.log(`  BUILD COMPLETE — ${MIRROR_DOMAIN}`);
console.log(`  Pages:  ${generated.length} (${failCount} failed)`);
console.log(`  Assets: ${ASSETS.length} images/favicons`);
console.log(`  Build:  #${BUILD_NUMBER} at ${DISPLAY_TIME} UTC`);
console.log('═══════════════════════════════════════════════════════════');
