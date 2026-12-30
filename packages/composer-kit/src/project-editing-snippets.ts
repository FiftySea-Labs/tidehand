export type ProjectSnippetKind = 'meeting' | 'excerpt';

export function projectSnippet(value: string) {
  const lines = value.split('\n\n');
  const fields = lines.slice(1).map((line) => line.replace(/^(- \[ \] |> )/, ''));
  const text = lines.join('\n\n') + '\n';
  const template =
    lines
      .map((line, i) => (i === 0 ? line : line.slice(0, -fields[i - 1].length) + '${' + fields[i - 1] + '}'))
      .join('\n\n') +
    '\n' +
    '$' +
    '{}';
  return { text, template, offset: lines[0].length + 2, length: fields[0]?.length ?? 0 };
}
