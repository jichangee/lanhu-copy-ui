const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');

// Replay the observed URL pattern with synthetic layer data. Field semantics
// follow Lanhu's published design-detail bundle, not a captured private JSON.
function scriptApi() {
  const source = fs.readFileSync(path.join(__dirname, '../lanhu-copy-ui.user.js'), 'utf8');
  function XHR() {}
  XHR.prototype.open = XHR.prototype.send = () => {};
  const context = vm.createContext({
    window: {}, XMLHttpRequest: XHR,
    location: { hash: '#/item/project/detailDetach?image_id=test', hostname: 'lanhuapp.com' },
    document: { readyState: 'loading', addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } }
  });
  vm.runInContext(source.replace('  if (document.readyState',
    '  globalThis.testApi = { asLayer, inspectPayload, buildOutput, sameAsset, dedupeAssets, fingerprintCache };\n  if (document.readyState'), context);
  return context.testApi;
}

const origin = 'https://lanhu-oss-proxy.lanhuapp.com/';
const closeUrl = `${origin}SketchPng4344e2309134253c319aea8113be6d088c9c6d212e1fed718c8248554de304c4`;

test('one exported close icon stays one resource despite layer previews and SVG alternatives', () => {
  const api = scriptApi();
  const info = { root: { name: '弹窗', width: 750, height: 1624 } };
  for (let i = 0; i < 14; i++) info[`shape${i}`] = {
    parentID: 'root', name: '矩形', type: 'shape', ddsImage: { imageUrl: `${origin}SketchPngPreview${i}` }
  };
  info.battery = { parentID: 'root', name: 'Battery', type: 'layer-group', ddsImage: { imageUrl: `${origin}SketchPngBatteryPreview` } };
  info.path = { parentID: 'battery', name: 'Border', type: 'shape', width: 44, height: 22 };
  info.close = { parentID: 'root', name: '关闭', type: 'layer-group',
    image: { isNew: true, imageUrl: closeUrl, svgUrl: `${origin}SketchSVGClose` },
    ddsImage: { imageUrl: `${origin}SketchPngClosePreview` } };
  api.inspectPayload({ info });
  const output = api.buildOutput(null).output;
  const urls = output.match(/<https?:\/\/[^>]+>/g) || [];
  assert.deepEqual(urls, [`<${closeUrl}>`]);
  assert(output.includes('Border'), 'unexported preview group must retain its internal geometry');
  assert(!output.includes('SketchPngPreview'));
});

test('bitmap previews and generic image URLs do not establish exportability', () => {
  const api = scriptApi();
  for (const raw of [
    { type: 'bitmap', ddsImage: { imageUrl: `${origin}preview` } },
    { imageUrl: `${origin}preview` },
    { asset: { url: `${origin}preview` } },
    { hasExportImage: false, image: { imageUrl: `${origin}preview` } }
  ]) assert.equal(api.asLayer(raw).assetUrls.length, 0);
});

test('explicit exports preserve signed raster URLs and fall back to SVG', () => {
  const api = scriptApi();
  const signed = `${closeUrl}?signature=keep-me`;
  const raster = api.asLayer({ hasExportImage: true, image: { imageUrl: signed, svgUrl: `${origin}vector` } });
  assert.equal(raster.assetUrls.length, 1);
  assert.equal(raster.assetUrls[0], signed);
  assert.equal(api.asLayer({ image: { svgUrl: `${origin}vector` } }).assetUrls[0], `${origin}vector`);
});

test('PS-style images require isAsset and an eligible raster export', () => {
  const api = scriptApi();
  assert.equal(api.asLayer({ isAsset: true, images: { png_xxxhd: closeUrl } }).assetUrls[0], closeUrl);
  assert.equal(api.asLayer({ isAsset: false, images: { png_xxxhd: closeUrl } }).assetUrls.length, 0);
  assert.equal(api.asLayer({ isAsset: true, images: { png_xxxhd: `${origin}invalid/0` } }).assetUrls.length, 0);
});

function merchantFingerprints() {
  // Fingerprints from the ten actual exported PNGs supplied in the merchant
  // sample. Pillow generated the crop/48px masks; browser raster decoding is
  // separate and may conservatively keep resources if a comparison fails.
  const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/merchant-assets-fingerprints.json'), 'utf8'));
  for (const value of Object.values(data)) if (value.mask) value.mask = value.mask.join('').split('').map(Number);
  return data;
}

test('actual merchant arrows and upload icons dedupe while different ID-card images do not', () => {
  const api = scriptApi(), fingerprints = merchantFingerprints();
  for (const id of ['A4', 'A5', 'A6']) assert(api.sameAsset(fingerprints.A3, fingerprints[id], 'dropdown', 'dropdown'), id);
  assert(api.sameAsset(fingerprints.A7, fingerprints.A8, 'upload', 'upload'));
  assert(!api.sameAsset(fingerprints.A9, fingerprints.A10, 'id-card', 'id-card'));
  assert(!api.sameAsset(fingerprints.A1, fingerprints.A3, 'arrow', 'arrow'));
  assert(!api.sameAsset(fingerprints.A3, fingerprints.A4, 'different-style', 'dropdown'));
});

test('merged resources share one number and one download URL throughout the output', async () => {
  const api = scriptApi(), fingerprints = merchantFingerprints();
  const info = { root: { name: '商家入驻', width: 375, height: 2570 } };
  for (const [id, fingerprint] of Object.entries(fingerprints)) {
    const url = `https://example.com/${id}.png`;
    const dropdown = ['A3', 'A4', 'A5', 'A6'].includes(id);
    info[id] = { parentID: 'root', name: dropdown ? '下拉箭头' : id, type: 'shape',
      width: dropdown ? 10 : 40, height: dropdown ? 5 : 40, image: { imageUrl: url } };
    api.fingerprintCache.set(url, Promise.resolve(fingerprint));
  }
  api.inspectPayload({ info });
  const before = api.buildOutput(null);
  const aliases = await api.dedupeAssets(before.assets);
  const after = api.buildOutput(null, aliases);
  assert.equal(before.assets.size, 10);
  assert.equal(after.assets.size, 6);
  assert.equal(aliases.get('https://example.com/A8.png'), 'https://example.com/A7.png');
  assert(after.output.includes('复用 4 处'));
  for (const id of ['A4', 'A5', 'A6', 'A8']) assert(!after.output.includes(`https://example.com/${id}.png`));
  assert(after.output.includes('https://example.com/A9.png') && after.output.includes('https://example.com/A10.png'));
  assert(after.output.includes('同一资源编号只下载并保存一份文件'));
});

test('unreadable resource signatures never merge unrelated URLs', async () => {
  const api = scriptApi();
  const resources = new Map([['https://example.com/a.png', { designKey: 'same' }], ['https://example.com/b.png', { designKey: 'same' }]]);
  for (const url of resources.keys()) api.fingerprintCache.set(url, Promise.resolve(null));
  assert.equal((await api.dedupeAssets(resources)).size, 0);
});

test('system status-bar subtrees and assets are omitted, business navigation stays', () => {
  const api = scriptApi();
  api.inspectPayload({ info: {
    root: { name: '我的商家', width: 375, height: 812 },
    header: { name: '业务导航栏', parentID: 'root', type: 'layer-group' },
    status: { name: '状态栏', parentID: 'header', width: 375, height: 44 },
    nested: { name: '➤状态栏', parentID: 'status' },
    battery: { name: 'Battery', parentID: 'nested', image: { imageUrl: 'https://example.com/battery.png' } },
    wifi: { name: 'Wifi', parentID: 'nested', image: { imageUrl: 'https://example.com/wifi.png' } },
    time: { name: 'Time Style', parentID: 'nested', type: 'text', text: '9:41' },
    signal: { name: 'Cellular Connection', parentID: 'nested' },
    englishStatus: { name: 'iOS/Status Bar/Light', parentID: 'root' },
    englishTime: { type: 'text', text: '12:34', parentID: 'englishStatus' },
    title: { name: '标题', type: 'text', text: '我的商家', parentID: 'header' },
    back: { name: '返回按钮', parentID: 'header', image: { imageUrl: 'https://example.com/back.png' } },
    business: { name: '订单状态栏', parentID: 'root', type: 'text', text: '审核中' },
    businessWifi: { name: 'Wi-Fi 服务', parentID: 'root', type: 'text', text: '支持 Wi-Fi' }
  } });
  const result = api.buildOutput(null);
  assert.equal(result.assets.size, 1);
  assert(!result.output.includes('https://example.com/battery.png'));
  assert(!result.output.includes('https://example.com/wifi.png'));
  for (const name of ['Battery', 'Cellular Connection', '9:41', '12:34']) assert(!result.output.includes(name));
  assert(result.output.includes('返回按钮') && result.output.includes('业务导航栏'));
  assert(result.output.includes('审核中') && result.output.includes('支持 Wi-Fi'));
  assert(result.output.includes('不添加设计稿状态栏高度的固定占位'));
});
