// Behaviour for the generated docs pages: sidebar filter and drawer,
// scroll-spy for the on-this-page list, copy buttons and mermaid diagrams.
(() => {
  const docs = document.querySelector('.docs');

  // mobile drawer
  const menu = document.querySelector('.menu');
  const scrim = document.querySelector('.scrim');
  const setOpen = (open) => {
    if (!docs) return;
    docs.classList.toggle('open', open);
    if (menu) menu.setAttribute('aria-expanded', String(open));
    if (scrim) scrim.hidden = !open;
  };
  if (menu) menu.addEventListener('click', () => setOpen(!docs.classList.contains('open')));
  if (scrim) scrim.addEventListener('click', () => setOpen(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') setOpen(false);
  });

  // sidebar filter
  const filter = document.querySelector('.side .filter');
  if (filter) {
    const links = [...document.querySelectorAll('.side a[data-title]')];
    const none = document.querySelector('.side .nomatch');
    filter.addEventListener('input', () => {
      const q = filter.value.trim().toLowerCase();
      let shown = 0;
      for (const a of links) {
        const hit = !q || a.dataset.title.toLowerCase().includes(q);
        a.hidden = !hit;
        if (hit) shown++;
      }
      document.querySelectorAll('.side .group').forEach((g) => {
        g.hidden = ![...g.querySelectorAll('a[data-title]')].some((a) => !a.hidden);
      });
      if (none) none.hidden = shown > 0;
    });
  }

  // keep the active page visible in the sidebar
  const active = document.querySelector('.side a.active');
  if (active) active.scrollIntoView({ block: 'center' });

  // scroll-spy
  const tocLinks = [...document.querySelectorAll('.toc a')];
  if (tocLinks.length) {
    const byId = new Map(tocLinks.map((a) => [a.getAttribute('href').slice(1), a]));
    const heads = [...byId.keys()].map((id) => document.getElementById(id)).filter(Boolean);
    const spy = () => {
      let current = heads[0];
      for (const h of heads) {
        if (h.getBoundingClientRect().top <= 110) current = h;
      }
      tocLinks.forEach((a) => a.classList.toggle('on', current && byId.get(current.id) === a));
    };
    spy();
    addEventListener('scroll', spy, { passive: true });
  }

  // copy buttons
  document.querySelectorAll('.code .copy').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const code = btn.closest('.code').querySelector('code').textContent;
      try {
        await navigator.clipboard.writeText(code);
        btn.textContent = 'Copied';
      } catch {
        btn.textContent = 'Press Ctrl+C';
      }
      setTimeout(() => (btn.textContent = 'Copy'), 1400);
    }),
  );

  // mermaid, themed to match the site; the script is same-origin (COEP)
  const diagrams = document.querySelectorAll('pre.mermaid');
  if (diagrams.length && window.mermaid) {
    window.mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'base',
      themeVariables: {
        darkMode: true,
        background: '#0a0c11',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        primaryColor: '#14161d',
        primaryTextColor: '#eceef3',
        primaryBorderColor: '#ff9a3c',
        secondaryColor: '#191c25',
        tertiaryColor: '#0e1016',
        lineColor: '#8d94a8',
        textColor: '#eceef3',
        noteBkgColor: '#191c25',
        noteTextColor: '#eceef3',
        noteBorderColor: '#34394a',
        actorBkg: '#14161d',
        actorBorder: '#ff9a3c',
        actorTextColor: '#eceef3',
        actorLineColor: '#4a5066',
        signalColor: '#c4c9d8',
        signalTextColor: '#eceef3',
        labelBoxBkgColor: '#14161d',
        labelBoxBorderColor: '#34394a',
        labelTextColor: '#eceef3',
        loopTextColor: '#c4c9d8',
        activationBkgColor: '#262a35',
        sequenceNumberColor: '#07080b',
        clusterBkg: '#0e1016',
        clusterBorder: '#34394a',
        edgeLabelBackground: '#0a0c11',
      },
    });
    window.mermaid.run({ nodes: [...diagrams] }).catch((e) => console.warn('mermaid:', e));
  }
})();
