/**
 * SECRET_SCAN_FUNCTION —— 提交后全文档残留扫描（OpenBot browser-cdp.ts 移植）。
 *
 * 返回 true = 页面某处仍能读到 secret（title/URL/文本/value/属性，含
 * open shadow root）。host 据此决定是否解除保护态：false 才算"文档干净"。
 */
export const SECRET_SCAN_FUNCTION = `function(secret) {
  const found = (value) => typeof value === 'string' && value.includes(secret);
  if (found(document.title) || found(location.href)) return true;
  const walk = (root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let node = walker.currentNode; node; node = walker.nextNode()) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (found(node.data)) return true;
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      if ('value' in node && found(String(node.value))) return true;
      for (const attribute of node.attributes) if (found(attribute.value)) return true;
      if (node.shadowRoot && walk(node.shadowRoot)) return true;
    }
    return false;
  };
  return walk(document);
}`;
