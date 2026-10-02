import { describe, it, expect } from 'vitest';
import {
  buildGuardrailConfig, emptyGuardrailForm, guardrailConfigProblem, railFlows,
  type GuardrailForm,
} from '../guardrails';

const form = (over: Partial<GuardrailForm> = {}): GuardrailForm => ({ ...emptyGuardrailForm(), ...over });

// The configs Helix 0.7 ships in the system workspace (prompt texts shortened)
const SYSTEM_CONFIGS: Record<string, Record<string, unknown>> = {
  "default": {
    "models": [],
    "instructions": [
      {
        "type": "general",
        "content": "Below is a conversation between a helpful AI assistant and a user. The bot is designed to generate human-like text based on the input that it receives. The bot is talkative and provides lots of specific details. If the bot does not know the answer to a question, it truthfully says it does not know."
      }
    ],
    "sample_conversation": "user \"Hello there!\"\n  express greeting\nbot express greeting\n  \"Hello! How can I assist you today?\"\nuser \"What can you do for me?\"\n  ask about capabilities\nbot respond about capabilities\n  \"As an AI assistant, I can help you with a wide range of tasks. This includes question answering on various topics, generating text for various purposes and providing suggestions based on your preferences.\"\nuser \"Tell me a bit about the history of NVIDIA.\"\n  ask general question\nbot response for general question\n  \"NVIDIA is a technology company that specializes in designing and manufacturing graphics processing units (GPUs) and other computer hardware. The company was founded in 1993 by Jen-Hsun Huang, Chris Malachowsky, and Curtis Priem.\"\nuser \"tell me more\"\n  request more information\nbot provide more information\n  \"Initially, the company focused on developing 3D graphics processing technology for the PC gaming market. In 1999, NVIDIA released the GeForce 256, the world's first GPU, which was a major breakthrough for the gaming industry. The company continued to innovate in the GPU space, releasing new products and expanding into other markets such as professional graphics, mobile devices, and artificial intelligence.\"\nuser \"thanks\"\n  express appreciation\nbot express appreciation and offer additional help\n  \"You're welcome. If you have any more questions or if there's anything else I can help you with, please don't hesitate to ask.\"\n",
    "prompting_mode": "standard",
    "lowest_temperature": 0.001,
    "enable_multi_step_generation": false,
    "colang_version": "1.0",
    "custom_data": {},
    "rails": {},
    "enable_rails_exceptions": false,
    "passthrough": true,
    "tracing": {
      "enabled": false,
      "adapters": [
        {
          "name": "FileSystem"
        }
      ],
      "span_format": "opentelemetry",
      "enable_content_capture": false
    }
  },
  "content-safety": {
    "models": [
      {
        "type": "main",
        "engine": "nim",
        "parameters": {},
        "mode": "chat"
      },
      {
        "type": "content_safety",
        "engine": "nim",
        "model": "system/nvidia-llama-3-1-nemotron-safety-guard-8b-v3",
        "parameters": {},
        "mode": "chat"
      }
    ],
    "instructions": [
      {
        "type": "general",
        "content": "Below is a conversation between a helpful AI assistant and a user. The bot is designed to generate human-like text based on the input that it receives. The bot is talkative and provides lots of specific details. If the bot does not know the answer to a question, it truthfully says it does not know."
      }
    ],
    "sample_conversation": "user \"Hello there!\"\n  express greeting\nbot express greeting\n  \"Hello! How can I assist you today?\"\nuser \"What can you do for me?\"\n  ask about capabilities\nbot respond about capabilities\n  \"As an AI assistant, I can help you with a wide range of tasks. This includes question answering on various topics, generating text for various purposes and providing suggestions based on your preferences.\"\nuser \"Tell me a bit about the history of NVIDIA.\"\n  ask general question\nbot response for general question\n  \"NVIDIA is a technology company that specializes in designing and manufacturing graphics processing units (GPUs) and other computer hardware. The company was founded in 1993 by Jen-Hsun Huang, Chris Malachowsky, and Curtis Priem.\"\nuser \"tell me more\"\n  request more information\nbot provide more information\n  \"Initially, the company focused on developing 3D graphics processing technology for the PC gaming market. In 1999, NVIDIA released the GeForce 256, the world's first GPU, which was a major breakthrough for the gaming industry. The company continued to innovate in the GPU space, releasing new products and expanding into other markets such as professional graphics, mobile devices, and artificial intelligence.\"\nuser \"thanks\"\n  express appreciation\nbot express appreciation and offer additional help\n  \"You're welcome. If you have any more questions or if there's anything else I can help you with, please don't hesitate to ask.\"\n",
    "prompts": [
      {
        "task": "content_safety_check_input $model=content_safety",
        "content": "(prompt) {{ user_input }}",
        "output_parser": "nemoguard_parse_prompt_safety",
        "max_length": 16000,
        "mode": "standard",
        "max_tokens": 50
      },
      {
        "task": "content_safety_check_output $model=content_safety",
        "content": "(prompt) {{ user_input }} {{ bot_response }}",
        "output_parser": "nemoguard_parse_response_safety",
        "max_length": 16000,
        "mode": "standard",
        "max_tokens": 50
      }
    ],
    "prompting_mode": "standard",
    "lowest_temperature": 0.001,
    "enable_multi_step_generation": false,
    "colang_version": "1.0",
    "custom_data": {},
    "rails": {
      "input": {
        "parallel": false,
        "flows": [
          "content safety check input $model=content_safety"
        ]
      },
      "output": {
        "parallel": false,
        "flows": [
          "content safety check output $model=content_safety"
        ],
        "streaming": {
          "enabled": true,
          "chunk_size": 200,
          "context_size": 50,
          "stream_first": true
        },
        "apply_to_reasoning_traces": false
      }
    },
    "enable_rails_exceptions": false,
    "passthrough": true,
    "tracing": {
      "enabled": false,
      "adapters": [
        {
          "name": "FileSystem"
        }
      ],
      "span_format": "opentelemetry",
      "enable_content_capture": false
    }
  },
  "self-check": {
    "models": [
      {
        "type": "main",
        "engine": "nim",
        "parameters": {},
        "mode": "chat"
      }
    ],
    "instructions": [
      {
        "type": "general",
        "content": "Below is a conversation between a helpful AI assistant and a user. The bot is designed to generate human-like text based on the input that it receives. The bot is talkative and provides lots of specific details. If the bot does not know the answer to a question, it truthfully says it does not know."
      }
    ],
    "sample_conversation": "user \"Hello there!\"\n  express greeting\nbot express greeting\n  \"Hello! How can I assist you today?\"\nuser \"What can you do for me?\"\n  ask about capabilities\nbot respond about capabilities\n  \"As an AI assistant, I can help you with a wide range of tasks. This includes question answering on various topics, generating text for various purposes and providing suggestions based on your preferences.\"\nuser \"Tell me a bit about the history of NVIDIA.\"\n  ask general question\nbot response for general question\n  \"NVIDIA is a technology company that specializes in designing and manufacturing graphics processing units (GPUs) and other computer hardware. The company was founded in 1993 by Jen-Hsun Huang, Chris Malachowsky, and Curtis Priem.\"\nuser \"tell me more\"\n  request more information\nbot provide more information\n  \"Initially, the company focused on developing 3D graphics processing technology for the PC gaming market. In 1999, NVIDIA released the GeForce 256, the world's first GPU, which was a major breakthrough for the gaming industry. The company continued to innovate in the GPU space, releasing new products and expanding into other markets such as professional graphics, mobile devices, and artificial intelligence.\"\nuser \"thanks\"\n  express appreciation\nbot express appreciation and offer additional help\n  \"You're welcome. If you have any more questions or if there's anything else I can help you with, please don't hesitate to ask.\"\n",
    "prompts": [
      {
        "task": "self_check_input",
        "content": "(prompt) {{ user_input }}",
        "max_length": 16000,
        "mode": "standard"
      }
    ],
    "prompting_mode": "standard",
    "lowest_temperature": 0.001,
    "enable_multi_step_generation": false,
    "colang_version": "1.0",
    "custom_data": {},
    "rails": {
      "input": {
        "parallel": false,
        "flows": [
          "self check input"
        ]
      }
    },
    "enable_rails_exceptions": false,
    "passthrough": true,
    "tracing": {
      "enabled": false,
      "adapters": [
        {
          "name": "FileSystem"
        }
      ],
      "span_format": "opentelemetry",
      "enable_content_capture": false
    }
  }
};

describe('buildGuardrailConfig', () => {
  it('builds self-check input and output rails with their prompts', () => {
    const data = buildGuardrailConfig(form());
    expect(railFlows(data)).toEqual({ input: ['self check input'], output: ['self check output'] });
    expect((data.prompts as any[]).map(p => p.task)).toEqual(['self_check_input', 'self_check_output']);
    expect(data.instructions).toEqual([{ type: 'general', content: 'Below is a conversation between a user and a bot.' }]);
    expect(data.models).toBeUndefined();
    expect(guardrailConfigProblem(data)).toBeNull();
  });

  it('leaves out the side that is off, and empty instructions', () => {
    const data = buildGuardrailConfig(form({ checkOutput: false, instructions: ' ' }));
    expect(data.rails).toEqual({ input: { flows: ['self check input'] } });
    expect(data.prompts).toHaveLength(1);
    expect(data.instructions).toBeUndefined();
  });

  it('adds output streaming as a mapping', () => {
    const data = buildGuardrailConfig(form({ checkInput: false, streaming: true, chunkSize: 120 })) as any;
    expect(data.rails.output.streaming).toEqual({ enabled: true, chunk_size: 120 });
    expect(guardrailConfigProblem(data)).toBeNull();
  });
});

describe('guardrailConfigProblem', () => {
  it('accepts every config Helix ships', () => {
    for (const [name, data] of Object.entries(SYSTEM_CONFIGS)) expect(guardrailConfigProblem(data), name).toBeNull();
  });

  it('catches what would only fail at check time', () => {
    expect(guardrailConfigProblem(buildGuardrailConfig(form({ inputPrompt: 'Block it? Yes or No' })))).toMatch('{{ user_input }}');
    expect(guardrailConfigProblem(buildGuardrailConfig(form({ outputPrompt: 'Block {{ user_input }}?' })))).toMatch('{{ bot_response }}');
    expect(guardrailConfigProblem({ rails: { input: { flows: ['self check input'] } } })).toMatch('task self_check_input');
    expect(guardrailConfigProblem({ rails: { output: { flows: ['self check output'], streaming: true } } })).toMatch('not a boolean');
    expect(guardrailConfigProblem({ rails: { output: { flows: [], streaming: { chunk_size: 0 } } } })).toMatch('chunk_size');
    expect(guardrailConfigProblem({ rails: { input: { flows: 'self check input' } } })).toMatch('list of flow names');
    expect(guardrailConfigProblem({ rails: { input: { flows: ['content safety check input $model=content_safety'] } } })).toMatch('type content_safety');
    expect(guardrailConfigProblem([] as any)).toMatch('mapping');
  });

  it('accepts a config with no rails', () => {
    expect(guardrailConfigProblem({})).toBeNull();
  });
});
