import { MANAGEMENT_CLUSTER } from '../config/suseai';

/**
 * A single call to a tenant's OpenAI-compatible endpoint, so the wizard can
 * prove the endpoint answers before the user leaves the page.
 *
 * The endpoint the controller reports is in-cluster DNS
 * ("http://token-factory-router.aif-operator:4000"), which a browser cannot
 * resolve — the request goes through Rancher's service proxy instead, the same
 * way operator-config.ts reaches the operator's own REST API.
 *
 * The key travels in `x-api-key`, not `Authorization`. Rancher authenticates
 * the proxy request itself off the session cookie and treats `Authorization`
 * as its own; sending the tenant key there would be rejected before it ever
 * reached LiteLLM. LiteLLM accepts either header and enforces both equally.
 */

export interface ChatMessage {
  role:    'user' | 'assistant';
  content: string;
}

export interface ChatReply {
  content: string;
  /** Present on every LiteLLM reply; the number that moves the tenant's quota. */
  totalTokens?: number;
}

/**
 * Rewrite an in-cluster endpoint URL as a Rancher service-proxy path.
 * Returns null when the URL is not the "<service>.<namespace>[:<port>]" shape,
 * which is the only shape the controller emits.
 */
export function routerProxyUrl(endpointUrl: string): string | null {
  const m = /^https?:\/\/([^.:/]+)\.([^.:/]+)(?::(\d+))?/.exec(endpointUrl.trim());
  if (!m) return null;
  const [, service, namespace, port = '80'] = m;
  return `/k8s/clusters/${ MANAGEMENT_CLUSTER }/api/v1/namespaces/${ namespace }/services/http:${ service }:${ port }/proxy`;
}

/**
 * Restate a gateway error in terms of what the operator actually controls.
 *
 * A blocked key is the one that matters. LiteLLM answers with "Update via
 * /key/unblock if you're an admin", which is the wrong instruction here: the
 * ApiKey controller pushes block/unblock on every reconcile from the CR, so an
 * unblock at the gateway is undone within the minute. The fix is always on the
 * CR side — the quota, the ModelAccessRule, or spec.revoked.
 */
function rewriteGatewayError(message: string): string {
  if (/key is blocked/i.test(message)) {
    return 'This key is blocked at the gateway. The operator blocks a key when its group\'s token quota is exhausted, when no ModelAccessRule grants the group a model, or when the key is revoked — unblocking at the gateway will not stick, because the controller re-applies the block from the ApiKey resource.';
  }
  return message;
}

export async function chatCompletion(
  endpointUrl: string,
  apiKey:      string,
  model:       string,
  messages:    ChatMessage[],
  maxTokens = 256,
): Promise<ChatReply> {
  const base = routerProxyUrl(endpointUrl);
  if (!base) throw new Error(`Cannot reach "${ endpointUrl }" from the browser.`);

  const res = await fetch(`${ base }/v1/chat/completions`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
    body:    JSON.stringify({ model, messages, max_tokens: maxTokens }),
  });

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    // LiteLLM nests its message; the k8s proxy returns a Status object instead.
    const message = body?.error?.message || body?.message || `Request failed: ${ res.status } ${ res.statusText }`;
    throw new Error(rewriteGatewayError(message));
  }

  const content = body?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new Error('The endpoint replied without a message.');
  return { content, totalTokens: body?.usage?.total_tokens };
}
