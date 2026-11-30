const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');

function browserApi(options = {}) {
  function XHR() {}
  XHR.prototype.open = XHR.prototype.send = () => {};
  const document = { readyState: 'loading', addEventListener() {}, getElementById() { return null; },
    createElement() { return { style: {}, remove() {}, ...options.element?.() }; }, body: { appendChild() {} }, ...options.document };
  const context = vm.createContext({ window: options.window || {}, document, XMLHttpRequest: XHR,
    location: { hostname: 'lanhuapp.com', hash: '#/item/project/stage?image_id=old-selected-image', ...options.location },
    Blob, AbortController, Uint8Array, setTimeout: () => 1, clearTimeout() {},
    navigator: options.navigator || {}, ClipboardItem: options.ClipboardItem,
    MouseEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    createImageBitmap: options.createImageBitmap,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) });
  const source = fs.readFileSync(path.join(__dirname, '../lanhu-copy-ui.user.js'), 'utf8');
  vm.runInContext(source.replace('  if (document.readyState',
    '  globalThis.api = { contextAction, stageImage, designPng, copyDesignImage, stageShareMenuSlot, appendToNativeMenus, showFallbackMenu, runActiveAction, restoreContextMenus, setCopyHandlers(ui, image) { copyUi = ui; copyDesignImage = image; }, setAction(action) { activeAction = action; } };\n  if (document.readyState'), context);
  return context.api;
}

function canvasEvent() {
  const element = { parentElement: null, closest(selector) { return selector === 'canvas' ? this : null; } };
  return { target: element, clientX: 100, clientY: 200 };
}

test('detail slice preview copies the right-clicked image and preserves its signed URL', () => {
  const panel = { querySelector: () => ({ textContent: ' 编组 12 ' }) };
  const image = {
    currentSrc: 'https://example.com/slice.png?signature=keep',
    src: 'https://example.com/old.png',
    closest: () => panel
  };
  const api = browserApi({ location: { hash: '#/item/project/detailDetach?image_id=test' } });
  const action = api.contextAction({ target: { closest(selector) {
    return selector.split(',').includes('.slice_pre') ? { querySelector: () => image } : null;
  } } });
  assert.equal(action.kind, 'slice');
  assert.equal(action.title, '复制图片');
  assert.equal(action.image.url, image.currentSrc);
  assert.equal(action.image.name, '编组 12');
  assert.equal(action.image.label, '图片');
});

test('slice_pre overlay target resolves its child image without a slice_item ancestor or a detail route', () => {
  const image = { src: 'https://example.com/selected.png', closest: () => null };
  const api = browserApi();
  const action = api.contextAction({ target: { closest(selector) {
    return selector.split(',').includes('.slice_pre') ? { querySelector: () => image } : null;
  } } });
  assert.equal(action.title, '复制图片');
  assert.equal(action.image.url, image.src);
  assert.equal(action.image.name, '切图');
});

test('stage action copies the right-clicked board object, not the previously selected image', () => {
  const event = canvasEvent();
  let hitEvent;
  const canvas = { upperCanvasEl: event.target, findTarget(e, ignoreSelection) {
    hitEvent = e;
    assert.equal(ignoreSelection, true);
    return { lanhu_subType: 'imageObject', lanhu_shape: { data: { name: '右击设计图', url: 'https://example.com/original.png?signature=keep' } },
      getSrc: () => 'https://example.com/thumbnail.png' };
  } };
  const action = browserApi({ window: { stage: { canvas } } }).contextAction(event);
  assert.equal(action.title, '复制设计图');
  assert.equal(action.image.url, 'https://example.com/original.png?signature=keep');
  assert.equal(action.image.name, '右击设计图');
  assert.equal(hitEvent, event);
});

test('blank canvas and text objects do not create a copy-design-image action', () => {
  for (const object of [null, { lanhu_subType: 'textObject' }, { lanhu_subType: 'imageObject', lanhu_shape: { data: { subType: 'dc_doc', url: 'https://example.com/doc' } } }]) {
    const event = canvasEvent();
    const api = browserApi({ window: { stage: { canvas: { upperCanvasEl: event.target, findTarget: () => object } } } });
    assert.equal(api.contextAction(event), null);
  }
});

test('stage runtime can be resolved through the clicked Vue component ancestry', () => {
  const event = canvasEvent();
  event.target.parentElement = { parentElement: null, __vue__: { stage: { canvas: {
    upperCanvasEl: event.target, findTarget: () => ({ lanhu_subType: 'imageObject', lanhu_shape: { data: { source: { name: '设计图', url: 'https://example.com/vue.png' } } } })
  } } } };
  assert.equal(browserApi().stageImage(event).url, 'https://example.com/vue.png');
});

test('details retain Copy UI and unrelated routes do not gain stage actions', () => {
  const event = { target: { closest: (selector) => selector.startsWith('canvas,') ? {} : null } };
  assert.equal(browserApi({ location: { hash: '#/item/project/detailDetach?image_id=x' } }).contextAction(event).title, '复制 UI');
  assert.equal(browserApi({ location: { hash: '#/item/project/settings?stage=1' } }).contextAction(event), null);
});

test('PNG from an octet-stream response retains the original bytes and gains clipboard MIME', async () => {
  const bytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const api = browserApi({ window: { fetch: async (url) => {
    assert.equal(url, 'https://example.com/design.png?signature=keep');
    return { ok: true, blob: async () => new Blob([bytes], { type: 'application/octet-stream' }) };
  } } });
  const png = await api.designPng({ url: 'https://example.com/design.png?signature=keep' });
  assert.equal(png.type, 'image/png');
  assert.deepEqual(new Uint8Array(await png.arrayBuffer()), bytes);
});

test('other image formats convert at source dimensions and release the bitmap', async () => {
  let width, height, closed = false;
  const api = browserApi({ window: { fetch: async () => ({ ok: true, blob: async () => new Blob(['jpeg'], { type: 'image/jpeg' }) }) },
    createImageBitmap: async () => ({ width: 750, height: 5140, close() { closed = true; } }),
    document: { createElement() { return { getContext: () => ({ drawImage() {} }), toBlob(callback, type) {
      width = this.width; height = this.height; callback(new Blob(['png'], { type }));
    } }; } } });
  assert.equal((await api.designPng({ url: 'https://example.com/design.jpg' })).type, 'image/png');
  assert.equal(width, 750);
  assert.equal(height, 5140);
  assert.equal(closed, true);
});

test('clipboard write begins during the click and waits on the PNG promise', async () => {
  let release;
  let wrote = false;
  const response = new Promise((resolve) => { release = resolve; });
  const api = browserApi({ window: { fetch: () => response }, ClipboardItem: class { constructor(data) { this.data = data; } },
    navigator: { clipboard: { write(items) { wrote = true; return Promise.resolve(items[0].data['image/png']).then((blob) => assert.equal(blob.type, 'image/png')); } } } });
  const copying = api.copyDesignImage({ name: '图片', url: 'https://example.com/image.png' });
  assert.equal(wrote, true);
  release({ ok: true, blob: async () => new Blob([Uint8Array.from([137, 80, 78, 71])]) });
  await copying;
});

test('HTTP failures reject instead of copying a URL or a whole-board screenshot', async () => {
  const api = browserApi({ window: { fetch: async () => ({ ok: false, status: 403 }) } });
  await assert.rejects(api.designPng({ url: 'https://example.com/forbidden.png' }), /403/);
});

class MenuNode {
  constructor(text = '', className = '') { this.text = text; this.className = className; this.children = []; this.attrs = {}; this.style = {}; }
  get textContent() { return this.text + this.children.map((child) => child.textContent).join(''); }
  set textContent(value) { this.text = value; this.children = []; }
  appendChild(child) { this.children.push(child); child.parentElement = this; }
  insertBefore(child, before) { this.children.splice(this.children.indexOf(before), 0, child); child.parentElement = this; }
  cloneNode() { const node = new MenuNode(this.text, this.className); for (const child of this.children) node.appendChild(child.cloneNode()); return node; }
  setAttribute(key, value) { this.attrs[key] = value; }
  getAttribute(key) { return this.attrs[key] ?? null; }
  removeAttribute(key) { delete this.attrs[key]; }
  getBoundingClientRect() { return { width: this.hidden ? 0 : 180, height: this.hidden ? 0 : 34 }; }
  querySelectorAll(selector) {
    const descendants = this.children.flatMap((child) => [child, ...child.querySelectorAll('*')]);
    if (selector === '[id]') return descendants.filter((child) => child.attrs.id);
    return descendants;
  }
  querySelector(selector) {
    const className = selector.match(/^(?:p)?\.([\w-]+)$/)?.[1];
    return this.querySelectorAll('*').find((node) => className ? node.className.split(/\s+/).includes(className) : node.attrs['data-lanhu-copy-ui']);
  }
  closest(selector) {
    for (let node = this; node; node = node.parentElement) {
      if (selector === 'li.operate-item' && node.className.split(/\s+/).includes('operate-item')) return node;
    }
    return null;
  }
  addEventListener() {}
  matches() { return false; }
  remove() { this.parentElement?.children.splice(this.parentElement.children.indexOf(this), 1); }
}

test('Copy Design Image is inserted immediately above Share in the original stage menu', () => {
  const menu = new MenuNode('', 'stage-context-menu');
  const rows = ['复制', '粘贴', '分享设计图', '下载设计图', '下载切图'].map((text) => {
    const row = new MenuNode('', 'stage-menu-item');
    row.appendChild(new MenuNode(text, 'menu-item-title'));
    menu.appendChild(row);
    return row;
  });
  const share = rows[2];
  let fallbackAppends = 0;
  const api = browserApi({ document: {
    querySelectorAll: () => [share.children[0]],
    body: { appendChild() { fallbackAppends++; } }
  } });
  api.setAction({ kind: 'image', title: '复制设计图', route: '#/item/project/stage?image_id=old-selected-image' });
  api.appendToNativeMenus();
  api.appendToNativeMenus();
  assert.deepEqual(menu.children.map((node) => node.textContent), ['复制', '粘贴', '复制设计图', '分享设计图', '下载设计图', '下载切图']);
  assert.equal(menu.children[2].className, share.className);
  assert.equal(menu.children[2].attrs['data-lanhu-copy-ui-action'], 'image');
  api.showFallbackMenu(10, 10);
  assert.equal(fallbackAppends, 0);
});

test('a hidden Share action cannot receive the stage menu entry', () => {
  const label = new MenuNode('分享设计图');
  label.hidden = true;
  const api = browserApi({ document: { querySelectorAll: () => [label] } });
  assert.equal(api.stageShareMenuSlot(), null);
});

test('actual contextMenuWrap / operate-list / p.shareImg DOM receives a native LI before Share', () => {
  const html = fs.readFileSync(path.join(__dirname, 'fixtures/stage-context-menu.html'), 'utf8');
  assert(html.includes('id="contextMenuWrap"') && html.includes('class="operate-list"'));
  const list = new MenuNode('', 'operate-list');
  // Keep the actual LI/P classes and labels from the supplied markup. SVG
  // shortcuts and Vue comments do not participate in anchor identification.
  for (const match of html.matchAll(/<li class="([^"]+)"><p class="([^"]+)">\s*([^<]*)/g)) {
    const row = new MenuNode('', match[1]);
    row.appendChild(new MenuNode(match[3].trim(), match[2]));
    list.appendChild(row);
  }
  const share = list.children.find((row) => row.querySelector('p.shareImg'));
  assert(share);
  const api = browserApi({ document: { querySelectorAll(selector) {
    // The old generic class-based menu selector cannot see this menu: its
    // ancestors are #contextMenuWrap, .operate-list and .operate-item.
    return selector === '#contextMenuWrap .operate-list p.shareImg' ? [share.children[0]] : [];
  } } });
  api.setAction({ kind: 'image', title: '复制设计图', route: '#/item/project/stage?image_id=old-selected-image' });
  api.appendToNativeMenus();
  api.appendToNativeMenus();
  const index = list.children.indexOf(share);
  const added = list.children[index - 1];
  assert.equal(added.textContent, '复制设计图');
  assert.equal(added.className, 'operate-item');
  assert(added.querySelector('p.copyDesignImage'));
  assert(!added.querySelector('p.shareImg'), 'copy action must not retain the Share command class');
  assert.equal(list.children.filter((row) => row.attrs['data-lanhu-copy-ui']).length, 1);
});

for (const kind of ['ui', 'image', 'slice']) test(`${kind} copy closes the native menu immediately and permits reopening`, () => {
  const order = [];
  const properties = new Map();
  const menu = { isConnected: true, __vue__: { closeHandler() { order.push('native-close'); } }, style: {
    getPropertyValue: (name) => properties.get(name)?.value || '',
    getPropertyPriority: (name) => properties.get(name)?.priority || '',
    setProperty: (name, value, priority) => properties.set(name, { value, priority }),
    removeProperty: (name) => properties.delete(name)
  } };
  const target = { design: 'clicked-image' };
  const image = { url: 'https://example.com/image.png', name: '设计图' };
  const api = browserApi({ document: {
    querySelectorAll: () => [{ closest: () => menu }],
    body: { dispatchEvent(event) { order.push(event.type); } }
  } });
  api.setCopyHandlers((actual) => { assert.equal(actual, target); order.push('copy-ui'); },
    (actual) => { assert.equal(actual, image); order.push('copy-image'); });
  api.setAction({ kind, target, image, route: '#/item/project/stage?image_id=old-selected-image' });
  api.runActiveAction();
  assert.deepEqual(order, ['native-close', 'mousedown', 'mouseup', 'click', `copy-${kind === 'slice' ? 'image' : kind}`]);
  assert.equal(menu.style.getPropertyValue('display'), 'none');
  assert.equal(menu.style.getPropertyPriority('display'), 'important');
  api.runActiveAction();
  assert.equal(order.filter((value) => value.startsWith('copy-')).length, 1, 'the completed action cannot be rerun');
  api.restoreContextMenus();
  assert.equal(menu.style.getPropertyValue('display'), '');
  assert.equal(menu.style.getPropertyPriority('display'), '');
});
