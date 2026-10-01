// Helix insights (Preview): an analyst agent reads an agent's Intake traces and
// files findings ("insights"). Analysis is switched on per agent with two
// models; a scheduler then runs it once enough new traces arrive (traces must
// carry `gen_ai.agent.name` = the agent). A run can also be started by hand.
import { helixFetch, helixList, type HelixInstance } from './helix-client';

export type InsightStatus = 'open' | 'resolved' | 'deleted';

export interface AnalysisConfig {
  agent:         string;
  enabled?:      boolean;
  default_model: string;
  fast_model:    string;
  updated_at?:   string | null;
}

export interface AnalysisRunStatus {
  agent:                   string;
  status?:                 'idle' | 'running' | 'error' | string;
  last_successful_run_at?: string | null;
  last_attempted_at?:      string | null;
  last_completed_at?:      string | null;
  last_submitted_job?:     string;
  last_error?:             string;
}

export interface Insight {
  id:                      string;
  title:                   string;
  description:             string;
  agent:                   string;
  status?:                 InsightStatus;
  trace_refs?:             string[];
  experiment_group_count?: number | null;
  last_seen_at?:           string | null;
  created_at?:             string | null;
}

const base = (workspace: string) => `/apis/insights/v2/workspaces/${ encodeURIComponent(workspace) }`;
const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

async function orNull<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (e: any) {
    if (e?.status === 404) return null;
    throw e;
  }
}

/** null until analysis has been enabled once; there is no delete, only disable. */
export function getAnalysisConfig(inst: HelixInstance, workspace: string, agent: string): Promise<AnalysisConfig | null> {
  return orNull(helixFetch<AnalysisConfig>(inst, `${ base(workspace) }/analysis-configs/${ encodeURIComponent(agent) }`));
}

/** Creates or updates the config and switches it on. */
export function enableAnalysis(inst: HelixInstance, workspace: string, agent: string, defaultModel: string, fastModel: string): Promise<AnalysisConfig> {
  return helixFetch<AnalysisConfig>(inst, `${ base(workspace) }/analysis-configs/${ encodeURIComponent(agent) }/enable`, json('POST', { default_model: defaultModel, fast_model: fastModel }));
}

export function disableAnalysis(inst: HelixInstance, workspace: string, agent: string): Promise<AnalysisConfig> {
  return helixFetch<AnalysisConfig>(inst, `${ base(workspace) }/analysis-configs/${ encodeURIComponent(agent) }/disable`, json('POST'));
}

export function getRunStatus(inst: HelixInstance, workspace: string, agent: string): Promise<AnalysisRunStatus | null> {
  return orNull(helixFetch<AnalysisRunStatus>(inst, `${ base(workspace) }/analysis-run-statuses/${ encodeURIComponent(agent) }`));
}

/** Starts an analysis job now, regardless of the schedule's trace threshold. */
export function startAnalysisRun(inst: HelixInstance, workspace: string, agent: string, defaultModel: string, fastModel: string) {
  return helixFetch<{ run: { id: string }; job?: { name?: string } | null }>(inst, `${ base(workspace) }/analysis-runs`, json('POST', {
    agent, default_model: defaultModel, fast_model: fastModel,
  }));
}

/** Soft-deleted insights still come back from the list, so they are dropped here. */
export async function listInsights(inst: HelixInstance, workspace: string, agent: string, status: Exclude<InsightStatus, 'deleted'>): Promise<Insight[]> {
  const page = await helixList<Insight>(inst, `${ base(workspace) }/insights`, { pageSize: 100, sort: '-created_at', filter: { agent, status } });

  return (page.data || []).filter(i => (i.status || 'open') === status);
}

export function setInsightStatus(inst: HelixInstance, workspace: string, id: string, status: InsightStatus): Promise<Insight> {
  return helixFetch<Insight>(inst, `${ base(workspace) }/insights/${ encodeURIComponent(id) }`, json('PATCH', { status }));
}

export function deleteInsight(inst: HelixInstance, workspace: string, id: string): Promise<void> {
  return helixFetch<void>(inst, `${ base(workspace) }/insights/${ encodeURIComponent(id) }`, json('DELETE'));
}
