const $ = (selector) => document.querySelector(selector);
const escape = (value = '') => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
// 分类顺序：库内固定目录优先，其余按名称兜底。空分类在渲染时自动剔除（如已删除的「英语」）。
const CATEGORY_ORDER = ['公司研究', '行业研究', '信息卡片', '外部观点', '英语'];
const PAGE_SIZE = 30;
const state = { notes: [], query: '', category: '全部', sort: 'date', openId: null, results: [], shown: 0, generatedAt: '', notePushed: false, lastHref: '' };
const contentCache = new Map();
let openToken = 0;

/* ---------- 通用小工具 ---------- */
function chips(values) { return values?.length ? `<div class="chips">${values.map((x) => `<span>${escape(x)}</span>`).join('')}</div>` : ''; }
// 事件日：原始报告/调研/公告的发生日期；与发布日不同时才作为次要信息展示。
function eventHint(note) {
  if (!note.eventDate || !note.date || note.eventDate === note.date) return '';
  return `<span class="event-date">事件日 ${escape(note.eventDate)}</span>`;
}
function metaHtml(note) {
  return `<div class="note-meta"><span class="badge ${note.category}">${escape(note.category)}</span><span class="meta-dates"><time>${escape(note.date || '日期未标注')}</time>${eventHint(note)}</span></div>`;
}
// 标题取的是正文一级标题原文，可能带 `反引号`、**粗体** 或 [[双链|显示名]]；
// 列表与阅读页都不走 Markdown 渲染，这里先把标记剥掉再转义。
function plainTitle(text = '') {
  return String(text)
    .replace(/\[\[([^\]|\n]+)\|([^\]\n]+)\]\]/g, '$2')
    .replace(/\[\[([^\]\n]+)\]\]/g, '$1')
    .replace(/[*`]/g, '');
}

/* ---------- Markdown 渲染（手写，无第三方库） ---------- */
// 行内格式：图片 → 软换行 → 粗体 → 行内代码 → 双链 → 标准链接。
function inline(text) {
  return text
    .replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, '<img src="$2" alt="$1" loading="lazy" referrerpolicy="no-referrer">')
    .replace(/&lt;br\s*\/?&gt;/gi, '<br>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`(.+?)`/g, '<code>$1</code>')
    .replace(/\[\[([^\]|\n]+)\|([^\]\n]+)\]\]/g, '<span class="wikilink">$2</span>')
    .replace(/\[\[([^\]|\n]+)\]\]/g, '<span class="wikilink">$1</span>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)\n]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}
// 单元格切分：不切 [[...]] 内部的竖线，并把 \| 还原；避免 [[路径|显示名]] 在表格里被截断。
function splitCells(text) {
  const cells = [];
  let current = '';
  let inLink = false;
  for (let position = 0; position < text.length; position += 1) {
    const char = text[position];
    if (char === '[' && text[position + 1] === '[') { inLink = true; current += '[['; position += 1; continue; }
    if (inLink && char === ']' && text[position + 1] === ']') { inLink = false; current += ']]'; position += 1; continue; }
    if (char === '\\' && text[position + 1] === '|') { current += '|'; position += 1; continue; }
    if (char === '|' && !inLink) { cells.push(current); current = ''; continue; }
    current += char;
  }
  cells.push(current);
  return cells;
}
function tableCells(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return splitCells(trimmed).map((cell) => cell.trim());
}
function isTableDivider(line = '') {
  return /^\s*\|?(\s*:?-+:?\s*\|)*\s*:?-+:?\s*\|?\s*$/.test(line);
}
// 二级缩进列表：库内大量笔记用「两个空格 + 标记」写子项（441 篇），必须挂到上一个条目下，
// 否则会掉进段落分支、把「- xxx」原样印在页面上。
const SUB_ITEM = /^\s{2,}(?:[-*]|\d+[.)])\s+/;
function subItems(lines, cursor) {
  const items = [];
  while (cursor < lines.length && SUB_ITEM.test(lines[cursor])) {
    items.push(inline(lines[cursor].replace(SUB_ITEM, '')));
    cursor += 1;
  }
  return { items, cursor };
}
// 逐行块级解析：代码围栏、表格、标题、分隔线、图片、引用块、无序/有序列表、段落。
// 所有块级判定都要求从第 0 列开始（子项缩进只在列表块内部识别），与库内正文的既有排版保持一致。
function markdown(markdownText) {
  const lines = escape(markdownText).split('\n');
  const output = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^```/.test(line)) {
      const buffer = [];
      index += 1;
      while (index < lines.length && !/^```/.test(lines[index])) { buffer.push(lines[index]); index += 1; }
      output.push(`<pre><code>${buffer.join('&#10;')}</code></pre>`);
      continue;
    }
    if (/^\s*\|/.test(line) && isTableDivider(lines[index + 1])) {
      const heads = tableCells(line);
      const align = tableCells(lines[index + 1]).map((cell) => {
        const left = cell.startsWith(':');
        const right = cell.endsWith(':');
        return left && right ? 'center' : right ? 'right' : left ? 'left' : '';
      });
      const style = (position) => (align[position] ? ` style="text-align:${align[position]}"` : '');
      const rows = [];
      let cursor = index + 2;
      while (cursor < lines.length && /^\s*\|/.test(lines[cursor])) { rows.push(tableCells(lines[cursor])); cursor += 1; }
      const head = heads.map((cell, position) => `<th${style(position)}>${inline(cell)}</th>`).join('');
      const body = rows.map((row) => `<tr>${heads.map((cell, position) => `<td${style(position)}>${inline(row[position] ?? '')}</td>`).join('')}</tr>`).join('');
      output.push(`<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`);
      index = cursor - 1;
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) { output.push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`); continue; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) { output.push('<hr>'); continue; }
    if (/^!\[/.test(line)) { output.push(inline(line)); continue; }
    // 引用块：escape() 已把行首的 > 转成 &gt;，因此按实体匹配。
    if (/^&gt;/.test(line)) {
      const quotes = [];
      while (index < lines.length && /^&gt;/.test(lines[index])) {
        const text = lines[index].replace(/^&gt;[ \t]?/, '').trim();
        if (text) quotes.push(text);
        index += 1;
      }
      index -= 1;
      output.push(`<blockquote>${quotes.map((text) => `<p>${inline(text)}</p>`).join('')}</blockquote>`);
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      const items = [];
      let cursor = index;
      while (cursor < lines.length && /^[-*]\s+/.test(lines[cursor])) {
        const item = inline(lines[cursor].replace(/^[-*]\s+/, ''));
        cursor += 1;
        const sub = subItems(lines, cursor);
        cursor = sub.cursor;
        items.push(`<li>${item}${sub.items.length ? `<ul>${sub.items.map((text) => `<li>${text}</li>`).join('')}</ul>` : ''}</li>`);
      }
      index = cursor - 1;
      output.push(`<ul>${items.join('')}</ul>`);
      continue;
    }
    if (/^\d+[.)]\s+/.test(line)) {
      const items = [];
      let cursor = index;
      while (cursor < lines.length && /^\d+[.)]\s+/.test(lines[cursor])) {
        const item = inline(lines[cursor].replace(/^\d+[.)]\s+/, ''));
        cursor += 1;
        const sub = subItems(lines, cursor);
        cursor = sub.cursor;
        const continuation = [];
        while (cursor < lines.length) {
          if (/^\s{2,}\S/.test(lines[cursor])) {
            continuation.push(lines[cursor].trim());
            cursor += 1;
            continue;
          }
          if (!lines[cursor].trim()) {
            let next = cursor;
            while (next < lines.length && !lines[next].trim()) next += 1;
            if (/^\d+[.)]\s+/.test(lines[next] || '')) { cursor = next; break; }
          }
          break;
        }
        items.push(`<li>${item}${sub.items.length ? `<ul>${sub.items.map((text) => `<li>${text}</li>`).join('')}</ul>` : ''}${continuation.length ? `<p>${continuation.map(inline).join('<br>')}</p>` : ''}</li>`);
      }
      index = cursor - 1;
      output.push(`<ol>${items.join('')}</ol>`);
      continue;
    }
    if (!line.trim()) { output.push(''); continue; }
    output.push(`<p>${inline(line.trim())}</p>`);
  }
  return output.join('\n');
}

/* ---------- 检索与排序 ---------- */
const SORTERS = {
  // 与构建脚本保持同一口径：发布日倒序 → 同日写入时刻倒序 → 标题升序。
  date: (a, b) => (b.date || '').localeCompare(a.date || '') || (b.updatedAt || '').localeCompare(a.updatedAt || '') || a.title.localeCompare(b.title, 'zh-CN'),
  updated: (a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '') || (b.date || '').localeCompare(a.date || ''),
  title: (a, b) => a.title.localeCompare(b.title, 'zh-CN'),
  category: (a, b) => CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category) || (b.date || '').localeCompare(a.date || ''),
};
function haystack(note) {
  if (!note.hay) note.hay = [note.title, note.category, note.path, note.search, ...note.companies, ...note.industries, ...note.topics, ...note.tags].join(' ').toLowerCase();
  return note.hay;
}
function matched() {
  const needle = state.query.trim().toLowerCase();
  return state.notes.filter((note) => (state.category === '全部' || note.category === state.category) && (!needle || haystack(note).includes(needle)));
}
function apply() {
  state.results = matched().sort(SORTERS[state.sort] || SORTERS.date);
  state.shown = Math.min(PAGE_SIZE, state.results.length);
  paint();
}
function card(note) {
  const text = note.search || '';
  return `<button class="note-card" data-id="${escape(note.id)}">
    ${metaHtml(note)}
    <h2>${escape(plainTitle(note.title))}</h2><p>${escape(text.slice(0, 150))}${text.length > 150 ? '…' : ''}</p>
    ${chips([...note.companies, ...note.industries, ...note.topics].slice(0, 5))}
    <small>${escape(note.path)}</small></button>`;
}
function paint() {
  const shown = state.results.slice(0, state.shown);
  if (shown.length) {
    $('#notes').innerHTML = shown.map(card).join('');
  } else {
    // 检索只覆盖正文开头 800 字，搜不到时说明白范围，别让人以为库里没有。
    // 整块要占满网格整行，否则提示会被挤到第二列。
    const scope = state.query.trim()
      ? '<p class="empty-hint">检索范围：标题、分类、标签、公司／行业，以及正文开头 800 字。更深的正文请打开笔记后用浏览器查找（⌘F）。</p>'
      : '';
    $('#notes').innerHTML = `<div class="empty-state"><p class="empty">没有匹配的笔记。</p>${scope}</div>`;
  }
  syncCount();
}
function syncCount() {
  const total = state.results.length;
  $('#result-count').textContent = total ? `找到 ${total} 篇笔记 · 已显示 ${state.shown} 篇` : '找到 0 篇笔记';
  const remain = total - state.shown;
  const more = $('#more');
  more.hidden = remain <= 0;
  more.textContent = `加载更多（还有 ${remain} 篇）`;
}
// 只追加新一批卡片，避免每次翻页重排整页、也能保住滚动位置。
function loadMore() {
  const start = state.shown;
  if (start >= state.results.length) return;
  state.shown = Math.min(start + PAGE_SIZE, state.results.length);
  if (start === 0) { paint(); return; }
  $('#notes').insertAdjacentHTML('beforeend', state.results.slice(start, state.shown).map(card).join(''));
  syncCount();
}
function categoryList() {
  const counts = new Map();
  for (const note of state.notes) counts.set(note.category, (counts.get(note.category) || 0) + 1);
  const known = CATEGORY_ORDER.filter((name) => counts.has(name));
  const extra = [...counts.keys()].filter((name) => !CATEGORY_ORDER.includes(name)).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  return ['全部', ...known, ...extra].map((name) => ({ name, count: name === '全部' ? state.notes.length : counts.get(name) }));
}
function renderFilters() {
  const list = categoryList();
  if (!list.some((item) => item.name === state.category)) state.category = '全部';
  $('#filters').innerHTML = list.map((item) => `<button class="filter${item.name === state.category ? ' selected' : ''}" data-category="${escape(item.name)}">${escape(item.name)}<span class="count">${item.count}</span></button>`).join('');
  $('#stats').innerHTML = list.slice(1).map((item) => `<div><b>${item.count}</b><span>${escape(item.name)}</span></div>`).join('');
}

/* ---------- 正文按需加载 ---------- */
// 弹窗里的 article 是常驻元素，Safari 在替换 innerHTML 后会保留上一次的滚动偏移，
// 导致新笔记有时从中间或末尾开始。showModal 之前设 scrollTop 是空操作（元素还没布局），
// 必须开窗后再钉一次；正文异步渲染完再钉一次，防止内容变高后又被滚动锚定带偏。
let noteInteracted = false;
function pinTop(dialog) {
  const article = dialog.querySelector('article');
  article.scrollTop = 0;
  requestAnimationFrame(() => { if (!noteInteracted) article.scrollTop = 0; });
}
async function loadContent(id) {
  if (contentCache.has(id)) return contentCache.get(id);
  const response = await fetch(`notes/${encodeURIComponent(id)}.json?v=${encodeURIComponent(state.generatedAt)}`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json();
  contentCache.set(id, payload.content || '');
  return payload.content || '';
}
async function openNote(note, push = true) {
  const dialog = $('#note-dialog');
  const token = (openToken += 1);
  noteInteracted = false;
  state.openId = note.id;
  if (push) { state.notePushed = true; writeHash(true, { openId: note.id }); }
  $('#note-detail').innerHTML = `${metaHtml(note)}<h1>${escape(plainTitle(note.title))}</h1>${chips([...note.companies, ...note.industries, ...note.topics, ...note.tags])}<p class="path">${escape(note.path)}</p><div class="markdown"><p class="loading">正在载入正文…</p></div>`;
  dialog.classList.remove('controls-visible');
  if (!dialog.open) dialog.showModal();
  pinTop(dialog);
  try {
    const body = await loadContent(note.id);
    if (token !== openToken) return;
    const target = $('#note-detail .markdown');
    if (!target) return;
    if (!body) { target.innerHTML = '<p class="loading">正文为空或载入失败。</p>'; return; }
    target.innerHTML = markdown(body.replace(/^#\s+.+\r?\n+/, ''));
    // 用户已经自己滚过就不要再拽回来，只处理「没动过却出现在中间」的情况。
    if (!noteInteracted) pinTop(dialog);
  } catch {
    if (token !== openToken) return;
    const target = $('#note-detail .markdown');
    if (target) target.innerHTML = '<p class="loading">正文载入失败，请检查网络后重试。</p>';
  }
}
function openNoteById(id, push = true) {
  const note = state.notes.find((item) => item.id === id);
  if (note) openNote(note, push);
  return Boolean(note);
}

/* ---------- URL 深链：搜索/分类/排序/当前笔记都写进 hash ---------- */
function hashOf(overrides = {}) {
  const merged = { ...state, ...overrides };
  const params = new URLSearchParams();
  if (merged.query) params.set('q', merged.query);
  if (merged.category && merged.category !== '全部') params.set('c', merged.category);
  if (merged.sort && merged.sort !== 'date') params.set('sort', merged.sort);
  if (merged.openId) params.set('note', merged.openId);
  const query = params.toString();
  return query ? `#${query}` : `${location.pathname}${location.search}`;
}
function writeHash(push, overrides = {}) {
  history[push ? 'pushState' : 'replaceState']({ note: state.openId }, '', hashOf(overrides));
  state.lastHref = location.href;
}
function readHash() {
  const params = new URLSearchParams(location.hash.replace(/^#/, ''));
  return { query: params.get('q') || '', category: params.get('c') || '全部', sort: params.get('sort') || 'date', note: params.get('note') || '' };
}
function syncFromHash() {
  const hash = readHash();
  const changed = hash.query !== state.query || hash.category !== state.category || hash.sort !== state.sort;
  state.query = hash.query;
  state.category = hash.category;
  state.sort = SORTERS[hash.sort] ? hash.sort : 'date';
  if (changed) {
    $('#search').value = state.query;
    $('#sort').value = state.sort;
    renderFilters();
  }
  if (hash.note) { if (hash.note !== state.openId) openNoteById(hash.note, false); }
  else if (state.openId) { state.openId = null; $('#note-dialog').close(); }
  return changed;
}

/* ---------- 关闭手势 ---------- */
// 鼠标靠近阅读窗口右上角时才显示关闭按钮；滚动不改变显示状态。
function setupDismissGestures(dialog) {
  dialog.addEventListener('pointermove', (event) => {
    if (event.pointerType !== 'mouse') return;
    const bounds = dialog.getBoundingClientRect();
    dialog.classList.toggle('controls-visible',
      event.clientX >= bounds.right - 112 && event.clientX <= bounds.right &&
      event.clientY >= bounds.top && event.clientY <= bounds.top + 96);
  });
  dialog.addEventListener('pointerleave', () => dialog.classList.remove('controls-visible'));

  const article = dialog.querySelector('article');
  let swipe = null;
  const reset = () => { swipe = null; };
  article.addEventListener('touchstart', (event) => {
    reset();
    if (event.touches.length !== 1 || !matchMedia('(max-width: 720px), (hover: none)').matches ||
        event.target.closest('a, button, input, textarea, select, .table-wrap, pre') ||
        window.getSelection()?.toString()) return;
    const touch = event.touches[0];
    swipe = { id: touch.identifier, x: touch.clientX, y: touch.clientY, time: performance.now(), horizontal: false };
  }, { passive: true });
  article.addEventListener('touchmove', (event) => {
    if (!swipe) return;
    if (event.touches.length !== 1) { reset(); return; }
    const touch = event.touches[0];
    const dx = touch.clientX - swipe.x;
    const dy = Math.abs(touch.clientY - swipe.y);
    if (!swipe.horizontal && Math.max(Math.abs(dx), dy) >= 12) {
      if (dx <= dy * 1.5) { reset(); return; }
      swipe.horizontal = true;
    }
    // 只在已确认向右滑动时阻止原生滚动；上下阅读保持原生体验。
    if (swipe.horizontal && event.cancelable) event.preventDefault();
  }, { passive: false });
  article.addEventListener('touchend', (event) => {
    if (!swipe) return;
    const touch = Array.from(event.changedTouches).find((item) => item.identifier === swipe.id);
    if (touch && swipe.horizontal && !event.touches.length &&
        touch.clientX - swipe.x >= 90 &&
        touch.clientX - swipe.x > Math.abs(touch.clientY - swipe.y) * 1.5 &&
        performance.now() - swipe.time < 1000 && !window.getSelection()?.toString()) {
      dialog.close();
    }
    reset();
  }, { passive: true });
  article.addEventListener('touchcancel', reset, { passive: true });
  dialog.addEventListener('close', () => {
    reset();
    dialog.classList.remove('controls-visible');
    // 关窗时归零，避免下一次打开继承上一篇的滚动偏移（Safari 会保留）。
    article.scrollTop = 0;
    if (!state.openId) return;
    state.openId = null;
    // 从列表点开才需要回退一步；直接用深链进来的，只把 note 参数抹掉。
    if (state.notePushed) { state.notePushed = false; history.back(); }
    else writeHash(false, { openId: null });
  });
}

/* ---------- 初始化 ---------- */
function init(data) {
  state.notes = data.notes;
  state.generatedAt = data.generatedAt;
  $('#summary').textContent = `${data.notes.length} 篇可检索笔记，涵盖公司、行业与已处理资料。`;
  $('#updated').textContent = `生成于 ${new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(data.generatedAt))}`;
  renderFilters();
  $('#sort').value = state.sort;

  $('#filters').addEventListener('click', (event) => {
    const button = event.target.closest('.filter');
    if (!button) return;
    state.category = button.dataset.category;
    document.querySelectorAll('.filter').forEach((item) => item.classList.toggle('selected', item === button));
    writeHash(false);
    apply();
  });
  let searchTimer = 0;
  $('#search').addEventListener('input', (event) => {
    state.query = event.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { writeHash(false); apply(); }, 120);
  });
  $('#sort').addEventListener('change', (event) => {
    state.sort = SORTERS[event.target.value] ? event.target.value : 'date';
    writeHash(false);
    apply();
  });
  $('#notes').addEventListener('click', (event) => {
    const button = event.target.closest('.note-card');
    if (button) openNoteById(button.dataset.id);
  });
  $('#more').addEventListener('click', loadMore);
  // 滚动到底部自动续载，按钮作为无 IntersectionObserver 时的兜底。
  if ('IntersectionObserver' in window) {
    new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMore();
    }, { rootMargin: '600px' }).observe($('#more'));
  }
  $('#close').addEventListener('click', () => $('#note-dialog').close());
  setupDismissGestures($('#note-dialog'));
  // 用户在阅读页里主动滚动/按键后，就不再强行把位置钉回顶部。
  const reader = $('#note-dialog article');
  ['pointerdown', 'touchstart', 'wheel', 'keydown'].forEach((type) => {
    reader.addEventListener(type, () => { noteInteracted = true; }, { passive: true });
  });
  $('#note-dialog').addEventListener('click', (event) => { if (event.target === $('#note-dialog')) $('#note-dialog').close(); });
  document.addEventListener('keydown', (event) => {
    if (event.key === '/' && document.activeElement !== $('#search')) { event.preventDefault(); $('#search').focus(); }
  });

  state.lastHref = location.href;
  syncFromHash();
  apply();
  window.addEventListener('popstate', route);
  window.addEventListener('hashchange', route);
}
function route() {
  if (location.href === state.lastHref) return;
  state.lastHref = location.href;
  const changed = syncFromHash();
  if (changed) apply();
}
fetch(`data.json?v=${Date.now()}`, { cache: 'no-store' }).then((response) => response.json()).then(init).catch(() => { $('#summary').textContent = '数据尚未生成，请先运行构建。'; });
