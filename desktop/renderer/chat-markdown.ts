import type { Link, Parent, Root, RootContent, Text } from 'mdast';
import type { EvidenceCitation } from '../evidence';

const fileCitation = /[ \t]+\(([^()\r\n]+?\.[a-z0-9]{1,8})(?:,[ \t]+([^()\r\n]+))?\)/gi;

function endsInFilename(text: string, filename: string) {
  return text.endsWith(filename) && !/[\p{L}\p{N}_.-]/u.test(text.at(-filename.length - 1) ?? '');
}

function inlineLabel(node: RootContent) {
  if (node.type === 'inlineCode') return node.value;
  if (node.type === 'strong' || node.type === 'emphasis') {
    const last = node.children.at(-1);
    return last?.type === 'text' ? last.value : '';
  }
  return '';
}

function removeRepeatedFilenames(parent: Parent) {
  let precedingLabel = '';
  for (const child of parent.children) {
    if (child.type === 'text') {
      child.value = child.value.replace(fileCitation, (match, filename: string, location: string | undefined,
        offset: number, text: string) => {
        const before = precedingLabel + text.slice(0, offset);
        if (!endsInFilename(before, filename)) return match;
        return location ? ' (' + location + ')' : '';
      });
      precedingLabel = '';
      continue;
    }

    // Work on prose nodes so examples inside inline code or fenced code keep their wording.
    if ('children' in child) removeRepeatedFilenames(child);
    precedingLabel = inlineLabel(child);
  }
}

function citationLabel({ name, location }: EvidenceCitation) {
  return location ? name + ' (' + location + ')' : name;
}

function linkCitations(tree: Root, citations: EvidenceCitation[]) {
  const labels = new Map<string, number[]>();
  const linked = new Set<number>();
  for (const [index, citation] of citations.entries()) {
    const { name, location } = citation;
    const full = '(' + name + (location ? ', ' + location : '') + ')';
    for (const label of [full, citationLabel(citation)]) {
      labels.set(label, [...(labels.get(label) ?? []), index]);
    }
  }
  const pattern = [...labels.keys()].sort((a, b) => b.length - a.length)
    .map((label) => label.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('|');
  const matcher = new RegExp(pattern, 'g');

  function link(label: string, index: number): Link {
    linked.add(index);
    return { type: 'link', url: '#panel-evidence', children: [{ type: 'text', value: label }],
      data: { hProperties: { 'data-chat-citation': String(index) } } };
  }

  function withLinks(node: Text, preceding: string): (Text | Link)[] {
    const { value } = node;
    const result: (Text | Link)[] = [];
    let cursor = 0;

    // A shortened location can follow a filename in a separate bold or code node.
    const short = value.match(/^([ \t]+)(\([^()\r\n]+\))/);
    if (short && preceding) {
      const matches = citations.flatMap(({ name, location }, index) =>
        location && short[2] === '(' + location + ')' && endsInFilename(preceding, name) ? [index] : []);
      if (matches.length === 1) {
        result.push({ type: 'text', value: short[1] }, link(short[2], matches[0]));
        cursor = short[0].length;
      }
    }

    for (const match of value.matchAll(matcher)) {
      const [label] = match;
      const start = match.index;
      const ids = labels.get(label);
      if (!ids || ids.length !== 1 || start < cursor) continue;
      if (!label.startsWith('(')) {
        const name = citations[ids[0]].name;
        if (!endsInFilename(value.slice(0, start) + name, name)) continue;
        const after = value.slice(start + label.length);
        if (/^[\p{L}\p{N}_-]|^\.[\p{L}\p{N}]/u.test(after)) continue;
      }
      if (start > cursor) result.push({ type: 'text', value: value.slice(cursor, start) });
      result.push(link(label, ids[0]));
      cursor = start + label.length;
    }
    if (!result.length) return [node];
    if (cursor < value.length) result.push({ type: 'text', value: value.slice(cursor) });
    return result;
  }

  function visit(parent: Parent) {
    let preceding = '';
    parent.children = parent.children.flatMap<RootContent>((child) => {
      if (child.type === 'text') {
        const result = withLinks(child, preceding);
        preceding = '';
        return result;
      }
      preceding = inlineLabel(child);
      if ('children' in child && child.type !== 'link' && child.type !== 'linkReference') visit(child);
      return [child];
    });
  }
  visit(tree);

  // Some older replies have ambiguous prose (such as duplicate filenames). Each saved
  // citation still has an exact ID, so offer separate links where inline matching is unsafe.
  const unmatched = citations.flatMap((citation, index) => linked.has(index) ? [] : [link(citationLabel(citation), index)]);
  if (unmatched.length) {
    tree.children.push({ type: 'paragraph', children: [
      { type: 'text', value: 'Sources: ' },
      ...unmatched.flatMap((node, index) => index ? [{ type: 'text' as const, value: ', ' }, node] : [node]),
    ] });
  }
}

export function remarkChatCitations(citations: EvidenceCitation[] = []) {
  return (tree: Root) => {
    removeRepeatedFilenames(tree);
    if (citations.length) linkCitations(tree, citations);
  };
}
