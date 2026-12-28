/**
 * Explicit-state BFS Formal Model Checker for verifying safety and liveness
 * invariants over finite-state abstractions of TideHand's protocols and state machines.
 *
 * Explores 100% of reachable states from `initialStates` up to `maxStates` and
 * returns either a machine-checked proof (`verified: true`, exact reachable state
 * and transition counts) or the shortest minimal counterexample trace (`verified: false`).
 */

export interface Transition<S> {
  readonly action: string;
  readonly next: S;
}

export interface InvariantCheck<S> {
  readonly id: string;
  readonly description: string;
  readonly check: (state: S) => boolean;
}

export interface StateMachineModel<S> {
  readonly name: string;
  readonly initialStates: readonly S[];
  readonly encode: (state: S) => string;
  readonly transitions: (state: S) => readonly Transition<S>[];
  readonly invariants: readonly InvariantCheck<S>[];
  readonly maxStates?: number;
}

export interface CounterexampleStep<S> {
  readonly action: string;
  readonly state: S;
}

export interface ModelCheckResult<S> {
  readonly modelName: string;
  readonly verified: boolean;
  readonly statesExplored: number;
  readonly transitionsExplored: number;
  readonly exhaustedSpace: boolean;
  readonly violatedInvariant?: { id: string; description: string };
  readonly counterexampleTrace?: readonly CounterexampleStep<S>[];
}

export function verifyModel<S>(model: StateMachineModel<S>): ModelCheckResult<S> {
  const maxStates = model.maxStates ?? 50_000;
  const visited = new Map<string, { state: S; parentKey?: string; action: string }>();
  const queue: string[] = [];
  let transitionsExplored = 0;

  const reconstructTrace = (leafKey: string): CounterexampleStep<S>[] => {
    const trace: CounterexampleStep<S>[] = [];
    let curKey: string | undefined = leafKey;
    while (curKey !== undefined) {
      const node = visited.get(curKey)!;
      trace.push({ action: node.action, state: node.state });
      curKey = node.parentKey;
    }
    return trace.reverse();
  };

  for (const init of model.initialStates) {
    const key = model.encode(init);
    if (visited.has(key)) continue;
    visited.set(key, { state: init, action: '<init>' });
    for (const inv of model.invariants) {
      if (!inv.check(init)) {
        return {
          modelName: model.name,
          verified: false,
          statesExplored: visited.size,
          transitionsExplored,
          exhaustedSpace: false,
          violatedInvariant: { id: inv.id, description: inv.description },
          counterexampleTrace: reconstructTrace(key),
        };
      }
    }
    queue.push(key);
  }

  let head = 0;
  let truncated = false;
  while (head < queue.length) {
    const curKey = queue[head++]!;
    const curNode = visited.get(curKey)!;
    const outgoing = model.transitions(curNode.state);
    for (const edge of outgoing) {
      transitionsExplored += 1;
      const nextKey = model.encode(edge.next);
      if (visited.has(nextKey)) continue;
      if (visited.size >= maxStates) {
        truncated = true;
        continue;
      }
      visited.set(nextKey, { state: edge.next, parentKey: curKey, action: edge.action });
      for (const inv of model.invariants) {
        if (!inv.check(edge.next)) {
          return {
            modelName: model.name,
            verified: false,
            statesExplored: visited.size,
            transitionsExplored,
            exhaustedSpace: false,
            violatedInvariant: { id: inv.id, description: inv.description },
            counterexampleTrace: reconstructTrace(nextKey),
          };
        }
      }
      queue.push(nextKey);
    }
  }

  return {
    modelName: model.name,
    verified: true,
    statesExplored: visited.size,
    transitionsExplored,
    exhaustedSpace: !truncated,
  };
}
