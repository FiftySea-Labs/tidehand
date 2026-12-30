import { parser } from '@lezer/markdown';
import { HostError } from '../../../shared/host';
import { extractFrontmatterSlices } from './frontmatter';

// Only top-level headings delimit journal sections. A heading shown inside a
// code fence, quote or YAML block is ordinary content.
export function appendToJournalSection(document: string, heading: string | undefined, content: string) {
  if (!heading || !/^## [^\r\n]+$/.test(heading)) throw new HostError('INVALID_FIELD', { field: 'sectionHeading' });
  const { body, eol } = extractFrontmatterSlices(document);
  let found = false;
  let end = document.length;
  for (let node = parser.parse(body).topNode.firstChild; node; node = node.nextSibling) {
    if (!/^(?:ATX|Setext)Heading[12]$/.test(node.name)) continue;
    if (found) {
      end = document.length - body.length + node.from;
      break;
    }
    if (node.name === 'ATXHeading2' && body.slice(node.from, node.to).trim().replace(/ +#+$/, '') === heading) {
      found = true;
    }
  }
  const before = document.slice(0, end);
  const after = document.slice(end);
  const separator = !before || before.endsWith(eol + eol) ? '' : before.endsWith(eol) ? eol : eol + eol;
  const block = content.replace(/\r?\n/g, eol);
  return before + separator + (found ? '' : heading + eol + eol) + block + eol + (after ? eol + after : '');
}
