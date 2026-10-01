<script lang="ts" setup>
// Chat with one running deployment of an agent through its OpenAI-compatible
// route. Picking another deployment starts a new conversation.
import { ref, computed, watch, nextTick, onUnmounted } from 'vue';
import { Banner } from '@components/Banner';
import type { HelixInstance } from '../../../services/helix/helix-client';
import type { ChatMessage } from '../../../services/helix/models';
import { chatWithDeployment, type AgentDeployment } from '../../../services/helix/agent-deployments';

const props = defineProps<{ inst: HelixInstance; workspace: string; deployments: AgentDeployment[]; deployment: string }>();
const emit = defineEmits<{ 'update:deployment': [name: string] }>();

const target = computed({
  get: () => props.deployment,
  set: name => emit('update:deployment', name),
});

const running = computed(() => props.deployments.filter(d => d.status === 'running'));

const messages   = ref<ChatMessage[]>([]);
const input      = ref('');
const chatting   = ref(false);
const chatError  = ref<string | null>(null);
const started    = ref<number | null>(null);
const now        = ref(Date.now());
const lastTook   = ref<number | null>(null);
const transcript = ref<HTMLElement | null>(null);
let chatAbort: AbortController | null = null;
let ticker: ReturnType<typeof setInterval> | null = null;

const waited = computed(() => (started.value ? Math.floor((now.value - started.value) / 1000) : 0));

// Default to the first running deployment; drop a target that stopped running
watch(running, (list) => {
  if (!list.some(d => d.name === target.value)) target.value = list[0]?.name || '';
}, { immediate: true });

watch(target, () => {
  chatAbort?.abort();
  messages.value = [];
  chatError.value = null;
  lastTook.value = null;
});

function scrollDown() {
  void nextTick(() => {
    if (transcript.value) transcript.value.scrollTop = transcript.value.scrollHeight;
  });
}

async function send() {
  const text = input.value.trim();
  if (!text || !target.value || chatting.value) return;
  chatError.value = null;
  messages.value.push({ role: 'user', content: text });
  input.value = '';
  const history = [...messages.value];
  messages.value.push({ role: 'assistant', content: '' });
  const idx = messages.value.length - 1;
  chatting.value = true;
  chatAbort = new AbortController();
  started.value = Date.now();
  now.value = started.value;
  ticker = setInterval(() => {
    now.value = Date.now();
  }, 1000);
  scrollDown();
  try {
    await chatWithDeployment(props.inst, props.workspace, target.value, history, {}, (delta) => {
      messages.value[idx].content += delta;
      scrollDown();
    }, chatAbort.signal);
  } catch (e: any) {
    if (e?.name !== 'AbortError') chatError.value = e?.message || 'Chat failed';
  } finally {
    lastTook.value = (Date.now() - (started.value || Date.now())) / 1000;
    if (ticker) clearInterval(ticker);
    ticker = null;
    started.value = null;
    chatting.value = false;
    chatAbort = null;
    if (!messages.value[idx]?.content) messages.value.splice(idx, 1);
  }
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    void send();
  }
}

onUnmounted(() => {
  chatAbort?.abort();
  if (ticker) clearInterval(ticker);
});
</script>

<template>
  <div>
    <div
      v-if="!running.length"
      class="panel-empty"
    >
      No running deployment to chat with. Deploy the agent from the Deployments tab.
    </div>
    <template v-else>
      <div class="picker mb-10">
        <label class="text-muted">Deployment</label>
        <select
          v-model="target"
          aria-label="Deployment"
        >
          <option
            v-for="d in running"
            :key="d.name"
            :value="d.name"
          >
            {{ d.name }}
          </option>
        </select>
      </div>
      <div
        ref="transcript"
        class="transcript"
      >
        <div
          v-if="!messages.length"
          class="panel-empty"
        >
          Agents call tools and the model several times per answer; on CPU a reply can take minutes.
        </div>
        <div
          v-for="(m, i) in messages"
          :key="i"
          :class="['message', m.role]"
        >
          <div class="role">
            {{ m.role === 'user' ? 'You' : target }}
          </div>
          <div class="content">
            <template v-if="m.content">
              {{ m.content }}
            </template>
            <span
              v-else-if="chatting && i === messages.length - 1"
              class="text-muted"
            ><i class="icon icon-spinner icon-spin" /> Working… {{ waited }} s</span>
          </div>
        </div>
      </div>
      <Banner
        v-if="chatError"
        color="error"
      >
        {{ chatError }}
      </Banner>
      <div
        v-if="lastTook !== null && !chatting"
        class="text-muted small"
      >
        {{ lastTook.toFixed(1) }} s
      </div>
      <div class="composer mt-10">
        <textarea
          v-model="input"
          rows="2"
          placeholder="Message (Enter to send)"
          @keydown="onKeydown"
        />
        <div class="form-actions mt-10">
          <button
            v-if="chatting"
            class="btn role-secondary"
            type="button"
            @click="chatAbort?.abort()"
          >
            Stop
          </button>
          <button
            v-else
            class="btn role-primary"
            type="button"
            :disabled="!input.trim()"
            @click="send"
          >
            Send
          </button>
        </div>
      </div>
    </template>
  </div>
</template>

<style lang="scss" scoped>
.picker { max-width: 360px; }

.transcript {
  max-height: 50vh;
  min-height: 160px;
  overflow-y: auto;
}

.message {
  padding: 10px 12px;
  border-radius: 6px;
  margin-bottom: 8px;

  &.user { background: var(--accent-btn); }

  .role { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
  .content { white-space: pre-wrap; word-break: break-word; }
}

.composer textarea { width: 100%; resize: vertical; }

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

.small { font-size: 13px; }
</style>
