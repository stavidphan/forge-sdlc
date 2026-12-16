import YAML from 'yaml';

export interface ParsedMarkdown<T = Record<string, unknown>> {
  frontmatter: T;
  body: string;
  hasFrontmatter: boolean;
}

const FRONTMATTER_REGEX = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/;

export function parseFrontmatter<T = Record<string, unknown>>(
  content: string,
  filePath?: string,
): ParsedMarkdown<T> {
  const match = content.match(FRONTMATTER_REGEX);
  if (!match) {
    return {
      frontmatter: {} as T,
      body: content,
      hasFrontmatter: false,
    };
  }
  const rawYaml = match[1];
  const body = match[2] ?? '';
  try {
    const parsed = YAML.parse(rawYaml);
    return {
      frontmatter: (parsed ?? {}) as T,
      body,
      hasFrontmatter: true,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `YAML frontmatter parse error${filePath ? ` in ${filePath}` : ''}: ${msg}`,
    );
  }
}

export function serializeFrontmatter<T extends Record<string, unknown>>(
  frontmatter: T,
  body: string,
): string {
  const yamlStr = YAML.stringify(frontmatter, { lineWidth: 0 }).trimEnd();
  const normalizedBody = body.replace(/^\r?\n+/, '');
  return `---\n${yamlStr}\n---\n\n${normalizedBody}`;
}
