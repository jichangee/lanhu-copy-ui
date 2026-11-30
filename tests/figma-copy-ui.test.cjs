const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../lanhu-copy-ui.user.js'), 'utf8');

test('Figma copy button reads the current selection and writes its visible subtrees to the clipboard', async () => {
  const elements = new Map();
  const clipboard = [];
  const currentPage = { selection: [] };
  const document = {
    readyState: 'complete',
    documentElement: {},
    body: { appendChild(element) { elements.set(element.id, element); } },
    getElementById(id) { return elements.get(id); },
    createElement() {
      return { style: {}, addEventListener(name, handler) { this[name] = handler; } };
    }
  };
  vm.runInNewContext(source, {
    document, window: { figma: { currentPage } },
    location: { hostname: 'www.figma.com', href: 'https://www.figma.com/design/file/Checkout' },
    navigator: { clipboard: { async writeText(text) { clipboard.push(text); } } },
    clearTimeout() {}, setTimeout() {}
  });

  const button = elements.get('figma-copy-ui-button');
  await button.click();
  assert.equal(clipboard.length, 0);
  assert.match(elements.get('lanhu-copy-ui-item-toast').textContent, /请先.*选中/);

  const solid = (r, g, b) => ({ type: 'SOLID', color: { r, g, b }, opacity: 1 });
  const baseStyle = {
    fontName: { family: 'Inter' }, fontSize: 16, fontWeight: 400, fills: [solid(0, 0, 0)],
    lineHeight: { unit: 'PIXELS', value: 24 }, letterSpacing: { unit: 'PIXELS', value: 0 }, textDecoration: 'NONE'
  };
  currentPage.selection = [{
    type: 'FRAME', name: '订单确认', absoluteBoundingBox: { x: 12, y: 24, width: 375, height: 812 },
    layoutMode: 'VERTICAL', itemSpacing: 16, primaryAxisAlignItems: 'MIN', counterAxisAlignItems: 'CENTER',
    paddingTop: 12, paddingRight: 20, paddingBottom: 12, paddingLeft: 20,
    children: [{
      type: 'TEXT', name: '标题', characters: '立即支付', textAlignHorizontal: 'CENTER',
      getStyledTextSegments() {
        return [{ ...baseStyle, start: 0, end: 2 }, { ...baseStyle, fills: [solid(1, 0, 0)], fontWeight: 700, start: 2, end: 4 }];
      }
    }, {
      type: 'GROUP', name: 'iOS/Status Bar/Light', children: [{ type: 'TEXT', characters: '9:41' }]
    }, {
      type: 'RECTANGLE', name: '隐藏占位', visible: false
    }]
  }, {
    type: 'RECTANGLE', name: '商品图', fills: [{ type: 'IMAGE' }]
  }];

  await button.click();
  assert.equal(clipboard.length, 1);
  const [output] = clipboard;
  assert.match(output, /^# Figma UI 结构说明/);
  assert.match(output, /2 个选中图层/);
  assert.match(output, /订单确认.*x=12, y=24, w=375, h=812.*flex 纵向，gap=16px，padding=12\/20\/12\/20px/);
  assert.match(output, /^  - \[文字\].*立即支付.*font-family=Inter.*\[2:4\]"支付": font-weight=700, color=#ff0000/m);
  assert.match(output, /^- 商品图.*含图片填充/m);
  assert.doesNotMatch(output, /9:41|隐藏占位/);
  assert.match(elements.get('lanhu-copy-ui-item-toast').textContent, /已复制 Figma UI · 3 个图层/);
});
