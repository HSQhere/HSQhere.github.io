import { SKIP, visit } from 'unist-util-visit';

function inlineMath(value) {
  return {
    type: 'inlineMath',
    value,
    data: {
      hName: 'code',
      hProperties: { className: ['language-math', 'math-inline'] },
      hChildren: [{ type: 'text', value }],
    },
  };
}

function displayMath(value) {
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
  };
}

function text(value) {
  return value ? { type: 'text', value } : null;
}

/** Find an odd-backslash delimiter; even backslashes are literal escapes. */
function findDelimiter(value, delimiter, from) {
  let cursor = from;
  while (cursor < value.length) {
    const slash = value.indexOf('\\', cursor);
    if (slash === -1) return -1;
    let end = slash;
    while (value[end] === '\\') end++;
    if (value[end] === delimiter && (end - slash) % 2 === 1) return slash;
    cursor = end + 1;
  }
  return -1;
}

function convert(raw) {
  const result = [];
  let plainStart = 0;
  let cursor = 0;
  let found = false;

  while (cursor < raw.length) {
    let open = findDelimiter(raw, '(', cursor);
    const displayOpen = findDelimiter(raw, '[', cursor);
    let display = false;
    if (open === -1 || (displayOpen !== -1 && displayOpen < open)) {
      open = displayOpen;
      display = true;
    }
    if (open === -1) break;

    const contentStart = open + 2;
    const close = findDelimiter(raw, display ? ']' : ')', contentStart);
    if (close === -1) {
      cursor = contentStart;
      continue;
    }

    const before = text(raw.slice(plainStart, open));
    if (before) result.push(before);
    const value = raw.slice(contentStart, close);
    result.push(display ? displayMath(value) : inlineMath(value));
    found = true;
    plainStart = close + 2;
    cursor = plainStart;
  }

  if (!found) return null;
  const after = text(raw.slice(plainStart));
  if (after) result.push(after);
  return result;
}

/**
 * remark-parse consumes the backslash in `\(` before transformers run. Read the
 * original source through each text node's offsets so escaped and literal
 * parentheses remain distinguishable without replacing the Markdown parser.
 */
export default function remarkParensMath() {
  return (tree, file) => {
    const source = String(file.value);
    visit(tree, 'text', (node, index, parent) => {
      if (!parent || typeof index !== 'number' || !node.position) return;
      const raw = source.slice(node.position.start.offset, node.position.end.offset);
      const replacement = convert(raw);
      if (!replacement) return;
      parent.children.splice(index, 1, ...replacement);
      return [SKIP, index + replacement.length];
    });
  };
}
