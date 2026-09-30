// Helix Intake: agent telemetry (spans grouped into traces and sessions).
// Intake is push-based: agents export OTLP, evaluators publish, or callers
// post chat-completion payloads; these helpers only read it back.
import { helixFetch, helixList, listQuery, type HelixInstance, type HelixListParams, type HelixPage } from './helix-client';

export interface Trace {
  id:             string;
  session_id?:    string;
  name?:          string;
  input?:         string;
  output?:        string;
  agent_name?:    string;
  started_at?:    string;
  duration_ms?:   number;
  status?:        string;
  total_tokens?:  number;
  cost_usd?:      number;
  models?:        string[];
  span_count?:    number;
  error_count?:   number;
}

export interface Span {
  span_id:          string;
  parent_span_id?:  string | null;
  trace_id?:        string;
  kind?:            string;
  name?:            string;
  source?:          string;
  started_at?:      string;
  ended_at?:        string;
  status?:          string;
  error_message?:   string;
  provider?:        string;
  model?:           string;
  tool_name?:       string;
  input_tokens?:    number;
  output_tokens?:   number;
  total_tokens?:    number;
  input?:           string;
  output?:          string;
}

export interface MetricStats { sum?: number; mean?: number; p50?: number; p90?: number; p95?: number; p99?: number }

export interface TraceMetricPoint {
  bucket_start?:     string;
  run_count:         number;
  failed_run_count:  number;
  input_tokens?:     MetricStats;
  output_tokens?:    MetricStats;
  total_tokens?:     MetricStats;
  latency_ms?:       MetricStats;
}

export type TraceMode = 'summary' | 'preview' | 'detailed';

function intakePath(workspace: string, rest: string): string {
  return `/apis/intake/v2/workspaces/${ encodeURIComponent(workspace) }/${ rest }`;
}

export function listTraces(inst: HelixInstance, workspace: string, params: HelixListParams = {}, mode: TraceMode = 'preview'): Promise<HelixPage<Trace>> {
  const q = listQuery(params);
  return helixFetch<HelixPage<Trace>>(inst, `${ intakePath(workspace, 'traces') }${ q ? `${ q }&` : '?' }mode=${ mode }`);
}

export function getTrace(inst: HelixInstance, workspace: string, id: string, mode: TraceMode = 'detailed'): Promise<Trace> {
  return helixFetch<Trace>(inst, `${ intakePath(workspace, `traces/${ encodeURIComponent(id) }`) }?mode=${ mode }`);
}

export function listSpans(inst: HelixInstance, workspace: string, params?: HelixListParams): Promise<HelixPage<Span>> {
  return helixList<Span>(inst, intakePath(workspace, 'spans'), params);
}

/** One `total` bucket: run count, failures, tokens and latency over everything. */
export async function traceTotals(inst: HelixInstance, workspace: string): Promise<TraceMetricPoint | null> {
  const res = await helixFetch<{ data: TraceMetricPoint[] }>(inst, `${ intakePath(workspace, 'traces/metrics') }?bucket=total`);
  return res.data?.[0] || null;
}

export interface SpanNode { span: Span; depth: number }

/** Spans in tree order (parents before children, siblings by start time). */
export function spanTree(spans: Span[]): SpanNode[] {
  const ids = new Set(spans.map(s => s.span_id));
  const children = new Map<string, Span[]>();
  const roots: Span[] = [];
  for (const s of spans) {
    const parent = s.parent_span_id && ids.has(s.parent_span_id) ? s.parent_span_id : null;
    if (!parent) roots.push(s);
    else children.set(parent, [...(children.get(parent) || []), s]);
  }
  const byStart = (a: Span, b: Span) => (a.started_at || '').localeCompare(b.started_at || '');
  const out: SpanNode[] = [];
  const walk = (s: Span, depth: number) => {
    out.push({ span: s, depth });
    (children.get(s.span_id) || []).sort(byStart).forEach(c => walk(c, depth + 1));
  };
  roots.sort(byStart).forEach(r => walk(r, 0));
  return out;
}
