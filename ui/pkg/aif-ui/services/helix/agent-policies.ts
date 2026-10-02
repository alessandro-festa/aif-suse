// OpenShell sandbox policies for Fabric agents. Helix (patch 0002) applies
// `policy.yaml` from the agent's `{agent}-ethos` fileset to every deployment
// of the agent; without one it generates the inference-only policy.
//
// The pre-baked policies are copies of build/helix-fabric-agent/policies/*.yaml
// (a test keeps them equal).
import yaml from 'js-yaml';

export type SandboxPolicy = Record<string, any>;

export const POLICY_FILE = 'policy.yaml';

export function ethosFileset(agent: string): string {
  return `${ agent }-ethos`;
}

// Binary paths in helix-fabric-agent, as the proxy sees them (/proc/<pid>/exe)
export const POLICY_BINARIES: { key: string; label: string; path: string }[] = [
  { key: 'python', label: 'Python', path: '/usr/bin/python3.13' },
  { key: 'curl', label: 'curl', path: '/usr/bin/curl' },
  { key: 'claude', label: 'Claude Code CLI', path: '/workspace/.venv/lib/python3.13/site-packages/claude_agent_sdk/_bundled/claude' },
  { key: 'codex', label: 'Codex CLI', path: '/workspace/.venv/lib/python3.13/site-packages/codex_cli_bin/bin/codex' },
];

const bin = (key: string) => ({ path: POLICY_BINARIES.find(b => b.key === key)!.path });

// Trace upload to Helix intake (POST only). The host is the Service name the
// Blueprint sets as agents.deployments.gateway_url_override (NHX_BASE_URL in
// the sandbox); OpenShell wildcards can't cover the namespace label.
const HELIX_INTAKE: SandboxPolicy = {
  name:      'helix-intake',
  endpoints: [{
    host:        'nemo-helix-api.nemo-helix.svc.cluster.local',
    port:        8080,
    protocol:    'rest',
    enforcement: 'enforce',
    allowed_ips: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'],
    rules:       [{ allow: { method: 'POST', path: '/apis/intake/v2/workspaces/*/ingest/**' } }],
  }],
  binaries: [bin('python')],
};

/** Helix's generated defaults plus trace upload; every policy is complete on its own. */
function basePolicy(network: SandboxPolicy): SandboxPolicy {
  return {
    version:           1,
    filesystem_policy: {
      include_workdir: true,
      read_only:       ['/usr', '/bin', '/lib', '/etc', '/opt', '/proc', '/dev/urandom', '/var/log'],
      read_write:      ['/workspace', '/home/sandbox', '/sandbox', '/tmp', '/dev/null', '/dev/shm'],
    },
    landlock:         { compatibility: 'best_effort' },
    process:          { run_as_user: 'sandbox', run_as_group: 'sandbox' },
    network_policies: { ...network, helix_intake: HELIX_INTAKE },
  };
}

export const DEFAULT_POLICY = 'inference-only';

export const SANDBOX_POLICIES: { key: string; label: string; description: string; policy: SandboxPolicy }[] = [
  {
    key:         'inference-only',
    label:       'Inference only',
    description: 'No internet access. The agent reaches its model through the Helix inference gateway, which needs no rule.',
    policy:      basePolicy({}),
  },
  {
    key:         'anthropic',
    label:       'Anthropic API',
    description: 'Adds api.anthropic.com for the Claude Code CLI and Python.',
    policy:      basePolicy({
      anthropic: {
        name:      'anthropic-api',
        endpoints: [{ host: 'api.anthropic.com', port: 443, enforcement: 'enforce' }],
        binaries:  [bin('claude'), bin('python')],
      },
    }),
  },
  {
    key:         'openai',
    label:       'OpenAI API',
    description: 'Adds api.openai.com for the Codex CLI and Python.',
    policy:      basePolicy({
      openai: {
        name:      'openai-api',
        endpoints: [{ host: 'api.openai.com', port: 443, enforcement: 'enforce' }],
        binaries:  [bin('codex'), bin('python')],
      },
    }),
  },
  {
    key:         'github-readonly',
    label:       'GitHub, read only',
    description: 'Adds GET and HEAD on api.github.com and raw.githubusercontent.com for Python and curl. Writes are blocked.',
    policy:      basePolicy({
      github: {
        name:      'github-readonly',
        endpoints: ['api.github.com', 'raw.githubusercontent.com'].map(host => ({
          host, port: 443, protocol: 'rest', enforcement: 'enforce', access: 'read-only',
        })),
        binaries: [bin('python'), bin('curl')],
      },
    }),
  },
  {
    // A raw tunnel (tls: skip): otherwise OpenShell terminates TLS and fails
    // to verify Rancher's self-signed certificate, so no read-only rule either.
    // allowed_ips lifts OpenShell's block on private addresses for this host.
    key:         'rancher',
    label:       'Rancher API (in-cluster)',
    description: 'Adds rancher.cattle-system:443, the Rancher Service in this cluster, for Python. Read-only access comes from the agent\'s Rancher token.',
    policy:      basePolicy({
      rancher: {
        name:      'rancher-api',
        endpoints: [{
          host: 'rancher.cattle-system', port: 443, tls: 'skip', enforcement: 'enforce', allowed_ips: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'],
        }],
        binaries: [bin('python')],
      },
    }),
  },
];

// ── Custom rules ────────────────────────────────────────────────────────────
// `any` is TCP passthrough (no TLS interception); the other two terminate TLS
// so OpenShell can filter HTTP methods

export type RuleAccess = 'any' | 'read-only' | 'read-write' | 'full';

export const RULE_ACCESS: { value: RuleAccess; label: string }[] = [
  { value: 'any', label: 'Any traffic' },
  { value: 'read-only', label: 'HTTP, read only' },
  { value: 'read-write', label: 'HTTP, no deletes' },
  { value: 'full', label: 'HTTP, all methods' },
];

export interface PolicyRule {
  host:     string;
  port:     number;
  access:   RuleAccess;
  binaries: string[]; // POLICY_BINARIES keys
}

/** A rule that is missing something, as a message, or null when it is complete. */
export function ruleProblem(r: PolicyRule): string | null {
  if (!/^[a-z0-9*]([a-z0-9.*-]*[a-z0-9])?$/i.test(r.host.trim())) return 'Enter a host name, such as api.example.com.';
  if (!Number.isInteger(r.port) || r.port < 1 || r.port > 65535) return 'The port must be between 1 and 65535.';
  if (!r.binaries.length) return 'Pick at least one program that may connect.';

  return null;
}

export function buildCustomPolicy(rules: PolicyRule[]): SandboxPolicy {
  return basePolicy(Object.fromEntries(rules.map((r, i) => {
    const host = r.host.trim().toLowerCase();

    return [`rule_${ i + 1 }`, {
      name:      `allow-${ host.replace(/[^a-z0-9]+/g, '-') }`,
      endpoints: [{
        host,
        port:        r.port,
        enforcement: 'enforce',
        ...(r.access === 'any' ? {} : { protocol: 'rest', access: r.access }),
      }],
      binaries: POLICY_BINARIES.filter(b => r.binaries.includes(b.key)).map(b => ({ path: b.path })),
    }];
  })));
}

/** The policy as the ethos fileset's policy.yaml. */
export function policyFile(policy: SandboxPolicy): { path: string; body: Blob } {
  return { path: POLICY_FILE, body: new Blob([yaml.dump(policy)], { type: 'application/yaml' }) };
}
