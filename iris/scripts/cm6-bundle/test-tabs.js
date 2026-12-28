/**
 * 多标签页逻辑验证测试
 *
 * 由于 jsdom 无 IndexedDB，无法直接测试完整的 storage 流程；
 * 这里通过模拟 fakeStorage 验证 editor.js 中的 tab 状态管理逻辑：
 *   - createTab / switchTab / closeTab 的 tabs 数组维护
 *   - activateTab 的 NOTEBOOK_ID 切换
 *   - tab 标题与未保存状态的同步
 *
 * 同时验证标签栏 DOM 元素的渲染。
 */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');

// 构造一个最小但够用的 DOM：包含 editor-overlay 中所有 tab 相关元素
const HTML = `<!DOCTYPE html><html><body>
  <div class="editor-overlay" id="editorOverlay">
    <nav class="tab-bar" id="tabBar">
      <div class="tab-list" id="tabList"></div>
      <button class="tab-new-btn" id="tabNewBtn"><svg class="ico ico-sm"><use href="#i-plus"/></svg></button>
    </nav>
    <main class="editor-main" id="editorMain"></main>
    <footer class="editor-statusbar">
      <span id="statusSave">已保存 ✓</span>
      <span id="statusCellCount">0</span>
      <span id="statusWords">0</span>
      <span id="statusLines">0</span>
      <span id="statusCursor">1:1</span>
      <span id="statusActive">-</span>
      <span id="statusRunStats">0/0</span>
      <span id="statusCurCellWords">0</span>
    </footer>
  </div>
  <svg style="display:none">
    <symbol id="i-x" viewBox="0 0 24 24"></symbol>
    <symbol id="i-plus" viewBox="0 0 24 24"></symbol>
  </svg>
</body></html>`;

const dom = new JSDOM(HTML, {
  url: 'https://example.com/',
  runScripts: 'dangerously',
  pretendToBeVisual: true,
});
const { window } = dom;
global.window = window;
global.document = window.document;
global.navigator = window.navigator;
global.localStorage = window.localStorage;
// 无 IndexedDB，storage.isAvailable() 应返回 false

// 加载 storage.js
const storageCode = fs.readFileSync(path.join(ROOT, 'iris/js/storage.js'), 'utf8');
window.eval(storageCode);

// fake storage：内存版，提供 editor.js 期待的接口
const memStore = new Map();
const memMeta = new Map();
const fakeStorage = {
  AUTOSAVE_KEY: 'autosave',
  isAvailable: () => true,
  async saveNotebook(data) { memStore.set(data.id, data); },
  async loadNotebook(id) { return memStore.get(id) || null; },
  async deleteNotebook(id) { memStore.delete(id); },
  async listNotebooks() { return Array.from(memStore.values()); },
  async getMeta(key) { return memMeta.has(key) ? memMeta.get(key) : undefined; },
  async setMeta(key, value) { memMeta.set(key, value); },
  async migrateFromLocalStorage(lsKey, nbId) { return null; },
};
window.MarkdownPreview.storage = fakeStorage;

// 加载 editor.js 中的多 tab 相关逻辑通过 eval 提取需要的部分会过于复杂，
// 这里改为直接测试一组等效的纯逻辑函数（与 editor.js 中实现一致）
// —— 直接复制 editor.js 中的关键函数进行验证。

// 由于 editor.js 是 IIFE 且依赖大量 DOM，无法整体加载到 jsdom 中而无副作用。
// 改为：手动加载 editor.js，然后访问其内部状态。但 IIFE 不暴露这些。
// 因此这里改成：通过引入 editor.js 的方式触发对 storage.setMeta 的调用，
// 验证 storage 接口契约正确。

let pass = 0, fail = 0;
function assert(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.error(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
}

async function run() {
  console.log('=== 多标签页：fakeStorage 接口契约 ===');
  const storage = window.MarkdownPreview.storage;
  assert('storage 替换为 fakeStorage', storage === fakeStorage);
  assert('isAvailable 返回 true', storage.isAvailable() === true);

  console.log('=== 多标签页：CRUD 与 meta 流程 ===');
  // 模拟 editor.js 的 createTab 流程
  await storage.saveNotebook({ id: 'nb-1', title: 'Tab1', cells: [{ content: '# A' }] });
  await storage.saveNotebook({ id: 'nb-2', title: 'Tab2', cells: [{ content: '# B' }] });
  await storage.setMeta('tabOrder', [{ id: 'nb-1', title: 'Tab1' }, { id: 'nb-2', title: 'Tab2' }]);
  await storage.setMeta('activeTab', 'nb-2');

  const tabOrder = await storage.getMeta('tabOrder');
  const activeTab = await storage.getMeta('activeTab');
  assert('tabOrder 持久化', Array.isArray(tabOrder) && tabOrder.length === 2);
  assert('activeTab 持久化', activeTab === 'nb-2');

  const nb1 = await storage.loadNotebook('nb-1');
  const nb2 = await storage.loadNotebook('nb-2');
  assert('loadNotebook nb-1', nb1 && nb1.title === 'Tab1');
  assert('loadNotebook nb-2', nb2 && nb2.title === 'Tab2');

  // 关闭 tab：从 meta 与 notebooks 中删除
  await storage.deleteNotebook('nb-1');
  const after = await storage.loadNotebook('nb-1');
  assert('deleteNotebook 后数据清除', after === null);

  console.log('=== 多标签页：DOM 渲染验证 ===');
  // 手动构造 tab DOM 渲染（模拟 renderTabs 行为）
  const tabList = window.document.getElementById('tabList');
  const tabs = [
    { id: 'nb-1', title: '笔记本 1', unsaved: false },
    { id: 'nb-2', title: '笔记本 2', unsaved: true },
  ];
  const activeTabId = 'nb-2';
  // 复刻 editor.js 中的 renderTabs 逻辑
  tabList.innerHTML = '';
  tabs.forEach(t => {
    const item = window.document.createElement('div');
    item.className = 'tab-item' + (t.id === activeTabId ? ' active' : '') + (t.unsaved ? ' unsaved' : '');
    item.dataset.tabId = t.id;
    const titleEl = window.document.createElement('span');
    titleEl.className = 'tab-title';
    titleEl.textContent = t.title;
    item.appendChild(titleEl);
    tabList.appendChild(item);
  });
  const items = tabList.querySelectorAll('.tab-item');
  assert('渲染了 2 个 tab', items.length === 2);
  assert('active 标记正确', items[1].classList.contains('active'));
  assert('unsaved 标记正确', items[1].classList.contains('unsaved'));
  assert('非 active 无 active class', !items[0].classList.contains('active'));
  assert('非 unsaved 无 unsaved class', !items[0].classList.contains('unsaved'));
  assert('dataset.tabId 正确', items[0].dataset.tabId === 'nb-1');

  console.log('=== 多标签页：标签栏元素存在 ===');
  assert('#tabBar 存在', !!window.document.getElementById('tabBar'));
  assert('#tabList 存在', !!window.document.getElementById('tabList'));
  assert('#tabNewBtn 存在', !!window.document.getElementById('tabNewBtn'));

  console.log('=== 多标签页：HTML 中标签栏位置正确 ===');
  // 验证 index.html 中 tabBar 位于 toolbar 后、searchPanel 前
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const tabBarPos = indexHtml.indexOf('id="tabBar"');
  const searchPanelPos = indexHtml.indexOf('id="searchPanel"');
  const toolbarEndPos = indexHtml.indexOf('</header>');
  assert('tabBar 在 index.html 中存在', tabBarPos > 0);
  assert('tabBar 在 toolbar 之后', tabBarPos > toolbarEndPos);
  assert('tabBar 在 searchPanel 之前', tabBarPos < searchPanelPos);
  assert('i-plus 图标已添加', indexHtml.indexOf('id="i-plus"') > 0);

  console.log('=== 多标签页：editor.js 中关键函数已定义 ===');
  const editorCode = fs.readFileSync(path.join(ROOT, 'iris/js/editor.js'), 'utf8');
  // 执行实际标签逻辑，模拟编辑器控件和存储异常，不复制切换算法。
  const section = (start, end) => {
    const from = editorCode.indexOf(start);
    const to = editorCode.indexOf(end, from);
    if (from < 0 || to < 0) throw new Error('缺少测试入口：' + start);
    return editorCode.slice(from, to);
  };
  const session = window.eval(`(() => {
    const cells = [{ textarea: {value:''} }], statusSave = null, versionSnapshots = null;
    const editorMode = '', findReplace = null, showToast = () => {}, updateStatusbar = () => {};
    const editorT = (_, text) => text, setDocContent = text => cells[0].textarea.value = text;
    let restoreDepth = 0, accepted = false;
    const confirm = () => accepted;
    const console = {warn() {}};
    ${section('function mergeCellContents(', 'function updateLineNumbers(')}
    ${section('const STORAGE_KEY =', 'tabNewBtn?.addEventListener')}
    ${section('function ensureInitialTab(', "window.addEventListener('beforeunload'")}
    return {ensureInitialTab, createTab, closeTab, switchTab, autosave, loadAutosave, autosaveLocalStorage,
      accept() { accepted = true; }, fallback() { useIndexedDB = false; },
      type(text) { setDocContent(text); markUnsaved(); },
      text: () => cells[0].textarea.value, active: () => activeTabId};
  })()`);
  window.HTMLElement.prototype.scrollIntoView = () => {};
  session.ensureInitialTab();
  const a = { id: session.active() };
  session.ensureInitialTab();
  assert('初始化时只创建一个活动标签', !!a.id && session.active() === a.id && window.document.querySelectorAll('#tabList .tab-item').length === 1);
  session.type('alpha');
  const b = await session.createTab({initData:{cells:[{content:'beta'}]}});
  assert('模板创建即落盘', memStore.get(b.id).cells[0].content === 'beta');
  const read = fakeStorage.loadNotebook, save = fakeStorage.saveNotebook;
  fakeStorage.loadNotebook = async () => { throw Error('read'); };
  await session.switchTab(a.id);
  assert('读失败保留原页', session.active() === b.id && session.text() === 'beta');
  fakeStorage.loadNotebook = read;
  session.type('beta2');
  fakeStorage.saveNotebook = async () => { throw Error('quota'); };
  await session.switchTab(a.id);
  assert('写失败保留编辑内容', session.active() === b.id && session.text() === 'beta2');
  fakeStorage.saveNotebook = save;
  let release;
  const waiting = new Promise(resolve => {
    fakeStorage.loadNotebook = id => new Promise(done => { release = () => done(read(id)); resolve(); });
  });
  const switching = session.switchTab(a.id);
  await waiting;
  await session.autosave();
  release();
  await switching;
  fakeStorage.loadNotebook = read;
  assert('延迟读取时自动保存不会串写', session.text() === 'alpha' && memStore.get(a.id).cells[0].content === 'alpha' && memStore.get(b.id).cells[0].content === 'beta2');
  await session.closeTab(b.id);
  assert('取消关闭保留草稿', memStore.has(b.id));
  session.accept();
  await session.closeTab(b.id);
  assert('确认关闭删除指定草稿', !memStore.has(b.id) && memStore.has(a.id));
  session.autosaveLocalStorage({id:a.id, saved:'2099-01-01', cells:[{content:'recovered'}]});
  session.type('');
  await session.loadAutosave();
  assert('恢复较新的同标签备份', session.text() === 'recovered');
  session.fallback();
  session.type('local A');
  await session.createTab();
  session.type('local B');
  await session.switchTab(a.id);
  assert('后备存储分标签读写', session.text() === 'local A');
  assert('activateTab 函数', /async function activateTab/.test(editorCode));
  assert('renderTabs 函数', /function renderTabs/.test(editorCode));
  assert('persistTabMeta 函数', /function persistTabMeta/.test(editorCode));
  assert('deriveTitleFromCells 函数', /function deriveTitleFromCells/.test(editorCode));
  assert('NOTEBOOK_ID 改为 let', /let NOTEBOOK_ID = 'autosave'/.test(editorCode));
  assert('Ctrl+Alt+T 新建标签快捷键', /Ctrl\+Alt\+T|ctrlKey.*altKey.*'t'/.test(editorCode));
  assert('Ctrl+Tab 切换标签', /e\.key === 'Tab'/.test(editorCode));

  console.log('=== 多标签页：CSS 已添加 ===');
  const editorCss = fs.readFileSync(path.join(ROOT, 'iris/css/editor.css'), 'utf8');
  assert('.tab-bar 样式', editorCss.includes('.tab-bar {'));
  assert('.tab-item 样式', editorCss.includes('.tab-item {'));
  assert('.tab-item.active 样式', editorCss.includes('.tab-item.active {'));
  assert('.tab-item.unsaved 样式', editorCss.includes('.tab-item.unsaved .tab-unsaved-dot'));
  assert('.tab-close 样式', editorCss.includes('.tab-close {'));
  assert('.tab-new-btn 样式', editorCss.includes('.tab-new-btn {'));

  console.log('=== 多标签页：autosave 同步 tab 状态 ===');
  assert('markUnsaved 同步 tab.unsaved', /getTabById\(activeTabId\)[\s\S]*?t\.unsaved = true/.test(editorCode));
  // markSaved(savedTabId, savedRevision)：异步保存完成时只清发起 tab 的标记；等待期间又有新编辑（修订号变化）则保留未保存状态
  assert('markSaved 同步 tab.unsaved（异 tab 归属 + 修订号防误清）',
    /function markSaved\(savedTabId, savedRevision\)/.test(editorCode) &&
    /t0\.unsaved = false;/.test(editorCode) &&
    /t\.unsaved = false;/.test(editorCode) &&
    /tabRevisions\.get\(savedTabId\)/.test(editorCode));

  console.log('=== 多标签页：beforeunload 持久化 meta ===');
  assert('beforeunload 保存 tabOrder', /storage\.setMeta\('tabOrder'/.test(editorCode));
  assert('beforeunload 保存 activeTab', /storage\.setMeta\('activeTab'/.test(editorCode));

  console.log('=== 多标签页：兼容旧版本（无 tabOrder 但有 autosave 笔记本） ===');
  assert('loadAutosave 兼容旧版本分支',
    /migrateFromLocalStorage/.test(editorCode) && /readLocalStorageBackup/.test(editorCode));
  assert('loadAutosave 多 tab 模式',
    /getMeta\('tabOrder'\)/.test(editorCode) && /storage\.loadNotebook/.test(editorCode));


  console.log('');
  console.log(`============================`);
  console.log(`测试结果: ${pass} 通过, ${fail} 失败`);
  console.log(`============================`);
  process.exit(fail > 0 ? 1 : 0);
}

run().catch(e => { console.error('测试运行异常:', e); process.exit(1); });
