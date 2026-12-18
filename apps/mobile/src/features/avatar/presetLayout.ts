import type { PresetSection } from '@tidehand/avatar-kit';

export const PRESET_COLUMNS = 4;
export const PRESET_CELL_HEIGHT = 80;
export const PRESET_HEADER_HEIGHT = 32;

export function presetLayouts(sections: readonly PresetSection[]) {
  let offset = 0;
  return sections.map(({ items }, index) => {
    const rows = Math.ceil(items.length / PRESET_COLUMNS);
    const length = PRESET_HEADER_HEIGHT + rows * PRESET_CELL_HEIGHT + 8;
    const layout = { index, length, offset };
    offset += length;
    return layout;
  });
}

// Keep the heading in view when possible, but prioritize the selected row on short sheets.
export function presetScrollOffset(sectionOffset: number, itemIndex: number, height: number) {
  const bottom = PRESET_HEADER_HEIGHT + (1 + Math.floor(itemIndex / PRESET_COLUMNS)) * PRESET_CELL_HEIGHT;
  return sectionOffset + Math.max(0, bottom - Math.max(PRESET_CELL_HEIGHT, height));
}
