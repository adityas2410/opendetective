import type { Parent, Root } from 'mdast';

const fileCitation = /[ \t]+\(([^()\r\n]+?\.[a-z0-9]{1,8})(?:,[ \t]+([^()\r\n]+))?\)/gi;

function removeRepeatedFilenames(parent: Parent) {
  let precedingLabel = '';
  for (const child of parent.children) {
    if (child.type === 'text') {
      child.value = child.value.replace(fileCitation, (match, filename: string, location: string | undefined,
        offset: number, text: string) => {
        const before = precedingLabel + text.slice(0, offset);
        if (!before.endsWith(filename)) return match;
        const boundary = before.at(-filename.length - 1);
        if (boundary && /[\p{L}\p{N}_.-]/u.test(boundary)) return match;
        return location ? ' (' + location + ')' : '';
      });
      precedingLabel = '';
      continue;
    }

    // Work on prose nodes so examples inside inline code or fenced code keep their wording.
    if ('children' in child) removeRepeatedFilenames(child);
    if (child.type === 'inlineCode') {
      precedingLabel = child.value;
    } else if (child.type === 'strong' || child.type === 'emphasis') {
      const last = child.children.at(-1);
      precedingLabel = last?.type === 'text' ? last.value : '';
    } else {
      precedingLabel = '';
    }
  }
}

export function remarkChatCitations() {
  return (tree: Root) => removeRepeatedFilenames(tree);
}
