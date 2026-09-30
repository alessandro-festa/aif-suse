<script lang="ts" setup>
import { ref, watch, nextTick, onUnmounted, getCurrentInstance } from 'vue';
import { Banner } from '@components/Banner';
import HelixContextBar from '../../components/helix/HelixContextBar.vue';
import { helixInstanceKey } from '../../services/helix/helix-client';
import {
  listModels, listAll, streamChat, type ChatMessage, type ChatUsage, type HelixModel,
} from '../../services/helix/models';
import { useHelixInstance } from '../../composables/useHelixInstance';
import { useHelixWorkspace } from '../../composables/useHelixWorkspace';

const vm = getCurrentInstance()!.proxy as any;

const { selected } = useHelixInstance(vm.$store);
const { workspace } = useHelixWorkspace(selected);

const models       = ref<HelixModel[]>([]);
const model        = ref<string>((vm.$route?.query?.model as string) || '');
const systemPrompt = ref('');
const temperature  = ref(0.7);
const maxTokens    = ref(1024);
const input        = ref('');
const messages     = ref<ChatMessage[]>([]);
const streaming    = ref(false);
const error        = ref<string | null>(null);
const usage        = ref<ChatUsage | null>(null);
const elapsed      = ref<number | null>(null);
const transcript   = ref<HTMLElement | null>(null);
let controller: AbortController | null = null;

async function loadModels() {
  const inst = selected.value;
  models.value = [];
  if (!inst) return;
  try {
    models.value = await listAll(p => listModels(inst, workspace.value, p));
    if (!models.value.some(m => m.name === model.value)) model.value = models.value[0]?.name || '';
  } catch (e: any) {
    error.value = e?.message || 'Failed to list models';
  }
}

function scrollDown() {
  void nextTick(() => {
    if (transcript.value) transcript.value.scrollTop = transcript.value.scrollHeight;
  });
}

async function send() {
  const text = input.value.trim();
  if (!text || !model.value || streaming.value) return;
  error.value = null;
  usage.value = null;
  elapsed.value = null;
  messages.value.push({ role: 'user', content: text });
  input.value = '';
  const history: ChatMessage[] = [
    ...(systemPrompt.value.trim() ? [{ role: 'system' as const, content: systemPrompt.value.trim() }] : []),
    ...messages.value,
  ];
  messages.value.push({ role: 'assistant', content: '' });
  const idx = messages.value.length - 1;
  streaming.value = true;
  controller = new AbortController();
  const started = performance.now();
  scrollDown();
  try {
    usage.value = await streamChat(selected.value!, workspace.value, model.value, history, {
      temperature: temperature.value, maxTokens: maxTokens.value,
    }, (delta) => {
      messages.value[idx].content += delta;
      scrollDown();
    }, controller.signal);
  } catch (e: any) {
    if (e?.name !== 'AbortError') error.value = e?.message || 'Chat failed';
  } finally {
    elapsed.value = (performance.now() - started) / 1000;
    streaming.value = false;
    controller = null;
    // Drop an empty reply (failed before the first token)
    if (!messages.value[idx]?.content) messages.value.splice(idx, 1);
  }
}

function stop() {
  controller?.abort();
}

function clear() {
  stop();
  messages.value = [];
  usage.value = null;
  elapsed.value = null;
  error.value = null;
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    void send();
  }
}

watch(() => `${ selected.value ? helixInstanceKey(selected.value) : '' }|${ workspace.value }`, () => {
  clear();
  void loadModels();
}, { immediate: true });

onUnmounted(stop);
</script>

<template>
  <main class="main-layout">
    <div class="outlet">
      <header class="page-header">
        <h1>Playground</h1>
      </header>

      <HelixContextBar>
        <div class="playground">
          <aside class="settings">
            <label class="text-muted">Model</label>
            <select
              v-model="model"
              :disabled="streaming"
            >
              <option
                v-if="!models.length"
                value=""
              >
                No models in {{ workspace }}
              </option>
              <option
                v-for="m in models"
                :key="m.name"
                :value="m.name"
              >
                {{ m.name }}
              </option>
            </select>

            <label class="text-muted mt-10">System prompt</label>
            <textarea
              v-model="systemPrompt"
              rows="5"
              placeholder="You are a helpful assistant."
              :disabled="streaming"
            />

            <label class="text-muted mt-10">Temperature: {{ temperature.toFixed(1) }}</label>
            <input
              v-model.number="temperature"
              type="range"
              min="0"
              max="2"
              step="0.1"
              :disabled="streaming"
            >

            <label class="text-muted mt-10">Max tokens</label>
            <input
              v-model.number="maxTokens"
              type="number"
              min="1"
              :disabled="streaming"
            >

            <p class="text-muted small mt-20">
              Requests go through the Helix inference gateway
              (<span class="mono">/model/{{ model || '…' }}/-/v1/chat/completions</span>), so virtual-model guardrails and middleware apply.
            </p>
          </aside>

          <section class="chat">
            <div
              ref="transcript"
              class="transcript"
            >
              <div
                v-if="!messages.length"
                class="empty text-muted"
              >
                Send a message to chat with {{ model || 'a model' }}.
              </div>
              <div
                v-for="(m, i) in messages"
                :key="i"
                :class="['message', m.role]"
              >
                <div class="role">
                  {{ m.role === 'user' ? 'You' : model }}
                </div>
                <div class="content">
                  {{ m.content }}<span
                    v-if="streaming && i === messages.length - 1 && m.role === 'assistant'"
                    class="cursor"
                  >▍</span>
                </div>
              </div>
            </div>

            <Banner
              v-if="error"
              color="error"
            >
              {{ error }}
            </Banner>
            <div
              v-if="usage || elapsed !== null"
              class="stats text-muted small"
            >
              <template v-if="elapsed !== null">
                {{ elapsed.toFixed(1) }} s
              </template>
              <template v-if="usage">
                · {{ usage.prompt_tokens }} prompt + {{ usage.completion_tokens }} completion tokens
              </template>
            </div>

            <div class="composer">
              <textarea
                v-model="input"
                rows="3"
                placeholder="Message (Enter to send, Shift+Enter for a new line)"
                :disabled="!model"
                @keydown="onKeydown"
              />
              <div class="composer-actions">
                <button
                  class="btn role-secondary"
                  type="button"
                  :disabled="!messages.length && !error"
                  @click="clear"
                >
                  Clear
                </button>
                <button
                  v-if="streaming"
                  class="btn role-secondary"
                  type="button"
                  @click="stop"
                >
                  Stop
                </button>
                <button
                  v-else
                  class="btn role-primary"
                  type="button"
                  :disabled="!input.trim() || !model"
                  @click="send"
                >
                  Send
                </button>
              </div>
            </div>
          </section>
        </div>
      </HelixContextBar>
    </div>
  </main>
</template>

<style lang="scss" scoped>
.page-header {
  margin-bottom: 24px;

  h1 { margin: 0; }
}

.playground {
  display: grid;
  grid-template-columns: 280px 1fr;
  gap: 16px;
  min-height: 520px;

  @media (max-width: 900px) {
    grid-template-columns: 1fr;
  }
}

.settings {
  display: flex;
  flex-direction: column;
  gap: 4px;
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 16px;

  label { margin: 0; }
}

.chat {
  display: flex;
  flex-direction: column;
  gap: 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 16px;
}

.transcript {
  flex: 1;
  overflow-y: auto;
  max-height: 60vh;
  min-height: 300px;
}

.empty { padding: 40px 0; text-align: center; }

.message {
  padding: 10px 12px;
  border-radius: 6px;
  margin-bottom: 8px;

  &.user { background: var(--accent-btn); }

  .role { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
  .content { white-space: pre-wrap; word-break: break-word; }
}

.cursor { animation: blink 1s steps(1) infinite; }

@keyframes blink { 50% { opacity: 0; } }

.composer textarea { width: 100%; resize: vertical; }

.composer-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 8px;
}

.mono { font-family: monospace; }
.small { font-size: 13px; }
</style>
