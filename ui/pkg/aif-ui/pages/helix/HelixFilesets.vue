<script lang="ts" setup>
import { ref, computed, watch, getCurrentInstance } from 'vue';
import { Banner }       from '@components/Banner';
import { LabeledInput } from '@components/Form/LabeledInput';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { helixInstanceKey } from '../../services/helix/helix-client';
import { listAll, toEntityName } from '../../services/helix/models';
import { downloadFilesetFile, uploadFilesetFile } from '../../services/helix/files';
import {
  listFilesets, createFileset, deleteFileset, listFilesetFiles, deleteFilesetFile,
  filesetSource, isWritableFileset, formatBytes, FILESET_PURPOSES,
  type HelixFileset, type HelixFile, type FilesetPurpose,
} from '../../services/helix/system';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';

const vm = getCurrentInstance()!.proxy as any;

const { selected } = useHelixInstance(vm.$store);
const { workspace } = useHelixWorkspace(selected);

const filesets    = ref<HelixFileset[]>([]);
const loading     = ref(false);
const listError   = ref<string | null>(null);
const actionError = ref<string | null>(null);
const search      = ref('');
// Helix creates a `job-fileset-<job>` per job; hide them unless asked
const showJobFilesets = ref(false);

const visible = computed(() => filesets.value.filter(f => (showJobFilesets.value || !f.name.startsWith('job-fileset-'))
  && (!search.value || f.name.toLowerCase().includes(search.value.toLowerCase()))));

function formatDate(iso?: string): string {
  return iso ? new Date(iso).toLocaleString() : '—';
}

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

async function load() {
  const inst = selected.value;
  filesets.value = [];
  if (!inst) return;
  loading.value = true;
  listError.value = null;
  try {
    filesets.value = await listAll(p => listFilesets(inst, workspace.value, { ...p, sort: '-created_at' }));
  } catch (e: any) {
    listError.value = e?.message || 'Failed to list filesets';
  } finally {
    loading.value = false;
  }
}

// ── Create ──────────────────────────────────────────────────────────────────
const creating   = ref(false);
const newName    = ref('');
const newPurpose = ref<FilesetPurpose>('generic');
const newDesc    = ref('');
const saving     = ref(false);

function openCreate() {
  actionError.value = null;
  newName.value = '';
  newPurpose.value = 'generic';
  newDesc.value = '';
  creating.value = true;
}

async function create() {
  saving.value = true;
  actionError.value = null;
  try {
    const f = await createFileset(selected.value!, workspace.value, { name: toEntityName(newName.value), purpose: newPurpose.value, description: newDesc.value });
    creating.value = false;
    await load();
    await open(filesets.value.find(x => x.name === f.name) || f);
  } catch (e: any) {
    actionError.value = e?.message || 'Failed to create the fileset';
  } finally {
    saving.value = false;
  }
}

async function remove(f: HelixFileset) {
  const files = isWritableFileset(f) ? ' Its files are deleted too.' : '';
  if (!confirm(`Delete fileset ${ f.name }?${ files }`)) return;
  actionError.value = null;
  try {
    await deleteFileset(selected.value!, workspace.value, f.name);
    if (current.value?.name === f.name) current.value = null;
    await load();
  } catch (e: any) {
    // Helix refuses while a model entity points at the fileset
    actionError.value = e?.message || `Failed to delete ${ f.name }`;
  }
}

// ── Detail: files ───────────────────────────────────────────────────────────
const current    = ref<HelixFileset | null>(null);
const files      = ref<HelixFile[]>([]);
const filesBusy  = ref(false);
const filesError = ref<string | null>(null);
const uploadDir  = ref('');
const uploading  = ref<string | null>(null);

const totalSize = computed(() => files.value.reduce((n, f) => n + (f.size || 0), 0));

async function open(f: HelixFileset) {
  current.value = f;
  uploadDir.value = '';
  await loadFiles();
}

async function loadFiles() {
  const f = current.value;
  if (!f) return;
  filesBusy.value = true;
  filesError.value = null;
  try {
    files.value = await listFilesetFiles(selected.value!, workspace.value, f.name);
  } catch (e: any) {
    files.value = [];
    filesError.value = e?.message || 'Failed to list files';
  } finally {
    filesBusy.value = false;
  }
}

async function onFiles(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const picked = Array.from(input.files || []);
  const f = current.value;
  if (!picked.length || !f) return;
  actionError.value = null;
  const dir = uploadDir.value.trim().replace(/^\/+|\/+$/g, '');
  try {
    for (const file of picked) {
      uploading.value = file.name;
      await uploadFilesetFile(selected.value!, { workspace: workspace.value, fileset: f.name }, dir ? `${ dir }/${ file.name }` : file.name, file);
    }
  } catch (e: any) {
    actionError.value = e?.message || `Failed to upload ${ uploading.value }`;
  } finally {
    uploading.value = null;
    input.value = '';
    await loadFiles();
  }
}

async function download(file: HelixFile) {
  actionError.value = null;
  try {
    const blob = await downloadFilesetFile(selected.value!, { workspace: workspace.value, fileset: current.value!.name }, file.path);
    saveBlob(blob, file.path.split('/').pop() || file.path);
  } catch (e: any) {
    actionError.value = e?.message || `Failed to download ${ file.path }`;
  }
}

async function removeFile(file: HelixFile) {
  if (!confirm(`Delete ${ file.path } from ${ current.value!.name }?`)) return;
  actionError.value = null;
  try {
    await deleteFilesetFile(selected.value!, workspace.value, current.value!.name, file.path);
    await loadFiles();
  } catch (e: any) {
    actionError.value = e?.message || `Failed to delete ${ file.path }`;
  }
}

watch(() => `${ selected.value ? helixInstanceKey(selected.value) : '' }|${ workspace.value }`, () => {
  current.value = null;
  creating.value = false;
  void load();
}, { immediate: true });
</script>

<template>
  <main class="main-layout">
    <div class="outlet">
      <header class="page-header">
        <h1>Filesets</h1>
      </header>

      <HelixContextBar>
        <Banner
          v-if="actionError"
          color="error"
        >
          {{ actionError }}
        </Banner>

        <!-- ── Detail ───────────────────────────────────────────────────── -->
        <template v-if="current">
          <div class="toolbar mb-10">
            <button
              class="btn role-link"
              type="button"
              @click="current = null"
            >
              <i class="icon icon-chevron-left" /> All filesets
            </button>
            <button
              class="btn role-secondary"
              type="button"
              :disabled="filesBusy"
              @click="loadFiles"
            >
              <i :class="['icon', filesBusy ? 'icon-spinner icon-spin' : 'icon-refresh']" /> Refresh
            </button>
          </div>

          <div class="panel mb-20">
            <h3 class="mono">
              {{ current.workspace }}/{{ current.name }}
            </h3>
            <dl class="facts">
              <dt>Purpose</dt><dd>{{ current.purpose }}</dd>
              <dt>Source</dt><dd class="mono">
                {{ filesetSource(current.storage) }}
              </dd>
              <dt>Description</dt><dd>{{ current.description || '—' }}</dd>
              <dt>Created</dt><dd>{{ formatDate(current.created_at) }}</dd>
              <dt>Files</dt><dd>{{ files.length }} · {{ formatBytes(totalSize) }}</dd>
            </dl>
          </div>

          <div class="panel">
            <h3>Files</h3>
            <div
              v-if="isWritableFileset(current)"
              class="upload mb-10"
            >
              <LabeledInput
                v-model:value="uploadDir"
                label="Folder (optional)"
                placeholder="data/train"
                class="upload-dir"
              />
              <input
                type="file"
                multiple
                :disabled="!!uploading"
                aria-label="Files to upload"
                @change="onFiles"
              >
              <span
                v-if="uploading"
                class="text-muted small"
              ><i class="icon icon-spinner icon-spin" /> Uploading {{ uploading }}…</span>
            </div>
            <p
              v-else
              class="text-muted small"
            >
              This fileset mirrors a remote source, so it is read-only here.
            </p>

            <Banner
              v-if="filesError"
              color="error"
            >
              {{ filesError }}
            </Banner>
            <div
              v-else-if="!files.length"
              class="panel-empty"
            >
              {{ filesBusy ? 'Loading files…' : 'No files yet.' }}
            </div>
            <table
              v-else
              class="table"
              aria-label="Files"
            >
              <thead>
                <tr>
                  <th>Path</th>
                  <th>Size</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="file in files"
                  :key="file.path"
                >
                  <td class="mono">
                    {{ file.path }}
                  </td>
                  <td>{{ formatBytes(file.size) }}</td>
                  <td class="col-actions">
                    <button
                      class="btn btn-sm role-secondary"
                      type="button"
                      @click="download(file)"
                    >
                      Download
                    </button>
                    <button
                      v-if="isWritableFileset(current)"
                      class="btn btn-sm role-secondary ml-5"
                      type="button"
                      @click="removeFile(file)"
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>

        <!-- ── List ─────────────────────────────────────────────────────── -->
        <template v-else>
          <div class="toolbar mb-10">
            <p class="text-muted">
              Filesets hold datasets, models and job outputs in {{ workspace }}.
            </p>
            <div class="toolbar-actions">
              <button
                class="btn role-secondary"
                type="button"
                :disabled="loading"
                @click="load"
              >
                <i :class="['icon', loading ? 'icon-spinner icon-spin' : 'icon-refresh']" /> Refresh
              </button>
              <button
                class="btn role-primary"
                type="button"
                @click="openCreate"
              >
                New fileset
              </button>
            </div>
          </div>

          <div
            v-if="creating"
            class="panel mb-20"
          >
            <h3>New fileset in {{ workspace }}</h3>
            <p class="text-muted small">
              Stored on Helix's own volume. To use a Hugging Face or GitHub repo instead, add the model from the Fine-tuning or Deployments page.
            </p>
            <div class="form-grid mb-10">
              <LabeledInput
                v-model:value="newName"
                label="Name"
                :required="true"
              />
              <div>
                <label class="text-muted">Purpose</label>
                <select v-model="newPurpose">
                  <option
                    v-for="p in FILESET_PURPOSES"
                    :key="p"
                    :value="p"
                  >
                    {{ p }}
                  </option>
                </select>
              </div>
            </div>
            <LabeledInput
              v-model:value="newDesc"
              label="Description"
              class="mb-10"
            />
            <div class="form-actions">
              <button
                class="btn role-secondary"
                type="button"
                @click="creating = false"
              >
                Cancel
              </button>
              <button
                class="btn role-primary"
                type="button"
                :disabled="saving || !toEntityName(newName)"
                @click="create"
              >
                {{ saving ? 'Creating…' : 'Create' }}
              </button>
            </div>
          </div>

          <div class="filters mb-10">
            <LabeledInput
              v-model:value="search"
              label="Search"
              class="search"
            />
            <label class="checkbox-label">
              <input
                v-model="showJobFilesets"
                type="checkbox"
              > Show job output filesets
            </label>
          </div>

          <Banner
            v-if="listError"
            color="error"
          >
            {{ listError }}
          </Banner>
          <div
            v-else-if="!visible.length"
            class="panel-empty"
          >
            {{ loading ? 'Loading filesets…' : 'No filesets.' }}
          </div>
          <table
            v-else
            class="table"
            aria-label="Filesets"
          >
            <thead>
              <tr>
                <th>Name</th>
                <th>Purpose</th>
                <th>Source</th>
                <th>Description</th>
                <th>Created</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="f in visible"
                :key="f.id || f.name"
              >
                <td class="col-name mono">
                  <a
                    href="#"
                    @click.prevent="open(f)"
                  >{{ f.name }}</a>
                </td>
                <td>{{ f.purpose }}</td>
                <td class="mono">
                  {{ filesetSource(f.storage) }}
                </td>
                <td>{{ f.description || '—' }}</td>
                <td>{{ formatDate(f.created_at) }}</td>
                <td class="col-actions">
                  <button
                    class="btn btn-sm role-secondary"
                    type="button"
                    @click="remove(f)"
                  >
                    Delete
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </template>
      </HelixContextBar>
    </div>
  </main>
</template>

<style lang="scss" scoped>
.page-header {
  margin-bottom: 24px;

  h1 { margin: 0; }
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;

  p { margin: 0; }
}

.toolbar-actions {
  display: flex;
  gap: 8px;
}

.filters {
  display: flex;
  align-items: center;
  gap: 16px;
}

.search { max-width: 360px; }

.checkbox-label {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
}

.panel {
  background: var(--body-bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 16px;

  h3 { margin: 0 0 12px; font-size: 15px; font-weight: 600; }
}

.facts {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 6px 16px;
  margin: 0;

  dt { color: var(--muted); }
  dd { margin: 0; }
}

.upload {
  display: flex;
  align-items: center;
  gap: 12px;
}

.upload-dir { max-width: 260px; }

.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;

  label { margin: 0; }
}

.form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.panel-empty {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--muted);
  font-size: 14px;
  padding: 20px 0;
}

.table {
  width: 100%;

  th { text-align: left; }
  td, th { padding: 8px; vertical-align: top; }
}

.col-name { font-weight: 600; }
.col-actions { text-align: right; white-space: nowrap; }
.mono { font-family: monospace; font-size: 13px; }
.small { font-size: 13px; }
</style>
