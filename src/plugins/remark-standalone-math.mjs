import { SKIP, visit } from 'unist-util-visit';

function makeDisplayMath(value, position) {
  return {
    type: 'math',
    value,
    meta: null,
    data: {
      hName: 'pre',
      hChildren: [{
        type: 'element',
        tagName: 'code',
        properties: { className: ['language-math', 'math-display'] },
        children: [{ type: 'text', value }],
      }],
    },
    ...(position ? { position } : {}),
  };
}

function isDisplayCandidate(node, source) {
  if (node.type === 'math') return true;
  if (node.type !== 'inlineMath' || !node.position) return false;
  const start = node.position.start?.offset;
  const end = node.position.end?.offset;
  if (typeof start !== 'number' || typeof end !== 'number') return false;
  const raw = source.slice(start, end);
  return raw.length >= 4 && raw.startsWith('$$') && raw.endsWith('$$');
}

function trimEdgeText(children) {
  const list = children.map((child) => (child.type === 'text' ? { ...child } : child));

  while (list.length > 0 && list[0].type === 'text') {
    list[0].value = list[0].value.replace(/^[ \t]*\r?\n+/, '');
    if (list[0].value === '') list.shift();
    else break;
  }

  while (list.length > 0 && list[list.length - 1].type === 'text') {
    const last = list[list.length - 1];
    last.value = last.value.replace(/\r?\n+[ \t]*$/, '');
    if (last.value === '') list.pop();
    else break;
  }

  return list;
}

function isWhitespaceOnly(children) {
  return children.every((child) => child.type === 'text' && /^\s*$/.test(child.value));
}

export default function remarkStandaloneMath() {
  return (tree, file) => {
    const source = String(file?.value ?? '');

    visit(tree, 'paragraph', (node, index, parent) => {
      if (
        !parent ||
        typeof index !== 'number' ||
        parent.type === 'tableCell' ||
        parent.type === 'heading'
      ) {
        return;
      }

      // Case 1: a paragraph containing only a single math/inlineMath node
      // becomes a display math block.
      const firstMath = node.children.find(
        (child) => child.type === 'inlineMath' || child.type === 'math',
      );
      if (!firstMath) return;

      const standalone = node.children.every(
        (child) =>
          child === firstMath ||
          (child.type === 'text' && /^\s*$/.test(child.value)),
      );
      if (standalone) {
        parent.children[index] = makeDisplayMath(firstMath.value, node.position);
        return SKIP;
      }

      // Case 2: a paragraph mixing text and one or more display math nodes
      // ($$...$$ or \[...\] written without surrounding blank lines). Split
      // into paragraphs + display math blocks so block formulas never degrade
      // into cramped inline math or invalid <p><pre> nesting.
      const hasDisplay = node.children.some((child) => isDisplayCandidate(child, source));
      if (!hasDisplay) return;

      const blocks = [];
      let buffer = [];

      const flushBuffer = () => {
        const cleaned = trimEdgeText(buffer);
        if (cleaned.length > 0 && !isWhitespaceOnly(cleaned)) {
          blocks.push({ type: 'paragraph', children: cleaned });
        }
        buffer = [];
      };

      for (const child of node.children) {
        if (isDisplayCandidate(child, source)) {
          flushBuffer();
          blocks.push(makeDisplayMath(child.value, child.position));
        } else {
          buffer.push(child);
        }
      }
      flushBuffer();

      if (blocks.length === 0) return;
      parent.children.splice(index, 1, ...blocks);
      return [SKIP, index + blocks.length];
    });
  };
}
