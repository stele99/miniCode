// Kleiner Markdown-Renderer für den Text des Modells (ohne Abhängigkeiten).
// Baut DOM-Knoten statt HTML-Strings: Text aus dem Modell wird nie als HTML ausgewertet.
// Unterstützt: Überschriften, Absätze, fett/kursiv/durchgestrichen, `Code`, Codeblöcke (```),
// Listen (verschachtelt, nummeriert, [ ] / [x]), Zitate, Tabellen, Trennlinien, Links (nur http/https).
'use strict';

const Markdown = (() => {
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  // ---------------------------------------------------------------- Inline

  const INLINE = [
    { type: 'code', re: /(`+)([^`\n]|[^`\n][\s\S]*?[^`\n])\1(?!`)/ },
    { type: 'link', re: /\[([^\]\n]+)\]\(<?(https?:\/\/[^\s)>]+)>?(?:\s+"[^"\n]*")?\)/ },
    { type: 'bold', re: /\*\*(?=\S)([\s\S]*?\S)\*\*/ },
    { type: 'bold', re: /(?<![\w])__(?=\S)([\s\S]*?\S)__(?![\w])/ },
    { type: 'strike', re: /~~(?=\S)([\s\S]*?\S)~~/ },
    { type: 'em', re: /(?<![\w*])\*(?=[^\s*])((?:[^*\n]|\*\*[^*\n]+\*\*)*?[^\s*])\*(?![\w*])/ },
    { type: 'em', re: /(?<![\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?![\w])/ },
    { type: 'url', re: /https?:\/\/[^\s<>()[\]]+[^\s<>()[\].,;:!?'"*_~]/ },
  ];

  function inline(text, parent) {
    let rest = text;
    while (rest) {
      let best = null;
      for (const p of INLINE) {
        const m = p.re.exec(rest);
        if (m && (!best || m.index < best.m.index)) best = { p, m };
      }
      if (!best) { parent.append(rest); break; }
      const { p, m } = best;
      if (m.index) parent.append(rest.slice(0, m.index));
      if (p.type === 'code') {
        parent.append(el('code', '', m[2].replace(/^ (.*) $/, '$1')));
      } else if (p.type === 'link' || p.type === 'url') {
        const a = el('a', '', p.type === 'link' ? m[1] : m[0]);
        a.href = p.type === 'link' ? m[2] : m[0];
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        parent.append(a);
      } else {
        const n = el({ bold: 'strong', em: 'em', strike: 'del' }[p.type]);
        inline(m[1], n);
        parent.append(n);
      }
      rest = rest.slice(m.index + m[0].length);
    }
  }

  // ---------------------------------------------------------------- Blöcke

  const RE = {
    fence: /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/,
    heading: /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/,
    hr: /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/,
    quote: /^ {0,3}> ?/,
    item: /^( *)([-*+]|\d{1,9}[.)])(?:\s+(.*)|$)/,
    tableSep: /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/,
  };

  const blank = (l) => !l.trim();
  const isTableRow = (l) => l.includes('|');
  const startsBlock = (lines, i) => {
    const l = lines[i];
    return RE.fence.test(l) || RE.heading.test(l) || RE.hr.test(l) || RE.quote.test(l) || RE.item.test(l)
      || (isTableRow(l) && i + 1 < lines.length && RE.tableSep.test(lines[i + 1]) && lines[i + 1].includes('-'));
  };

  function cells(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  }

  // ---------------------------------------------------------------- Farben im Code

  // Absichtlich einfach: Kommentare, Zeichenketten, Zahlen und Schlüsselwörter, für alle Sprachen gleich
  const WORDS = new Set(('abstract and as assert async await break case catch class const continue def default defer del do echo elif else '
    + 'elseif end enum except export extends extern false final finally fn for foreach from func function global go goto if impl implements '
    + 'import in include instanceof int interface is lambda let local loop match mod module mut namespace new nil None not null of or package '
    + 'pass private protected pub public raise readonly require return select self static string struct super switch then this throw trait '
    + 'true True False try type typeof undefined unless until use using var void when where while with yield bool float array '
    + 'SELECT FROM WHERE INSERT INTO UPDATE DELETE SET VALUES JOIN LEFT ON GROUP ORDER BY LIMIT CREATE TABLE ALTER INDEX AND OR NOT NULL').split(' '));
  const HASH = /^(py|python|sh|bash|zsh|shell|console|rb|ruby|ya?ml|toml|ini|conf|env|dockerfile|makefile|php|r|pl)$/i;
  const PLAIN = /^(|text|txt|log|md|markdown|csv|output|ausgabe)$/i;

  function highlight(code, lang, target) {
    lang = lang || '';
    if (/^(diff|patch)$/i.test(lang)) {
      code.split(/(?<=\n)/).forEach((l) => target.append(/^\+(?!\+\+)/.test(l) ? el('span', 'c-add', l) : /^-(?!--)/.test(l) ? el('span', 'c-del', l)
        : /^@@/.test(l) ? el('span', 'c-com', l) : l));
      return;
    }
    if (PLAIN.test(lang) || code.length > 60000) { target.append(code); return; }
    const parts = ['(\\/\\*[\\s\\S]*?(?:\\*\\/|$)|<!--[\\s\\S]*?(?:-->|$)|(?<![:\\w])\\/\\/[^\\n]*' + (HASH.test(lang) ? '|(?<![\\w$&{])#(?!\\[)[^\\n]*' : '')
      + (/sql/i.test(lang) ? '|--[^\\n]*' : '') + ')',
    '("(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'|`(?:\\\\.|[^`\\\\])*`)', '(\\b\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b|\\b0x[\\da-fA-F]+\\b)', '([A-Za-z_$][\\w$]*)'];
    const re = new RegExp(parts.join('|'), 'g');
    let last = 0;
    const push = (from, to, cls) => {
      if (from > last) target.append(code.slice(last, from));
      target.append(el('span', cls, code.slice(from, to)));
      last = to;
    };
    for (const m of code.matchAll(re)) {
      const end = m.index + m[0].length;
      if (m[1]) push(m.index, end, 'c-com');
      else if (m[2]) push(m.index, end, 'c-str');
      else if (m[3]) push(m.index, end, 'c-num');
      else if (WORDS.has(m[4])) push(m.index, end, 'c-key');
      else if (code[end] === '(') push(m.index, end, 'c-fn');
    }
    if (last < code.length) target.append(code.slice(last));
  }

  /** Wie weit ist der Text fertig? Länge bis zur letzten Leerzeile, nach der sicher ein neuer Block
   *  beginnt (nicht in Codeblöcken, nicht vor Listenpunkten oder Einrückungen). */
  function settled(src) {
    let pos = 0;
    let safe = 0;
    let fence = '';
    let gap = false;
    for (const l of src.split('\n')) {
      const f = RE.fence.exec(l);
      if (!fence && gap && l.trim() && !/^\s/.test(l) && !RE.item.test(l)) safe = pos;
      if (f && !fence) fence = f[1];
      else if (fence && new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`).test(l)) fence = '';
      gap = !l.trim();
      pos += l.length + 1;
    }
    return Math.min(safe, src.length);
  }

  function codeBlock(lang, code) {
    const box = el('div', 'md-code');
    const head = el('div', 'md-code-head');
    head.append(el('span', '', lang || 'Code'));
    const copy = el('button', 'md-copy', 'Kopieren');
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(code);
        copy.textContent = 'Kopiert ✓';
      } catch (_) {
        copy.textContent = 'Nicht möglich';
      }
      setTimeout(() => { copy.textContent = 'Kopieren'; }, 1500);
    });
    head.append(copy);
    const pre = el('pre');
    const inner = el('code');
    highlight(code, lang, inner);
    pre.append(inner);
    box.append(head, pre);
    return box;
  }

  function list(lines, i, parent) {
    const first = RE.item.exec(lines[i]);
    const base = first[1].length;
    const ordered = /\d/.test(first[2]);
    const box = el(ordered ? 'ol' : 'ul');
    if (ordered) {
      const start = parseInt(first[2], 10);
      if (start !== 1) box.start = start;
    }
    let loose = false;
    while (i < lines.length) {
      const m = RE.item.exec(lines[i]);
      if (!m || m[1].length !== base || /\d/.test(m[2]) !== ordered) break;
      const width = base + m[2].length + 1;
      const content = [m[3] || ''];
      i++;
      while (i < lines.length) {
        const l = lines[i];
        if (blank(l)) {
          // Leerzeile gehört zum Punkt, wenn danach eingerückt weitergeht
          let j = i;
          while (j < lines.length && blank(lines[j])) j++;
          if (j < lines.length && lines[j].search(/\S/) >= width) {
            for (; i < j; i++) content.push('');
            loose = true;
            continue;
          }
          break;
        }
        const indent = l.search(/\S/);
        if (indent >= width || (indent > base && RE.item.test(l))) {
          content.push(l.slice(Math.min(indent, width)));
        } else if (!startsBlock(lines, i)) {
          content.push(l.trim());   // Fortsetzungszeile ohne Einrückung
        } else {
          break;
        }
        i++;
      }
      const li = el('li');
      const task = /^\[([ xX])\]\s+/.exec(content[0]);
      if (task) {
        const box2 = el('input');
        box2.type = 'checkbox';
        box2.disabled = true;
        box2.checked = task[1] !== ' ';
        li.className = 'task';
        li.append(box2);
        content[0] = content[0].slice(task[0].length);
      }
      blocks(content, li);
      box.append(li);
      // Leerzeile zwischen Punkten: lockere Liste, weiter mit dem nächsten Punkt
      let j = i;
      while (j < lines.length && blank(lines[j])) j++;
      if (j > i && j < lines.length) {
        const n = RE.item.exec(lines[j]);
        if (n && n[1].length === base && /\d/.test(n[2]) === ordered) { loose = true; i = j; }
      }
    }
    if (loose) box.classList.add('loose');
    parent.append(box);
    return i;
  }

  function blocks(lines, parent) {
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (blank(line)) { i++; continue; }

      let m = RE.fence.exec(line);
      if (m) {
        const fence = m[1];
        const indent = line.search(/\S/);
        const code = [];
        i++;
        while (i < lines.length && !new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`).test(lines[i])) {
          code.push(lines[i].slice(Math.min(indent, lines[i].search(/\S|$/))));
          i++;
        }
        i++;   // schließender Zaun (fehlt beim Streamen noch: dann bis zum Ende)
        parent.append(codeBlock(m[2], code.join('\n')));
        continue;
      }

      m = RE.heading.exec(line);
      if (m) {
        const h = el('h' + Math.min(m[1].length + 2, 6), 'md-h' + m[1].length);
        inline(m[2], h);
        parent.append(h);
        i++;
        continue;
      }

      if (RE.hr.test(line)) { parent.append(el('hr')); i++; continue; }

      if (RE.quote.test(line)) {
        const inner = [];
        while (i < lines.length && !blank(lines[i]) && (RE.quote.test(lines[i]) || !startsBlock(lines, i))) {
          inner.push(lines[i].replace(RE.quote, ''));
          i++;
        }
        const q = el('blockquote');
        blocks(inner, q);
        parent.append(q);
        continue;
      }

      if (RE.item.test(line)) { i = list(lines, i, parent); continue; }

      if (isTableRow(line) && i + 1 < lines.length && RE.tableSep.test(lines[i + 1]) && lines[i + 1].includes('-')) {
        const head = cells(line);
        const align = cells(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : ''));
        const wrap = el('div', 'md-table');
        const table = el('table');
        const tr = el('tr');
        head.forEach((c, k) => { const th = el('th'); if (align[k]) th.style.textAlign = align[k]; inline(c, th); tr.append(th); });
        const thead = el('thead');
        thead.append(tr);
        table.append(thead);
        const tbody = el('tbody');
        i += 2;
        while (i < lines.length && !blank(lines[i]) && isTableRow(lines[i])) {
          const row = el('tr');
          cells(lines[i]).slice(0, Math.max(head.length, 1)).forEach((c, k) => {
            const td = el('td');
            if (align[k]) td.style.textAlign = align[k];
            inline(c, td);
            row.append(td);
          });
          tbody.append(row);
          i++;
        }
        table.append(tbody);
        wrap.append(table);
        parent.append(wrap);
        continue;
      }

      // Absatz: Zeilenumbrüche bleiben erhalten (das Modell meint sie meist so)
      const p = el('p');
      let firstLine = true;
      while (i < lines.length && !blank(lines[i]) && (firstLine || !startsBlock(lines, i))) {
        if (!firstLine) p.append(el('br'));
        inline(lines[i].replace(/\s+$/, ''), p);
        firstLine = false;
        i++;
      }
      parent.append(p);
    }
  }

  /** Markdown-Text in ein Element rendern (ersetzt dessen Inhalt). */
  function render(src, target) {
    const frag = document.createDocumentFragment();
    blocks(src.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n'), frag);
    target.replaceChildren(frag);
  }

  return { render, highlight, settled };
})();
