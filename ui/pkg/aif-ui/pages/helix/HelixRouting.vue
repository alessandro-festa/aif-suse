<script lang="ts" setup>
// Routing: Switchyard routers (Helix VirtualModels with the nemo-switchyard
// middleware). A router is one model name that sends each request to one of
// its models, central or on a runtime cluster. Usable like any model: in the
// Playground, in agents, or as a runtime's inference route.
import { ref, reactive, computed, watch, getCurrentInstance } from 'vue';
import { Banner }     from '@components/Banner';
import Loading        from '@shell/components/Loading';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { listAll, listModels, listVirtualModels, listProviders, type HelixModel, type HelixVirtualModel } from '../../services/helix/models';
import {
  isRouter, routerSummary, routerProblem, createRouter, deleteRouter, probeRouter, probeCounts, type RouterForm, type RouterProbe,
} from '../../services/helix/routing';
import type { HelixInstance } from '../../services/helix/helix-client';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';

const vm = getCurrentInstance()!.proxy as any;
const { selected } = useHelixInstance(vm.$store);
const { workspace } = useHelixWorkspace(selected);

const loading  = ref(false);
const error    = ref('');
const virtuals = ref<HelixVirtualModel[]>([]);
const models   = ref<HelixModel[]>([]);
const hosts    = ref<Record<string, string>>({});

async function load(inst: HelixInstance | null, ws: string) {
  if (!inst) return;
  loading.value = true;
  error.value = '';
  try {
    const [v, m, p] = await Promise.all([
      listAll(q => listVirtualModels(inst, ws, q)),
      listAll(q => listModels(inst, ws, q)),
      listAll(q => listProviders(inst, ws, q)).catch(() => []),
    ]);
    virtuals.value = v;
    models.value = m;
    hosts.value = Object.fromEntries(p.map((x: any) => [`${ x.workspace }/${ x.name }`, x.host_url || '']));
  } catch (e: any) {
    error.value = e?.message || String(e);
  } finally {
    loading.value = false;
  }
}

watch([selected, workspace], ([inst, ws]) => load(inst as HelixInstance | null, ws as string), { immediate: true });

const routers = computed(() => virtuals.value.filter(isRouter));

/** "default/qwen2-5-3b — ollama-ds1 (http://10.89.0.5:31434)": where the model runs. */
function modelLabel(id: string): string {
  const m = models.value.find(x => `${ x.workspace }/${ x.name }` === id);
  const where = (m?.model_providers || []).map(p => `${ p.split('/').pop() }${ hosts.value[p] ? ` (${ hosts.value[p] })` : '' }`).join(', ');

  return where ? `${ id } — ${ where }` : id;
}
const modelIds = computed(() => models.value.map(m => `${ m.workspace }/${ m.name }`).sort());

// ── New router ──────────────────────────────────────────────────────────────
const showForm = ref(false);
const form = reactive<RouterForm>({ name: '', description: '', strong: '', weak: '', strongProbability: 0.5 });
const saving = ref(false);
const saveError = ref('');
const problem = computed(() => routerProblem(form, virtuals.value.map(v => v.name)));

async function save() {
  if (problem.value || !selected.value) return;
  saving.value = true;
  saveError.value = '';
  try {
    await createRouter(selected.value, workspace.value, form);
    showForm.value = false;
    Object.assign(form, { name: '', description: '', strong: '', weak: '', strongProbability: 0.5 });
    await load(selected.value, workspace.value);
  } catch (e: any) {
    saveError.value = e?.message || String(e);
  } finally {
    saving.value = false;
  }
}

async function remove(name: string) {
  if (!selected.value || !window.confirm(`Delete router ${ name }? Agents and runtimes that use it will fail.`)) return;
  try {
    await deleteRouter(selected.value, workspace.value, name);
    await load(selected.value, workspace.value);
  } catch (e: any) {
    error.value = e?.message || String(e);
  }
}

// ── Test ────────────────────────────────────────────────────────────────────
const probes  = ref<Record<string, RouterProbe[]>>({});
const probing = ref('');
const probeN  = ref(6);

async function probe(name: string) {
  if (!selected.value) return;
  probing.value = name;
  probes.value = { ...probes.value, [name]: [] };
  for (let i = 0; i < probeN.value; i++) {
    const p = await probeRouter(selected.value, workspace.value, name);
    probes.value = { ...probes.value, [name]: [...(probes.value[name] || []), p] };
  }
  probing.value = '';
}
</script>

<template>
  <div>
    <div class="header mb-10">
      <h1>Routing</h1>
      <button
        class="btn role-primary"
        @click="showForm = !showForm"
      >
        New router
      </button>
    </div>
    <p class="text-muted mb-20">
      A router is one model name that sends each request to one of its models, wherever they run: the central
      cluster or a runtime cluster. It is a Helix virtual model with the Switchyard middleware, usable in the
      Playground, in agents, and as a runtime's inference route.
    </p>

    <HelixContextBar>
      <Loading v-if="loading && !virtuals.length" />
      <Banner
        v-else-if="error"
        color="error"
      >
        {{ error }}
      </Banner>
      <template v-else>
        <section
          v-if="showForm"
          class="new-router mb-20"
        >
          <h3>New router</h3>
          <label class="field">Name <input
            v-model="form.name"
            placeholder="central-or-remote"
          ></label>
          <label class="field">Description <input v-model="form.description"></label>
          <label class="field">
            Model A
            <select v-model="form.strong">
              <option
                value=""
                disabled
              >Pick a model</option>
              <option
                v-for="id in modelIds"
                :key="id"
                :value="id"
              >{{ modelLabel(id) }}</option>
            </select>
          </label>
          <label class="field">
            Model B
            <select v-model="form.weak">
              <option
                value=""
                disabled
              >Pick a model</option>
              <option
                v-for="id in modelIds"
                :key="id"
                :value="id"
              >{{ modelLabel(id) }}</option>
            </select>
          </label>
          <label class="field">
            Share of requests to model A: {{ Math.round(form.strongProbability * 100) }}%
            <input
              v-model.number="form.strongProbability"
              type="range"
              min="0"
              max="1"
              step="0.05"
            >
          </label>
          <div class="radios">
            <label><input
              type="radio"
              checked
            > Random (weighted)</label>
            <label class="text-muted"><input
              type="radio"
              disabled
            > Smart: by task or tool activity (needs a newer Switchyard than the one bundled in Helix)</label>
          </div>
          <Banner
            v-if="problem"
            color="info"
          >
            {{ problem }}
          </Banner>
          <Banner
            v-if="saveError"
            color="error"
          >
            {{ saveError }}
          </Banner>
          <button
            class="btn role-primary"
            :disabled="!!problem || saving"
            @click="save"
          >
            Create router
          </button>
        </section>

        <p
          v-if="!routers.length"
          class="text-muted"
        >
          No routers yet.
        </p>
        <table
          v-else
          class="table"
        >
          <thead>
            <tr>
              <th>Router</th>
              <th>Model A</th>
              <th>Model B</th>
              <th>Split</th>
              <th>Test</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="r in routers"
              :key="r.name"
            >
              <td>
                <strong>{{ r.workspace }}/{{ r.name }}</strong>
                <div
                  v-if="r.description"
                  class="text-muted small"
                >
                  {{ r.description }}
                </div>
              </td>
              <td class="small">
                {{ modelLabel(routerSummary(r)!.strong) }}
              </td>
              <td class="small">
                {{ modelLabel(routerSummary(r)!.weak) }}
              </td>
              <td>{{ Math.round(routerSummary(r)!.strongProbability * 100) }} / {{ 100 - Math.round(routerSummary(r)!.strongProbability * 100) }}</td>
              <td>
                <button
                  class="btn btn-sm role-secondary"
                  :disabled="!!probing"
                  @click="probe(r.name)"
                >
                  {{ probing === r.name ? `Sending ${ (probes[r.name] || []).length + 1 }/${ probeN }` : `Send ${ probeN } requests` }}
                </button>
                <ul
                  v-if="(probes[r.name] || []).length"
                  class="small probe"
                >
                  <li
                    v-for="(n, model) in probeCounts(probes[r.name])"
                    :key="model"
                  >
                    {{ model }}: {{ n }}
                  </li>
                </ul>
              </td>
              <td>
                <button
                  class="btn btn-sm role-tertiary"
                  @click="remove(r.name)"
                >
                  Delete
                </button>
              </td>
            </tr>
          </tbody>
        </table>
        <p class="text-muted small mt-10">
          The test shows which model answered each request (the response's model field). Helix keeps no per-router
          counters, so there are no live statistics.
        </p>
      </template>
    </HelixContextBar>
  </div>
</template>

<style lang="scss" scoped>
.header { display: flex; align-items: center; justify-content: space-between; }
.field { display: block; margin: 8px 0; input, select { display: block; width: 100%; max-width: 640px; } }
.radios { display: flex; gap: 16px; margin: 8px 0; }
.small { font-size: 0.85em; }
.probe { margin: 6px 0 0; padding-left: 16px; }
.new-router { border: 1px solid var(--border); padding: 12px 16px; border-radius: 4px; }
</style>
