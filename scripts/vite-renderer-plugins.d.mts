import type { PluginOption, ResolveOptions, UserConfig } from 'vite';

export function stripLegacyKatexFontsPlugin(): PluginOption;
export function createRendererResolveOptions(rootDir: string): ResolveOptions;
export function createRendererRolldownOptions(): NonNullable<NonNullable<UserConfig['build']>['rolldownOptions']>;
