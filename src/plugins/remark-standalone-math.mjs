import { SKIP, visit } from 'unist-util-visit';

export default function remarkStandaloneMath() {
  return (tree) => {
    visit(tree, 'paragraph', (node, index, parent) => {
      if (
        !parent ||
        typeof index !== 'number' ||
        parent.type === 'tableCell' ||
        parent.type === 'heading'
      ) {
        return;
      }

      const math = node.children.find((child) => child.type === 'inlineMath');
      if (!math) return;

      const standalone = node.children.every(
        (child) =>
          child === math ||
          (child.type === 'text' && /^\s*$/.test(child.value)),
      );
      if (!standalone) return;

      parent.children[index] = {
        type: 'math',
        value: math.value,
        meta: null,
        data: {
          hName: 'pre',
          hChildren: [{
            type: 'element',
            tagName: 'code',
            properties: { className: ['language-math', 'math-display'] },
            children: [{ type: 'text', value: math.value }],
          }],
        },
        position: node.position,
      };
      return SKIP;
    });
  };
}
