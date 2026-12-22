export { BUILTIN_SCENARIO_PACKS } from './builtins';
export {
  exportSanitizedScenarioPack,
  scaffoldScenarioPack,
  type ScaffoldScenarioPackResult,
  validateScenarioPackImportBundle,
} from './executor';
export {
  exportSanitizedPackFlows,
  materializeScenarioPackFlows,
  resolveEffectivePackFlows,
  validateImportFlowBlueprints,
  type StoredPackFlowRecord,
} from './flow-blueprints';
export {
  createScenarioPackRegistry,
  toScenarioPackSummary,
  type ScenarioPackRegistry,
} from './registry';

import { BUILTIN_SCENARIO_PACKS } from './builtins';
import { createScenarioPackRegistry } from './registry';

/** Default process-wide Scenario Pack registry seeded with built-in declarative packs. */
export const DEFAULT_SCENARIO_PACK_REGISTRY = createScenarioPackRegistry(BUILTIN_SCENARIO_PACKS);
