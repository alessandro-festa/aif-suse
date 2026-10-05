// Add runtime: builds the Agentic Runtime AIWorkload for a downstream cluster
// and the central Helix change that connects it, plus the manual steps the lab
// still needs (docs/nemo-helix-multicluster-lab.md). Pure functions; the page
// drives the API calls.
import type { AIWorkloadSpec, ComponentValueOverride } from '../../types/aiworkload-types';
import { GATEWAY_COMPONENT, RUNTIME_BLUEPRINT } from './runtimes';

export const RUNTIME_BLUEPRINT_VERSION = '0.1.0';
export const RUNTIME_CONFIG_COMPONENT = 'openshell-runtime-config';
export const HELIX_COMPONENT_NAME = 'nemo-helix';
export const DEFAULT_GATEWAY_NODE_PORT = 30880;
/** In-cluster address of the gateway, as the runtime's own clients use it. */
export const GATEWAY_IN_CLUSTER = 'https://openshell.openshell.svc.cluster.local:8080';

export type RuntimeEngine = 'none' | 'ollama' | 'vllm';
/** Where remote agents' `inference.local` goes. */
export type RuntimeRoute = 'none' | 'local' | 'central';

export interface RuntimeForm {
  clusterId:         string;
  clusterName:       string;
  engine:            RuntimeEngine;
  /** Ollama model tag, or the Hugging Face model id for vLLM. */
  model:             string;
  route:             RuntimeRoute;
  /** Central Helix model or router name (workspace/name) when route is central. */
  centralModel:      string;
  addresses:         string[];
  nodePort:          number;
  /** The recorded lab exception: the gateway accepts unauthenticated users. */
  labAuthException:  boolean;
}

export interface CentralHelix {
  workloadName:      string;
  workloadNamespace: string;
  /** Externally reachable Helix API base, e.g. http://10.89.0.2:30808. */
  externalUrl:       string;
}

const ENGINE_URL: Record<Exclude<RuntimeEngine, 'none'>, string> = {
  ollama: 'http://ollama.ollama.svc.cluster.local:11434/v1',
  vllm:   'http://vllm-router-service.vllm.svc.cluster.local/v1',
};

/** DNS-label slug of a cluster name: "downstream-2" stays, "My Cluster" → "my-cluster". */
export function clusterSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'runtime';
}

export function runtimeWorkloadName(f: Pick<RuntimeForm, 'clusterName'>): string {
  return `runtime-${ clusterSlug(f.clusterName) }`;
}

export function runtimeServiceDomain(f: Pick<RuntimeForm, 'clusterName'>): string {
  return `${ clusterSlug(f.clusterName) }.openshell.localhost`;
}

export function runtimeExecutorName(f: Pick<RuntimeForm, 'clusterName'>): string {
  return `openshell-${ clusterSlug(f.clusterName) }`;
}

/** The operator names the external client certificate "<workload>-openshell-client". */
export function runtimeClientSecret(workloadName: string): string {
  return `${ workloadName }-openshell-client`;
}

export function gatewayEndpoint(f: Pick<RuntimeForm, 'addresses' | 'nodePort'>): string {
  return `https://${ f.addresses[0] }:${ f.nodePort }`;
}

/** The provider and model the runtime gateway's inference route points at. */
export function routeTarget(f: RuntimeForm, central: CentralHelix): { provider: string; baseUrl: string; model: string } | null {
  if (f.route === 'local' && f.engine !== 'none') {
    return { provider: `${ f.engine }-local`, baseUrl: ENGINE_URL[f.engine], model: f.model.trim() };
  }
  if (f.route === 'central' && f.centralModel) {
    return { provider: 'helix-central', baseUrl: `${ central.externalUrl.replace(/\/+$/, '') }/apis/inference-gateway/v2/workspaces/${ f.centralModel.split('/')[0] }/openai/-/v1`, model: f.centralModel };
  }

  return null;
}

export function runtimeProblem(f: RuntimeForm, central: CentralHelix | null): string | null {
  if (!f.clusterId) return 'Pick a downstream cluster.';
  if (!f.addresses.length || f.addresses.some(a => !/^\d{1,3}(\.\d{1,3}){3}$/.test(a))) return 'Enter at least one node IPv4 address the central cluster can reach.';
  if (!(f.nodePort >= 30000 && f.nodePort <= 32767)) return 'The NodePort must be between 30000 and 32767.';
  if (f.engine !== 'none' && !f.model.trim()) return f.engine === 'vllm' ? 'Enter the Hugging Face model id to serve.' : 'Enter the Ollama model to pull.';
  if (f.route === 'local' && f.engine === 'none') return 'A local inference route needs an engine on the runtime.';
  if (f.route === 'central' && !f.centralModel) return 'Pick the central model or router remote agents should use.';
  if (f.route === 'central' && !central?.externalUrl) return 'Central routing needs the Helix API reachable from the runtime (external URL).';

  return null;
}

function engineValues(f: RuntimeForm): ComponentValueOverride[] {
  const off = (name: string): ComponentValueOverride => ({ componentName: name, enabled: false });
  if (f.engine === 'ollama') {
    return [{ componentName: 'ollama', enabled: true, values: { ollama: { models: { pull: [f.model.trim()], run: [f.model.trim()] } } } }, off('vllm')];
  }
  if (f.engine === 'vllm') {
    const id = f.model.trim();

    return [off('ollama'), {
      componentName: 'vllm',
      enabled:       true,
      values:        {
        servingEngineSpec: {
          enableEngine: true,
          modelSpec:    [{
            name: id.split('/').pop()!.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 40), modelURL: id, replicaCount: 1, requestCPU: 2, requestMemory: '12Gi', requestGPU: 1,
          }],
        },
      },
    }];
  }

  return [off('ollama'), off('vllm')];
}

/**
 * The runtime AIWorkload spec. `routeConfigAvailable` says whether the
 * openshell-runtime-config chart is served (a Settings custom repo); without
 * it the component stays off and the route is a manual step.
 */
export function buildRuntimeSpec(f: RuntimeForm, central: CentralHelix, routeConfigAvailable: boolean): AIWorkloadSpec {
  const target = routeTarget(f, central);
  // The route is recorded even when the component stays off (chart not served,
  // route applied by hand), so the UI can show what the runtime is meant to use.
  const config: ComponentValueOverride = target
    ? {
      componentName: RUNTIME_CONFIG_COMPONENT,
      enabled:       routeConfigAvailable,
      values:        { provider: { name: target.provider, type: 'openai', credentials: { OPENAI_API_KEY: 'empty' }, config: { OPENAI_BASE_URL: target.baseUrl } }, inference: { model: target.model } },
    }
    : { componentName: RUNTIME_CONFIG_COMPONENT, enabled: false };

  return {
    displayName:     `Agentic runtime (${ f.clusterName })`,
    deployStrategy:  'FleetBundle',
    source:          { sourceType: 'Blueprint', blueprint: { name: RUNTIME_BLUEPRINT, version: RUNTIME_BLUEPRINT_VERSION } },
    targetClusters:  [f.clusterId],
    targetNamespace: 'openshell',
    componentValues: [
      {
        componentName: GATEWAY_COMPONENT,
        values:        {
          server:     { auth: { allowUnauthenticatedUsers: f.labAuthException } },
          service:    { type: 'NodePort', nodePort: f.nodePort },
          pkiInitJob: { serverIpAddresses: f.addresses, serverDnsNames: [`*.${ runtimeServiceDomain(f) }`] },
        },
      },
      ...engineValues(f),
      config,
    ],
  } as AIWorkloadSpec;
}

type Values = Record<string, any>;

const byName = <T extends { name: string }>(list: T[] | undefined, item: T): T[] => [...(list || []).filter(x => x.name !== item.name), item];

/**
 * Central Helix values with the runtime connected: its executor appended to the
 * full executor list (Helm replaces lists, so the Blueprint defaults are the
 * starting point when the workload overrides none), and its client certificate
 * mounted in the API pod and the core controller (patch 0005 value; the
 * deployed chart may still need the manual patch).
 */
export function connectRuntimeValues(current: Values, blueprintDefaults: Values, f: Pick<RuntimeForm, 'clusterName' | 'addresses' | 'nodePort'>, workloadName: string, centralExternalUrl?: string): Values {
  const out: Values = JSON.parse(JSON.stringify(current || {}));
  const executor = runtimeExecutorName(f);
  const mount = `/etc/nhx/${ executor }`;
  const volume = { name: `${ executor }-tls`, secret: { secretName: runtimeClientSecret(workloadName) } };
  const volumeMount = { name: `${ executor }-tls`, mountPath: mount, readOnly: true };

  out.api = out.api || {};
  out.api.extraVolumes = byName(out.api.extraVolumes, volume);
  out.api.extraVolumeMounts = byName(out.api.extraVolumeMounts, volumeMount);
  out.core = out.core || {};
  out.core.controller = out.core.controller || {};
  out.core.controller.extraVolumes = byName(out.core.controller.extraVolumes, volume);
  out.core.controller.extraVolumeMounts = byName(out.core.controller.extraVolumeMounts, volumeMount);

  out.platformConfig = out.platformConfig || {};
  out.platformConfig.deployments = out.platformConfig.deployments || {};
  const base = out.platformConfig.deployments.executors || blueprintDefaults?.platformConfig?.deployments?.executors || [];
  const endpoint = gatewayEndpoint(f);
  out.platformConfig.deployments.executors = byName(base, {
    name:    executor,
    backend: 'openshell',
    config:  {
      gateway_endpoint: endpoint,
      service_endpoint: endpoint,
      service_domain:   runtimeServiceDomain(f),
      serve_workdir:    '/sandbox',
      tls:              { ca_cert_path: `${ mount }/ca.crt`, client_cert_path: `${ mount }/tls.crt`, client_key_path: `${ mount }/tls.key` },
    },
  } as any);

  // Remote sandboxes post traces to this URL, so it must be reachable from every runtime.
  const override = out.platformConfig.agents?.deployments?.gateway_url_override ?? blueprintDefaults?.platformConfig?.agents?.deployments?.gateway_url_override;
  if (centralExternalUrl && (!override || /\.svc(\.cluster\.local)?(:\d+)?$/.test(new URL(override).host))) {
    out.platformConfig.agents = out.platformConfig.agents || {};
    out.platformConfig.agents.deployments = { ...(out.platformConfig.agents.deployments || {}), gateway_url_override: centralExternalUrl };
  }

  return out;
}

export interface ManualStep {
  title:   string;
  why:     string;
  command: string;
}

/** The steps the lab still does by hand, with the exact commands. */
export function manualSteps(f: RuntimeForm, central: CentralHelix, opts: { routeConfigAvailable: boolean; sandboxCrdPresent: boolean; kubeContext?: string; centralContext?: string }): ManualStep[] {
  const ctx = opts.kubeContext || `<context of ${ f.clusterName }>`;
  const cctx = opts.centralContext || 'kind-sims-datacenter';
  const workload = runtimeWorkloadName(f);
  const executor = runtimeExecutorName(f);
  const steps: ManualStep[] = [];

  if (!opts.sandboxCrdPresent) {
    steps.push({
      title:   'Install Agent Sandbox on the runtime cluster',
      why:     'The OpenShell gateway needs the Agent Sandbox CRDs and controller; they ship as raw YAML, not a chart.',
      command: `gh release download v1.0.4 -R kubernetes-sigs/agent-sandbox -p sandbox.yaml\nkubectl --context ${ ctx } apply --server-side -f sandbox.yaml`,
    });
  }
  steps.push({
    title:   'Load the lab images (kind)',
    why:     'The agent sandbox image and the OpenShell CLI image are built locally and not published.',
    command: `kind load docker-image ghcr.io/alessandro-festa/helix-fabric-agent:0.7.0-dev.bbcf1aa6 --name <kind cluster of ${ f.clusterName }>\nkind load docker-image ghcr.io/alessandro-festa/openshell-cli:0.0.116 --name <kind cluster of ${ f.clusterName }>`,
  });
  steps.push({
    title:   'Mount the client certificate in the Helix core controller',
    why:     'The deployed Helix chart has no core.controller.extraVolumes (patch 0005 adds it). Repeat after every Helix upgrade.',
    command: `kubectl --context ${ cctx } -n ${ central.workloadNamespace } patch deploy nemo-helix-core-controller --type=strategic -p '${ JSON.stringify({
      spec: {
        template: {
          spec: {
            volumes:    [{ name: `${ executor }-tls`, secret: { secretName: runtimeClientSecret(workload) } }],
            containers: [{ name: 'nhx-core', volumeMounts: [{ name: `${ executor }-tls`, mountPath: `/etc/nhx/${ executor }`, readOnly: true }] }],
          },
        },
      },
    }) }'`,
  });
  const target = routeTarget(f, central);
  if (target && !opts.routeConfigAvailable) {
    steps.push({
      title:   'Set the runtime gateway\'s inference route',
      why:     'The openshell-runtime-config chart is not served from a registry, so its Job is rendered and created by hand.',
      command: `helm template ${ clusterSlug(f.clusterName) }-rtc examples/nemo-helix/openshell-runtime-config -n openshell \\\n  --set provider.name=${ target.provider } \\\n  --set provider.config.OPENAI_BASE_URL=${ target.baseUrl } \\\n  --set inference.model=${ target.model } \\\n  | kubectl --context ${ ctx } -n openshell create -f -`,
    });
  }

  return steps;
}
