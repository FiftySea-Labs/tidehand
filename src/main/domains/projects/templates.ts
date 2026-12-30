import type { ProjectInitialization } from './initialization';
import type { ScenarioPackCategory, ScenarioPackSummary } from '../../../shared/scenario-packs';
import {
  DEFAULT_SCENARIO_PACK_REGISTRY,
  exportSanitizedScenarioPack,
  scaffoldScenarioPack,
  type ScenarioPackRegistry,
} from './scenario-packs';

export type ProjectTemplateSummary = ScenarioPackSummary;

export { DEFAULT_SCENARIO_PACK_REGISTRY, exportSanitizedScenarioPack };

export function listProjectTemplates(options?: {
  category?: ScenarioPackCategory;
  registry?: ScenarioPackRegistry;
}): ProjectTemplateSummary[] {
  const registry = options?.registry ?? DEFAULT_SCENARIO_PACK_REGISTRY;
  return registry.list(options?.category ? { category: options.category } : undefined);
}

/**
 * Non-destructively scaffolds a selected Project Scenario Pack into `rootPath`.
 * Never overwrites pre-existing user files or manifests; automations written from
 * packs start strictly in `pending_consent` until explicitly approved by the owner.
 */
export function scaffoldProjectTemplate(params: {
  rootPath: string;
  initialization?: ProjectInitialization;
  templateId?: string;
  focusMode?: string;
  projectName: string;
  icon?: string;
  color?: string;
  immutableDirs?: string[];
  privacyIsolated?: boolean;
  registry?: ScenarioPackRegistry;
}): {
  templateVersion?: number;
  focusMode?: string;
  privacyIsolated?: boolean;
  createdFiles: string[];
  createdDirs: string[];
  mergedManifest?: boolean;
} {
  const registry = params.registry ?? DEFAULT_SCENARIO_PACK_REGISTRY;
  const pack = params.templateId ? registry.get(params.templateId) : undefined;
  const res = scaffoldScenarioPack({
    rootPath: params.rootPath,
    initialization: params.initialization,
    pack,
    focusMode: params.focusMode,
    projectName: params.projectName,
    icon: params.icon,
    color: params.color,
    immutableDirs: params.immutableDirs,
    ...(typeof params.privacyIsolated === 'boolean' ? { privacyIsolated: params.privacyIsolated } : {}),
  });
  return {
    ...(res.templateVersion !== undefined ? { templateVersion: res.templateVersion } : {}),
    ...(res.focusMode ? { focusMode: res.focusMode } : {}),
    ...(res.privacyIsolated === true ? { privacyIsolated: true } : {}),
    createdFiles: res.createdFiles,
    createdDirs: res.createdDirs,
    mergedManifest: res.mergedManifest,
  };
}
