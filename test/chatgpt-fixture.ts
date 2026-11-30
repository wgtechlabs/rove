import type { TestContext } from 'node:test';
import type { RuntimeConfig } from '../src/runtime.js';
import { createSecrets } from '../src/secrets.js';

const testModels = [
  'local-model',
  'updated-local-model',
  'controlled-model',
  'fixture',
];

export async function connectChatGPTTestAccount(
  config: Pick<RuntimeConfig, 'authSecret' | 'db'>,
) {
  const secrets = createSecrets(config.authSecret);
  await config.db.run(
    `UPDATE rove_chatgpt SET client_id='test-client',subject='test-subject',
      email='test@example.com',name='Test account',access_token=$1,
      refresh_token=$2,expires_at=$3,scopes='chatgpt.tokens.use.direct'
    WHERE singleton=1`,
    [
      secrets.encrypt('dummy-model-key'),
      secrets.encrypt('dummy-refresh-token'),
      Date.now() + 60 * 60_000,
    ],
  );
}

export async function installChatGPTTestProvider(
  t: TestContext,
  config: Pick<RuntimeConfig, 'authSecret' | 'db'>,
  chatCompletionsURL: string,
) {
  const originalFetch = globalThis.fetch;
  const connect = () => connectChatGPTTestAccount(config);
  await connect();
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url === 'https://api.openai.com/v1/models') {
      return Response.json({
        models: testModels.map((slug) => ({
          slug,
          display_name: slug,
          visibility: 'list',
        })),
      });
    }
    if (url !== 'https://api.openai.com/v1/responses')
      return originalFetch(input, init);

    const request = JSON.parse(String(init.body)) as {
      instructions?: string;
      input?: Array<Record<string, unknown>>;
      model?: string;
      parallel_tool_calls?: boolean;
      tools?: Array<Record<string, unknown>>;
    };
    const messages: Array<Record<string, unknown>> = [
      { role: 'system', content: request.instructions ?? '' },
    ];
    for (const item of request.input ?? []) {
      if (item.type === 'function_call_output') {
        messages.push({
          role: 'tool',
          tool_call_id: item.call_id,
          content: item.output,
        });
      } else if (item.type === 'function_call') {
        messages.push({
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: item.call_id,
              type: 'function',
              function: { name: item.name, arguments: item.arguments },
            },
          ],
        });
      } else {
        messages.push({ role: item.role, content: item.content });
      }
    }
    const tools = (request.tools ?? []).flatMap((namespace) =>
      Array.isArray(namespace.tools)
        ? (namespace.tools as Array<Record<string, unknown>>).map((tool) => ({
            type: 'function',
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            },
          }))
        : [],
    );
    const response = await originalFetch(chatCompletionsURL, {
      method: 'POST',
      redirect: 'manual',
      signal: init.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer dummy-model-key',
      },
      body: JSON.stringify({
        model: request.model,
        messages,
        ...(tools.length
          ? {
              tools,
              parallel_tool_calls: request.parallel_tool_calls,
            }
          : {}),
        stream: false,
        max_completion_tokens: 2048,
      }),
    });
    if (!response.ok) return response;

    const raw = await response.text();
    let completion: Record<string, unknown>;
    try {
      completion = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return new Response('event: response.completed\ndata: invalid-json\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    const choice = Array.isArray(completion.choices)
      ? (completion.choices[0] as Record<string, unknown> | undefined)
      : undefined;
    const message = choice?.message as Record<string, unknown> | undefined;
    const calls = Array.isArray(message?.tool_calls)
      ? (message.tool_calls as Array<Record<string, unknown>>)
      : [];
    const output: Array<Record<string, unknown>> = calls.map((call) => {
      const fn = call.function as Record<string, unknown> | undefined;
      return {
        type: 'function_call',
        call_id: call.id,
        name: fn?.name,
        arguments: fn?.arguments,
      };
    });
    if (
      typeof choice?.finish_reason === 'string' &&
      choice.finish_reason !== 'stop' &&
      !calls.length
    )
      return new Response('event: response.incomplete\ndata: {}\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    if (typeof message?.content === 'string')
      output.push({
        type: 'message',
        content: [{ type: 'output_text', text: message.content }],
      });
    const event = JSON.stringify({
      type: 'response.completed',
      response: { output },
    });
    return new Response(`event: response.completed\ndata: ${event}\n\n`, {
      headers: { 'Content-Type': 'text/event-stream' },
    });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  return {
    connect,
    settings: {
      provider: 'chatgpt',
      model: 'local-model',
      reasoning: 'medium',
      systemPrompt: 'Answer using the company handbook.',
    },
  };
}
