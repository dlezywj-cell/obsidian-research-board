import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { resolve, relative, join, dirname, extname, basename } from 'node:path';

const siteRoot = resolve(import.meta.dirname, '..');
const vaultRoot = resolve(process.env.KNOWLEDGE_BASE_DIR || join(siteRoot, '..', '投资研究库'));
const outputRoot = resolve(siteRoot, 'docs');
// 2026-10-10：`07 一级项目` 整体移出公开白名单，与 scripts/export-source.mjs 保持一致。
// 该目录为第三方保密材料，完整副本存于私有仓库 dlezywj-cell/obsidian-research-private。
// 2026-10-10（用户明确授权）：新增「外部观点」子目录 `04 观点与复盘/01 时间线/外部观点`；
// `04 观点与复盘/` 其余子目录仍不发布。两个脚本的 allowedRoots 必须同改。
const allowedRoots = ['01 公司研究', '02 行业研究', '03 信息卡片', '10 英语练习', '04 观点与复盘/01 时间线/外部观点'];

function parseScalar(value) {
  const clean = value.trim().replace(/^['"]|['"]$/g, '');
  if (/^\[.*\]$/.test(clean)) return clean.slice(1, -1).split(',').map((item) => parseScalar(item)).filter(Boolean);
  return clean;
}

function parseFrontmatter(raw) {
  const matched = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  // 部分历史笔记漏写了 frontmatter 的结束线；只在紧随一级标题时兼容读取。
  const legacyEnd = !matched && raw.startsWith('---\n') ? raw.search(/\r?\n\r?\n(?=#\s)/) : -1;
  if (!matched && legacyEnd === -1) return [{}, raw];
  const header = matched ? matched[1] : raw.slice(4, legacyEnd);
  const body = matched ? raw.slice(matched[0].length) : raw.slice(legacyEnd).trim();
  const frontmatter = {};
  let activeKey = null;
  for (const line of header.split(/\r?\n/)) {
    const property = line.match(/^([\w-]+):\s*(.*)$/);
    if (property) {
      activeKey = property[1];
      frontmatter[activeKey] = property[2] ? parseScalar(property[2]) : [];
      continue;
    }
    const item = line.match(/^\s+-\s+(.+)$/);
    if (item && activeKey && Array.isArray(frontmatter[activeKey])) frontmatter[activeKey].push(parseScalar(item[1]));
  }
  return [frontmatter, body.trim()];
}

async function filesIn(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    // 白名单目录可能被用户从库内删除（如 10 英语练习）；按当前实际状态构建，
    // 缺失目录直接跳过，不再让整个构建中断。
    if (error?.code === 'ENOENT') {
      console.warn(`跳过不存在的白名单目录：${directory}`);
      return [];
    }
    throw error;
  }
  const children = await Promise.all(entries.map(async (entry) => {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) return filesIn(file);
    return extname(entry.name).toLowerCase() === '.md' ? [file] : [];
  }));
  return children.flat();
}

function typeFor(relativePath) {
  if (relativePath.startsWith('01 公司研究/')) return '公司研究';
  if (relativePath.startsWith('02 行业研究/')) return '行业研究';
  if (relativePath.startsWith('04 观点与复盘/01 时间线/外部观点/')) return '外部观点';
  if (relativePath.startsWith('10 英语练习/')) return '英语';
  return '信息卡片';
}

// 发布日：笔记文件在库内的「创建时间」（birthtime），即资料被我收进知识库的那一天。
// 报告/事件本身的日期仍保留在 frontmatter.date，作为 eventDate 单独输出，不参与排序。
function publishDateOf(date) {
  const t = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(t.getTime())) return '';
  const y = t.getFullYear();
  const m = String(t.getMonth() + 1).padStart(2, '0');
  const d = String(t.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function titleOf(body, file) {
  return body.match(/^#\s+(.+)$/m)?.[1]?.trim() || basename(file, '.md');
}

function normalizeList(value) {
  return Array.isArray(value) ? value : value ? [value] : [];
}

// 检索片段：去掉 Markdown 标记与图片、代码块，压掉多余空白，只保留前 SEARCH_LIMIT 个字符。
// 首屏 data.json 不再内联全文（1572 篇全文约 25 MB），正文改为点击后按 id 单独拉取；
// 搜索覆盖标题、路径、分类、标签与正文开头这一段，够用于「找哪几篇提到某公司/某说法」。
const SEARCH_LIMIT = 800;
function stripForSearch(body) {
  return body
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/\[\[([^\]|\n]+)\|([^\]\n]+)\]\]/g, '$2')
    .replace(/\[\[([^\]\n]+)\]\]/g, '$1')
    .replace(/[#>*`_|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SEARCH_LIMIT);
}

// id 由路径生成，理论上唯一；同名文件夹+标点差异仍可能撞号，撞了就加序号，
// 否则 notes/<id>.json 会被后写的覆盖。前端用 id 定位正文，必须保证唯一。
function uniqueId(path, used) {
  const base = path.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
  let id = base;
  let suffix = 2;
  while (used.has(id)) id = `${base}-${suffix++}`;
  used.add(id);
  return id;
}

const allFiles = (await Promise.all(allowedRoots.map((path) => filesIn(join(vaultRoot, path))))).flat();
const notes = [];
const usedIds = new Set();
const bodies = new Map();
for (const file of allFiles) {
  const raw = await readFile(file, 'utf8');
  const [frontmatter, body] = parseFrontmatter(raw);
  const path = relative(vaultRoot, file).split('\\').join('/');
  const category = typeFor(path);
  // 信息卡片必须明确标为“已处理”；公司研究、行业研究、外部观点及英语练习完整保留。
  if (category === '信息卡片' && frontmatter.status !== '已处理') continue;
  // publishDate = 文件创建日（入库/发布日，看板按它排序与展示）；
  // updatedAt = 最后写入时刻，只作为同一天内的次序。文件缺失时退化为空串。
  let updatedAt = '';
  let publishDate = '';
  try {
    const stats = await stat(file);
    updatedAt = stats.mtime.toISOString();
    publishDate = publishDateOf(stats.birthtime);
  } catch { updatedAt = ''; publishDate = ''; }
  const id = uniqueId(path, usedIds);
  bodies.set(id, body);
  notes.push({
    id,
    title: titleOf(body, file),
    category,
    path,
    date: publishDate || frontmatter.date || '',
    eventDate: frontmatter.date || '',
    updatedAt,
    status: frontmatter.status || '',
    importance: frontmatter.importance || '',
    companies: normalizeList(frontmatter.companies),
    industries: normalizeList(frontmatter.industries),
    topics: normalizeList(frontmatter.topics),
    tags: normalizeList(frontmatter.tags),
    // 列表卡片摘要与搜索都吃这一段；正文另外存到 notes/<id>.json。
    search: stripForSearch(body),
    chars: body.length,
  });
}
// 排序：① 发布日倒序（我最近发布进库的排在最前）→ ② 同日按写入时刻倒序
// → ③ 兜底按标题 zh-CN 升序，保证同一时刻落库时次序稳定可复现。
// 事件日（frontmatter.date）不参与排序，只在卡片上作为次要信息展示。
notes.sort((a, b) => (b.date || '').localeCompare(a.date || '')
  || (b.updatedAt || '').localeCompare(a.updatedAt || '')
  || a.title.localeCompare(b.title, 'zh-CN'));

await rm(outputRoot, { recursive: true, force: true });
await mkdir(outputRoot, { recursive: true });
for (const asset of ['index.html', 'app.js', 'styles.css', 'mobile.css']) {
  await writeFile(join(outputRoot, asset), await readFile(join(siteRoot, 'site', asset), 'utf8'));
}
// 正文按 id 独立成文件：列表页只下载元数据，打开某篇时才取它的正文。
// 1572 篇全文合进 data.json 是 26 MB，手机上首屏要等十几秒。
const notesRoot = join(outputRoot, 'notes');
await mkdir(notesRoot, { recursive: true });
for (const note of notes) {
  await writeFile(join(notesRoot, `${note.id}.json`), JSON.stringify({ id: note.id, content: bodies.get(note.id) ?? '' }));
}
const data = JSON.stringify({
  generatedAt: new Date().toISOString(),
  policy: '仅发布公司研究、行业研究、外部观点与英语练习，以及状态为“已处理”的信息卡片。',
  notes,
}, null, 2);
await writeFile(join(outputRoot, 'data.json'), data);
await writeFile(join(outputRoot, '.nojekyll'), '');
console.log(`已生成 ${notes.length} 篇公开笔记：${outputRoot}`);
console.log(`列表索引 ${(Buffer.byteLength(data) / 1e6).toFixed(2)} MB，正文 ${notes.length} 个文件在 docs/notes/`);
