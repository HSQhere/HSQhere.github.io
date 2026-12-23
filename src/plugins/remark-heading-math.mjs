/**
 * Render heading formulas as raw KaTeX while giving heading IDs and the TOC a
 * short text alternative. The alternative must be a real (hidden) element:
 * rehype-heading-ids ignores text inside raw HTML, but visits element children.
 */
import katex from 'katex';
import { visit } from 'unist-util-visit';

const COMMANDS = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', omicron: 'ο', pi: 'π',
  rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', chi: 'χ',
  psi: 'ψ', omega: 'ω',
  Alpha: 'Α', Beta: 'Β', Gamma: 'Γ', Delta: 'Δ', Epsilon: 'Ε',
  Zeta: 'Ζ', Eta: 'Η', Theta: 'Θ', Iota: 'Ι', Kappa: 'Κ',
  Lambda: 'Λ', Mu: 'Μ', Nu: 'Ν', Xi: 'Ξ', Omicron: 'Ο', Pi: 'Π',
  Rho: 'Ρ', Sigma: 'Σ', Tau: 'Τ', Upsilon: 'Υ', Phi: 'Φ', Chi: 'Χ',
  Psi: 'Ψ', Omega: 'Ω',
  cdot: '⋅', times: '×', leq: '≤', geq: '≥', sum: '∑', int: '∫',
};

const COMMAND_PATTERN = new RegExp(
  `\\\\(${Object.keys(COMMANDS).sort((a, b) => b.length - a.length).join('|')})\\b`,
  'g',
);

function mathLabel(value) {
  return value
    .replace(/\\vec\s*\{([^{}]*)\}/g, '$1⃗')
    .replace(/\\vec\s*([A-Za-z0-9])/g, '$1⃗')
    .replace(/\\text\s*\{([^{}]*)\}/g, '$1')
    .replace(/\\(?:left|right)\s*/g, '')
    .replace(COMMAND_PATTERN, (_, command) => COMMANDS[command])
    .replace(/\\([A-Za-z]+)/g, '$1')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export default function remarkHeadingMath() {
  return (tree) => {
    visit(tree, 'heading', (node) => {
      const out = [];
      for (const child of node.children) {
        if (child.type === 'inlineMath' || child.type === 'math') {
          out.push(
            {
              // Mdast uses `html` for raw HTML; remark-rehype turns it into
              // the HAST `raw` node consumed by rehype-heading-ids/rehype-raw.
              type: 'html',
              value: katex.renderToString(child.value, {
                displayMode: false,
                strict: false,
                throwOnError: false,
              }).replace(/[\r\n]+/g, ' '),
            },
            {
              type: 'headingMathLabel',
              data: {
                hName: 'span',
                hProperties: {
                  className: ['heading__math-label'],
                  hidden: true,
                },
              },
              children: [{ type: 'text', value: mathLabel(child.value) }],
            },
          );
        } else {
          out.push(child);
        }
      }
      node.children = out;
    });
  };
}
