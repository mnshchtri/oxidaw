#!/usr/bin/env node
// Renders ../docs/**/*.md into static HTML under public/docs/ so the landing
// site can ship the documentation (served at /docs/). Run by `predev` and
// `prebuild`; the output is generated, never committed (see .gitignore).
//
// Everything is same-origin on purpose: the site sends COEP `require-corp`
// (ADR-0002), so no CDN scripts, fonts or images. Mermaid is copied from
// node_modules into public/docs/vendor and loaded only on pages that have a
// diagram.

import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked } from 'marked';
import hljs from 'highlight.js';

const WEB = fileURLToPath(new URL('..', import.meta.url));
const REPO = path.resolve(WEB, '..');
const DOCS = path.join(REPO, 'docs');
const OUT = path.join(WEB, 'public', 'docs');
const ASSETS = path.join(WEB, 'docs-assets');
const GITHUB = 'https://github.com/mnshchtri/oxidaw';

const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const plain = (md) =>
  md
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*{1,3}([^*]+)\*{1,3}/g, '$1')
    .replace(/(^|\s)_{1,3}([^_]+)_{1,3}(?=\s|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();

// ---------------------------------------------------------------- the pages

/** URL (under /docs/) for a markdown file path relative to docs/, or null. */
function urlFor(rel) {
  const p = rel.split(path.sep).join('/');
  if (p === 'ARCHITECTURE.md') return '/docs/architecture/';
  if (p === 'MILESTONES.md') return '/docs/milestones/';
  const m = /^(adr|dsp)\/(.+)\.md$/.exec(p);
  if (!m) return null;
  return m[2] === 'README' ? `/docs/${m[1]}/` : `/docs/${m[1]}/${m[2]}/`;
}

async function listMarkdown(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.isFile() && e.name.endsWith('.md')) out.push(path.join(dir, e.name));
  }
  return out.sort();
}

async function collect() {
  const files = [
    path.join(DOCS, 'ARCHITECTURE.md'),
    path.join(DOCS, 'MILESTONES.md'),
    ...(await listMarkdown(path.join(DOCS, 'adr'))),
    ...(await listMarkdown(path.join(DOCS, 'dsp'))),
  ];
  const pages = [];
  for (const file of files) {
    const rel = path.relative(DOCS, file);
    const md = await readFile(file, 'utf8');
    const url = urlFor(rel);
    const h1 = /^#\s+(.+)$/m.exec(md);
    const heading = h1 ? plain(h1[1]) : path.basename(file, '.md');
    const base = path.basename(file, '.md');
    const adr = /^(\d{4})-/.exec(base);
    const isAdrIndex = rel === path.join('adr', 'README.md');
    const isDspIndex = rel === path.join('dsp', 'README.md');
    let group = 'Overview';
    if (rel.startsWith('adr')) group = 'Decisions';
    if (rel.startsWith('dsp')) group = 'DSP notes';
    let title = heading;
    let status = null;
    if (adr) {
      title = heading.replace(/^ADR-\d{4}:\s*/, '').split(' — ')[0];
      const st = /^## Status\s+([\s\S]*?)(?:\n## |$)/m.exec(md);
      const word = st && /^(Accepted|Proposed|Superseded|Deprecated|Rejected)/i.exec(st[1].trim());
      status = word ? word[1][0].toUpperCase() + word[1].slice(1).toLowerCase() : null;
    }
    if (isAdrIndex) title = 'All decisions';
    if (isDspIndex) title = 'All DSP notes';
    if (rel === 'ARCHITECTURE.md') title = 'Architecture';
    if (rel === 'MILESTONES.md') title = 'Milestones';
    const firstPara = md
      .replace(/^#.*$/m, '')
      .split(/\n\s*\n/)
      .map((b) => b.trim())
      .find((b) => b && !/^(#|\||```|-|\*|>|\d+\.)/.test(b));
    let description = firstPara ? plain(firstPara) : title;
    if (description.length > 180)
      description = description.slice(0, 177).replace(/\s+\S*$/, '') + '…';
    pages.push({
      file,
      rel: rel.split(path.sep).join('/'),
      md,
      url,
      title,
      heading,
      group,
      adr: adr ? adr[1] : null,
      status,
      description,
      isAdrIndex,
      isDspIndex,
    });
  }
  return pages;
}

// ----------------------------------------------------------- markdown → HTML

function slugger() {
  const seen = new Map();
  return (text) => {
    let s = text
      .toLowerCase()
      .replace(/<[^>]+>/g, '')
      .replace(/&[a-z]+;/g, '')
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .trim()
      .replace(/\s+/g, '-');
    s ||= 'section';
    const n = seen.get(s) ?? 0;
    seen.set(s, n + 1);
    return n ? `${s}-${n}` : s;
  };
}

/** Rewrites a link found in docs/<fromRel> to a site URL or a GitHub URL. */
function rewriteLink(href, fromRel, byRel) {
  if (!href || href.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(href)) return { href };
  const [target, hash = ''] = href.split('#');
  const abs = path.resolve(path.dirname(path.join(DOCS, fromRel)), target);
  const rel = path.relative(DOCS, abs).split(path.sep).join('/');
  const frag = hash ? `#${hash}` : '';
  const page = byRel.get(rel);
  if (page) return { href: page.url + frag };
  if (target.endsWith('/') && byRel.get(`${rel}/README.md`)) {
    return { href: byRel.get(`${rel}/README.md`).url + frag };
  }
  if (rel === 'api/openapi.json') return { href: '/docs/api/openapi.json' };
  const fromRepo = path.relative(REPO, abs).split(path.sep).join('/');
  if (fromRepo.startsWith('..')) return { href };
  const isDir = existsSync(abs) && statSync(abs).isDirectory();
  return { href: `${GITHUB}/${isDir ? 'tree' : 'blob'}/main/${fromRepo}${frag}`, external: true };
}

function renderPage(page, byRel) {
  const toc = [];
  const slug = slugger();
  let hasMermaid = false;
  const marked = new Marked({ gfm: true });
  marked.use({
    renderer: {
      heading({ tokens, depth }) {
        const inner = this.parser.parseInline(tokens);
        const text = tokens.map((t) => t.raw ?? t.text ?? '').join('');
        const id = slug(plain(text));
        if (depth === 2 || depth === 3) toc.push({ depth, id, text: plain(text) });
        const anchor =
          depth > 1
            ? `<a class="anchor" href="#${id}" aria-label="Link to this section">#</a>`
            : '';
        return `<h${depth} id="${id}">${inner}${anchor}</h${depth}>\n`;
      },
      code({ text, lang }) {
        const l = (lang || '').split(/\s+/)[0];
        if (l === 'mermaid') {
          hasMermaid = true;
          return `<pre class="mermaid">${esc(text)}</pre>\n`;
        }
        let body;
        let label = l;
        if (l && hljs.getLanguage(l)) body = hljs.highlight(text, { language: l }).value;
        else body = esc(text);
        return `<div class="code"><div class="code-bar"><span>${esc(label || 'text')}</span><button type="button" class="copy" aria-label="Copy code">Copy</button></div><pre><code class="hljs${l ? ` language-${esc(l)}` : ''}">${body}</code></pre></div>\n`;
      },
      link({ href, title, tokens }) {
        const r = rewriteLink(href, page.rel, byRel);
        const ext = r.external || /^https?:/i.test(r.href);
        const attrs = ext ? ' target="_blank" rel="noopener noreferrer"' : '';
        const t = title ? ` title="${esc(title)}"` : '';
        return `<a href="${esc(r.href)}"${t}${attrs}>${this.parser.parseInline(tokens)}</a>`;
      },
      table(token) {
        const head = token.header
          .map(
            (c) =>
              `<th${c.align ? ` style="text-align:${c.align}"` : ''}>${this.parser.parseInline(c.tokens)}</th>`,
          )
          .join('');
        const rows = token.rows
          .map(
            (r) =>
              `<tr>${r
                .map(
                  (c) =>
                    `<td${c.align ? ` style="text-align:${c.align}"` : ''}>${this.parser.parseInline(c.tokens)}</td>`,
                )
                .join('')}</tr>`,
          )
          .join('\n');
        return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>\n`;
      },
    },
  });
  let html = marked.parse(page.md);
  if (page.status) {
    html = html.replace(
      /<\/h1>/,
      `</h1>\n<p class="adr-meta"><span class="badge badge-${page.status.toLowerCase()}">${page.status}</span><a href="/docs/adr/">All decisions</a></p>`,
    );
  }
  return { html, toc, hasMermaid };
}

// ------------------------------------------------------------------ chrome

function sidebar(pages, activeUrl) {
  const link = (p, label, extra = '') =>
    `<a href="${p.url}"${p.url === activeUrl ? ' class="active" aria-current="page"' : ''} data-title="${esc((p.adr ? p.adr + ' ' : '') + p.title)}">${extra}<span>${esc(label)}</span></a>`;
  const by = (g) => pages.filter((p) => p.group === g);
  const overview = by('Overview')
    .map((p) => link(p, p.title))
    .join('');
  const adrIndex = pages.find((p) => p.isAdrIndex);
  const adrs = by('Decisions')
    .filter((p) => !p.isAdrIndex)
    .map((p) =>
      link(p, p.title, `<em class="num">${p.adr}</em>`).replace(
        '</a>',
        p.status
          ? `<i class="dot dot-${p.status.toLowerCase()}" title="${p.status}"></i></a>`
          : '</a>',
      ),
    )
    .join('');
  const dspIndex = pages.find((p) => p.isDspIndex);
  const dsp = by('DSP notes')
    .filter((p) => !p.isDspIndex)
    .map((p) => link(p, p.title))
    .join('');
  return `<nav class="side" aria-label="Documentation">
<input class="filter" type="search" placeholder="Filter docs…" aria-label="Filter docs" autocomplete="off">
<div class="group"><h4>Overview</h4><a href="/docs/"${activeUrl === '/docs/' ? ' class="active" aria-current="page"' : ''} data-title="Home overview"><span>Home</span></a>${overview}</div>
<div class="group"><h4>Decisions</h4>${link(adrIndex, 'All decisions')}${adrs}</div>
<div class="group"><h4>DSP notes</h4>${link(dspIndex, 'All DSP notes')}${dsp}</div>
<div class="group"><h4>Reference</h4><a href="/docs/api/openapi.json" data-title="OpenAPI spec"><span>OpenAPI spec</span></a><a href="${GITHUB}" target="_blank" rel="noopener noreferrer" data-title="Source on GitHub"><span>Source on GitHub ↗</span></a></div>
<p class="nomatch" hidden>No pages match.</p>
</nav>`;
}

const topNav = `<nav class="top">
<div class="wrap">
<a class="logo" href="/"><img src="/logo.svg" alt="" width="28" height="28">Oxidaw</a>
<ul><li><a href="/#demo">Demo</a></li><li><a href="/#features">Features</a></li><li><a href="/docs/" class="on">Docs</a></li></ul>
<a class="btn primary" href="/app/">Launch app →</a>
</div>
</nav>`;

function shell({ title, description, url, body, hasMermaid }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — Oxidaw docs</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${url}">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#07080b">
<link rel="stylesheet" href="/docs/assets/docs.css">
</head>
<body>
${topNav}
${body}
${hasMermaid ? '<script src="/docs/vendor/mermaid.min.js"></script>\n' : ''}<script src="/docs/assets/docs.js" defer></script>
</body>
</html>
`;
}

function articlePage(page, pages, idx, rendered) {
  const prev = idx > 0 ? pages[idx - 1] : null;
  const next = idx < pages.length - 1 ? pages[idx + 1] : null;
  const toc = rendered.toc.filter((t) => t.depth <= 3);
  const tocHtml = toc.length
    ? `<aside class="toc" aria-label="On this page"><h4>On this page</h4>${toc
        .map((t) => `<a href="#${t.id}" class="d${t.depth}">${esc(t.text)}</a>`)
        .join('')}</aside>`
    : '<aside class="toc"></aside>';
  const pn = `<div class="pn">${
    prev
      ? `<a class="prev" href="${prev.url}"><small>Previous</small>${esc(prev.adr ? `${prev.adr} · ${prev.title}` : prev.title)}</a>`
      : '<span></span>'
  }${next ? `<a class="next" href="${next.url}"><small>Next</small>${esc(next.adr ? `${next.adr} · ${next.title}` : next.title)}</a>` : '<span></span>'}</div>`;
  const body = `<div class="docs">
<button class="menu" type="button" aria-expanded="false" aria-controls="sidebar">☰ Docs menu</button>
<div class="scrim" hidden></div>
<div id="sidebar" class="sidewrap">${sidebar(pages, page.url)}</div>
<main><article class="prose">${rendered.html}
<footer class="src"><a href="${GITHUB}/blob/main/docs/${page.rel}" target="_blank" rel="noopener noreferrer">Edit this page on GitHub ↗</a></footer>
${pn}</article></main>
${tocHtml}
</div>`;
  return shell({
    title: page.adr ? `ADR-${page.adr}: ${page.title}` : page.title,
    description: page.description,
    url: page.url,
    body,
    hasMermaid: rendered.hasMermaid,
  });
}

function homePage(pages, adrCount) {
  const byUrl = (u) => pages.find((p) => p.url === u);
  const cards = [
    [
      '◈',
      'Architecture',
      'How the UI, the audio thread, the WASM engine and the server fit together, with diagrams.',
      '/docs/architecture/',
    ],
    [
      '§',
      'Decisions',
      `${adrCount} architecture decision records: what was chosen, what was rejected and why.`,
      '/docs/adr/',
    ],
    [
      '∿',
      'DSP notes',
      'Filters, dynamics, reverb and oversampling, with the derivations behind them.',
      '/docs/dsp/',
    ],
    [
      '➜',
      'Roadmap',
      'What is built, what is in progress and what comes next.',
      '/docs/milestones/',
    ],
    [
      '{ }',
      'OpenAPI spec',
      'The HTTP API the server exposes for accounts, projects and export jobs.',
      '/docs/api/openapi.json',
    ],
    [
      '</>',
      'Source',
      'Rust workspace, the Svelte app and everything in this site, on GitHub.',
      GITHUB,
    ],
  ];
  const latest = pages
    .filter((p) => p.adr)
    .slice(-4)
    .reverse();
  const body = `<div class="docs home">
<div class="scrim" hidden></div>
<main class="homemain">
<div class="hero-d">
<div class="eyebrow">Documentation</div>
<h1>Build it, <span class="grad">understand it.</span></h1>
<p class="lead">Oxidaw is a browser DAW with a Rust audio engine. These pages are the design notes the code is built from: how it works, why it works that way, and what is next.</p>
<div class="cta"><a class="btn primary" href="/docs/architecture/">Start with the architecture →</a><a class="btn ghost" href="/docs/adr/">Browse decisions</a></div>
</div>
<div class="cards">${cards
    .map(
      ([ic, t, d, u]) =>
        `<a class="card" href="${u}"${u.startsWith('http') ? ' target="_blank" rel="noopener noreferrer"' : ''}><div class="ic">${esc(ic)}</div><h3>${esc(t)}</h3><p>${esc(d)}</p></a>`,
    )
    .join('')}</div>
<h2 class="recent">Latest decisions</h2>
<ul class="recentlist">${latest
    .map(
      (p) =>
        `<li><a href="${p.url}"><em class="num">${p.adr}</em><span>${esc(p.title)}</span>${p.status ? `<span class="badge badge-${p.status.toLowerCase()}">${p.status}</span>` : ''}</a></li>`,
    )
    .join('')}</ul>
</main>
</div>`;
  void byUrl;
  return shell({
    title: 'Documentation',
    description:
      'Oxidaw documentation: architecture, design decisions, DSP notes and the roadmap for a browser DAW with a Rust audio engine.',
    url: '/docs/',
    body,
    hasMermaid: false,
  });
}

// -------------------------------------------------------------------- main

async function main() {
  const pages = await collect();
  const byRel = new Map(pages.map((p) => [p.rel, p]));
  // Sidebar/prev-next order: overview, then ADRs, then DSP.
  const order = ['Overview', 'Decisions', 'DSP notes'];
  pages.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
  await rm(OUT, { recursive: true, force: true });
  await mkdir(path.join(OUT, 'assets'), { recursive: true });
  await mkdir(path.join(OUT, 'vendor'), { recursive: true });
  await mkdir(path.join(OUT, 'api'), { recursive: true });

  for (const [i, page] of pages.entries()) {
    const rendered = renderPage(page, byRel);
    const dir = path.join(OUT, page.url.replace(/^\/docs\//, ''));
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'index.html'), articlePage(page, pages, i, rendered));
  }
  const adrCount = pages.filter((p) => p.adr).length;
  await writeFile(path.join(OUT, 'index.html'), homePage(pages, adrCount));
  await writeFile(
    path.join(OUT, 'meta.json'),
    JSON.stringify({ adrCount, pages: pages.length + 1 }),
  );
  for (const f of ['docs.css', 'docs.js'])
    await copyFile(path.join(ASSETS, f), path.join(OUT, 'assets', f));
  await copyFile(path.join(DOCS, 'api', 'openapi.json'), path.join(OUT, 'api', 'openapi.json'));
  const mermaid = path.join(WEB, 'node_modules', 'mermaid', 'dist', 'mermaid.min.js');
  await copyFile(mermaid, path.join(OUT, 'vendor', 'mermaid.min.js'));
  console.log(`docs: ${pages.length + 1} pages, ${adrCount} ADRs -> public/docs/`);
}

await main();
