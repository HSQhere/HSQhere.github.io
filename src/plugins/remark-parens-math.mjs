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

function findNextOpen(value, from) {
  const inlineOpen = findDelimiter(value, '(', from);
  const displayOpen = findDelimiter(value, '[', from);
  if (inlineOpen === -1 && displayOpen === -1) return null;
  if (inlineOpen === -1 || (displayOpen !== -1 && displayOpen < inlineOpen)) {
    return { index: displayOpen, display: true };
  }
  return { index: inlineOpen, display: false };
}

function convert(raw) {
  const result = [];
  let plainStart = 0;
  let cursor = 0;
  let found = false;

  while (cursor < raw.length) {
    const next = findNextOpen(raw, cursor);
    if (!next) break;
    const { index: open, display } = next;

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
 * Recover `\(...\)` or `\[...\]` that remark-parse split across multiple sibling
 * nodes (e.g. `\(a_i + b_j\)` where `_..._` became an `emphasis` node).
 */
const CONTAINERS = new Set(['paragraph', 'heading', 'tableCell', 'strong', 'emphasis', 'delete']);
const BARRIER_TYPES = new Set(['inlineCode', 'code', 'inlineMath', 'math', 'html', 'break']);

function mergeSplitDelimiters(parent, source) {
  const children = parent.children;
  if (!Array.isArray(children) || children.length < 2) return;

  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (node.type !== 'text' || !node.position) continue;
    const startOffset = node.position.start?.offset;
    const endOffset = node.position.end?.offset;
    if (typeof startOffset !== 'number' || typeof endOffset !== 'number') continue;

    const raw = source.slice(startOffset, endOffset);
    // Find an opening delimiter in this text node that has NO matching close inside it.
    let cursor = 0;
    let unmatched = null;
    while (cursor < raw.length) {
      const next = findNextOpen(raw, cursor);
      if (!next) break;
      const close = findDelimiter(raw, next.display ? ']' : ')', next.index + 2);
      if (close === -1) {
        unmatched = next;
        break;
      }
      cursor = close + 2;
    }
    if (!unmatched) continue;

    const closeDelim = unmatched.display ? ']' : ')';
    let matchJ = -1;
    let closeRel = -1;
    for (let j = i + 1; j < children.length; j++) {
      const sib = children[j];
      if (BARRIER_TYPES.has(sib.type)) break;
      if (sib.type !== 'text' || !sib.position) continue;
      const sStart = sib.position.start?.offset;
      const sEnd = sib.position.end?.offset;
      if (typeof sStart !== 'number' || typeof sEnd !== 'number') continue;
      const sibRaw = source.slice(sStart, sEnd);
      const foundClose = findDelimiter(sibRaw, closeDelim, 0);
      if (foundClose !== -1) {
        matchJ = j;
        closeRel = foundClose;
        break;
      }
    }
    if (matchJ === -1) continue;

    const openAbs = startOffset + unmatched.index;
    const closeNode = children[matchJ];
    const closeAbs = closeNode.position.start.offset + closeRel;
    const formulaValue = source.slice(openAbs + 2, closeAbs);
    const beforeRaw = raw.slice(0, unmatched.index);
    const afterRaw = source.slice(closeAbs + 2, closeNode.position.end.offset);

    const replacement = [];
    if (beforeRaw) {
      const convBefore = convert(beforeRaw);
      if (convBefore) replacement.push(...convBefore);
      else replacement.push({ type: 'text', value: beforeRaw });
    }
    replacement.push(unmatched.display ? displayMath(formulaValue) : inlineMath(formulaValue));
    if (afterRaw) {
      const afterNode = {
        type: 'text',
        value: afterRaw,
        position: {
          start: { ...closeNode.position.start, offset: closeAbs + 2 },
          end: closeNode.position.end,
        },
      };
      replacement.push(afterNode);
    }

    children.splice(i, matchJ - i + 1, ...replacement);
    // Advance past the inserted math node; if afterNode exists, re-visit it next iteration
    i += replacement.length - (afterRaw ? 2 : 1);
  }
}

/**
 * remark-parse consumes the backslash in `\(` before transformers run. Read the
 * original source through each text node's offsets so escaped and literal
 * parentheses remain distinguishable without replacing the Markdown parser.
 */
export default function remarkParensMath() {
  return (tree, file) => {
    const source = String(file.value);

    // First recover formulas split across emphasis/etc. sibling nodes.
    visit(tree, (node) => {
      if (CONTAINERS.has(node.type)) {
        mergeSplitDelimiters(node, source);
      }
    });

    // Then convert all single-node `\(...\)` and `\[...\]` formulas.
    visit(tree, 'text', (node, index, parent) => {
      if (!parent || typeof index !== 'number' || !node.position) return;
      const start = node.position.start?.offset;
      const end = node.position.end?.offset;
      if (typeof start !== 'number' || typeof end !== 'number') return;
      const raw = source.slice(start, end);
      const replacement = convert(raw);
      if (!replacement) return;
      parent.children.splice(index, 1, ...replacement);
      return [SKIP, index + replacement.length];
    });
  };
}
