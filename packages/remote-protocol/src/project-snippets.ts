export interface ProjectSnippet {
  id: string;
  name: string;
  text: string;
  updatedAt: number;
}

export const PROJECT_SNIPPETS_CAPABILITY = 'project-snippets-v1';
export const PROJECT_SNIPPET_MAX_NAME = 80;
export const PROJECT_SNIPPET_MAX_TEXT = 12_000;
export const PROJECT_SNIPPET_MAX_COUNT = 64;
