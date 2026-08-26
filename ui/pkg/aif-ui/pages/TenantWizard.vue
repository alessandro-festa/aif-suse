<template>
  <main class="main-layout">
    <div class="outlet">
      <a class="back-link" role="button" tabindex="0" @click="goBack" @keydown.enter="goBack">
        <i class="icon icon-chevron-left" /> Back to Model Tenants
      </a>

      <div v-if="loadingEdit" class="loading-state">
        <i class="icon icon-spinner icon-spin" aria-hidden="true" /> Loading tenant…
      </div>

      <section v-else class="card wizard">
        <h2>{{ isEdit ? `Edit tenant — ${ displayName || tenantName }` : 'Create Tenant' }}</h2>

        <ol class="steps">
          <li
            v-for="(s, i) in WIZARD_STEPS"
            :key="s"
            :class="['step', { active: i === currentStep, done: i < currentStep, upcoming: i > currentStep }]"
          >
            <span class="step-num">{{ i + 1 }}</span> {{ s }}
          </li>
        </ol>

        <!-- Step 0 · Tenant -->
        <div v-show="currentStep === 0">
          <h3 class="step-heading">Step 1 · Tenant</h3>
          <p class="step-hint">Who this tenant is, and who gets charged for what it consumes.</p>

          <div class="form-grid">
            <label class="field">
              <span class="field-label">Tenant name</span>
              <input type="text" v-model="tenantName" class="form-control" :disabled="isEdit" placeholder="acme" />
              <span class="field-hint">Lowercase letters, digits and dashes. Cannot be changed later.</span>
            </label>
            <label class="field">
              <span class="field-label">Display name</span>
              <input type="text" v-model="displayName" class="form-control" placeholder="Acme Corporation" />
            </label>
            <label class="field span2">
              <span class="field-label">Description</span>
              <input type="text" v-model="description" class="form-control" placeholder="Chat assistants for the retail apps" />
            </label>
            <label class="field">
              <span class="field-label">Cost centre</span>
              <input type="text" v-model="costCentre" class="form-control" placeholder="CC-4711" />
            </label>
            <label class="field">
              <span class="field-label">Billing reference</span>
              <input type="text" v-model="billingRef" class="form-control" placeholder="SUB-2026-0042" />
            </label>
            <label class="field">
              <span class="field-label">Namespace</span>
              <input type="text" v-model="namespace" class="form-control" :placeholder="defaultNamespace" />
              <span class="field-hint">The tenant's isolation boundary on every target cluster. Defaults to {{ defaultNamespace }}.</span>
            </label>
          </div>

          <div v-if="stepErrors.tenant.length" class="banner bg-warning">
            <ul class="err-list"><li v-for="(e, i) in stepErrors.tenant" :key="i">{{ e }}</li></ul>
          </div>
        </div>

        <!-- Step 1 · Placement -->
        <div v-show="currentStep === 1">
          <h3 class="step-heading">Step 2 · Placement</h3>
          <p class="step-hint">Pick every cluster this tenant should be served from.</p>

          <div v-if="clustersLoading" class="loading-state">
            <i class="icon icon-spinner icon-spin" aria-hidden="true" /> Detecting cluster GPUs…
          </div>
          <div v-else-if="clusterError" class="banner bg-error">{{ clusterError }}</div>
          <div v-else class="cluster-list">
            <label v-for="c in clusters" :key="c.id" :class="['cluster-row', { selected: targetClusters.includes(c.id) }]">
              <input type="checkbox" :value="c.id" v-model="targetClusters" />
              <div class="cluster-main">
                <div class="cluster-name">{{ c.name }}</div>
                <div class="cluster-gpu">
                  <template v-if="c.gpu.hasGpu">
                    GPU: {{ c.gpu.families.length ? c.gpu.families.join(', ') : c.gpu.products.join(', ') }}
                    <span v-if="c.gpu.totalGpuCount"> · {{ c.gpu.totalGpuCount }} GPU(s)</span>
                  </template>
                  <template v-else>No NVIDIA GPU detected</template>
                </div>
              </div>
            </label>
            <div v-if="!clusters.length" class="empty-inline">No ready clusters found.</div>
          </div>

          <div class="form-grid">
            <label class="field">
              <span class="field-label">Nodes per cluster</span>
              <input type="number" min="1" v-model.number="nodesPerCluster" class="form-control" />
              <span class="field-hint">
                Every node is a full replica of every model. On small workers only one may fit —
                the rest stay Pending on insufficient CPU or memory.
              </span>
            </label>
            <label class="field">
              <span class="field-label">GPUs per node</span>
              <input type="number" min="1" v-model.number="gpuPerNode" class="form-control" :disabled="!anyGpuCluster" />
              <span v-if="!anyGpuCluster" class="field-hint">
                No selected cluster reports an NVIDIA GPU — only CPU engines can be placed here.
              </span>
            </label>
          </div>
        </div>

        <!-- Step 2 · Access & quota -->
        <div v-show="currentStep === 2">
          <h3 class="step-heading">Step 3 · Access &amp; quota</h3>
          <p class="step-hint">Which groups may use this tenant's models, and their token quota.</p>

          <div v-for="(rule, i) in rules" :key="i" class="rule-row">
            <div class="form-grid">
              <label class="field">
                <span class="field-label">Group</span>
                <select v-model="rule.groupName" class="form-control">
                  <option value="">New group…</option>
                  <option v-for="g in existingGroups" :key="g" :value="g">{{ g }}</option>
                </select>
              </label>
              <label v-if="!existingGroups.includes(rule.groupName)" class="field span2">
                <span class="field-label">New group name</span>
                <input type="text" v-model="rule.newGroupName" class="form-control" placeholder="ml-team" />
              </label>
              <label v-if="!existingGroups.includes(rule.groupName)" class="field span2">
                <span class="field-label">Members (comma-separated emails/IDs)</span>
                <input type="text" v-model="rule.membersText" class="form-control" placeholder="alice@example.com, bob@example.com" />
              </label>
              <label class="field">
                <span class="field-label">Token quota</span>
                <input type="number" min="0" v-model.number="rule.quotaLimitTokens" class="form-control" placeholder="3000000" />
              </label>
              <label class="field">
                <span class="field-label">Window</span>
                <select v-model="rule.quotaWindow" class="form-control">
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                </select>
              </label>
            </div>
            <button v-if="rules.length > 1" class="btn btn-sm role-secondary remove-rule" type="button" @click="removeRule(i)">Remove</button>
          </div>
          <button class="btn btn-sm role-secondary" type="button" @click="addRule">+ Add another group</button>
        </div>

        <!-- Step 3 · Models -->
        <div v-show="currentStep === 3">
          <h3 class="step-heading">Step 4 · Models</h3>
          <p class="step-hint">
            Every model this tenant exposes. Each carries its own engine and its own clusters, so a
            GPU vLLM model and a CPU llama.cpp model can live side by side in one tenant.
          </p>

          <span class="field-label">Add a model from</span>
          <div class="engine-row-list">
            <label v-for="s in MODEL_SOURCES" :key="s.value" :class="['engine-row', { selected: addSource === s.value }]">
              <input type="radio" name="model-source" :value="s.value" v-model="addSource" />
              <div class="model-main">
                <div class="model-name">{{ s.label }}</div>
                <div class="model-meta">{{ s.hint }}</div>
              </div>
            </label>
          </div>

          <div class="form-grid filter-grid">
            <label v-if="addSource === 'catalog'" class="field">
              <span class="field-label">vLLM build</span>
              <select v-model="catalogEngine" class="form-control">
                <option value="upstream-vllm">Upstream vLLM</option>
                <option value="suse-vllm">SUSE vLLM</option>
              </select>
            </label>
            <label class="field">
              <span class="field-label">{{ addSource === 'catalog' ? 'Filter the catalog' : 'Search HuggingFace' }}</span>
              <input
                type="search"
                v-model="modelQuery"
                class="form-control"
                :placeholder="addSource === 'catalog' ? 'qwen' : 'qwen2.5 0.5b'"
              />
            </label>
            <label class="field">
              <span class="field-label">Publisher</span>
              <select v-model="publisherFilter" class="form-control">
                <option value="">All publishers ({{ publishers.length }})</option>
                <option v-for="p in publishers" :key="p" :value="p">{{ p }}</option>
              </select>
            </label>
          </div>

          <div v-if="modelsLoading || searching" class="loading-state">
            <i class="icon icon-spinner icon-spin" aria-hidden="true" /> {{ searching ? 'Searching HuggingFace…' : 'Loading model catalog…' }}
          </div>
          <div v-else class="model-list scroll-list">
            <label
              v-for="m in browseChoices"
              :key="m.id"
              :class="['model-row', { selected: isSelected(m.id) }]"
            >
              <input type="checkbox" :checked="isSelected(m.id)" @change="toggleModel(m.id)" />
              <div class="model-main">
                <div class="model-name">{{ m.title }}</div>
                <div class="model-meta">{{ m.meta }}</div>
              </div>
            </label>
            <div v-if="!browseChoices.length" class="empty-inline">
              {{ addSource === 'gguf' && !modelQuery.trim() ? 'Type to search HuggingFace for GGUF repositories.' : 'No models match.' }}
            </div>
          </div>

          <div v-if="selectedModels.length" class="selected-models">
            <span class="field-label">Selected models — in reply order</span>
            <p class="field-hint">
              Reply order is which model answers first if more than one can serve a request. It is
              recorded as each deployment's priority for the meta-gateway; AIBrix itself has no
              concept of trying one model before another.
            </p>
            <div v-for="(m, i) in selectedModels" :key="m.modelId" class="selected-model">
              <div class="sm-head">
                <span class="reorder-rank">{{ i + 1 }}</span>
                <span class="sm-name">{{ modelTitle(m.modelId) }}</span>
                <span class="sm-engine">{{ ENGINE_LABELS[m.engine] }}</span>
                <span class="reorder-actions">
                  <button type="button" class="btn btn-sm role-secondary" :disabled="i === 0" @click="moveModelPriority(i, -1)" aria-label="Move up">
                    <i class="icon icon-chevron-up" aria-hidden="true" />
                  </button>
                  <button type="button" class="btn btn-sm role-secondary" :disabled="i === selectedModels.length - 1" @click="moveModelPriority(i, 1)" aria-label="Move down">
                    <i class="icon icon-chevron-down" aria-hidden="true" />
                  </button>
                  <button type="button" class="btn btn-sm role-secondary" @click="toggleModel(m.modelId)">Remove</button>
                </span>
              </div>

              <div class="form-grid sm-body">
                <label v-if="m.engine === 'llamacpp'" class="field">
                  <span class="field-label">Quantisation</span>
                  <select v-model="m.quant" class="form-control" :disabled="m.quants === undefined">
                    <option value="">
                      {{ m.quants === undefined ? 'Reading the repository…' : (m.quants === null ? 'llama.cpp default (Q4_K_M)' : 'Choose one…') }}
                    </option>
                    <option v-for="q in (m.quants || [])" :key="q" :value="q">{{ q }}</option>
                  </select>
                  <span class="field-hint">
                    Which GGUF build llama.cpp downloads. Smaller quants trade quality for memory
                    and speed — Q4_K_M is the usual choice.
                  </span>
                </label>
                <div class="field span2">
                  <span class="field-label">Clusters</span>
                  <div class="sm-clusters">
                    <label v-for="id in targetClusters" :key="id" class="sm-cluster">
                      <input type="checkbox" :value="id" v-model="m.targetClusters" />
                      {{ clusterName(id) }}
                    </label>
                  </div>
                  <span class="field-hint">
                    Which of the tenant's clusters serve this model.
                  </span>
                </div>
              </div>

              <div v-for="(w, wi) in modelWarnings(m)" :key="wi" class="banner bg-warning">
                <i class="icon icon-warning" aria-hidden="true" /> <span>{{ w }}</span>
              </div>
            </div>
          </div>

          <div v-if="selectedModels.length" class="access-matrix">
            <span class="field-label">Access — which group can call which model</span>
            <p class="field-hint">Not every group needs every model; uncheck to restrict.</p>
            <table class="access-table">
              <thead>
                <tr>
                  <th>Group</th>
                  <th v-for="m in selectedModels" :key="m.modelId">{{ modelTitle(m.modelId) }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(rule, i) in rules" :key="i">
                  <td>{{ rule.groupName || rule.newGroupName || `Group ${ i + 1 }` }}</td>
                  <td v-for="m in selectedModels" :key="m.modelId" class="text-center">
                    <input type="checkbox" :value="m.modelId" v-model="rule.modelIds" />
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <!-- vLLM tuning stays tenant-wide: it applies to the vLLM models only, and
               the operator ignores it on the llama.cpp path. -->
          <div class="form-grid engine-grid">
            <template v-if="hasVllmModel">
              <label class="field">
                <span class="field-label">vLLM version</span>
                <input type="text" v-model="engineVersion" class="form-control" placeholder="v0.7.1" />
              </label>
              <label class="field">
                <span class="field-label">Precision</span>
                <select v-model="precision" class="form-control">
                  <option value="bf16">BF16</option>
                  <option value="fp16">FP16</option>
                  <option value="fp8">FP8</option>
                </select>
              </label>
            </template>
            <label class="field">
              <span class="field-label">Max model length</span>
              <input type="number" min="1" v-model.number="maxModelLen" class="form-control" />
            </label>
            <label v-if="hasVllmModel" class="field">
              <span class="field-label">GPU memory utilization</span>
              <input type="number" min="0.1" max="1" step="0.05" v-model.number="gpuMemoryUtilization" class="form-control" />
            </label>
          </div>

          <div v-if="stepErrors.models.length" class="banner bg-warning">
            <ul class="err-list"><li v-for="(e, i) in stepErrors.models" :key="i">{{ e }}</li></ul>
          </div>
        </div>

        <!-- Step 4 · Guardrails -->
        <div v-show="currentStep === 4">
          <h3 class="step-heading">Step 5 · Guardrails</h3>
          <p class="step-hint">
            Placeholder for now — no enforcement engine exists yet; this just records the policy
            to reference later.
          </p>
          <div class="form-grid">
            <label class="field">
              <span class="field-label">Guardrail policy</span>
              <select v-model="guardrailChoice" class="form-control">
                <option value="none">None</option>
                <option value="new">New policy…</option>
                <option v-for="g in existingGuardrails" :key="g" :value="g">{{ g }}</option>
              </select>
            </label>
            <label v-if="guardrailChoice === 'new'" class="field">
              <span class="field-label">New policy name</span>
              <input type="text" v-model="newGuardrailName" class="form-control" placeholder="default-guardrail" />
            </label>
          </div>
        </div>

        <!-- Step 5 · Review -->
        <div v-show="currentStep === 5">
          <h3 class="step-heading">Step 6 · Review</h3>

          <div class="spec-grid review-grid">
            <div class="spec"><span class="spec-label">Tenant</span><span>{{ displayName || tenantName }} ({{ tenantName }})</span></div>
            <div class="spec"><span class="spec-label">Billing</span><span>{{ [costCentre, billingRef].filter(Boolean).join(' · ') || '—' }}</span></div>
            <div class="spec"><span class="spec-label">Namespace</span><span>{{ namespace || defaultNamespace }}</span></div>
            <div class="spec"><span class="spec-label">Clusters</span><span>{{ targetClusters.join(', ') || '—' }}</span></div>
            <div class="spec"><span class="spec-label">Nodes × GPUs</span><span>{{ nodesPerCluster }} × {{ anyGpuCluster ? gpuPerNode : '— (CPU)' }}</span></div>
            <div class="spec"><span class="spec-label">Groups</span><span>{{ rules.map(r => r.groupName || r.newGroupName).join(', ') || '—' }}</span></div>
            <div class="spec"><span class="spec-label">Guardrail</span><span>{{ guardrailChoice === 'none' ? '—' : (guardrailChoice === 'new' ? newGuardrailName : guardrailChoice) }}</span></div>
            <div class="spec span-all">
              <span class="spec-label">Models (reply order)</span>
              <span v-if="!selectedModels.length">—</span>
              <ol v-else class="review-models">
                <li v-for="m in selectedModels" :key="m.modelId">
                  {{ modelTitle(m.modelId) }} — {{ ENGINE_LABELS[m.engine] }}<template v-if="m.quant"> · {{ m.quant }}</template>
                  · {{ m.targetClusters.map(clusterName).join(', ') }}
                </li>
              </ol>
            </div>
          </div>

          <div v-if="reviewErrors.length" class="banner bg-warning">
            <ul class="err-list"><li v-for="(e, i) in reviewErrors" :key="i">{{ e }}</li></ul>
          </div>

          <!-- Advisory, so Deploy stays enabled — see modelWarnings for why these
               are not treated as errors. -->
          <div v-if="placementWarnings.length" class="banner bg-warning">
            <div>
              <strong>This will deploy, but some models may never start:</strong>
              <ul class="err-list"><li v-for="(w, i) in placementWarnings" :key="i">{{ w }}</li></ul>
            </div>
          </div>

          <div v-if="deploying || (deployMsg && !deployDone && !deployError)" class="banner bg-info">
            <i class="icon icon-spinner icon-spin" aria-hidden="true" /> <span>{{ deployMsg }}</span>
          </div>
          <div v-if="deployError" class="banner bg-error">
            <i class="icon icon-error" aria-hidden="true" /> <span>{{ deployError }}</span>
          </div>
          <div v-if="deployDone && !deployError" class="banner bg-success">
            <i class="icon icon-checkmark" aria-hidden="true" />
            <span>Tenant <strong>{{ tenantName }}</strong> {{ isEdit ? 'updated' : 'created' }}. Continue to issue an API key.</span>
          </div>
        </div>

        <!-- Step 6 · Endpoint -->
        <div v-show="currentStep === 6">
          <h3 class="step-heading">Step 7 · Endpoint</h3>
          <p class="step-hint">
            One OpenAI-compatible endpoint per tenant. Keys are issued per group and shown once —
            the operator only ever stores their hash.
          </p>

          <div class="spec-grid review-grid">
            <div class="spec span-all">
              <span class="spec-label">Endpoint</span>
              <div class="endpoint-pick">
                <label class="endpoint-opt">
                  <input v-model="endpointView" type="radio" value="internal" />
                  <span>Internal <em>from inside the cluster</em></span>
                </label>
                <label class="endpoint-opt" :class="{ disabled: !externalEndpointUrl }">
                  <input v-model="endpointView" type="radio" value="external" :disabled="!externalEndpointUrl" />
                  <span>External <em>from outside the cluster</em></span>
                </label>
              </div>
              <div class="endpoint-line">
                <span class="endpoint-url">{{ shownEndpoint || 'Waiting for the controller to report it…' }}</span>
                <button v-if="shownEndpoint" class="btn btn-sm role-secondary" type="button" @click="copyEndpoint">
                  {{ copiedEndpoint ? 'Copied' : 'Copy' }}
                </button>
              </div>
              <!-- Not published is the default, so say what to do about it
                   rather than showing an empty option with no explanation.
                   The router has no settings screen yet; it is configured on
                   the Settings resource, the same way its secrets are. -->
              <p v-if="!externalEndpointUrl" class="field-hint">
                The router is not reachable from outside the cluster. Set
                <code>spec.tokenFactory.router.serviceType</code> to <code>LoadBalancer</code>, or
                <code>publicUrl</code> to the address that fronts it, on the Settings resource.
              </p>
            </div>
            <div v-if="tenantPhase" class="spec">
              <span class="spec-label">Status</span>
              <span :class="['badge', 'badge-' + tenantPhase.toLowerCase()]">{{ tenantPhase }}</span>
            </div>
          </div>

          <!-- Each model comes up on its own schedule, so the rollup phase
               alone does not say which one is still pulling its weights. -->
          <ul v-if="modelStatuses.length" class="model-status-list">
            <li v-for="m in modelStatuses" :key="m.modelId">
              <span :class="['badge', 'badge-' + (m.phase || 'pending').toLowerCase()]">{{ m.phase || 'Pending' }}</span>
              <span class="ms-name">{{ m.modelId }}</span>
              <span v-if="m.phase !== 'Running'" class="ms-hint">downloading weights and starting…</span>
            </li>
          </ul>

          <button class="btn btn-sm role-secondary" type="button" :disabled="refreshingStatus" @click="refreshStatus">
            <i v-if="refreshingStatus" class="icon icon-spinner icon-spin" aria-hidden="true" /> Refresh
          </button>

          <div class="key-issue">
            <span class="field-label">Issue an API key</span>
            <p class="field-hint">
              A key authenticates as one group, and reaches exactly the models that group's rule
              grants it.
            </p>
            <div class="form-grid">
              <label class="field">
                <span class="field-label">Group</span>
                <select v-model="keyGroup" class="form-control">
                  <option v-for="g in tenantGroups" :key="g" :value="g">{{ g }}</option>
                </select>
              </label>
              <label class="field">
                <span class="field-label">Key name</span>
                <input type="text" v-model="keyName" class="form-control" placeholder="acme-prod" />
              </label>
            </div>
            <button class="btn role-primary" type="button" :disabled="!canIssueKey || issuingKey" @click="doIssueKey">
              <i v-if="issuingKey" class="icon icon-spinner icon-spin" aria-hidden="true" />
              {{ issuingKey ? 'Issuing…' : 'Issue key' }}
            </button>

            <div v-if="keyError" class="banner bg-error">
              <i class="icon icon-error" aria-hidden="true" /> <span>{{ keyError }}</span>
            </div>
            <div v-if="issuedKey" class="banner bg-success issued-key">
              <div>
                <strong>Copy this key now — it is never shown again.</strong>
                <code>{{ issuedKey }}</code>
              </div>
            </div>
          </div>

          <div v-if="existingKeys.length" class="existing-keys">
            <span class="field-label">Keys already issued for this tenant</span>
            <p class="field-hint">
              Revoking refuses the key at the gateway but keeps the record of it, and can be
              undone. Deleting destroys the key and its stored hash for good.
            </p>
            <ul class="key-list">
              <li v-for="k in existingKeys" :key="k.metadata.name">
                <span :class="['badge', keyState(k).cls]">{{ keyState(k).label }}</span>
                <span class="key-name">{{ k.metadata.name }}</span>
                <span v-if="k.spec.groupRef" class="key-group">{{ k.spec.groupRef }}</span>
                <span class="key-actions">
                  <button
                    class="btn btn-sm role-secondary"
                    type="button"
                    :disabled="!!keyBusy"
                    @click="toggleKeyRevoked(k)"
                  >
                    {{ k.spec.revoked ? 'Restore' : 'Revoke' }}
                  </button>
                  <button class="btn btn-sm role-secondary" type="button" :disabled="!!keyBusy" @click="removeKey(k)">
                    Delete
                  </button>
                  <i v-if="keyBusy === k.metadata.name" class="icon icon-spinner icon-spin" aria-hidden="true" />
                </span>
              </li>
            </ul>
          </div>

          <div class="chat-test">
            <span class="field-label">Try the endpoint</span>
            <p class="field-hint">
              One real request through this tenant's endpoint, authenticated as the key below and
              counted against its group's quota — the quickest proof the whole path works.
            </p>

            <div v-if="chatBlocker" class="banner bg-warning">
              <i class="icon icon-info" aria-hidden="true" /> <span>{{ chatBlocker }}</span>
            </div>
            <div v-for="(w, wi) in quotaWarnings" :key="wi" class="banner bg-warning">
              <i class="icon icon-warning" aria-hidden="true" /> <span>{{ w }}</span>
            </div>

            <div class="form-grid">
              <label class="field">
                <span class="field-label">Model</span>
                <select v-model="chatModel" class="form-control">
                  <option v-for="m in selectedModels" :key="m.modelId" :value="m.modelId">
                    {{ m.modelId }}{{ modelPhase(m.modelId) && modelPhase(m.modelId) !== 'Running' ? ` — ${ modelPhase(m.modelId) }` : '' }}
                  </option>
                </select>
              </label>
              <label class="field">
                <span class="field-label">API key</span>
                <input type="password" v-model="chatKey" class="form-control" placeholder="sk-…" />
                <span class="field-hint">Filled in automatically by the key you just issued; an existing key can be pasted.</span>
              </label>
            </div>

            <div v-if="chatLog.length || chatting" class="chat-log">
              <div v-for="(msg, i) in chatLog" :key="i" :class="['chat-msg', msg.role]">
                <span class="chat-role">{{ msg.role === 'user' ? 'You' : 'Model' }}</span>
                <span class="chat-text">{{ msg.content }}</span>
              </div>
              <div v-if="chatting" class="chat-msg assistant pending">
                <span class="chat-role">Model</span>
                <span class="chat-text">
                  <i class="icon icon-spinner icon-spin" aria-hidden="true" />
                  Generating a reply… {{ chatElapsed }}s
                  <em v-if="chatElapsed >= 20">a CPU model takes its time on the first request</em>
                </span>
              </div>
            </div>

            <label class="field">
              <span class="field-label">Message</span>
              <textarea
                v-model="chatInput"
                class="form-control chat-input"
                rows="2"
                placeholder="In one sentence: what is SUSE Linux?"
                @keydown.enter.exact.prevent="doChat"
              />
            </label>
            <div class="chat-actions">
              <button class="btn role-primary" type="button" :disabled="!canChat || chatting" @click="doChat">
                <i v-if="chatting" class="icon icon-spinner icon-spin" aria-hidden="true" />
                {{ chatting ? 'Waiting…' : 'Send' }}
              </button>
              <button v-if="chatLog.length" class="btn role-secondary" type="button" @click="chatLog = []">Clear</button>
              <span v-if="chatTokens" class="chat-tokens">{{ chatTokens }} tokens used</span>
            </div>

            <div v-if="chatError" class="banner bg-error">
              <i class="icon icon-error" aria-hidden="true" /> <span>{{ chatError }}</span>
            </div>
          </div>
        </div>

        <!-- Footer -->
        <div class="wizard-footer">
          <div class="footer-left">
            <button class="btn role-secondary" type="button" @click="goBack">{{ deployDone ? 'Close' : 'Cancel' }}</button>
            <button v-if="currentStep > 0" class="btn role-secondary" type="button" @click="back">Back</button>
          </div>
          <div class="footer-right">
            <button v-if="currentStep < REVIEW_STEP" class="btn role-primary" type="button" :disabled="!canAdvance" @click="next">
              Next
            </button>
            <button
              v-if="currentStep === REVIEW_STEP"
              class="btn role-primary"
              type="button"
              :disabled="!canDeploy || deploying"
              @click="doDeploy"
            >
              <i v-if="deploying" class="icon icon-spinner icon-spin" aria-hidden="true" />
              {{ deploying ? 'Saving…' : (deployDone ? 'Continue' : (isEdit ? 'Save' : 'Deploy')) }}
            </button>
            <!-- The endpoint step is the last one, so there is nothing to advance to;
                 without this the footer would just be empty and the wizard unfinished. -->
            <button v-if="currentStep === ENDPOINT_STEP" class="btn role-primary" type="button" @click="goBack">
              Finish
            </button>
          </div>
        </div>
      </section>
    </div>
  </main>
</template>

<script lang="ts">
import { defineComponent, computed, getCurrentInstance, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import type { ModelCatalogEntry } from '../types/model-catalog';
import { fetchModelsCatalog } from '../services/models-catalog';
import { getClusterGpuInfo, type ClusterGpuInfo } from '../services/cluster-gpu';
import { ClusterService } from '../services/cluster-service';
import {
  listGroups, listGuardrailPolicies, getAITenant, issueApiKey,
  listApiKeys, setApiKeyRevoked, deleteApiKey,
} from '../utils/operator-api';
import { saveTenant, getTenant, type TenantRuleInput, type TenantModelInput } from '../services/tenant';
import { searchHfModels, fetchGgufQuants } from '../services/hf-search';
import { chatCompletion, type ChatMessage } from '../services/tenant-chat';
import type { TokenFactoryEngine, TokenQuotaWindow, ApiKey } from '../types/token-factory-types';
import type { AITenantModelStatus, AITenantGroupUsage } from '../types/tenant-types';

const WIZARD_STEPS = ['Tenant', 'Placement', 'Access & quota', 'Models', 'Guardrails', 'Review', 'Endpoint'];
// The endpoint step comes after the save on purpose: a key can only be issued
// once the tenant's ModelAccessRules exist, or the operator refuses to mint one
// (a key with no model access is useless and, to the gateway, unrestricted).
const REVIEW_STEP = 5;
const ENDPOINT_STEP = 6;

const ENGINE_LABELS: Record<TokenFactoryEngine, string> = {
  'upstream-vllm': 'Upstream vLLM',
  'suse-vllm':     'SUSE vLLM',
  llamacpp:        'llama.cpp',
};

// The source picks the engine, not the other way round, because the two engines
// load different artefacts and neither list can serve the other: the Models
// catalog is safetensors, which llama.cpp cannot read, and a GGUF repository is
// usually republished under a different owner, so no naming rule finds it from
// a catalog entry. Making the source the choice also removes the failure the
// old tenant-wide radio allowed — picking llama.cpp and then a safetensors repo.
const MODEL_SOURCES: { value: 'catalog' | 'gguf'; label: string; hint: string }[] = [
  { value: 'catalog', label: 'Models catalog', hint: 'vLLM · GPU · the same list as the Models menu' },
  { value: 'gguf', label: 'HuggingFace GGUF search', hint: 'llama.cpp · CPU only · quantised weights' },
];

// Long enough that a typed word is one request, short enough to feel live.
const SEARCH_DEBOUNCE_MS = 300;

interface RuleRow {
  groupName: string;
  newGroupName: string;
  membersText: string;
  /** Subset of the tenant's selected models this group may call. */
  modelIds: string[];
  quotaLimitTokens?: number;
  quotaWindow: TokenQuotaWindow;
}

interface ClusterRow {
  id: string;
  name: string;
  gpu: ClusterGpuInfo;
}

interface ModelRow {
  modelId: string;
  engine: TokenFactoryEngine;
  /** llamacpp only; "" means llama.cpp's own default. */
  quant: string;
  /**
   * The quants the repo publishes. `undefined` while the lookup is in flight,
   * `null` when HuggingFace could not be reached — which is not the same as an
   * empty list, the one case where the repo genuinely cannot be served.
   */
  quants?: string[] | null;
  targetClusters: string[];
}

function newRuleRow(): RuleRow {
  return { groupName: '', newGroupName: '', membersText: '', modelIds: [], quotaWindow: 'weekly' };
}

export default defineComponent({
  name: 'SuseAITenantWizard',

  setup() {
    const vm = getCurrentInstance();
    const $router = (vm as any)?.proxy?.$router;
    const $store = (vm as any)?.proxy?.$store;
    const route = (vm as any)?.proxy?.$route;
    const currentClusterId = (route?.params?.cluster as string) || 'local';
    const editingTenantName = (route?.query?.tenant as string) || '';
    const isEdit = !!editingTenantName;

    const loadingEdit = ref(isEdit);
    const currentStep = ref(0);

    // Step 0 · Tenant
    const tenantName = ref('');
    const displayName = ref('');
    const description = ref('');
    const costCentre = ref('');
    const billingRef = ref('');
    const namespace = ref('');
    const defaultNamespace = computed(() => `tenant-${ tenantName.value || '<name>' }`);

    // Step 1 · Placement
    const clustersLoading = ref(false);
    const clusterError = ref<string | null>(null);
    const clusters = ref<ClusterRow[]>([]);
    const targetClusters = ref<string[]>([]);
    const nodesPerCluster = ref(2);
    const gpuPerNode = ref(1);
    // GPUs per node is meaningless — and unsatisfiable — unless at least one
    // chosen cluster actually reports an NVIDIA GPU.
    const anyGpuCluster = computed(() =>
      clusters.value.some(c => targetClusters.value.includes(c.id) && c.gpu.hasGpu));

    // Step 2 · Access & quota
    const rules = reactive<RuleRow[]>([newRuleRow()]);
    const existingGroups = ref<string[]>([]);
    const addRule = () => rules.push(newRuleRow());
    const removeRule = (i: number) => { if (rules.length > 1) rules.splice(i, 1); };

    // Step 3 · Models
    const modelsLoading = ref(false);
    const models = ref<ModelCatalogEntry[]>([]);
    const selectedModels = reactive<ModelRow[]>([]);
    const engineVersion = ref('');
    const hasVllmModel = computed(() => selectedModels.some(m => m.engine !== 'llamacpp'));

    const addSource = ref<'catalog' | 'gguf'>('catalog');
    const catalogEngine = ref<TokenFactoryEngine>('upstream-vllm');
    const modelQuery = ref('');
    const publisherFilter = ref('');
    const searching = ref(false);
    const hfResults = ref<{ id: string; downloads: number; likes: number; pipelineTag?: string }[]>([]);

    // The list before the publisher filter, so the filter's own options can be
    // derived from it without the filter narrowing its own choices to one.
    const browseAll = computed<{ id: string; title: string; publisher: string; meta: string }[]>(() => {
      if (addSource.value === 'gguf') {
        return hfResults.value.map(h => ({
          id:        h.id,
          title:     h.id,
          publisher: h.id.split('/')[0],
          meta:      [h.pipelineTag, `${ h.downloads.toLocaleString() } downloads`, `${ h.likes } likes`].filter(Boolean).join(' · '),
        }));
      }
      const q = modelQuery.value.trim().toLowerCase();
      return models.value
        .filter(m => !q || `${ m.title } ${ m.id }`.toLowerCase().includes(q))
        .map(m => ({
          id:        m.id,
          title:     m.title,
          publisher: m.provider,
          meta:      `${ m.provider } · ${ m.parameterCount } · ${ m.id }`,
        }));
    });

    const publishers = computed<string[]>(() =>
      [...new Set(browseAll.value.map(m => m.publisher).filter(Boolean))].sort());

    const browseChoices = computed(() =>
      (publisherFilter.value ? browseAll.value.filter(m => m.publisher === publisherFilter.value) : browseAll.value));

    const precision = ref('bf16');
    const maxModelLen = ref(4096);
    const gpuMemoryUtilization = ref(0.9);
    const modelTitle = (id: string): string => models.value.find(m => m.id === id)?.title || id;
    const clusterName = (id: string): string => clusters.value.find(c => c.id === id)?.name || id;

    const isSelected = (id: string): boolean => selectedModels.some(m => m.modelId === id);

    /**
     * Why a model and its clusters do not fit each other. Advisory, never
     * blocking: GPU detection reads node labels, so a cluster whose GPU
     * operator has not finished labelling looks CPU-only and a hard block
     * would be wrong. The costly mistake is the first case — vLLM never
     * schedules without GPUs and the tenant just sits Pending with nothing
     * in its status saying why.
     */
    const modelWarnings = (m: ModelRow): string[] => {
      const warn: string[] = [];
      const named = (ids: string[]) => ids.map(clusterName).join(', ');
      const gpuless = m.targetClusters.filter(id => clusters.value.some(c => c.id === id && !c.gpu.hasGpu));
      const gpuful = m.targetClusters.filter(id => clusters.value.some(c => c.id === id && c.gpu.hasGpu));
      if (m.engine !== 'llamacpp' && gpuless.length) {
        warn.push(`${ ENGINE_LABELS[m.engine] } needs GPUs, and ${ named(gpuless) } reports none — this model will stay Pending there. Serve it with llama.cpp, or pick a GPU cluster.`);
      }
      if (m.engine === 'llamacpp' && gpuful.length) {
        warn.push(`llama.cpp serves on CPU, so the GPUs on ${ named(gpuful) } stay idle.`);
      }
      return warn;
    };

    const placementWarnings = computed<string[]>(() =>
      selectedModels.flatMap(m => modelWarnings(m).map(w => `${ modelTitle(m.modelId) }: ${ w }`)));

    const toggleModel = async (id: string) => {
      const i = selectedModels.findIndex(m => m.modelId === id);
      if (i >= 0) {
        selectedModels.splice(i, 1);
        return;
      }
      const row: ModelRow = {
        modelId:        id,
        engine:         addSource.value === 'gguf' ? 'llamacpp' : catalogEngine.value,
        quant:          '',
        targetClusters: targetClusters.value.slice(),
      };
      // Write the quants back through the array, not through `row`: push stores
      // the raw object, and mutating that copy would never reach the template.
      const stored = selectedModels[selectedModels.push(row) - 1];
      if (stored.engine === 'llamacpp') stored.quants = await fetchGgufQuants(id);
    };

    const moveModelPriority = (index: number, delta: number) => {
      const target = index + delta;
      if (target < 0 || target >= selectedModels.length) return;
      const [row] = selectedModels.splice(index, 1);
      selectedModels.splice(target, 0, row);
    };

    // Debounce so a typed word costs one search, not one per keystroke. Only
    // the GGUF source searches the Hub; the catalog filters client-side.
    let searchTimer: any = null;
    watch([modelQuery, addSource], () => {
      if (searchTimer) clearTimeout(searchTimer);
      publisherFilter.value = '';
      const q = modelQuery.value.trim();
      if (addSource.value !== 'gguf' || !q) {
        hfResults.value = [];
        searching.value = false;
        return;
      }
      searching.value = true;
      searchTimer = setTimeout(async () => {
        const results = await searchHfModels(q, 'llamacpp');
        // Drop a reply the user has already navigated past.
        if (modelQuery.value.trim() !== q || addSource.value !== 'gguf') return;
        hfResults.value = results;
        searching.value = false;
      }, SEARCH_DEBOUNCE_MS);
    });

    // A cluster dropped from the placement must not linger in a model's
    // narrowing — the operator rejects a model targeting a cluster the tenant
    // was never granted. A row emptied that way falls back to the whole
    // placement rather than becoming silently unservable.
    watch(targetClusters, (next) => {
      for (const m of selectedModels) {
        m.targetClusters = m.targetClusters.filter(id => next.includes(id));
        if (!m.targetClusters.length) m.targetClusters = next.slice();
      }
    });

    // Keep each rule's access list in sync with the tenant's model selection:
    // a newly-added model defaults to granted for every existing rule (the
    // common case — most groups get most models); a removed model is dropped
    // from every rule so stale ids never linger in a ModelAccessRule. Wired up
    // only after initial load (see onMounted) so it never overwrites the
    // per-rule access an edit loaded from the existing tenant.
    const syncRuleAccessOnModelChange = () => {
      watch(() => selectedModels.map(m => m.modelId), (next, prev) => {
        const added = next.filter(id => !prev.includes(id));
        const removedSet = new Set(prev.filter(id => !next.includes(id)));
        for (const rule of rules) {
          if (removedSet.size) rule.modelIds = rule.modelIds.filter(id => !removedSet.has(id));
          for (const id of added) if (!rule.modelIds.includes(id)) rule.modelIds.push(id);
        }
      });
    };

    // Step 4 · Guardrails
    const existingGuardrails = ref<string[]>([]);
    const guardrailChoice = ref('none'); // 'none' | 'new' | <existing name>
    const newGuardrailName = ref('');

    // Step 5 · Review
    const deploying = ref(false);
    const deployMsg = ref('');
    const deployError = ref<string | null>(null);
    const deployDone = ref(false);

    // Step 6 · Endpoint
    const endpointUrl = ref('');
    // Empty unless the router is published or a public URL is configured.
    const externalEndpointUrl = ref('');
    const endpointView = ref<'internal' | 'external'>('internal');
    const shownEndpoint = computed(() =>
      (endpointView.value === 'external' ? externalEndpointUrl.value : endpointUrl.value));
    const copiedEndpoint = ref(false);
    const copyEndpoint = async () => {
      try {
        await navigator.clipboard.writeText(shownEndpoint.value);
        copiedEndpoint.value = true;
        window.setTimeout(() => { copiedEndpoint.value = false; }, 1500);
      } catch (err) {
        console.warn('Clipboard unavailable', err);
      }
    };
    const existingKeys = ref<ApiKey[]>([]);
    const refreshingStatus = ref(false);
    // The key currently being revoked or deleted, so only its own row spins.
    const keyBusy = ref('');
    // Readiness, straight from the tenant's status. The endpoint exists from
    // the moment the tenant is saved, long before any model can answer on it,
    // so "created" and "ready to serve" are genuinely different states here.
    const tenantPhase = ref('');
    const modelStatuses = ref<AITenantModelStatus[]>([]);
    const groupUsage = ref<AITenantGroupUsage[]>([]);
    const keyGroup = ref('');
    const keyName = ref('');
    const issuingKey = ref(false);
    const issuedKey = ref('');
    const keyError = ref<string | null>(null);

    // A quick live call against the tenant's own endpoint. The key is never
    // recoverable from the operator, so this is pre-filled by the issuance above
    // and otherwise pasted by hand.
    const chatModel = ref('');
    const chatKey = ref('');
    const chatInput = ref('');
    const chatLog = ref<ChatMessage[]>([]);
    const chatTokens = ref(0);
    const chatting = ref(false);
    const chatElapsed = ref(0);
    const chatError = ref<string | null>(null);

    // Default the test to the tenant's first model, and never leave the select
    // pointing at a model that has since been removed.
    watch(() => selectedModels.map(m => m.modelId), (ids) => {
      if (!chatModel.value || !ids.includes(chatModel.value)) chatModel.value = ids[0] || '';
    }, { immediate: true });

    /** A model's reported phase; "" for one the tenant has not been saved with. */
    const modelPhase = (modelId: string): string =>
      modelStatuses.value.find(m => m.modelId === modelId)?.phase || '';

    /**
     * Why the endpoint cannot answer yet, or "" when it can.
     *
     * The gate is the selected model's own phase, not the tenant's: a tenant
     * serving three models is Degraded until the slowest one finishes pulling
     * its weights, and refusing to test the two that are already up would be
     * wrong. A model with no status entry at all has not been saved yet.
     */
    const chatBlocker = computed<string>(() => {
      if (!endpointUrl.value) return 'Save the tenant first — the endpoint appears once the controller reports it.';
      if (!chatModel.value) return '';
      const st = modelStatuses.value.find(m => m.modelId === chatModel.value);
      if (!st) return 'This model is not part of the saved tenant yet — deploy the change first.';
      switch (st.phase) {
      case 'Running': break;
      case 'Failed':
        return `${ chatModel.value } failed to start. Check the workload on the target cluster.`;
      default:
        // Pending covers the long part: pulling a multi-gigabyte GGUF before
        // the server ever binds its port.
        return `${ chatModel.value } is still starting — the weights are downloading. This takes a few minutes on first boot.`;
      }
      return '';
    });

    /**
     * Groups whose quota is exhausted. A warning, not a gate: a pasted key
     * does not say which group it authenticates as, so blocking Send on any
     * blocked group would refuse a perfectly good key from another one.
     *
     * The gateway's own answer for such a key is "Update via /key/unblock if
     * you're an admin", which is the wrong advice — the ApiKey controller
     * re-applies the block from the CR on its next reconcile.
     */
    const quotaWarnings = computed<string[]>(() =>
      groupUsage.value
        .filter(u => u.phase === 'blocked')
        .map(u => `The ${ u.groupRef } quota is exhausted (${ u.usedTokens ?? '?' } of ${ u.limitTokens ?? '?' } tokens), so its keys are blocked at the gateway. Raise the limit on the Access & quota step, or wait for the window to roll.`));

    const canChat = computed<boolean>(() =>
      !chatBlocker.value && !!chatKey.value.trim() && !!chatModel.value && !!chatInput.value.trim());

    const doChat = async () => {
      if (!canChat.value || chatting.value) return;
      chatting.value = true;
      chatError.value = null;
      const text = chatInput.value.trim();
      chatInput.value = '';
      chatLog.value = [...chatLog.value, { role: 'user', content: text }];
      // The reply is not streamed, so the only honest progress signal is how
      // long it has been running — and on a CPU model that is tens of seconds,
      // long enough that a bare spinner reads as a hang.
      chatElapsed.value = 0;
      const ticker = window.setInterval(() => { chatElapsed.value += 1; }, 1000);
      try {
        const reply = await chatCompletion(endpointUrl.value, chatKey.value.trim(), chatModel.value, chatLog.value);
        chatLog.value = [...chatLog.value, { role: 'assistant', content: reply.content }];
        chatTokens.value += reply.totalTokens || 0;
      } catch (err: any) {
        console.error('Endpoint test failed:', err);
        chatError.value = err?.message || 'The request failed';
        // Drop the unanswered turn, or the next send replays it as context.
        chatLog.value = chatLog.value.slice(0, -1);
        chatInput.value = text;
      } finally {
        window.clearInterval(ticker);
        chatting.value = false;
      }
    };

    /** How a key is behaving at the gateway right now. */
    const keyState = (k: ApiKey): { label: string; cls: string } => {
      if (k.spec?.revoked) return { label: 'Revoked', cls: 'badge-failed' };
      // Blocked without being revoked is the quota or a missing access rule,
      // which the banners above already explain.
      if (k.status?.blocked) return { label: 'Blocked', cls: 'badge-degraded' };
      return { label: 'Active', cls: 'badge-running' };
    };

    // Revoking keeps the CR, so the record of what was issued to whom survives
    // and the decision can be undone; deleting destroys the key at the gateway
    // and the stored hash with it.
    const toggleKeyRevoked = async (k: ApiKey) => {
      if (keyBusy.value) return;
      keyBusy.value = k.metadata.name;
      keyError.value = null;
      try {
        await setApiKeyRevoked(k.metadata.name, !k.spec?.revoked);
        await refreshStatus();
      } catch (err: any) {
        console.error('Failed to update key:', err);
        keyError.value = err?.message || 'Failed to update the key';
      } finally {
        keyBusy.value = '';
      }
    };

    const removeKey = async (k: ApiKey) => {
      if (keyBusy.value) return;
      const name = k.metadata.name;
      if (!window.confirm(`Delete key "${ name }"? Anything using it stops working immediately, and it cannot be restored.`)) return;
      keyBusy.value = name;
      keyError.value = null;
      try {
        await deleteApiKey(name);
        await refreshStatus();
      } catch (err: any) {
        console.error('Failed to delete key:', err);
        keyError.value = err?.message || 'Failed to delete the key';
      } finally {
        keyBusy.value = '';
      }
    };

    const tenantGroups = computed<string[]>(() =>
      rules.map(r => r.groupName || r.newGroupName.trim()).filter(Boolean));
    const canIssueKey = computed<boolean>(() => !!keyGroup.value && !!keyName.value.trim());

    const stepErrors = reactive<{ tenant: string[]; models: string[] }>({ tenant: [], models: [] });

    const canAdvance = computed<boolean>(() => {
      if (currentStep.value === 0) {
        stepErrors.tenant = [];
        if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(tenantName.value)) {
          stepErrors.tenant.push('Tenant name must be lowercase letters, digits and dashes.');
        }
        return stepErrors.tenant.length === 0;
      }
      if (currentStep.value === 1) return targetClusters.value.length > 0 && nodesPerCluster.value >= 1 && (!anyGpuCluster.value || gpuPerNode.value >= 1);
      if (currentStep.value === 2) return rules.every(r => (r.groupName || r.newGroupName.trim()));
      if (currentStep.value === 3) {
        stepErrors.models = selectedModels.length ? [] : ['Select at least one model.'];
        for (const m of selectedModels) {
          const name = modelTitle(m.modelId);
          if (!m.targetClusters.length) stepErrors.models.push(`${ name }: pick at least one cluster.`);
          if (m.engine !== 'llamacpp') continue;
          // quants === null means HuggingFace was unreachable, so llama.cpp's
          // own default is the only sane fallback. An empty list is different:
          // the repo publishes no GGUF file and cannot be served at all.
          if (m.quants === undefined) stepErrors.models.push(`${ name }: still reading its quantisations.`);
          else if (m.quants === null) continue;
          else if (!m.quants.length) stepErrors.models.push(`${ name } publishes no GGUF files — llama.cpp cannot serve it.`);
          else if (!m.quant) stepErrors.models.push(`${ name }: choose a quantisation.`);
        }
        if (hasVllmModel.value && !engineVersion.value.trim()) {
          stepErrors.models.push('A vLLM version is required (e.g. v0.7.1).');
        }
        return stepErrors.models.length === 0;
      }
      if (currentStep.value === 4) return guardrailChoice.value !== 'new' || !!newGuardrailName.value.trim();
      return true;
    });

    const reviewErrors = computed<string[]>(() => {
      const errs: string[] = [];
      if (!tenantName.value.trim()) errs.push('Tenant name is required.');
      for (const r of rules) {
        if (!r.modelIds.length) {
          errs.push(`Group "${ r.groupName || r.newGroupName || 'unnamed' }" has no models checked in the access matrix (step 4).`);
        }
      }
      return errs;
    });

    const canDeploy = computed<boolean>(() => reviewErrors.value.length === 0);

    const next = () => { if (canAdvance.value) currentStep.value = Math.min(currentStep.value + 1, WIZARD_STEPS.length - 1); };
    const back = () => { currentStep.value = Math.max(currentStep.value - 1, 0); };

    const goBack = () => {
      $router?.push({ name: 'c-cluster-suseai-tenants', params: { cluster: currentClusterId } }).catch(() => {});
    };

    const loadClusters = async () => {
      clustersLoading.value = true;
      clusterError.value = null;
      try {
        const list = await ClusterService.getClusters($store);
        clusters.value = await Promise.all(list.map(async (c): Promise<ClusterRow> => {
          let gpu: ClusterGpuInfo;
          try {
            gpu = await getClusterGpuInfo($store, c.id);
          } catch {
            gpu = { clusterId: c.id, hasGpu: false, families: [], products: [], totalGpuCount: 0, totalVramGB: 0 };
          }
          return { id: c.id, name: c.name, gpu };
        }));
      } catch (err) {
        console.error('Failed to load clusters:', err);
        clusterError.value = 'Failed to load clusters';
      } finally {
        clustersLoading.value = false;
      }
    };

    // The endpoint URL and issued-key list live in the tenant's status, so they
    // only appear once the controller has reconciled what was just saved.
    const refreshStatus = async () => {
      refreshingStatus.value = true;
      try {
        const t = await getAITenant(tenantName.value);
        endpointUrl.value = t.status?.endpointUrl || '';
        externalEndpointUrl.value = t.status?.externalEndpointUrl || '';
        // Deliberately not status.apiKeyNames: that is written by the tenant
        // controller, so a key issued or deleted a moment ago is not in it yet
        // and the list would show the wrong set. The ApiKey CRs are the source
        // of truth, filtered the same way the controller filters them — every
        // key whose group belongs to this tenant (status.go:125).
        const groups = new Set(t.spec?.rules?.map(r => r.groupRef) || []);
        const all = (await listApiKeys().catch(() => ({ items: [] }))).items;
        existingKeys.value = all
          .filter(k => groups.has(k.spec?.groupRef))
          .sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
        tenantPhase.value = t.status?.phase || '';
        modelStatuses.value = t.status?.models || [];
        groupUsage.value = t.status?.usage || [];
      } catch (err) {
        console.error('Failed to read tenant status:', err);
      } finally {
        refreshingStatus.value = false;
      }
    };

    // Poll while the endpoint step is open and something is still coming up.
    // A first-boot GGUF pull runs for minutes, so the alternative is a user
    // clicking Refresh at a disabled Send button with no idea what to wait for.
    let statusTimer: number | undefined;
    const stopPolling = () => {
      if (statusTimer !== undefined) window.clearInterval(statusTimer);
      statusTimer = undefined;
    };
    watch([currentStep, tenantPhase], ([step, phase]) => {
      const settled = phase === 'Running' || phase === 'Failed';
      if (step !== ENDPOINT_STEP || settled) return stopPolling();
      if (statusTimer === undefined) statusTimer = window.setInterval(refreshStatus, 10000);
    });
    onBeforeUnmount(stopPolling);

    const doDeploy = async () => {
      if (deployDone.value) {
        currentStep.value = ENDPOINT_STEP;
        refreshStatus();
        return;
      }
      if (!canDeploy.value || deploying.value) return;
      deploying.value = true;
      deployError.value = null;
      deployMsg.value = 'Saving…';
      try {
        const rulesInput: TenantRuleInput[] = rules.map(r => {
          const isNewGroup = !existingGroups.value.includes(r.groupName);
          const groupName = isNewGroup ? r.newGroupName.trim() : r.groupName;
          return {
            groupName,
            isNewGroup,
            members: r.membersText.split(',').map(s => s.trim()).filter(Boolean),
            modelIds: r.modelIds,
            quotaLimitTokens: r.quotaLimitTokens || undefined,
            quotaWindow: r.quotaWindow,
          };
        });
        const guardrail = guardrailChoice.value === 'none'
          ? undefined
          : guardrailChoice.value === 'new'
            ? { name: newGuardrailName.value.trim(), isNew: true }
            : { name: guardrailChoice.value, isNew: false };

        const modelsInput: TenantModelInput[] = selectedModels.map(m => ({
          modelId: m.modelId,
          engine:  m.engine,
          // The selected repo is itself the GGUF repo; the quant only refines it.
          ggufRepo: m.engine === 'llamacpp'
            ? (m.quant ? `${ m.modelId }:${ m.quant }` : m.modelId)
            : undefined,
          targetClusters: m.targetClusters,
        }));

        await saveTenant({
          tenantName: tenantName.value.trim(),
          displayName: displayName.value.trim(),
          description: description.value.trim(),
          costCentre: costCentre.value.trim(),
          billingRef: billingRef.value.trim(),
          namespace: namespace.value.trim(),
          targetClusters: targetClusters.value,
          nodesPerCluster: nodesPerCluster.value,
          gpuPerNode: gpuPerNode.value,
          engineVersion: engineVersion.value.trim(),
          precision: precision.value,
          maxModelLen: maxModelLen.value,
          gpuMemoryUtilization: gpuMemoryUtilization.value,
          models: modelsInput,
          rules: rulesInput,
          guardrail,
        }, isEdit);
        deployDone.value = true;
        deployMsg.value = 'Saved';
        keyGroup.value = tenantGroups.value[0] || '';
      } catch (err: any) {
        console.error('Tenant save failed:', err);
        deployError.value = err?.message || 'Save failed';
        deployMsg.value = '';
      } finally {
        deploying.value = false;
      }
    };

    const doIssueKey = async () => {
      if (!canIssueKey.value || issuingKey.value) return;
      issuingKey.value = true;
      keyError.value = null;
      issuedKey.value = '';
      try {
        const res = await issueApiKey(keyName.value.trim(), keyGroup.value);
        issuedKey.value = res.key;
        // This is the only moment the plaintext key exists, so hand it straight
        // to the test panel rather than making the user copy it back in.
        chatKey.value = res.key;
        keyName.value = '';
        await refreshStatus();
      } catch (err: any) {
        console.error('API key issuance failed:', err);
        keyError.value = err?.message || 'Failed to issue key';
      } finally {
        issuingKey.value = false;
      }
    };

    onMounted(async () => {
      const [groupsRes, guardrailsRes] = await Promise.all([
        listGroups().catch(() => ({ items: [] })),
        listGuardrailPolicies().catch(() => ({ items: [] })),
      ]);
      existingGroups.value = groupsRes.items.map((g: any) => g.metadata.name);
      existingGuardrails.value = guardrailsRes.items.map((g: any) => g.metadata.name);

      modelsLoading.value = true;
      fetchModelsCatalog().then(list => { models.value = list; }).finally(() => { modelsLoading.value = false; });

      await loadClusters();

      if (isEdit) {
        try {
          const existing = await getTenant(editingTenantName);
          if (existing) {
            tenantName.value = existing.tenantName;
            displayName.value = existing.displayName;
            description.value = existing.description;
            costCentre.value = existing.costCentre;
            billingRef.value = existing.billingRef;
            namespace.value = existing.namespace;
            targetClusters.value = existing.targetClusters;
            nodesPerCluster.value = existing.nodesPerCluster;
            gpuPerNode.value = existing.gpuPerNode;
            engineVersion.value = existing.engineVersion;
            precision.value = existing.precision;
            maxModelLen.value = existing.maxModelLen;
            gpuMemoryUtilization.value = existing.gpuMemoryUtilization;
            // ggufRepo is "<repo>[:<quant>]" and the repo is the model id, so
            // only the quant needs recovering into its own control. An empty
            // per-model targetClusters means "the whole placement".
            selectedModels.splice(0, selectedModels.length, ...existing.models.map((m): ModelRow => ({
              modelId:        m.modelId,
              engine:         m.engine,
              quant:          m.ggufRepo ? m.ggufRepo.slice(m.modelId.length + 1) : '',
              targetClusters: m.targetClusters.length ? m.targetClusters : existing.targetClusters.slice(),
            })));
            for (const m of selectedModels) {
              if (m.engine === 'llamacpp') m.quants = await fetchGgufQuants(m.modelId);
            }
            rules.splice(0, rules.length, ...existing.rules.map(r => ({
              groupName: r.groupName,
              newGroupName: '',
              membersText: r.members.join(', '),
              modelIds: r.modelIds,
              quotaLimitTokens: r.quotaLimitTokens,
              quotaWindow: r.quotaWindow || 'weekly',
            } as RuleRow)));
            if (existing.guardrail) guardrailChoice.value = existing.guardrail.name;
            keyGroup.value = existing.rules[0]?.groupName || '';
            await refreshStatus();
            // "Test" on the tenants list links straight here rather than making
            // the user click Next through every step of a tenant that exists.
            if (route?.query?.step === 'endpoint') currentStep.value = ENDPOINT_STEP;
          }
        } catch (err) {
          console.error('Failed to load tenant for edit:', err);
        } finally {
          loadingEdit.value = false;
        }
      } else {
        tenantName.value = `tenant-${ Math.random().toString(36).slice(2, 8) }`;
      }
      // Only start auto-syncing rule access to model-selection changes after
      // the initial (possibly edit-mode) state has settled — see the
      // function's own comment for why this must not run any earlier.
      syncRuleAccessOnModelChange();
    });

    return {
      WIZARD_STEPS, REVIEW_STEP, ENDPOINT_STEP, currentStep, isEdit, loadingEdit,
      tenantName, displayName, description, costCentre, billingRef, namespace, defaultNamespace,
      clustersLoading, clusterError, clusters, targetClusters, nodesPerCluster, gpuPerNode, anyGpuCluster,
      rules, existingGroups, addRule, removeRule,
      modelsLoading, models, selectedModels, engineVersion, precision, maxModelLen, gpuMemoryUtilization,
      ENGINE_LABELS, MODEL_SOURCES, addSource, catalogEngine, hasVllmModel,
      modelQuery, publisherFilter, publishers, searching, browseChoices, isSelected, toggleModel,
      modelTitle, clusterName, moveModelPriority, modelWarnings, placementWarnings,
      chatModel, chatKey, chatInput, chatLog, chatTokens, chatting, chatElapsed, chatError, canChat, doChat,
      tenantPhase, modelStatuses, chatBlocker, quotaWarnings, modelPhase,
      existingGuardrails, guardrailChoice, newGuardrailName,
      deploying, deployMsg, deployError, deployDone,
      endpointUrl, externalEndpointUrl, endpointView, shownEndpoint, copiedEndpoint, copyEndpoint,
      existingKeys, refreshingStatus, refreshStatus,
      keyBusy, keyState, toggleKeyRevoked, removeKey,
      keyGroup, keyName, tenantGroups, canIssueKey, issuingKey, issuedKey, keyError, doIssueKey,
      stepErrors, reviewErrors, canAdvance, canDeploy, next, back, doDeploy, goBack,
    };
  }
});
</script>

<style lang="scss" scoped>
@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }

.back-link { display: inline-flex; align-items: center; gap: 4px; color: var(--link, var(--primary)); cursor: pointer; font-size: 13px; margin-bottom: 16px; &:hover { text-decoration: underline; } }
.loading-state { display: flex; align-items: center; gap: 8px; color: var(--muted); padding: 12px 0; .icon-spinner { animation: spin 1s linear infinite; } }

.card { border: 1px solid var(--border); border-radius: 12px; padding: 20px; margin-bottom: 20px; background: var(--body-bg); }
.wizard h2 { margin: 0 0 16px; font-size: 18px; }

.steps {
  display: flex; gap: 8px; list-style: none; padding: 0; margin: 0 0 20px; flex-wrap: wrap;
  .step {
    display: flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 999px;
    font-size: 12px; font-weight: 600; border: 1px solid var(--border); color: var(--muted);
    .step-num { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; border-radius: 50%; background: var(--muted); color: var(--body-bg); font-size: 11px; }
    &.active { border-color: var(--primary); color: var(--primary); .step-num { background: var(--primary); color: var(--primary-text); } }
    &.done { border-color: var(--success, #34a853); color: var(--success, #34a853); .step-num { background: var(--success, #34a853); color: #fff; } }
    &.upcoming { opacity: 0.6; }
  }
}

.step-heading { margin: 0 0 4px; font-size: 15px; }
.step-hint { margin: 0 0 16px; color: var(--muted); font-size: 13px; }

.cluster-list, .model-list, .engine-row-list { display: flex; flex-direction: column; gap: 10px; margin-bottom: 20px; }
.cluster-row, .model-row, .engine-row {
  display: flex; align-items: center; gap: 12px; padding: 12px 14px; border: 1px solid var(--border);
  border-radius: 10px; cursor: pointer; transition: border-color 0.15s ease, background 0.15s ease;
  &:hover { border-color: var(--primary); }
  &.selected { border-color: var(--primary); background: var(--accent-btn); }
  input[type="checkbox"], input[type="radio"] { margin: 0; }
  .cluster-main, .model-main { flex: 1; min-width: 0; }
  .cluster-name, .model-name { font-weight: 600; color: var(--body-text); }
  .cluster-gpu, .model-meta { font-size: 12px; color: var(--muted); margin-top: 2px; }
}

.filter-grid { margin-bottom: 16px; }

// Capped so a long search result set never pushes Next off the screen.
.scroll-list { max-height: 320px; overflow-y: auto; padding-right: 4px; }

.selected-models {
  margin-top: 8px; margin-bottom: 20px;
  .field-hint { margin: 2px 0 10px; font-size: 11px; color: var(--muted); }
}
.selected-model {
  border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; margin-bottom: 10px;
  .sm-head { display: flex; align-items: center; gap: 10px; }
  .sm-name { flex: 1; font-weight: 600; color: var(--body-text); font-size: 13px; }
  .sm-engine {
    font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px;
    border: 1px solid var(--border); color: var(--muted);
  }
  .sm-body { margin-top: 12px; }
  .sm-clusters { display: flex; flex-wrap: wrap; gap: 12px; }
  .sm-cluster { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; cursor: pointer; }
}

.review-models { margin: 2px 0 0; padding-left: 18px; font-size: 13px; }
.span-all { grid-column: 1 / -1; }

.empty-inline { color: var(--muted); font-style: italic; padding: 8px 0; }

.rule-row {
  border: 1px solid var(--border); border-radius: 10px; padding: 16px; margin-bottom: 12px; position: relative;
  .remove-rule { margin-top: 10px; }
}

.engine-grid { margin-top: 16px; }

.reply-order {
  margin-top: 8px;
  .field-hint { margin: 2px 0 10px; font-size: 11px; color: var(--muted); }
}
.reorder-list {
  list-style: none; margin: 0 0 16px; padding: 0; display: flex; flex-direction: column; gap: 6px;
  li {
    display: flex; align-items: center; gap: 10px; padding: 8px 12px;
    border: 1px solid var(--border); border-radius: 8px;
  }
  .reorder-rank {
    display: inline-flex; align-items: center; justify-content: center;
    width: 20px; height: 20px; border-radius: 50%; background: var(--muted); color: var(--body-bg);
    font-size: 11px; font-weight: 700; flex-shrink: 0;
  }
  .reorder-name { flex: 1; font-weight: 600; color: var(--body-text); font-size: 13px; }
  .reorder-actions { display: flex; gap: 4px; .btn-sm { width: 28px; padding: 0; } }
}

.access-matrix {
  margin-top: 8px;
  .field-hint { margin: 2px 0 10px; font-size: 11px; color: var(--muted); }
}
.access-table {
  width: 100%; border-collapse: collapse; border: 1px solid var(--border); border-radius: 8px; overflow: hidden;
  th, td { padding: 8px 10px; border-bottom: 1px solid var(--border); font-size: 13px; text-align: left; }
  th { background: var(--sortable-table-header-bg); font-weight: 600; }
  tr:last-child td { border-bottom: none; }
  .text-center { text-align: center; }
}

.endpoint-url { font-family: monospace; font-size: 12px; word-break: break-all; }

.key-issue {
  margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--border);
  .field-hint { margin: 2px 0 12px; font-size: 11px; color: var(--muted); }
  .btn { margin-top: 14px; }
}
.issued-key {
  flex-direction: column; align-items: flex-start;
  code { display: block; margin-top: 6px; font-size: 12px; word-break: break-all; }
}
.existing-keys {
  margin-top: 20px;
  .field-hint { margin: 2px 0 10px; font-size: 11px; color: var(--muted); }
  .key-list { list-style: none; margin: 0; padding: 0; font-size: 13px; }
  .key-list li {
    display: flex; align-items: center; gap: 10px;
    padding: 6px 0; border-bottom: 1px solid var(--border);
    &:last-child { border-bottom: none; }
  }
  .key-name { font-family: monospace; font-size: 12px; }
  .key-group { color: var(--muted); font-size: 11px; }
  .key-actions { margin-left: auto; display: flex; align-items: center; gap: 6px; }
}

.endpoint-pick {
  display: flex; gap: 18px; margin: 4px 0 8px; flex-wrap: wrap;
  .endpoint-opt {
    display: flex; align-items: center; gap: 6px; font-size: 13px; cursor: pointer;
    em { font-style: normal; font-size: 11px; color: var(--muted); }
    &.disabled { opacity: 0.5; cursor: not-allowed; }
  }
}
.endpoint-line { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }

.model-status-list {
  list-style: none; margin: 12px 0 0; padding: 0;
  li { display: flex; align-items: center; gap: 8px; padding: 4px 0; font-size: 13px; }
  .ms-name { font-family: monospace; font-size: 12px; }
  .ms-hint { color: var(--muted); font-size: 11px; }
}
.badge {
  display: inline-flex; align-items: center; padding: 2px 9px; border-radius: 6px;
  font-size: 11px; font-weight: 700;
  &.badge-running  { background: rgba(52, 168, 83, 0.14); color: #227a3b; border: 1px solid rgba(52,168,83,0.5); }
  &.badge-degraded { background: rgba(240, 173, 78, 0.16); color: #a5701a; border: 1px solid rgba(240,173,78,0.55); }
  &.badge-failed   { background: rgba(217, 83, 79, 0.14); color: #b23b37; border: 1px solid rgba(217,83,79,0.5); }
  &.badge-pending  { background: rgba(0, 120, 212, 0.12); color: #0a63b0; border: 1px solid rgba(0,120,212,0.45); }
}

.chat-test {
  margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--border);
  .field-hint { margin: 2px 0 12px; font-size: 11px; color: var(--muted); }
  .field { margin-top: 12px; }
}
.chat-log {
  margin-top: 16px; max-height: 300px; overflow-y: auto;
  border: 1px solid var(--border); border-radius: 8px; padding: 12px;
  display: flex; flex-direction: column; gap: 10px;
}
.chat-msg {
  display: flex; flex-direction: column; gap: 2px; font-size: 13px;
  .chat-role { font-size: 10px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); font-weight: 600; }
  .chat-text { white-space: pre-wrap; word-break: break-word; }
  &.assistant .chat-text { color: var(--body-text); }
  &.pending .chat-text {
    display: flex; align-items: center; gap: 6px; color: var(--muted);
    em { font-style: normal; font-size: 11px; opacity: 0.8; }
  }
}
.chat-input { height: auto; padding: 8px 10px; font-family: inherit; resize: vertical; }
.chat-actions {
  display: flex; align-items: center; gap: 12px; margin-top: 12px;
  .chat-tokens { font-size: 12px; color: var(--muted); }
}

.banner {
  display: flex; align-items: center; gap: 8px; margin-top: 16px; padding: 12px 14px; border-radius: 8px; font-size: 13px;
  .icon { font-size: 15px; }
  &.bg-error { background: var(--error-banner-bg); border: 1px solid var(--error); color: var(--error); }
  &.bg-warning { background: rgba(240, 173, 78, 0.14); border: 1px solid rgba(240,173,78,0.6); color: #a5701a; }
  &.bg-success { background: rgba(52, 168, 83, 0.12); border: 1px solid rgba(52,168,83,0.55); color: #227a3b; }
  &.bg-info { background: rgba(0, 120, 212, 0.10); border: 1px solid rgba(0,120,212,0.5); color: #0a63b0; }
}

.wizard-footer {
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
  margin-top: 22px; padding-top: 16px; border-top: 1px solid var(--border);
}

.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 0 14px; height: 32px; border-radius: 6px;
  font-weight: 500; font-size: 13px; cursor: pointer; border: 1px solid; text-decoration: none;
  &.btn-sm { height: 28px; padding: 0 12px; font-size: 12px; }
  &.role-primary {
    background: var(--primary); border-color: var(--primary); color: var(--primary-text);
    &:hover { filter: brightness(0.9); }
    &:disabled { background: var(--disabled-bg); border-color: var(--disabled-bg); cursor: not-allowed; opacity: 0.6; }
  }
  &.role-secondary { background: var(--body-bg); border-color: var(--border); color: var(--body-text); &:hover { background: var(--hover-bg); } }
  .icon { font-size: 14px; }
}

.form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; }
.field { display: flex; flex-direction: column; gap: 4px; &.span2 { grid-column: 1 / -1; } }
.field-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); font-weight: 600; }
.field-hint { font-size: 11px; color: var(--muted); }

.form-control {
  height: 34px; padding: 0 10px; border: 1px solid var(--border); border-radius: 6px;
  background: var(--input-bg); color: var(--body-text); font-size: 14px;
  &:focus { outline: none; border-color: var(--outline); box-shadow: 0 0 0 2px var(--primary-keyboard-focus); }
}
select.form-control { appearance: none; background-image: url("data:image/svg+xml;charset=US-ASCII,<svg xmlns='http://www.w3.org/2000/svg' width='4' height='5'><path fill='%23666' d='m0 1 2 2 2-2z'/></svg>"); background-repeat: no-repeat; background-position: right 8px center; background-size: 12px; }

.spec-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px 24px; }
.spec { display: flex; flex-direction: column; gap: 2px; }
.spec-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
.review-grid { margin: 16px 0; }

.err-list { margin: 0; padding-left: 18px; }
.footer-left { display: flex; align-items: center; gap: 8px; }
.footer-right { display: flex; align-items: center; gap: 12px; }
</style>
