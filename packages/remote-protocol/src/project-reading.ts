export const PROJECT_READING_CAPABILITY = 'project-reading-handoff-v1';

export interface ProjectReadingPosition {
  relPath: string;
  sha256: string;
  line: number;
  updatedAt: number;
}

export type ProjectReadingChange =
  | { action: 'enable' | 'disable' | 'clear' }
  | { action: 'forget'; relPath: string }
  | { action: 'share'; relPath: string; sha256: string; line: number };
export interface ProjectReadingState {
  enabled: boolean;
  positions: ProjectReadingPosition[];
}
