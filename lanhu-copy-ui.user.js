// ==UserScript==
// @name         蓝湖 / Figma：复制 UI
// @namespace    local.lanhu.copy-ui
// @version      0.6.3
// @description  复制蓝湖与 Figma 的 UI 结构，以及蓝湖浏览页的设计图图片
// @match        https://lanhuapp.com/web/*
// @match        https://*.lanhuapp.com/web/*
// @match        https://www.figma.com/design/*
// @match        https://www.figma.com/file/*
// @match        https://figma.com/design/*
// @match        https://figma.com/file/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const MENU_ID = 'lanhu-copy-ui-item';
  const MAX_NODES = 1200;
  const MAX_OUTPUT_CHARS = 180_000;
  const FALLBACK_MENU_ID = 'lanhu-copy-ui-fallback-menu';
  let bestPayload = null;
  let bestScore = 0;
  let payloadRoute = location.hash;
  let activeTarget = null;
  let activeAction = null;
  let copyingImage = false;
  let installed = false;
  let menuTimer = null;
  let nativeMenuAdded = false;
  let copying = false;
  const fingerprintCache = new Map();
  const hiddenContextMenus = new Map();

  const isLanhuDetail = () => /lanhuapp\.com$/.test(location.hostname) && /detail/i.test(location.hash);
  const isLanhuStage = () => /lanhuapp\.com$/.test(location.hostname) && /^#\/item\/project\/stage(?:[/?]|$)/i.test(location.hash);
  const isFigma = /^(?:www\.)?figma\.com$/.test(location.hostname);

  function objectScore(value) {
    if (!value || typeof value !== 'object') return 0;
    let score = 0;
    if (value.info && typeof value.info === 'object') score += Math.min(Object.keys(value.info).length, 3000) * 2 + 100;
    if (Array.isArray(value.layers)) score += Math.min(value.layers.length, 3000) * 2 + 40;
    if (Array.isArray(value.children)) score += Math.min(value.children.length, 1000) + 5;
    if (Array.isArray(value.nodes)) score += Math.min(value.nodes.length, 1000) + 5;
    if (value.artboardScale || value.canvas || value.schema || value.designSchema) score += 20;
    return score;
  }

  function inspectPayload(value) {
    if (payloadRoute !== location.hash) {
      payloadRoute = location.hash;
      bestPayload = null;
      bestScore = 0;
    }
    let winner = null;
    let winnerScore = 0;
    const stack = [{ value, depth: 0 }];
    const seen = new WeakSet();
    while (stack.length) {
      const item = stack.pop();
      const current = item.value;
      if (!current || typeof current !== 'object' || seen.has(current) || item.depth > 7) continue;
      seen.add(current);
      const score = objectScore(current);
      if (score > winnerScore) {
        winner = current;
        winnerScore = score;
      }
      if (Array.isArray(current)) {
        for (let i = Math.min(current.length, 500) - 1; i >= 0; i--) stack.push({ value: current[i], depth: item.depth + 1 });
      } else {
        for (const key of Object.keys(current).slice(0, 500)) {
          const child = current[key];
          if (child && typeof child === 'object') stack.push({ value: child, depth: item.depth + 1 });
        }
      }
    }
    if (winner && winnerScore > bestScore) {
      bestPayload = winner;
      bestScore = winnerScore;
    }
  }

  function captureText(text) {
    if (!text || text.length < 80 || text.length > 80_000_000) return;
    try { inspectPayload(JSON.parse(text)); } catch (_) { /* Not JSON. */ }
  }

  // Capture only response bodies from requests the page itself already makes.
  // Exported image requests for deduplication only occur on an explicit copy.
  const originalFetch = window.fetch;
  if (!isFigma && typeof originalFetch === 'function') {
    window.fetch = function (...args) {
      return originalFetch.apply(this, args).then((response) => {
        const url = String(args[0] && args[0].url || args[0] || '');
        if (/lanhu|SketchJSON|schema|\.json(?:\?|$)/i.test(url)) {
          try { response.clone().text().then(captureText).catch(() => {}); } catch (_) { /* Ignore opaque responses. */ }
        }
        return response;
      });
    };
  }

  if (!isFigma) {
    const xhrOpen = XMLHttpRequest.prototype.open;
    const xhrSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__lanhuCopyUiUrl = String(url || '');
      return xhrOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      if (/lanhu|SketchJSON|schema|\.json(?:\?|$)/i.test(this.__lanhuCopyUiUrl || '')) {
        this.addEventListener('load', function () {
          try {
            const body = this.responseType === 'json' ? JSON.stringify(this.response) : this.responseText;
            captureText(body);
          } catch (_) { /* Ignore binary and inaccessible responses. */ }
        }, { once: true });
      }
      return xhrSend.apply(this, args);
    };
  }

  const asNumber = (value) => Number.isFinite(Number(value)) ? Number(value) : undefined;
  const firstDefined = (...values) => values.find((value) => value !== undefined && value !== null && value !== '');
  const colorValue = (value) => {
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object') return firstDefined(value.value, value.hex, value.color, value.rgba);
    return undefined;
  };

  function cssColor(value) {
    const color = colorValue(value);
    if (typeof color !== 'string') return color;
    const match = color.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
    if (!match) return color;
    const alpha = match[4] === undefined ? 1 : Number(match[4]);
    if (alpha === 1) return `#${match.slice(1, 4).map((n) => Math.round(Number(n)).toString(16).padStart(2, '0')).join('')}`;
    return `rgba(${match.slice(1, 4).map(Number).join(',')},${alpha})`;
  }

  function fontStyle(font) {
    const family = firstDefined(font.font, font.family, font.fontFamily, font.displayName);
    const fontName = String(family || '');
    const weight = firstDefined(font.weight, font.fontWeight, font.font_weight,
      /semibold|中粗/i.test(fontName) ? 600 : /medium|中黑/i.test(fontName) ? 500
        : /bold|粗体/i.test(fontName) ? 700 : /regular|常规/i.test(fontName) ? 400 : undefined);
    return {
      family: /^PingFangSC-/i.test(fontName) ? 'PingFang SC' : family,
      size: asNumber(firstDefined(font.size, font.fontSize, font.font_size)),
      weight: asNumber(weight) ?? weight, color: cssColor(font.color || font.textColor),
      align: firstDefined(font.align, font.textAlign, asNumber(font.alignment) === 0 ? 'left'
        : asNumber(font.alignment) === 1 ? 'center' : asNumber(font.alignment) === 2 ? 'right' : font.alignment),
      lineHeight: asNumber(firstDefined(font.line, font.lineHeight, font.line_height)),
      letterSpacing: asNumber(firstDefined(font.spacing, font.letterSpacing, font.kerning, font.kern)),
      decoration: firstDefined(font.decorationLine, font.textDecoration)
    };
  }

  function readBounds(raw) {
    const frame = raw.frame || raw.bounds || raw.rect || {};
    const x = asNumber(firstDefined(raw.left, raw.x, frame.x, frame.left));
    const y = asNumber(firstDefined(raw.top, raw.y, frame.y, frame.top));
    const width = asNumber(firstDefined(raw.width, raw.w, frame.width, frame.w));
    const height = asNumber(firstDefined(raw.height, raw.h, frame.height, frame.h));
    if ([x, y, width, height].every((n) => n === undefined)) return undefined;
    return { x, y, width, height };
  }

  function exportAsset(raw) {
    const none = { asset: false, assetUrls: [] };
    const onlineUrl = (value) => typeof value === 'string' && /^https?:\/\//i.test(value);
    const choose = (raster, vector) => {
      // One source per exported layer: prefer raster; SVG is a fallback.
      // Do not strip query parameters from signed URLs.
      const url = raster.find(onlineUrl) || vector.find(onlineUrl);
      return { asset: true, assetUrls: url ? [url] : [] };
    };
    if (raw.hasExportImage === false) return none;
    // Lanhu's Sketch slice list uses layer.image. ddsImage is a layer
    // preview and must never establish slice membership or supply its URL.
    if (raw.image && typeof raw.image === 'object') {
      const image = raw.image;
      return choose([image.imageUrl, image.url, image.bitmap], [image.svgUrl, image.svg]);
    }
    // The PS slice list requires isAsset and a non-placeholder png_xxxhd.
    if (raw.isAsset && raw.images && typeof raw.images === 'object') {
      const images = raw.images;
      if (!images.png_xxxhd || /\/0$/.test(images.png_xxxhd)) return none;
      return choose([images.png_xxxhd, images.imageUrl, images.orgUrl], [images.svgUrl, images.svg]);
    }
    // New schemas may provide an explicit export flag with top-level URLs.
    if (raw.hasExportImage === true || raw.exportable === true) {
      return choose([raw.imageUrl], [raw.svgUrl]);
    }
    return none;
  }

  function asLayer(raw, fallbackId, parentId, percentOpacity = false) {
    if (!raw || typeof raw !== 'object') return null;
    const font = raw.font && typeof raw.font === 'object' ? raw.font : {};
    const text = firstDefined(raw.text, raw.content, raw.string, raw.value, font.content,
      raw.attributedString && raw.attributedString.string,
      raw.textData && raw.textData.content);
    const bounds = readBounds(raw);
    const type = String(firstDefined(raw.type, raw.class, raw.nodeType, raw.tagName, 'layer'));
    const fills = raw.fills || raw.fill || raw.fillColor;
    const fill = Array.isArray(fills) ? fills.map((entry) => colorValue(entry && (entry.color || entry))).filter(Boolean) : colorValue(fills);
    const borderItems = raw.borders || raw.border;
    const borders = Array.isArray(borderItems) ? borderItems.map((entry) => ({
      color: colorValue(entry && entry.color), width: firstDefined(entry && entry.thickness, entry && entry.width),
      position: entry && entry.position
    })).filter((entry) => entry.color || entry.width !== undefined) : undefined;
    const shadows = raw.shadows || raw.shadow;
    const style = raw.style && typeof raw.style === 'object' ? raw.style : {};
    const node = {
      id: String(firstDefined(raw.id, raw.layerId, raw.nodeId, fallbackId, '')),
      parentId: firstDefined(raw.parentID, raw.parentId, raw.parent_id, parentId),
      name: String(firstDefined(raw.name, raw.title, raw.label, text && (type.toLowerCase().includes('text') ? text : undefined), '(未命名图层)')),
      type,
      visible: firstDefined(raw.isVisible, raw.visible, raw.hidden === undefined ? undefined : !raw.hidden),
      opacity: (() => {
        const opacity = asNumber(firstDefined(raw.opacity, style.opacity));
        return opacity === undefined ? undefined
          : (percentOpacity && raw.opacity !== undefined) || opacity > 1 ? opacity / 100 : opacity;
      })(),
      bounds,
      text: typeof text === 'string' || typeof text === 'number' ? String(text) : undefined,
      typography: Object.keys(font).length ? {
        ...fontStyle(font), runs: Array.isArray(font.styles) ? font.styles : undefined
      } : undefined,
      fill,
      radius: firstDefined(raw.radius, raw.borderRadius, raw.border_radius, style.borderRadius),
      borders,
      shadows: Array.isArray(shadows) ? shadows : shadows ? [shadows] : undefined,
      ...exportAsset(raw),
      children: []
    };
    return node;
  }

  function extractLayerTree(payload) {
    if (!payload) return { roots: [], source: 'none', artboard: null };
    const artboard = payload.artboard || payload.canvas || payload.page || payload.document || null;
    const info = payload.info && typeof payload.info === 'object' ? payload.info : null;
    if (info) {
      const map = new Map();
      for (const [key, value] of Object.entries(info)) {
        const node = asLayer(value, key, value && firstDefined(value.parentID, value.parentId), true);
        if (node) map.set(node.id, node);
      }
      const roots = [];
      for (const node of map.values()) {
        const parent = node.parentId && map.get(String(node.parentId));
        if (parent && parent !== node) parent.children.push(node);
        else roots.push(node);
      }
      return { roots, source: 'Lanhu Sketch JSON', artboard };
    }

    const knownChildren = (raw) => Array.isArray(raw.children) ? raw.children
      : Array.isArray(raw.layers) ? raw.layers
      : Array.isArray(raw.nodes) ? raw.nodes
      : Array.isArray(raw.elements) ? raw.elements : [];
    const findCollection = (root) => {
      const stack = [root];
      const seen = new WeakSet();
      while (stack.length) {
        const current = stack.pop();
        if (!current || typeof current !== 'object' || seen.has(current)) continue;
        seen.add(current);
        const collection = knownChildren(current);
        if (collection.length && collection.some((item) => item && typeof item === 'object' && readBounds(item))) return collection;
        for (const value of Object.values(current)) if (value && typeof value === 'object') stack.push(value);
      }
      return [];
    };
    const collection = Array.isArray(payload) ? payload : firstDefined(payload.layers, payload.nodes, payload.elements, payload.children, findCollection(payload));
    if (Array.isArray(collection) && collection.length) {
      let count = 0;
      const build = (raw, parentId, depth) => {
        if (!raw || typeof raw !== 'object' || depth > 60 || count++ > MAX_NODES) return null;
        const node = asLayer(raw, undefined, parentId);
        if (!node) return null;
        for (const child of knownChildren(raw)) {
          const childNode = build(child, node.id, depth + 1);
          if (childNode) node.children.push(childNode);
        }
        return node;
      };
      return { roots: collection.map((raw) => build(raw, undefined, 0)).filter(Boolean), source: 'Lanhu design schema', artboard };
    }
    return { roots: [], source: '未捕获到图层数据', artboard };
  }

  function findSelectedNode(tree, target) {
    const attrElement = target && target.closest && target.closest('[data-id],[data-layer-id],[data-node-id],[data-key]');
    const id = attrElement && firstDefined(attrElement.getAttribute('data-id'), attrElement.getAttribute('data-layer-id'), attrElement.getAttribute('data-node-id'), attrElement.getAttribute('data-key'));
    if (!id) return null;
    let found = null;
    const walk = (nodes) => nodes.some((node) => {
      if (node.id === String(id)) { found = node; return true; }
      return walk(node.children);
    });
    walk(tree.roots);
    return found;
  }

  function previewImage() {
    const images = Array.from(document.querySelectorAll('img')).filter((image) =>
      image.naturalWidth >= 200 && image.naturalHeight >= 200 && image.getBoundingClientRect().width > 0);
    images.sort((a, b) => b.naturalWidth * b.naturalHeight - a.naturalWidth * a.naturalHeight);
    return images[0] || null;
  }

  function inferLayout(parent) {
    const sized = parent.children.filter((child) => child.bounds &&
      ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(child.bounds[key])));
    if (sized.length < 2) return '';
    const byX = sized.slice().sort((a, b) => a.bounds.x - b.bounds.x);
    const byY = sized.slice().sort((a, b) => a.bounds.y - b.bounds.y);
    const horizontal = byX.slice(1).every((node, i) => {
      const prev = byX[i];
      return Math.abs(node.bounds.y - prev.bounds.y) <= Math.max(2, Math.min(node.bounds.height, prev.bounds.height) * 0.25);
    });
    const vertical = byY.slice(1).every((node, i) => {
      const prev = byY[i];
      return Math.abs(node.bounds.x - prev.bounds.x) <= Math.max(2, Math.min(node.bounds.width, prev.bounds.width) * 0.25);
    });
    const rowGaps = byX.slice(1).map((node, i) => node.bounds.x - (byX[i].bounds.x + byX[i].bounds.width));
    const columnGaps = byY.slice(1).map((node, i) => node.bounds.y - (byY[i].bounds.y + byY[i].bounds.height));
    const isRow = horizontal && rowGaps.every((gap) => gap >= -1);
    const isColumn = vertical && columnGaps.every((gap) => gap >= -1);
    if (isRow === isColumn) return '';
    const gaps = isRow ? rowGaps : columnGaps;
    const gap = Math.round(gaps.reduce((sum, value) => sum + value, 0) / gaps.length);
    const variation = Math.max(...gaps) - Math.min(...gaps);
    const spacing = variation <= 2 ? `gap≈${gap}px` : `相邻间距≈${gaps.map(Math.round).join('/')}px`;
    return `；布局推断：${isRow ? 'flex 横向' : 'flex 纵向'}，${spacing}（仅作参考）`;
  }

  function formatScalar(value) {
    if (Array.isArray(value)) return value.map(formatScalar).join('/');
    if (value && typeof value === 'object') return JSON.stringify(value);
    if (typeof value === 'number') return String(Math.round(value * 100) / 100);
    return String(value);
  }

  function isTransparent(value) {
    return typeof value === 'string' && (/^rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/i.test(value) || value === 'transparent');
  }

  function isSystemStatusBar(node) {
    const name = node.name.replace(/^[\s➤▶➥➔★·]+/, '');
    // Match the system container, not business labels containing "状态" or
    // unrelated Wi-Fi/time content. Filtering this parent omits its subtree.
    return /^(?:(?:ios|iphone|android)[\s/_-]+)?(?:系统状态栏|状态栏|status[\s_-]*bar)(?:$|[\s/（(]|备份|\d)/i.test(name);
  }

  function outputNodes(nodes) {
    return nodes.filter((node) => {
      if (isSystemStatusBar(node)) return false;
      if (node.visible === false || node.opacity === 0) return false;
      if (node.text !== undefined && !node.text.trim() && !node.children.length) return false;
      const fills = Array.isArray(node.fill) ? node.fill : [node.fill];
      return !(node.type.toLowerCase() === 'symbol' && !node.children.length && !node.asset && !node.assetUrls.length &&
        node.text === undefined && !node.borders?.length && !node.shadows?.length && fills.every(isTransparent));
    });
  }

  function imageOnly(node) {
    if (!node.assetUrls.length || !node.children.length) return false;
    const containsText = (nodes, seen = new Set()) => nodes.some((child) => {
      if (seen.has(child)) return false;
      seen.add(child);
      return Boolean(child.text?.trim()) || containsText(child.children, seen);
    });
    return !containsText(outputNodes(node.children));
  }

  const fontFields = [
    ['font-family', 'family'], ['font-size', 'size'], ['font-weight', 'weight'], ['color', 'color'],
    ['text-align', 'align'], ['line-height', 'lineHeight'], ['letter-spacing', 'letterSpacing'], ['text-decoration', 'decoration']
  ];

  function textStyle(style, base) {
    return fontFields.filter(([, key]) => {
      const value = style[key];
      if (value === undefined || (base && value === base[key])) return false;
      if ((!base || base[key] === undefined) &&
        ((key === 'letterSpacing' && value === 0) || (key === 'decoration' && value === 'none'))) return false;
      return true;
    }).map(([label, key]) => `${label}=${formatScalar(style[key])}`).join(', ');
  }

  function richTextDescription(node) {
    const base = node.typography;
    if (!base?.runs?.length) return '';
    const segments = base.runs.map((run) => {
      const style = textStyle(run.typography || fontStyle(run), base);
      if (!style) return '';
      const start = asNumber(run.location);
      const length = asNumber(run.length);
      const range = start !== undefined && length !== undefined ? `[${start}:${start + length}]` : '';
      const content = firstDefined(run.content, range && node.text?.slice(start, start + length));
      return `${range}${content !== undefined ? JSON.stringify(content) : ''}: ${style}`;
    }).filter(Boolean);
    return segments.length ? `局部文本样式=${segments.join('；')}` : '';
  }

  function nodeDescription(node, assets, aliases) {
    const parts = [];
    if (node.bounds) parts.push(Object.entries(node.bounds).filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key === 'width' ? 'w' : key === 'height' ? 'h' : key}=${formatScalar(value)}`).join(', '));
    if (node.text !== undefined) parts.push(`文本=${JSON.stringify(node.text)}`);
    if (node.typography) {
      const style = textStyle(node.typography);
      if (style) parts.push(style);
      const rich = richTextDescription(node);
      if (rich) parts.push(rich);
    }
    if (node.fill !== undefined) parts.push(`填充=${formatScalar(Array.isArray(node.fill) ? node.fill.map(cssColor) : cssColor(node.fill))}`);
    if (node.radius !== undefined && Number(node.radius) !== 0) parts.push(`圆角=${formatScalar(node.radius)}px`);
    if (node.borders && node.borders.length) parts.push(`边框=${JSON.stringify(node.borders)}`);
    if (node.shadows && node.shadows.length) parts.push(`阴影=${JSON.stringify(node.shadows).slice(0, 600)}`);
    if (node.opacity !== undefined && node.opacity !== 1) parts.push(`opacity=${formatScalar(node.opacity)}`);
    if (node.assetUrls && node.assetUrls.length) {
      parts.push(`资源=${node.assetUrls.map((url) => {
        const canonical = aliases.get(url) || url;
        if (!assets.has(canonical)) assets.set(canonical, { id: `A${assets.size + 1}`, name: node.name, uses: 0,
          designKey: JSON.stringify([node.type, node.bounds?.width, node.bounds?.height, node.fill, node.radius, node.borders, node.opacity]) });
        const asset = assets.get(canonical);
        asset.uses++;
        return asset.id;
      }).join('/')}`);
    } else if (node.imageFill) {
      parts.push('含图片填充，需从 Figma 导出');
    } else if (node.asset) {
      parts.push('已标记切图，但未取得在线下载地址');
    } else if (node.type === 'bitmap') {
      parts.push('未提供有效切图，需补充图片资源');
    }
    if (imageOnly(node)) parts.push('完整图形切图，内部路径已省略');
    else {
      const layout = node.layout || inferLayout({ ...node, children: outputNodes(node.children) });
      if (layout) parts.push(layout.replace(/^；/, ''));
    }
    return parts.join('；');
  }

  function renderNodes(nodes, lines, depth, counter, assets, aliases = new Map()) {
    for (const node of outputNodes(nodes)) {
      if (counter.count >= MAX_NODES) return;
      counter.count++;
      const name = node.name.replace(/[\r\n]+/g, ' ').slice(0, 120);
      const description = nodeDescription(node, assets, aliases);
      const label = node.text !== undefined ? '文字' : node.type === 'bitmap' ? '图片'
        : node.type === 'shape' ? '图形' : node.children.length ? '分组' : node.type;
      lines.push(`${'  '.repeat(depth)}- ${node.text !== undefined ? `[${label}]` : `${name} [${label}]`}${description ? `：${description}` : ''}`);
      if (node.children.length && !imageOnly(node)) renderNodes(node.children, lines, depth + 1, counter, assets, aliases);
    }
  }

  function pageMetadata(tree) {
    const pageTitle = document.querySelector('[class*="detail"] [class*="title"],h1')?.textContent?.trim();
    const title = tree.roots.length === 1 ? tree.roots[0].name : pageTitle;
    const image = previewImage();
    const naturalWidth = image && image.naturalWidth;
    const naturalHeight = image && image.naturalHeight;
    const width = firstDefined(tree.artboard && tree.artboard.width, naturalWidth);
    const height = firstDefined(tree.artboard && tree.artboard.height, naturalHeight);
    const parts = [];
    if (title && title !== '选中图层') parts.push(`设计图：${title}`);
    if (width && height) parts.push(`画板尺寸：${width} × ${height} px`);
    return parts;
  }

  function buildOutput(target, aliases = new Map()) {
    const tree = extractLayerTree(bestPayload);
    const selected = findSelectedNode(tree, target);
    const roots = selected ? [selected] : tree.roots;
    const source = roots.length ? tree.source : '仅预览图或未捕获到图层数据';
    tree.source = source;
    if (selected) tree.roots = roots;
    const lines = [
      '# 蓝湖 UI 结构说明',
      ...pageMetadata(tree),
      `复制范围：${selected ? '当前图层及其子图层' : '整张设计图'}`,
      '',
      '## 给 AI 的实现约束',
      '- 按视觉分组使用正常文档流、flex/grid、gap、padding、margin 实现布局；禁止 position: absolute。x/y 仅用于测量对齐与间距；叠放可用 Grid 共享网格区域。',
      '- 背景矩形、圆角、边框等基础图形用 CSS 实现，不需要逐个生成 HTML 元素或下载切图；图片与图标使用资源表中的原切图。',
      '- 文字内容保留完整，用 span 实现局部文本样式；尺寸是测量参考，文字容器允许自然撑开。按项目现有适配方式换算设计稿尺寸。',
      '- 将所需图片下载到项目现有静态资源目录（如 uni-app 的 src/static），代码只引用本地路径；按图层名命名、保留格式、去重且避免覆盖不同资源。保留下载 URL 查询参数，列出资源编号与本地路径；下载失败须说明。',
      '- 下载图片时，从执行下载的终端环境中读取 TINYPNG_API_KEY；未设置或为空时跳过压缩。若存在，则在每份去重后的图片下载完成后，对 TinyPNG 支持的格式调用压缩 API：使用 HTTP Basic Auth（用户名 api，密码为该环境变量），将本地图片二进制 POST 到 https://api.tinify.com/shrink，再从响应 Location 获取压缩图片。压缩结果先写入临时文件，仅在请求成功且结果为有效的非空图片后替换原文件，保持原路径与格式；SVG 等不支持的格式跳过。压缩失败保留原图并说明原因，不影响其他图片下载。密钥仅在终端中使用，不得输出到日志、复制内容、项目源码或版本库。',
      '- 同一资源编号只下载并保存一份文件，所有出现位置共用该本地路径，不按图层名称另存副本。不同 URL 若内容确认相同也应复用；不能仅凭名称或尺寸相同合并不同图片。',
      '- 忽略顶部系统状态栏及其中的时间、电池、Wi-Fi、信号、运营商等元素，不编写对应 HTML/CSS、不下载其切图，也不添加设计稿状态栏高度的固定占位。原始坐标可能包含状态栏偏移，仅作测量参考；安全区沿用项目已有方案。页面业务导航栏、返回按钮、标题、搜索和筛选栏仍需实现。',
      '- 分组与布局推断仅作参考，结合原图确认重叠、渐变及交互。',
      '',
      '## 图层树（尺寸与源数据坐标单位：设计稿 px；坐标可能是画板坐标或父图层坐标）'
    ];
    const counter = { count: 0 };
    const assets = new Map();
    renderNodes(roots, lines, 0, counter, assets, aliases);
    if (assets.size) {
      lines.push('', '## 有效切图资源（每个编号只下载一次，重复位置复用本地文件）');
      for (const [url, asset] of assets) lines.push(`- ${asset.id} ${asset.name.replace(/[\r\n]+/g, ' ')}${asset.uses > 1 ? `（复用 ${asset.uses} 处）` : ''}：<${url}>`);
    }
    if (!roots.length) {
      const image = previewImage();
      lines.push('- 当前页面没有可读取的原始图层树，无法从预览图准确还原各元素的坐标、字号、颜色或层级。');
      if (image) {
        lines.push(`- 预览图尺寸：${image.naturalWidth} × ${image.naturalHeight} px。`);
        if (/^https?:\/\//i.test(image.currentSrc || image.src)) lines.push(`- 预览图 URL：<${image.currentSrc || image.src}>`);
      }
      lines.push('- 请把设计图截图或可访问的预览图一并发给支持看图的 AI；这段文字本身不足以支持像素级复刻。');
      lines.push('- 若蓝湖确有图层数据，请在图层/代码页加载完成后刷新，再执行“复制 UI”。');
    }
    let output = lines.join('\n');
    if (output.length > MAX_OUTPUT_CHARS) output = `${output.slice(0, MAX_OUTPUT_CHARS)}\n\n（内容已截断；共提取 ${counter.count} 个图层。）`;
    return { output, selected, count: counter.count, source, assets };
  }

  async function digest(data) {
    const hash = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async function rasterFingerprint(blob) {
    const bitmap = await createImageBitmap(blob);
    try {
      if (bitmap.width * bitmap.height > 4_000_000) return null;
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bitmap, 0, 0);
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let left = canvas.width, top = canvas.height, right = -1, bottom = -1;
      const min = [255, 255, 255], max = [0, 0, 0], sum = [0, 0, 0];
      let colorCount = 0;
      for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
        const i = (y * canvas.width + x) * 4;
        if (pixels[i + 3] > 8) {
          left = Math.min(left, x); top = Math.min(top, y);
          right = Math.max(right, x); bottom = Math.max(bottom, y);
        }
        if (pixels[i + 3] > 32) {
          colorCount++;
          for (let c = 0; c < 3; c++) {
            min[c] = Math.min(min[c], pixels[i + c]); max[c] = Math.max(max[c], pixels[i + c]); sum[c] += pixels[i + c];
          }
        }
      }
      if (right < left || bottom < top) return null;
      const width = right - left + 1, height = bottom - top + 1;
      const cropped = ctx.getImageData(left, top, width, height).data;
      // Ignore RGB stored underneath fully transparent pixels.
      for (let i = 0; i < cropped.length; i += 4) if (!cropped[i + 3]) cropped.fill(0, i, i + 3);
      const pixelHash = `${width}x${height}:${await digest(cropped)}`;
      const mono = width <= 128 && height <= 128 && colorCount > 0 && max.every((v, c) => v - min[c] <= 16);
      let mask = null;
      if (mono) {
        const sample = document.createElement('canvas');
        sample.width = sample.height = 48;
        const sampleCtx = sample.getContext('2d', { willReadFrequently: true });
        sampleCtx.drawImage(canvas, left, top, width, height, 0, 0, 48, 48);
        const data = sampleCtx.getImageData(0, 0, 48, 48).data;
        mask = Array.from({ length: 48 * 48 }, (_, i) => data[i * 4 + 3] >= 96 ? 1 : 0);
      }
      return { pixelHash, mask, ratio: width / height, color: sum.map((v) => v / colorCount) };
    } finally { bitmap.close(); }
  }

  function sameAsset(a, b, designA, designB) {
    if (a.byteHash && a.byteHash === b.byteHash) return true;
    if (a.pixelHash && a.pixelHash === b.pixelHash) return true;
    // Tolerate subpixel export differences only for small monochrome icons
    // with identical design dimensions and styling. Complex images require
    // exact content equality, so similar ID-card placeholders remain distinct.
    if (!a.mask || !b.mask || designA !== designB || Math.abs(a.ratio / b.ratio - 1) > 0.2 ||
      a.color.some((v, c) => Math.abs(v - b.color[c]) > 3)) return false;
    const count = (mask) => mask.reduce((sum, v) => sum + v, 0);
    const ca = count(a.mask), cb = count(b.mask);
    if (!ca || !cb || Math.abs(ca / cb - 1) > 0.15) return false;
    const covered = (first, second) => first.every((v, i) => {
      if (!v) return true;
      const x = i % 48, y = Math.floor(i / 48);
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx >= 0 && nx < 48 && ny >= 0 && ny < 48 && second[ny * 48 + nx]) return true;
      }
      return false;
    });
    return covered(a.mask, b.mask) && covered(b.mask, a.mask);
  }

  async function imageFingerprint(url) {
    if (fingerprintCache.has(url)) return fingerprintCache.get(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const promise = (async () => {
      const response = await originalFetch.call(window, url, { signal: controller.signal });
      if (!response.ok || Number(response.headers.get('content-length')) > 8_000_000) return null;
      const blob = await response.blob();
      if (blob.size > 8_000_000) return null;
      const bytes = await blob.arrayBuffer();
      const byteHash = await digest(bytes);
      let raster = null;
      // Avoid rendering arbitrary SVG content; identical SVG bytes still dedupe.
      if (!/svg/i.test(blob.type) && !/SketchSVG|\.svg(?:\?|$)/i.test(url)) {
        const head = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
        const imageBlob = head[0] === 137 && head[1] === 80 && head[2] === 78 && head[3] === 71
          ? new Blob([bytes], { type: 'image/png' }) : blob;
        try { raster = await rasterFingerprint(imageBlob); } catch (_) { /* Preserve unreadable resources. */ }
      }
      return { byteHash, ...raster };
    })().catch(() => null).finally(() => clearTimeout(timer));
    fingerprintCache.set(url, promise);
    if (fingerprintCache.size > 80) fingerprintCache.delete(fingerprintCache.keys().next().value);
    const result = await promise;
    if (!result) fingerprintCache.delete(url);
    return result;
  }

  async function dedupeAssets(assets) {
    const entries = Array.from(assets.entries()).slice(0, 64);
    const signatures = new Array(entries.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, entries.length) }, async () => {
      while (next < entries.length) {
        const i = next++;
        signatures[i] = await imageFingerprint(entries[i][0]);
      }
    }));
    const aliases = new Map();
    for (let i = 0; i < entries.length; i++) {
      if (!signatures[i]) continue;
      for (let j = 0; j < i; j++) {
        if (aliases.has(entries[j][0]) || !signatures[j]) continue;
        if (sameAsset(signatures[i], signatures[j], entries[i][1].designKey, entries[j][1].designKey)) {
          aliases.set(entries[i][0], entries[j][0]); break;
        }
      }
    }
    return aliases;
  }

  function toast(message, error) {
    let el = document.getElementById(`${MENU_ID}-toast`);
    if (!el) {
      el = document.createElement('div');
      el.id = `${MENU_ID}-toast`;
      el.style.cssText = 'position:fixed;z-index:2147483647;left:50%;bottom:28px;transform:translateX(-50%);padding:10px 16px;border-radius:7px;background:#20242b;color:#fff;font:13px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;box-shadow:0 4px 16px #0003;';
      (document.body || document.documentElement).appendChild(el);
    }
    el.textContent = message;
    el.style.background = error ? '#8c2d27' : '#20242b';
    clearTimeout(el.__timer);
    el.__timer = setTimeout(() => el.remove(), 2400);
  }

  function figmaColor({ r, g, b, a = 1 }, opacity = a) {
    return cssColor(`rgba(${[r, g, b].map((channel) => Math.round(channel * 255)).join(',')},${formatScalar(opacity)})`);
  }

  function figmaPaints(paints) {
    return Array.isArray(paints) ? paints.filter((paint) => paint.visible !== false) : [];
  }

  function figmaTypography(text) {
    const style = (segment) => {
      const measure = (value) => value.unit === 'AUTO' ? 'normal'
        : value.unit === 'PERCENT' ? `${formatScalar(value.value)}%` : value.value;
      const paint = figmaPaints(segment.fills).find((fill) => fill.type === 'SOLID');
      return {
        family: segment.fontName.family, size: segment.fontSize, weight: segment.fontWeight,
        color: paint && figmaColor(paint.color, paint.opacity),
        lineHeight: measure(segment.lineHeight), letterSpacing: measure(segment.letterSpacing),
        decoration: { NONE: 'none', UNDERLINE: 'underline', STRIKETHROUGH: 'line-through' }[segment.textDecoration]
      };
    };
    const segments = text.getStyledTextSegments(['fontName', 'fontSize', 'fontWeight', 'fills', 'lineHeight', 'letterSpacing', 'textDecoration']);
    return {
      ...(segments.length ? style(segments[0]) : {}),
      align: text.textAlignHorizontal.toLowerCase(),
      runs: segments.slice(1).map((segment) => ({
        location: segment.start, length: segment.end - segment.start, typography: style(segment)
      }))
    };
  }

  function figmaLayer(raw) {
    const text = raw.type === 'TEXT' ? raw.characters : undefined;
    const fills = figmaPaints(raw.fills);
    const fill = (text === undefined ? fills : []).flatMap((paint) => {
      if (paint.type === 'SOLID') return [figmaColor(paint.color, paint.opacity)];
      if (!paint.gradientStops) return [];
      const stops = paint.gradientStops.map(({ color, position }) =>
        `${figmaColor(color, color.a * (paint.opacity ?? 1))} ${formatScalar(position * 100)}%`);
      return [`${paint.type}(${stops.join(', ')})`];
    });
    const radius = [raw.topLeftRadius, raw.topRightRadius, raw.bottomRightRadius, raw.bottomLeftRadius];
    let layout;
    if (raw.layoutMode === 'HORIZONTAL' || raw.layoutMode === 'VERTICAL') {
      const padding = [raw.paddingTop, raw.paddingRight, raw.paddingBottom, raw.paddingLeft];
      const gap = raw.primaryAxisAlignItems === 'SPACE_BETWEEN' ? 'space-between' : `gap=${formatScalar(raw.itemSpacing)}px`;
      layout = `自动布局：${raw.layoutMode === 'HORIZONTAL' ? 'flex 横向' : 'flex 纵向'}，${gap}，padding=${padding.map(formatScalar).join('/')}px（上/右/下/左），对齐=${raw.primaryAxisAlignItems}/${raw.counterAxisAlignItems}`;
    }
    return {
      name: raw.name, type: raw.type.toLowerCase(), visible: raw.visible, opacity: raw.opacity,
      bounds: raw.absoluteBoundingBox || undefined, text,
      typography: text ? figmaTypography(raw) : undefined,
      fill: fill.length ? fill : undefined,
      radius: typeof raw.cornerRadius === 'number' ? raw.cornerRadius : radius.every(Number.isFinite) ? radius : undefined,
      borders: figmaPaints(raw.strokes).filter((paint) => paint.type === 'SOLID').map((paint) => ({
        color: figmaColor(paint.color, paint.opacity), width: typeof raw.strokeWeight === 'number' ? raw.strokeWeight : undefined,
        position: raw.strokeAlign?.toLowerCase()
      })),
      shadows: (raw.effects || []).filter((effect) => effect.visible && (effect.type === 'DROP_SHADOW' || effect.type === 'INNER_SHADOW'))
        .map(({ type, color, offset, radius, spread }) => ({ type, color: figmaColor(color), offset, radius, spread })),
      layout, imageFill: fills.some((paint) => paint.type === 'IMAGE'),
      asset: Boolean(raw.exportSettings?.length), assetUrls: [],
      children: []
    };
  }

  function buildFigmaOutput(selection, url) {
    let remaining = MAX_NODES;
    let limited = false;
    const build = (nodes) => {
      const layers = [];
      for (const raw of nodes) {
        if (!remaining) { limited = true; break; }
        const layer = figmaLayer(raw);
        if (!outputNodes([layer]).length) continue;
        remaining--;
        if (raw.children) layer.children = build(raw.children);
        layers.push(layer);
      }
      return layers;
    };
    const roots = build(selection);
    const lines = [
      '# Figma UI 结构说明',
      `设计稿：<${url}>`,
      `复制范围：${selection.length} 个选中图层及其子图层`,
      '',
      '## 给 AI 的实现约束',
      '- 按目标项目的布局和适配方式实现。优先参考 Figma 自动布局，用正常文档流、flex、gap、padding 和 margin；x/y 是设计稿画布坐标，仅用来测量间距和对齐。',
      '- 保留原文与局部文字样式。基础图形用 CSS 实现，图片填充和切图从 Figma 导出到项目静态资源目录。',
      '- 忽略顶部系统状态栏，安全区使用项目现有方案。保留业务导航栏、返回按钮、页面标题等。',
      '',
      '## 图层树（单位：设计稿 px）'
    ];
    const counter = { count: 0 };
    renderNodes(roots, lines, 0, counter, new Map());
    const text = lines.join('\n');
    const output = limited || text.length > MAX_OUTPUT_CHARS
      ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n\n（内容已截断，请缩小选择范围。）` : text;
    return { output, count: counter.count };
  }

  async function copyFigmaUi() {
    try {
      const selection = window.figma?.currentPage?.selection;
      if (!selection) { toast('当前 Figma 页面未提供选区接口，请在可编辑的设计稿中重试。', true); return; }
      if (!selection.length) { toast('请先在画布或图层面板选中要复制的 UI。', true); return; }
      const result = buildFigmaOutput(selection, location.href);
      if (!result.count) { toast('所选图层没有可复制的可见内容。', true); return; }
      await navigator.clipboard.writeText(result.output);
      toast(`已复制 Figma UI · ${result.count} 个图层`);
    } catch (error) {
      toast(`复制 Figma UI 失败：${error.message}`, true);
    }
  }

  function installFigma() {
    const button = document.createElement('button');
    button.id = 'figma-copy-ui-button';
    button.type = 'button';
    button.textContent = '复制 UI';
    button.style.cssText = 'position:fixed;right:20px;bottom:24px;z-index:2147483646;padding:8px 12px;border:0;border-radius:8px;background:#20242b;color:#fff;font:13px/1.4 system-ui;cursor:pointer;box-shadow:0 2px 8px #0003;';
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', copyFigmaUi);
    document.body.appendChild(button);
  }

  async function copyUi(target) {
    if (copying) return;
    copying = true;
    let result;
    try {
      const route = location.hash;
      result = buildOutput(target);
      if (result.assets.size > 1 && typeof originalFetch === 'function') {
        toast('正在比对切图，合并重复资源…');
        const aliases = await dedupeAssets(result.assets);
        if (route !== location.hash) { toast('设计图已切换，请重新复制。', true); return; }
        if (aliases.size) result = buildOutput(target, aliases);
      }
    } finally { copying = false; }
    try {
      await navigator.clipboard.writeText(result.output);
    } catch (_) {
      const area = document.createElement('textarea');
      area.value = result.output;
      area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(area);
      area.select();
      const copied = document.execCommand('copy');
      area.remove();
      if (!copied) {
        toast('复制失败：浏览器未授予剪贴板访问，请检查页面权限。', true);
        return;
      }
    }
    toast(`已复制 ${result.selected ? '当前图层' : '整张设计图'} · ${result.count} 个图层 · ${result.source}`);
  }

  function isDesignTarget(target) {
    if (!target || !target.closest) return false;
    if (target.closest('input,textarea,select,button,a,[contenteditable="true"],[role="button"]')) return false;
    return Boolean(target.closest('canvas,svg,img,[data-layer-id],[class*="layers_item"],[class*="layer-item"],[class*="layer_item"],[class*="canvas"],[class*="artboard"],[class*="image-wrapper"],[class*="design-image"]'));
  }

  function designImageUrl(value) {
    return typeof value === 'string' && (/^https?:\/\//i.test(value) || /^blob:/i.test(value) || /^data:image\//i.test(value)) ? value : null;
  }

  function stageCanvases(target) {
    const canvases = new Set();
    const add = (stage) => {
      if (stage?.canvas && typeof stage.canvas.findTarget === 'function') canvases.add(stage.canvas);
    };
    add(window.stage);
    add(window.iceStage);
    add(window.iceStage?.root?.stage);
    // The board is a Fabric canvas inside a Vue 2 component. Inspect only
    // ancestors of the clicked surface; do not traverse unrelated app state.
    for (let element = target; element; element = element.parentElement) {
      let component = element.__vue__;
      for (let depth = 0; component && depth < 12; depth++, component = component.$parent) add(component.stage);
    }
    return canvases;
  }

  function stageImage(event) {
    const target = event.target;
    if (!target?.closest || target.closest('input,textarea,select,button,a,[contenteditable="true"],[role="button"]')) return null;
    const surface = target.closest('canvas');
    if (surface) {
      for (const canvas of stageCanvases(target)) {
        if (surface !== canvas.upperCanvasEl && surface !== canvas.lowerCanvasEl) continue;
        try {
          // Ignore the old active selection: resolve the object actually hit
          // by this right-click, including after panning and zooming.
          const object = canvas.findTarget(event, true);
          if (!object || object.lanhu_subType !== 'imageObject') continue;
          const data = object.lanhu_shape?.data;
          const source = data?.source || data;
          if (['dc_board', 'dc_doc', 'card_link'].includes(source?.subType)) continue;
          const url = designImageUrl(source?.url) || designImageUrl(data?.url) || designImageUrl(object.getSrc?.());
          if (url) return { url, name: source?.name || data?.name || '设计图' };
        } catch (_) { /* Unsupported board version; try a DOM image below. */ }
      }
      // Never export the entire multi-image canvas as a substitute.
      return null;
    }
    const wrapper = target.closest('[data-image-id],.canvas-container,[class*="image-wrapper"],[class*="design-image"]');
    if (!wrapper) return null;
    const img = target.closest('img') || wrapper.querySelector('img');
    if (img && img.naturalWidth >= 64 && img.naturalHeight >= 64) {
      const url = designImageUrl(img.currentSrc || img.src);
      if (url) return { url, name: img.alt || '设计图' };
    }
    return null;
  }

  async function designPng(image) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await originalFetch.call(window, image.url, { signal: controller.signal });
      if (!response.ok) throw new Error(`图片读取失败（${response.status}）`);
      const blob = await response.blob();
      if (!blob.size || blob.size > 64_000_000) throw new Error('图片为空或超过 64 MB');
      const head = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
      if (head[0] === 137 && head[1] === 80 && head[2] === 78 && head[3] === 71) {
        return new Blob([blob], { type: 'image/png' });
      }
      const bitmap = await createImageBitmap(blob);
      try {
        if (!bitmap.width || !bitmap.height || bitmap.width * bitmap.height > 40_000_000) throw new Error('图片尺寸过大，无法转换为剪贴板 PNG');
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext('2d').drawImage(bitmap, 0, 0);
        return await new Promise((resolve, reject) => canvas.toBlob((png) => png ? resolve(png) : reject(new Error('PNG 转换失败')), 'image/png'));
      } finally { bitmap.close(); }
    } finally { clearTimeout(timer); }
  }

  async function copyDesignImage(image) {
    if (copyingImage) return;
    if (!navigator.clipboard?.write || typeof ClipboardItem !== 'function') {
      toast('当前浏览器不支持复制图片，请使用新版 Chrome 或 Edge。', true);
      return;
    }
    copyingImage = true;
    const label = image.label || '设计图';
    toast(`正在复制${label}…`);
    try {
      // Begin clipboard.write during the click, before image loading finishes,
      // to preserve the user activation required by image clipboard APIs.
      const png = designPng(image);
      png.catch(() => {});
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      toast(`已复制${label}：${image.name}`);
    } catch (error) {
      toast(`复制${label}失败：${error?.message || '请检查图片访问与剪贴板权限'}`, true);
    } finally { copyingImage = false; }
  }

  function contextAction(event) {
    if (/lanhuapp\.com$/.test(location.hostname)) {
      // The preview's ::after overlay receives pointer events on the container.
      const preview = event.target.closest('.slice_pre,.slice_item .switch_background');
      const image = preview?.querySelector('img');
      const url = image && (image.currentSrc || image.src);
      if (url && /^(https?:|data:image\/|blob:)/i.test(url)) {
        const panel = image.closest('.slice_item');
        const name = panel?.querySelector('.slice_name .copy_text')?.textContent.trim() || '切图';
        return { kind: 'slice', title: '复制图片', image: { url, name, label: '图片' }, route: location.hash };
      }
    }
    if (isLanhuStage()) {
      const image = stageImage(event);
      return image ? { kind: 'image', title: '复制设计图', image, route: location.hash } : null;
    }
    return isLanhuDetail() && isDesignTarget(event.target)
      ? { kind: 'ui', title: '复制 UI', target: event.target, route: location.hash } : null;
  }

  function runActiveAction() {
    const action = activeAction;
    if (!action) return;
    activeAction = null;
    activeTarget = null;
    clearTimeout(menuTimer);
    closeContextMenus();
    if (!action || action.route !== location.hash) return;
    if (action.kind === 'image' || action.kind === 'slice') copyDesignImage(action.image);
    else copyUi(action.target);
  }

  function closeContextMenus() {
    removeFallbackMenu();
    const menus = new Set();
    for (const item of document.querySelectorAll('[data-lanhu-copy-ui]')) {
      const menu = item.closest('#contextMenuWrap,.mu-popover,[role="menu"]') || item.closest('.mu-menu-list');
      if (menu) menus.add(menu);
    }
    for (const menu of menus) {
      try {
        // Stage exposes its normal close method on the menu component.
        if (typeof menu.__vue__?.closeHandler === 'function') menu.__vue__.closeHandler();
      } catch (_) { /* Also dismiss through the normal outside-click listener. */ }
    }
    if (document.body) {
      for (const type of ['mousedown', 'mouseup', 'click']) {
        document.body.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 }));
      }
    }
    // Hide immediately even when a native close animation/state update is
    // asynchronous. Save only our own override so the next menu can reopen.
    for (const menu of menus) {
      if (!menu.isConnected) continue;
      if (!hiddenContextMenus.has(menu)) hiddenContextMenus.set(menu, { value: menu.style.getPropertyValue('display'), priority: menu.style.getPropertyPriority('display') });
      menu.style.setProperty('display', 'none', 'important');
    }
  }

  function restoreContextMenus() {
    for (const [menu, display] of hiddenContextMenus) {
      if (menu.isConnected && menu.style.getPropertyValue('display') === 'none' && menu.style.getPropertyPriority('display') === 'important') {
        if (display.value) menu.style.setProperty('display', display.value, display.priority);
        else menu.style.removeProperty('display');
      }
    }
    hiddenContextMenus.clear();
  }

  function onContextMenu(event) {
    removeFallbackMenu();
    document.querySelectorAll('[data-lanhu-copy-ui]').forEach((item) => item.remove());
    clearTimeout(menuTimer);
    nativeMenuAdded = false;
    activeAction = contextAction(event);
    if (!activeAction) {
      activeTarget = null;
      return;
    }
    restoreContextMenus();
    event.preventDefault();
    activeTarget = event.target;
    // Allow Lanhu's own contextmenu handler to render its menu; the observer
    // will add our row to its .mu-menu-list container.
    requestAnimationFrame(appendToNativeMenus);
    setTimeout(appendToNativeMenus, 0);
    const x = event.clientX;
    const y = event.clientY;
    menuTimer = setTimeout(() => {
      if (activeAction && activeAction.kind !== 'image' && activeAction.route === location.hash && !nativeMenuAdded) showFallbackMenu(x, y);
    }, 180);
  }

  function removeFallbackMenu() {
    document.getElementById(FALLBACK_MENU_ID)?.remove();
  }

  function showFallbackMenu(x, y) {
    if (!activeAction || activeAction.kind === 'image') return;
    removeFallbackMenu();
    const menu = document.createElement('div');
    menu.id = FALLBACK_MENU_ID;
    menu.setAttribute('role', 'menu');
    menu.style.cssText = 'position:fixed;z-index:2147483646;min-width:124px;padding:5px 0;background:#fff;color:#30343b;border:1px solid #e8e8e8;border-radius:6px;box-shadow:0 6px 24px #0003;font:14px/34px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;';
    const item = document.createElement('div');
    item.setAttribute('role', 'menuitem');
    item.textContent = activeAction.title;
    item.style.cssText = 'padding:0 16px;cursor:pointer;';
    item.addEventListener('mouseenter', () => { item.style.background = '#f3f6fb'; });
    item.addEventListener('mouseleave', () => { item.style.background = ''; });
    item.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      runActiveAction();
    });
    menu.appendChild(item);
    document.body.appendChild(menu);
    const bounds = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(0, Math.min(x, innerWidth - bounds.width - 4))}px`;
    menu.style.top = `${Math.max(0, Math.min(y, innerHeight - bounds.height - 4))}px`;
  }

  function cloneMenuRow(template, title) {
    // Keep Lanhu's complete wrapper/title/ripple DOM so its existing CSS,
    // spacing, hover and hit area apply to the injected item too.
    const row = template.cloneNode(true);
    for (const element of [row, ...row.querySelectorAll('[id]')]) element.removeAttribute('id');
    row.setAttribute('data-lanhu-copy-ui', 'true');
    row.setAttribute('role', 'menuitem');
    row.removeAttribute('aria-checked');
    row.removeAttribute('aria-selected');
    row.style.cursor = 'pointer';

    const label = row.querySelector('.menu-item-title') || Array.from(row.querySelectorAll('*')).find((element) =>
      element.children.length === 0 && element.textContent.trim());
    if (label) label.textContent = title;
    else row.textContent = title;
    return row;
  }

  function isVisibleMenu(element) {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
  }

  function stageShareMenuSlot() {
    // Stage's actual menu is identified by an ID, not a menu class.
    for (const label of document.querySelectorAll('#contextMenuWrap .operate-list p.shareImg')) {
      const row = label.closest('li.operate-item');
      const list = row?.parentElement;
      if (list && isVisibleMenu(label) && isVisibleMenu(list)) return { list, template: row, before: row, stageNative: true };
    }
    // Stage uses its own menu structure rather than .mu-menu-list. Locate
    // its visible share action, then the row alongside the download actions.
    const labels = document.querySelectorAll('.menu-item-title,[role="menuitem"],[class*="menu" i] *');
    for (const label of labels) {
      if (label.textContent.trim() !== '分享设计图' || !isVisibleMenu(label)) continue;
      let row = label;
      for (let depth = 0; row?.parentElement && depth < 7; depth++, row = row.parentElement) {
        const list = row.parentElement;
        const hasOtherAction = Array.from(list.children).some((sibling) => sibling !== row &&
          /^(下载设计图|下载切图|下载组合图|移动至分组|设置为项目封面|删除)(?:\s|$)/.test(sibling.textContent.trim()));
        if (hasOtherAction && isVisibleMenu(list)) return { list, template: row, before: row };
      }
    }
    return null;
  }

  function appendToNativeMenus() {
    if (!activeAction || activeAction.route !== location.hash) return;
    const slot = activeAction.kind === 'image' ? stageShareMenuSlot() : null;
    const lists = activeAction.kind !== 'image' ? Array.from(document.querySelectorAll('.mu-menu-list')).filter(isVisibleMenu) : [];
    const list = slot?.list || lists[lists.length - 1];
    if (!list) return;
    const existing = list.querySelector('[data-lanhu-copy-ui]');
    if (existing && existing.getAttribute('data-lanhu-copy-ui-action') === activeAction.kind) {
      nativeMenuAdded = true;
      removeFallbackMenu();
      return;
    }
    existing?.remove();
    const template = slot?.template || Array.from(list.children).find((child) =>
      child.textContent.trim() && !child.matches('[role="separator"],[aria-disabled="true"]'));
    if (!template) return;
    const item = cloneMenuRow(template, activeAction.title);
    if (activeAction.kind === 'slice') item.querySelectorAll('.key-icon').forEach((element) => element.remove());
    if (slot?.stageNative) {
      const label = item.querySelector('p.shareImg');
      if (label) {
        label.className = 'copyDesignImage';
        label.textContent = activeAction.title;
      }
    }
    item.setAttribute('data-lanhu-copy-ui', 'true');
    item.setAttribute('data-lanhu-copy-ui-action', activeAction.kind);
    item.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      runActiveAction();
    });
    if (slot?.before) list.insertBefore(item, slot.before);
    else list.appendChild(item);
    nativeMenuAdded = true;
    removeFallbackMenu();
  }

  function install() {
    if (installed || !document.documentElement) return;
    installed = true;
    if (isFigma) {
      installFigma();
      return;
    }
    const style = document.createElement('style');
    style.textContent = '.mu-menu-item-wrapper:hover { background: #f5f6f7; }';
    (document.head || document.documentElement).appendChild(style);
    document.addEventListener('contextmenu', onContextMenu, true);
    window.addEventListener('hashchange', () => {
      activeAction = null;
      activeTarget = null;
      clearTimeout(menuTimer);
      removeFallbackMenu();
      document.querySelectorAll('[data-lanhu-copy-ui]').forEach((item) => item.remove());
    });
    document.addEventListener('pointerdown', (event) => {
      if (!event.target.closest(`#${FALLBACK_MENU_ID}`)) removeFallbackMenu();
    }, true);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') removeFallbackMenu();
    }, true);
    const observer = new MutationObserver(appendToNativeMenus);
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'aria-hidden'] });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install, { once: true });
  else install();
})();
