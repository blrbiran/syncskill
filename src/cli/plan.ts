export interface PlanAction {
  id?: string;
  op: string;
  [key: string]: unknown;
}

export interface UnresolvedItem {
  kind: string;
  resolve_phase?: 'plan' | 'execute';
  [key: string]: unknown;
}

export interface Plan {
  version: 1;
  command: string;
  generated_at: string;
  actions: PlanAction[];
  unresolved: UnresolvedItem[];
  warnings: string[];
}

function normalizeAction(action: PlanAction, index: number): PlanAction {
  return {
    ...action,
    id: typeof action.id === 'string' && action.id.length > 0 ? action.id : `a${index + 1}`
  };
}

function normalizeUnresolved(item: UnresolvedItem): UnresolvedItem {
  return {
    ...item,
    resolve_phase: item.resolve_phase === 'execute' ? 'execute' : 'plan'
  };
}

export function createPlan(command: string): Plan {
  return {
    version: 1,
    command,
    generated_at: new Date().toISOString(),
    actions: [],
    unresolved: [],
    warnings: []
  };
}

export function addAction(plan: Plan, action: PlanAction): Plan {
  return { ...plan, actions: [...plan.actions, normalizeAction(action, plan.actions.length)] };
}

export function addUnresolved(plan: Plan, item: UnresolvedItem): Plan {
  return { ...plan, unresolved: [...plan.unresolved, normalizeUnresolved(item)] };
}

export function serializePlan(plan: Plan): string {
  return JSON.stringify(plan, null, 2);
}

/** The plan inside a saved `--json --plan` stream (its result event's `summary.data`), or null for a bare plan document. */
function planFromResultEvent(content: string): Plan | null {
  for (const line of content.split('\n')) {
    let event: { type?: unknown; summary?: { data?: unknown } } | null;
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      continue;
    }
    if (event?.type === 'result' && event.summary?.data) return event.summary.data as Plan;
  }
  return null;
}

export function parsePlan(content: string): Plan {
  const parsed = planFromResultEvent(content) ?? JSON.parse(content) as Plan;
  if (parsed.version !== 1) {
    throw new Error(`Unsupported plan version: ${parsed.version}`);
  }
  return {
    ...parsed,
    actions: parsed.actions.map((action, index) => normalizeAction(action, index)),
    unresolved: parsed.unresolved.map((item) => normalizeUnresolved(item))
  };
}
