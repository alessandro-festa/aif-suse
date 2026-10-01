<script lang="ts" setup>
// Chat with one running deployment of an agent through its OpenAI-compatible
// route. Without a session every message resends the whole conversation; in a
// session the agent keeps it and only the new message goes. Helix keeps no
// transcript, so a session's messages show only while this page is open.
import { ref, computed, watch, nextTick, onUnmounted } from 'vue';
import { Banner } from '@components/Banner';
import type { HelixInstance } from '../../../services/helix/helix-client';
import type { ChatMessage } from '../../../services/helix/models';
import { chatWithDeployment, type AgentDeployment } from '../../../services/helix/agent-deployments';
import {
  listSessions, createSession, closeSession, deleteSession, canChatInSession, sessionLabel, SESSION_HEADER, type AgentSession,
} from '../../../services/helix/agent-sessions';

const props = defineProps<{ inst: HelixInstance; workspace: string; deployments: AgentDeployment[]; deployment: string }>();
const emit = defineEmits<{ 'update:deployment': [name: string] }>();

const target = computed({
  get: () => props.deployment,
  set: name => emit('update:deployment', name),
});

const running = computed(() => props.deployments.filter(d => d.status === 'running'));
const targetDep = computed(() => running.value.find(d => d.name === target.value));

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

// ── Sessions ──
const sessions     = ref<AgentSession[]>([]);
const sessionName  = ref(''); // '' = no session
const newName      = ref('');
const sessionBusy  = ref(false);
const sessionError = ref<string | null>(null);
// Transcripts by "deployment|session", for switching back within this visit
const transcripts = new Map<string, ChatMessage[]>();

const session = computed(() => sessions.value.find(s => s.name === sessionName.value));
const canSend = computed(() => !sessionName.value || (!!session.value && canChatInSession(session.value)));

async function loadSessions() {
  const id = targetDep.value?.id;
  if (!id) {
    sessions.value = [];

    return;
  }
  try {
    sessions.value = (await listSessions(props.inst, props.workspace, id)).data;
    sessionError.value = null;
  } catch (e: any) {
    sessionError.value = e?.message || 'Failed to list sessions';
  }
}

async function sessionAction(run: () => Promise<unknown>) {
  sessionBusy.value = true;
  sessionError.value = null;
  try {
    await run();
  } catch (e: any) {
    sessionError.value = e?.message || 'Session request failed';
  } finally {
    sessionBusy.value = false;
  }
  await loadSessions();
}

function startSession() {
  return sessionAction(async() => {
    const s = await createSession(props.inst, props.workspace, targetDep.value!.id!, newName.value);
    newName.value = '';
    await loadSessions();
    sessionName.value = s.name;
  });
}

function endSession() {
  return sessionAction(() => closeSession(props.inst, props.workspace, sessionName.value));
}

function removeSession() {
  const name = sessionName.value;
  if (!confirm(`Delete session ${ name }?`)) return;

  return sessionAction(async() => {
    await deleteSession(props.inst, props.workspace, name);
    transcripts.delete(`${ target.value }|${ name }`);
    sessionName.value = '';
  });
}

watch(target, () => {
  sessionName.value = '';
  void loadSessions();
}, { immediate: true });

watch([target, sessionName], ([dep, name], [oldDep, oldName]) => {
  chatAbort?.abort();
  transcripts.set(`${ oldDep }|${ oldName }`, messages.value);
  messages.value = transcripts.get(`${ dep }|${ name }`) || [];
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
  if (!text || !target.value || chatting.value || !canSend.value) return;
  chatError.value = null;
  // Switching deployment or session mid-reply swaps messages.value; keep writing to this one
  const list = messages.value;
  list.push({ role: 'user', content: text });
  input.value = '';
  const inSession = session.value;
  const history = inSession ? [{ role: 'user' as const, content: text }] : [...list];
  const opts = inSession ? { headers: { [SESSION_HEADER]: inSession.id } } : {};
  list.push({ role: 'assistant', content: '' });
  const idx = list.length - 1;
  chatting.value = true;
  chatAbort = new AbortController();
  started.value = Date.now();
  now.value = started.value;
  ticker = setInterval(() => {
    now.value = Date.now();
  }, 1000);
  scrollDown();
  try {
    await chatWithDeployment(props.inst, props.workspace, target.value, history, opts, (delta) => {
      list[idx].content += delta;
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
    if (!list[idx]?.content) list.splice(idx, 1);
    // Activity moves the idle deadline; a 409 means the session ended
    if (inSession) void loadSessions();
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
      <div class="sessions mb-10">
        <div class="picker">
          <label class="text-muted">Session</label>
          <select
            v-model="sessionName"
            aria-label="Session"
            :disabled="chatting"
          >
            <option value="">
              No session
            </option>
            <option
              v-for="s in sessions"
              :key="s.name"
              :value="s.name"
            >
              {{ sessionLabel(s) }}
            </option>
          </select>
        </div>
        <template v-if="sessionName">
          <button
            v-if="session && session.status === 'active'"
            class="btn role-secondary"
            type="button"
            :disabled="sessionBusy || chatting"
            @click="endSession"
          >
            Close
          </button>
          <button
            class="btn role-secondary"
            type="button"
            :disabled="sessionBusy || chatting"
            @click="removeSession"
          >
            Delete
          </button>
        </template>
        <template v-else>
          <input
            v-model="newName"
            class="session-name"
            type="text"
            placeholder="Name (optional)"
            aria-label="New session name"
            :disabled="!targetDep?.id"
          >
          <button
            class="btn role-secondary"
            type="button"
            :disabled="sessionBusy || chatting || !targetDep?.id"
            @click="startSession"
          >
            New session
          </button>
        </template>
      </div>
      <Banner
        v-if="sessionError"
        color="error"
      >
        {{ sessionError }}
      </Banner>
      <div
        ref="transcript"
        class="transcript"
      >
        <div
          v-if="!messages.length && session?.last_active_at"
          class="panel-empty"
        >
          Helix doesn't keep transcripts, so earlier messages aren't shown. The agent still remembers them in this session.
        </div>
        <div
          v-else-if="!messages.length"
          class="panel-empty"
        >
          Agents call tools and the model several times per answer; on CPU a reply can take minutes.
          {{ sessionName ? '' : 'Without a session every message resends the whole conversation; start one to let the agent keep it.' }}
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
      <div
        v-if="!canSend"
        class="text-muted small mt-10"
      >
        This session has ended. Start a new session, or chat without one.
      </div>
      <div class="composer mt-10">
        <textarea
          v-model="input"
          rows="2"
          placeholder="Message (Enter to send)"
          :disabled="!canSend"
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
            :disabled="!input.trim() || !canSend"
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

.sessions {
  display: flex;
  align-items: flex-end;
  flex-wrap: wrap;
  gap: 8px;

  .picker { flex: 1 1 260px; }
  .session-name { max-width: 200px; }
}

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
