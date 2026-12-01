// Release-only page publishing. Source files stay as they are for development;
// this shapes what visitors, scrapers and crawlers are actually served.
//
// 1. The Design Component template moves out of <x-dc> in the body into a
//    non-rendering <script type="text/x-dc-template">, which support.js reads.
//    Anything that does not run JavaScript no longer sees {{ placeholders }}.
// 2. <helmet> tags inside the template are also written into <head>, so the
//    scripts, fonts and styles they carry still load while the page is parsed,
//    exactly as they did when the template sat in the body.
// 3. HTML and JavaScript comments are removed from what is shipped.
// 4. A plain, readable <noscript> version of the page is added for scrapers,
//    link previews and crawlers that do not run JavaScript.

const SCRIPT_BLOCK = /(<script\b[^>]*>[\s\S]*?<\/script\s*>)/gi;

export function stripHtmlComments(html) {
  return html.split(SCRIPT_BLOCK)
    .map((part, i) => (i % 2 ? part : part.replace(/<!--[\s\S]*?-->/g, '')))
    .join('');
}

/* The template is stored inside a <script>, so any "</script" in it (helmet
 * script tags) is written as "<\/script". support.js reverses exactly this. */
export const encodeTemplate = t => t.replace(/<\/script/gi, '<\\/script');
export const decodeTemplate = t => t.replace(/<\\\/script/gi, '</script');

const KEYWORD_BEFORE_REGEX = /(?:^|[^\w$.])(?:return|typeof|case|do|else|in|of|new|delete|void|throw|instanceof|yield|await)$/;

/** Removes // and block comments from JavaScript without touching strings,
 *  template literals or regular expressions. Comments that fill whole lines
 *  are removed with their line; a comment between tokens becomes whitespace. */
export function stripJsComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  const tplReturn = [];          // brace depth at which `${ ... }` hands back to a template
  let depth = 0;
  let inTemplate = false;

  const lastCode = () => {
    let k = out.length - 1;
    while (k >= 0 && /\s/.test(out[k])) k--;
    return out.slice(Math.max(0, k - 11), k + 1);
  };
  const atLineStart = () => /(^|\n)[ \t]*$/.test(out.slice(-200));
  const trimIndent = () => { out = out.replace(/[ \t]*$/, ''); };

  while (i < n) {
    const c = src[i];
    const d = src[i + 1];

    if (inTemplate) {
      if (c === '\\') { out += c + (d ?? ''); i += 2; continue; }
      if (c === '`') { out += c; i++; inTemplate = false; continue; }
      if (c === '$' && d === '{') { out += '${'; i += 2; tplReturn.push(depth); inTemplate = false; continue; }
      out += c; i++; continue;
    }

    if (c === '/' && d === '/') {
      const end = src.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      if (atLineStart()) { trimIndent(); i = end === -1 ? n : end + 1; }   // drop the whole line
      else { out = out.replace(/[ \t]*$/, ''); i = stop; }                // keep the newline
      continue;
    }
    if (c === '/' && d === '*') {
      if (src[i + 2] === '!') {                                           // keep /*! legal notes
        const end = src.indexOf('*/', i + 2);
        const stop = end === -1 ? n : end + 2;
        out += src.slice(i, stop); i = stop; continue;
      }
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      const body = src.slice(i, stop);
      const rest = src.slice(stop).match(/^[ \t]*(\r?\n|$)/);
      if (atLineStart() && rest) { trimIndent(); i = stop + rest[0].length; }
      else { out += body.includes('\n') ? '\n' : ' '; i = stop; }
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1); i = j + 1; continue;
    }
    if (c === '`') { out += c; i++; inTemplate = true; continue; }
    if (c === '/') {
      const before = lastCode();
      const prev = before.slice(-1);
      if (!prev || '(,=:[!&|?{};+-*%<>~^'.includes(prev) || KEYWORD_BEFORE_REGEX.test(before)) {
        let j = i + 1;
        let inClass = false;
        while (j < n && src[j] !== '\n') {
          const ch = src[j];
          if (ch === '\\') { j += 2; continue; }
          if (ch === '[') inClass = true;
          else if (ch === ']') inClass = false;
          else if (ch === '/' && !inClass) break;
          j++;
        }
        j++;
        while (j < n && /[a-z]/i.test(src[j])) j++;
        out += src.slice(i, j); i = j; continue;
      }
    }
    if (c === '{') depth++;
    if (c === '}') {
      if (tplReturn.length && tplReturn[tplReturn.length - 1] === depth) {
        tplReturn.pop(); out += c; i++; inTemplate = true; continue;
      }
      depth--;
    }
    out += c; i++;
  }
  return out;
}

const escapeHtml = s => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function readableVersion(html, name) {
  const title = (html.match(/<title>([\s\S]*?)<\/title>/i) || [, 'DLT Services'])[1].trim();
  const description = (html.match(/<meta\s+name="description"\s+content="([^"]*)"/i) || [, ''])[1];
  const parts = [`<h1>${title}</h1>`];
  if (description) parts.push(`<p>${description}</p>`);
  parts.push('<p>Booking seats, My trips and boarding passes need JavaScript turned on.</p>');

  if (name === 'Homepage') {
    for (const [, json] of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)) {
      let data; try { data = JSON.parse(json); } catch { continue; }
      const graph = Array.isArray(data['@graph']) ? data['@graph'] : [data];
      for (const node of graph) {
        if (node['@type'] !== 'FAQPage' || !Array.isArray(node.mainEntity)) continue;
        parts.push('<h2>Frequently asked questions</h2><dl>' + node.mainEntity.map(q =>
          `<dt>${escapeHtml(q.name)}</dt><dd>${escapeHtml(q.acceptedAnswer && q.acceptedAnswer.text || '')}</dd>`).join('') + '</dl>');
      }
    }
  }

  if (name === 'Policies') {
    const logic = (html.match(/<script[^>]*data-dc-script[^>]*>([\s\S]*?)<\/script>/) || [, ''])[1];
    const sections = new Function('DCLogic', 'DLT', 'window', 'location',
      logic + '\n;return typeof SECTIONS === "undefined" ? [] : SECTIONS;')(class {}, {}, {}, {});
    for (const [id, , heading, paras = [], list = []] of sections) {
      parts.push(`<section id="${escapeHtml(id)}"><h2>${escapeHtml(heading)}</h2>`
        + paras.map(p => `<p>${escapeHtml(p)}</p>`).join('')
        + (list && list.length ? '<ul>' + list.map(l => `<li>${escapeHtml(l)}</li>`).join('') + '</ul>' : '')
        + '</section>');
    }
  }

  parts.push('<nav><a href="/">DLT Services home</a> · <a href="/booking">Book tickets</a> · '
    + '<a href="/my-trips">My trips</a> · <a href="/policies">Policies</a> · <a href="/account">Sign in</a></nav>');
  return parts.join('\n');
}

/** Shapes one Design Component page for release. `name` is Homepage, Booking, ... */
export function publishPage(source, name) {
  let html = stripHtmlComments(source);
  const open = html.indexOf('<x-dc>');
  const close = html.lastIndexOf('</x-dc>');
  if (open === -1 || close < open) throw new Error(`${name}: no <x-dc> template`);

  const template = html.slice(open + '<x-dc>'.length, close);
  if (/<!--/.test(template)) throw new Error(`${name}: comment left in template`);
  const helmetTags = [...template.matchAll(/<helmet\b[^>]*>([\s\S]*?)<\/helmet\s*>/gi)]
    .map(m => m[1].trim()).join('\n');
  if (/\{\{/.test(helmetTags)) throw new Error(`${name}: helmet tags must be static`);

  html = html.slice(0, open)
    + `<noscript data-dc-static>\n${readableVersion(source, name)}\n</noscript>\n`
    + '<x-dc></x-dc>\n'
    + `<script type="text/x-dc-template" data-dc-template>${encodeTemplate(template)}</script>`
    + html.slice(close + '</x-dc>'.length);

  if (helmetTags) {
    const headEnd = html.indexOf('</head>');
    if (headEnd === -1) throw new Error(`${name}: no </head>`);
    html = html.slice(0, headEnd) + helmetTags + '\n' + html.slice(headEnd);
  }

  // Comments inside inline JavaScript (the page logic and module scripts).
  return html.replace(/(<script\b([^>]*)>)([\s\S]*?)(<\/script\s*>)/gi, (all, openTag, attrs, body, closeTag) => {
    if (/\bsrc=|ld\+json|importmap|x-dc-template/i.test(attrs) || !body.trim()) return all;
    return openTag + stripJsComments(body) + closeTag;
  });
}

/* ---------------------------------------------------------------------------
 * Page logic, compiled at release time.
 *
 * The runtime used to turn each page's <script data-dc-script> text into code
 * with new Function, which a Content Security Policy can only allow with
 * 'unsafe-eval'. The release instead ships that same code as a normal script
 * file defining a factory; support.js calls the factory and never evaluates
 * text. The factory receives exactly what new Function did.
 */
import { createHash } from 'node:crypto';

export function precompileLogic(html, name) {
  const re = /(<script\b[^>]*\bdata-dc-script\b[^>]*)>([\s\S]*?)<\/script\s*>/i;
  const m = re.exec(html);
  if (!m) throw new Error(`${name}: no page logic script`);
  const [whole, openTag, body] = m;
  if (/data-dc-precompiled/.test(openTag)) throw new Error(`${name}: page logic already precompiled`);
  const contents = `window.__dcPrecompiledLogic = function (DCLogic, StreamableLogic, React) {\n${body}\n;return (typeof Component !== "undefined" && Component) || undefined;\n};\n`;
  const hash = createHash('sha256').update(contents).digest('hex').slice(0, 12);
  const path = `dc-logic/${name}.${hash}.js`;
  const replacement = `${openTag} data-dc-precompiled></script>\n<script src="./${path}"></script>`;
  return { html: html.slice(0, m.index) + replacement + html.slice(m.index + whole.length), file: { path, contents } };
}

/* Inline scripts the browser executes (import maps, module/classic code), as
 * CSP hashes. Data blocks (JSON-LD, templates, page-logic placeholders) are
 * not executed and need no allowance. */
export function inlineScriptHashes(html) {
  const out = [];
  for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const type = (/\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs) || [, ''])[1].toLowerCase();
    if (type && !['module', 'importmap', 'text/javascript', 'application/javascript'].includes(type)) continue;
    out.push(`'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`);
  }
  return out;
}
