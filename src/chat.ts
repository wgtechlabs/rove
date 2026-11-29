import { randomUUID } from 'node:crypto';
import { type AgentTools, createAgent } from './agent.js';
import { HttpError, textField } from './auth.js';
import { createChatGPT } from './chatgpt.js';
import {
  createConversationRetention,
  type VisibilityResolver,
} from './conversation-retention.js';
import type { Sql } from './database.js';
import type { Message, ProviderSettings } from './provider.js';
import type { RuntimeConfig } from './runtime.js';
import {
  RuntimeBusyError as ChatBusyError,
  type TurnMetadata,
} from './runtime-state.js';

export { RuntimeBusyError as ChatBusyError } from './runtime-state.js';

const requestIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export async function createChat(
  config: RuntimeConfig,
  tools: AgentTools = {
    instructions: () => '',
    tools: async () => [],
    execute: async () => '',
  },
) {
  const { db, state } = config;
  await state.assertOwned();
  await db.migrate(`
    CREATE TABLE IF NOT EXISTS rove_model (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      provider TEXT NOT NULL DEFAULT 'chatgpt', model TEXT NOT NULL DEFAULT '',
      reasoning TEXT NOT NULL DEFAULT 'medium', system_prompt TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS rove_branding (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      agent_name TEXT NOT NULL DEFAULT 'Rove',
      name TEXT NOT NULL DEFAULT 'Rove', logo TEXT NOT NULL DEFAULT ''
    );
    ALTER TABLE rove_branding ADD COLUMN IF NOT EXISTS agent_name TEXT NOT NULL DEFAULT 'Rove';
    INSERT INTO rove_branding(singleton) VALUES(1) ON CONFLICT(singleton) DO NOTHING;
    ALTER TABLE rove_model ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'chatgpt';
    ALTER TABLE rove_model ADD COLUMN IF NOT EXISTS reasoning TEXT NOT NULL DEFAULT 'medium';
    INSERT INTO rove_model(singleton) VALUES(1) ON CONFLICT(singleton) DO NOTHING;
    ALTER TABLE rove_model DROP COLUMN IF EXISTS base_url;
    ALTER TABLE rove_model DROP COLUMN IF EXISTS api_key;
    CREATE TABLE IF NOT EXISTS rove_conversation (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, updated_at BIGINT NOT NULL, scope TEXT NOT NULL DEFAULT 'web'
    );
    ALTER TABLE rove_conversation ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'default';
    ALTER TABLE rove_conversation ADD COLUMN IF NOT EXISTS model TEXT NOT NULL DEFAULT '';
    ALTER TABLE rove_conversation ADD COLUMN IF NOT EXISTS reasoning TEXT NOT NULL DEFAULT 'default';
    UPDATE rove_model SET provider='chatgpt',model='' WHERE singleton=1 AND provider='ollama';
    UPDATE rove_conversation SET provider='default',model='' WHERE provider='ollama';
    CREATE TABLE IF NOT EXISTS rove_exchange (
      sequence BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      request_id TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL REFERENCES rove_conversation(id),
      prompt TEXT NOT NULL, reply TEXT NOT NULL
    );`);
  const agent = await createAgent(config, tools);
  const purgeTranscripts = await createConversationRetention(config);
  const chatgpt = await createChatGPT(config, db);
  let stopping = false;
  let active: AbortController | undefined;
  const pending = new Set<Promise<unknown>>();
  const retentionControllers = new Set<AbortController>();

  async function work<T>(
    metadata: TurnMetadata,
    action: (signal: AbortSignal) => Promise<T>,
    externalSignal?: AbortSignal,
  ): Promise<T> {
    if (stopping)
      throw new ChatBusyError(
        503,
        'Rove is restarting. Retry your message in a moment.',
      );
    const running = state.withTurn(metadata, async (ownership) => {
      if (stopping)
        throw new ChatBusyError(
          503,
          'Rove is restarting. Retry your message in a moment.',
        );
      active = new AbortController();
      try {
        return await action(
          AbortSignal.any(
            externalSignal
              ? [ownership, active.signal, externalSignal]
              : [ownership, active.signal],
          ),
        );
      } finally {
        active = undefined;
      }
    });
    pending.add(running);
    try {
      return await running;
    } finally {
      pending.delete(running);
    }
  }
  const saved = () => db.get('SELECT * FROM rove_model WHERE singleton=1');
  async function settings() {
    const [oauth, row, branding] = await Promise.all([
      chatgpt.settings(),
      saved(),
      db.get<{ name: string; logo: string; agent_name: string }>(
        'SELECT name,logo,agent_name FROM rove_branding WHERE singleton=1',
      ),
    ]);
    return {
      ...oauth,
      providers: oauth.connected
        ? [
            {
              id: 'chatgpt',
              name: 'OpenAI',
              modelsPath: '/api/admin/chatgpt/models',
            },
          ]
        : [],
      defaultProvider: String(row?.provider ?? 'chatgpt'),
      model: String(row?.model ?? ''),
      reasoning: String(row?.reasoning ?? 'medium'),
      systemPrompt: String(row?.system_prompt ?? ''),
      brandName: String(branding?.name ?? 'Rove'),
      brandLogo: String(branding?.logo ?? ''),
      agentName: String(branding?.agent_name ?? 'Rove'),
      configured: oauth.connected,
    };
  }
  async function provider(id: string): Promise<ProviderSettings> {
    const [defaults, conversation, branding] = await Promise.all([
      saved(),
      db.get<{ provider: string; model: string; reasoning: string }>(
        'SELECT provider,model,reasoning FROM rove_conversation WHERE id=$1',
        [id],
      ),
      db.get<{ agent_name: string }>(
        'SELECT agent_name FROM rove_branding WHERE singleton=1',
      ),
    ]);
    if (!defaults || !conversation)
      throw new HttpError(
        409,
        'Choose a default provider and model in Rove settings before sending a message.',
      );
    const providerChoice =
      conversation.provider === 'default'
        ? String(defaults.provider)
        : conversation.provider;
    if (providerChoice !== 'chatgpt')
      throw new HttpError(409, 'Choose a provider for this conversation.');
    const model =
      conversation.provider === 'default'
        ? String(defaults.model)
        : conversation.model;
    const reasoning =
      conversation.reasoning === 'default'
        ? String(defaults.reasoning)
        : conversation.reasoning;
    if (!model)
      throw new HttpError(409, 'Choose a model for this conversation.');
    if (providerChoice === 'chatgpt' && !(await chatgpt.settings()).connected)
      throw new HttpError(
        409,
        'Connect ChatGPT in Rove settings before using it.',
      );
    return {
      provider: providerChoice,
      model,
      systemPrompt: [
        String(defaults.system_prompt),
        `The assistant's name is ${JSON.stringify(String(branding?.agent_name ?? 'Rove'))}. Use that name when referring to yourself.`,
      ]
        .filter(Boolean)
        .join('\n\n'),
      reasoning: ['low', 'medium', 'high'].includes(reasoning)
        ? (reasoning as ProviderSettings['reasoning'])
        : 'medium',
      ...(providerChoice === 'chatgpt'
        ? { accessToken: chatgpt.accessToken }
        : {}),
    };
  }
  function saveSettings(body: Record<string, unknown>) {
    return work({ kind: 'settings' }, async () => {
      const providerChoice = body.provider;
      const model = textField(body, 'model', 1, 100).trim();
      const systemPrompt = textField(body, 'systemPrompt', 0, 2000);
      const reasoning = body.reasoning;
      if (
        providerChoice !== 'chatgpt' ||
        !['low', 'medium', 'high'].includes(String(reasoning)) ||
        Object.keys(body).some(
          (key) =>
            !['provider', 'model', 'reasoning', 'systemPrompt'].includes(key),
        )
      )
        throw new HttpError(
          400,
          'Choose a provider, model, reasoning level and system instructions.',
        );
      if (providerChoice === 'chatgpt') {
        if (!(await chatgpt.settings()).connected)
          throw new HttpError(
            409,
            'Connect ChatGPT before choosing it as the default provider.',
          );
        const available = await chatgpt.models();
        if (!available.some((item) => item.slug === model))
          throw new HttpError(
            400,
            'Choose a model available to your ChatGPT account.',
          );
      }
      await state.assertOwned();
      await db.run(
        `INSERT INTO rove_model(singleton,provider,model,reasoning,system_prompt) VALUES(1,$1,$2,$3,$4)
        ON CONFLICT(singleton) DO UPDATE SET provider=excluded.provider,model=excluded.model,
        reasoning=excluded.reasoning,system_prompt=excluded.system_prompt`,
        [providerChoice, model, reasoning, systemPrompt],
      );
      return settings();
    });
  }
  function saveBranding(body: Record<string, unknown>) {
    return work({ kind: 'settings' }, async () => {
      const name = textField(body, 'name', 0, 60).trim() || 'Rove';
      const current = await db.get<{ agent_name: string }>(
        'SELECT agent_name FROM rove_branding WHERE singleton=1',
      );
      const agentName =
        body.agentName === undefined
          ? String(current?.agent_name ?? 'Rove')
          : textField(body, 'agentName', 1, 40).trim();
      const logo = body.logo;
      if (
        !/^[\p{L}\p{N} .,'’_-]{1,40}$/u.test(agentName) ||
        typeof logo !== 'string' ||
        logo.length > 390_000 ||
        Object.keys(body).some(
          (key) => !['name', 'agentName', 'logo'].includes(key),
        )
      )
        throw new HttpError(
          400,
          'Choose a valid agent name, company name and logo.',
        );
      if (logo) {
        const match =
          /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(
            logo,
          );
        if (!match?.[1] || !match[2])
          throw new HttpError(400, 'Use a PNG, JPEG or WebP logo.');
        const bytes = Buffer.from(match[2], 'base64');
        const valid =
          (match[1] === 'png' &&
            bytes
              .subarray(0, 8)
              .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) ||
          (match[1] === 'jpeg' &&
            bytes[0] === 255 &&
            bytes[1] === 216 &&
            bytes[2] === 255) ||
          (match[1] === 'webp' &&
            bytes.toString('ascii', 0, 4) === 'RIFF' &&
            bytes.toString('ascii', 8, 12) === 'WEBP');
        if (!valid) throw new HttpError(400, 'The logo file is invalid.');
      }
      await state.assertOwned();
      await db.run(
        `INSERT INTO rove_branding(singleton,name,logo,agent_name) VALUES(1,$1,$2,$3)
        ON CONFLICT(singleton) DO UPDATE SET name=excluded.name,logo=excluded.logo,agent_name=excluded.agent_name`,
        [name, logo, agentName],
      );
      return settings();
    });
  }
  function saveConversationSettings(
    id: string,
    body: Record<string, unknown>,
    scope = 'web',
  ) {
    return work({ kind: 'settings' }, async () => {
      const providerChoice = body.provider;
      const model = body.model;
      const reasoning = body.reasoning;
      if (
        !['default', 'chatgpt'].includes(String(providerChoice)) ||
        typeof model !== 'string' ||
        model.length > 100 ||
        !['default', 'low', 'medium', 'high'].includes(String(reasoning)) ||
        Object.keys(body).some(
          (key) => !['provider', 'model', 'reasoning'].includes(key),
        )
      )
        throw new HttpError(
          400,
          'Choose a provider, model and reasoning level.',
        );
      if (providerChoice === 'chatgpt') {
        if (!(await chatgpt.settings()).connected)
          throw new HttpError(
            409,
            'Connect ChatGPT in Rove settings before using it.',
          );
        if (!(await chatgpt.models()).some((item) => item.slug === model))
          throw new HttpError(
            400,
            'Choose a model available to your ChatGPT account.',
          );
      }
      await state.assertOwned();
      if (
        await db.get(
          "SELECT 1 FROM rove_run WHERE conversation=$1 AND scope=$2 AND status IS DISTINCT FROM 'done' AND NOT expired LIMIT 1",
          [id, `${scope}:${id}`],
        )
      )
        throw new HttpError(
          409,
          'Finish or cancel the current turn before changing its model.',
        );
      const updated = await db.run(
        'UPDATE rove_conversation SET provider=$1,model=$2,reasoning=$3 WHERE id=$4 AND scope=$5',
        [
          providerChoice,
          providerChoice === 'default' ? '' : model,
          reasoning,
          id,
          scope,
        ],
      );
      if (!updated) throw new HttpError(404, 'Conversation not found.');
      return get(id, scope);
    });
  }
  function disconnect() {
    return work({ kind: 'settings' }, async () => {
      await state.assertOwned();
      await db.run(
        "UPDATE rove_model SET model='' WHERE singleton=1 AND provider='chatgpt'",
      );
      await chatgpt.disconnect();
      return settings();
    });
  }
  function completeChatGPTSignIn(params: URLSearchParams) {
    return work({ kind: 'settings' }, (signal) =>
      chatgpt.completeSignIn(params, signal),
    );
  }
  async function listPage(
    scope = 'web',
    options: {
      state?: 'active' | 'archived' | 'all';
      limit?: number;
      cursor?: string;
    } = {},
  ) {
    const filter = options.state ?? 'active';
    const limit = options.limit ?? 50;
    if (
      !['active', 'archived', 'all'].includes(filter) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new HttpError(
        400,
        'Choose active, archived or all and a page size from 1 to 100.',
      );
    let after: { updatedAt: number; id: string } | undefined;
    if (options.cursor) {
      try {
        if (options.cursor.length > 1000) throw new Error('Invalid cursor');
        const value = JSON.parse(
          Buffer.from(options.cursor, 'base64url').toString(),
        );
        if (
          value.scope !== scope ||
          value.state !== filter ||
          !Number.isSafeInteger(value.updatedAt) ||
          typeof value.id !== 'string' ||
          value.id.length > 100
        )
          throw new Error('Invalid cursor');
        after = value;
      } catch {
        throw new HttpError(400, 'Invalid conversation page cursor.');
      }
    }
    const items = await db.all<{
      id: string;
      title: string;
      updatedAt: number;
      archivedAt: number | null;
      lastActivityAt: number;
      expiredAt: number | null;
    }>(
      `SELECT id,title,updated_at AS "updatedAt",archived_at AS "archivedAt",
       last_activity_at AS "lastActivityAt",expired_at AS "expiredAt"
       FROM rove_conversation WHERE scope=$1
       ${filter === 'active' ? 'AND archived_at IS NULL' : filter === 'archived' ? 'AND archived_at IS NOT NULL' : ''}
       ${after ? 'AND (updated_at < $3 OR (updated_at=$3 AND id > $4))' : ''}
       ORDER BY updated_at DESC,id LIMIT $2`,
      after
        ? [scope, limit + 1, after.updatedAt, after.id]
        : [scope, limit + 1],
    );
    const hasMore = items.length > limit;
    if (hasMore) items.pop();
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        hasMore && last
          ? Buffer.from(
              JSON.stringify({
                scope,
                state: filter,
                updatedAt: last.updatedAt,
                id: last.id,
              }),
            ).toString('base64url')
          : null,
    };
  }
  async function list(scope = 'web') {
    return (await listPage(scope)).items;
  }
  async function archive(
    id: string,
    body: Record<string, unknown>,
    scope = 'web',
  ) {
    if (
      typeof body.archived !== 'boolean' ||
      !Number.isSafeInteger(body.expectedUpdatedAt) ||
      Object.keys(body).some(
        (key) => !['archived', 'expectedUpdatedAt'].includes(key),
      )
    )
      throw new HttpError(
        400,
        'Provide an archive choice and the current conversation timestamp.',
      );
    await state.assertOwned();
    const changed = await db.run(
      `UPDATE rove_conversation SET archived_at=CASE WHEN $1 THEN $2::bigint ELSE NULL END,
       updated_at=GREATEST(updated_at+1,$2) WHERE id=$3 AND scope=$4 AND updated_at=$5`,
      [body.archived, Date.now(), id, scope, body.expectedUpdatedAt],
    );
    if (!changed) {
      if (
        !(await db.get(
          'SELECT 1 FROM rove_conversation WHERE id=$1 AND scope=$2',
          [id, scope],
        ))
      )
        throw new HttpError(404, 'Conversation not found.');
      throw new HttpError(
        409,
        'This conversation changed. Reload it before changing its archive status.',
      );
    }
    return get(id, scope);
  }
  async function acceptInput(tx: Sql, id: string, restore = true) {
    await tx.run(
      `UPDATE rove_conversation SET archived_at=CASE WHEN $3 THEN NULL ELSE archived_at END,expired_at=NULL,title_redacted=FALSE,
       last_activity_at=$1,updated_at=GREATEST(updated_at+1,$1),retention_checked_at=0 WHERE id=$2`,
      [Date.now(), id, restore],
    );
  }
  async function readMessages(
    id: string,
    exclude = new Set<string>(),
  ): Promise<Message[]> {
    return (
      await db.all(
        'SELECT request_id,prompt,reply FROM rove_exchange WHERE conversation_id=$1 AND NOT expired ORDER BY sequence LIMIT 100',
        [id],
      )
    )
      .filter((item) => !exclude.has(String(item.request_id)))
      .flatMap((item) => [
        { role: 'user' as const, content: String(item.prompt) },
        { role: 'assistant' as const, content: String(item.reply) },
      ]);
  }
  async function persist(
    id: string,
    requestId: string,
    content: string,
    answer: string,
  ) {
    await state.assertOwned();
    await db.transaction(async (tx) => {
      const conversation = await tx.get(
        'SELECT title FROM rove_conversation WHERE id=$1 FOR UPDATE',
        [id],
      );
      if (!conversation) throw new HttpError(404, 'Conversation not found.');
      if (
        await tx.get('SELECT 1 FROM rove_run WHERE id=$1 AND expired', [
          requestId,
        ])
      )
        return;
      const inserted = await tx.run(
        `INSERT INTO rove_exchange(request_id,conversation_id,prompt,reply)
        VALUES($1,$2,$3,$4) ON CONFLICT(request_id) DO NOTHING`,
        [requestId, id, content, answer],
      );
      if (!inserted) return;
      const count = await tx.get(
        'SELECT COUNT(*) AS count FROM rove_exchange WHERE conversation_id=$1 AND NOT expired',
        [id],
      );
      await tx.run(
        'UPDATE rove_conversation SET title=$1,updated_at=GREATEST(updated_at+1,$2) WHERE id=$3',
        [
          Number(count?.count) === 1
            ? content.slice(0, 80)
            : conversation.title,
          Date.now(),
          id,
        ],
      );
    });
  }
  async function get(id: string, scope = 'web') {
    const owned = await db.get(
      'SELECT id FROM rove_conversation WHERE id=$1 AND scope=$2',
      [id, scope],
    );
    if (!owned) throw new HttpError(404, 'Conversation not found.');
    // Repair a crash after the durable model result but before its presentation.
    for (const run of await agent.completed(id, `${scope}:${id}`)) {
      if (
        !(await db.get('SELECT 1 FROM rove_exchange WHERE request_id=$1', [
          run.id,
        ]))
      )
        await persist(id, run.id, run.prompt, run.answer || '');
    }
    const row = await db.get(
      'SELECT id,title,updated_at AS "updatedAt",archived_at AS "archivedAt",last_activity_at AS "lastActivityAt",expired_at AS "expiredAt",provider,model,reasoning FROM rove_conversation WHERE id=$1 AND scope=$2',
      [id, scope],
    );
    if (!row) throw new HttpError(404, 'Conversation not found.');
    const messages = await readMessages(id);
    const pending = await agent.pending(id, `${scope}:${id}`);
    return {
      ...(pending ? { pending } : {}),
      id: String(row.id),
      title: String(row.title),
      updatedAt: Number(row.updatedAt),
      archivedAt: row.archivedAt === null ? null : Number(row.archivedAt),
      lastActivityAt: Number(row.lastActivityAt),
      expiredAt: row.expiredAt === null ? null : Number(row.expiredAt),
      provider: String(row.provider),
      model: String(row.model),
      reasoning: String(row.reasoning),
      messages: pending
        ? [...messages, { role: 'user' as const, content: pending.prompt }]
        : messages,
    };
  }
  async function create(scope = 'web') {
    await state.assertOwned();
    const id = randomUUID();
    await db.run(
      'INSERT INTO rove_conversation(id,title,updated_at,scope,last_activity_at) VALUES($1,$2,$3,$4,$3)',
      [id, 'New conversation', Date.now(), scope],
    );
    return get(id, scope);
  }
  async function send(
    id: string,
    body: Record<string, unknown>,
    scope = 'web',
    onText?: (delta: string) => void,
    requestSignal?: AbortSignal,
  ) {
    const content = textField(body, 'content', 1, 4000).trim();
    const requestId = textField(body, 'requestId', 36, 36);
    if (!content || !requestIdPattern.test(requestId))
      throw new HttpError(400, 'Send a message with a valid request ID.');
    return work(
      { kind: 'message', conversation: id, scope, requestId },
      async (signal) => {
        const conversation = await get(id, scope);
        const actionRequests = new Set(
          (await agent.completed(id, `${scope}:${id}`))
            .filter((run) => run.direct)
            .map((run) => run.id),
        );
        const previous = await db.get(
          'SELECT conversation_id,prompt,expired FROM rove_exchange WHERE request_id=$1',
          [requestId],
        );
        if (previous) {
          if (previous.expired)
            throw new HttpError(
              410,
              'This request has expired and cannot be replayed. Send a new message.',
            );
          if (
            previous.conversation_id !== id ||
            previous.prompt !== content ||
            actionRequests.has(requestId)
          )
            throw new HttpError(
              409,
              'This request ID was already used for another message.',
            );
          return conversation;
        }
        if (conversation.messages.length >= 200)
          throw new HttpError(
            409,
            'This conversation has reached 100 replies. Start a new conversation.',
          );
        const model = await provider(id);
        const history = (await readMessages(id, actionRequests)).slice(-40);
        while (
          history.reduce(
            (total, message) => total + message.content.length,
            content.length,
          ) > 60000
        )
          history.splice(0, 2);
        history.push({ role: 'user', content });
        const result = await agent.start(
          requestId,
          id,
          `${scope}:${id}`,
          content,
          history,
          model,
          signal,
          (tx) => acceptInput(tx, id),
          onText,
        );
        if (result.status === 'done')
          await persist(id, requestId, content, result.answer || '');
        return get(id, scope);
      },
      requestSignal,
    );
  }
  function requestAction(id: string, body: Record<string, unknown>) {
    return work(
      { kind: 'action', conversation: id, scope: 'web' },
      async (signal) => {
        if (
          Object.keys(body).some(
            (key) =>
              !['name', 'arguments', 'requestId', 'revision'].includes(key),
          )
        )
          throw new HttpError(
            400,
            'Send only an action name, arguments, request ID and revision.',
          );
        const name = textField(body, 'name', 1, 160);
        const revision =
          body.revision === undefined
            ? undefined
            : textField(body, 'revision', 1, 256);
        const requestId = textField(body, 'requestId', 36, 36);
        if (!requestIdPattern.test(requestId))
          throw new HttpError(
            400,
            'Request an action with a valid request ID.',
          );
        const conversation = await get(id);
        const previous = await db.get(
          'SELECT 1 FROM rove_exchange WHERE request_id=$1',
          [requestId],
        );
        if (!previous && conversation.messages.length >= 200)
          throw new HttpError(
            409,
            'This conversation has reached 100 replies. Start a new conversation.',
          );
        await agent.requestAction(
          requestId,
          id,
          `web:${id}`,
          name,
          body.arguments,
          signal,
          revision,
          (tx) => acceptInput(tx, id),
        );
        return get(id);
      },
    );
  }
  function decide(id: string, body: Record<string, unknown>, scope = 'web') {
    return work(
      { kind: 'approval', conversation: id, scope },
      async (signal) => {
        await get(id, scope);
        const approvalId = textField(body, 'approvalId', 36, 36);
        const decision = textField(body, 'decision', 1, 10);
        const result = await agent.decide(
          id,
          `${scope}:${id}`,
          approvalId,
          decision,
          () => provider(id),
          signal,
          (tx) => acceptInput(tx, id, false),
        );
        if (result.status === 'done')
          await persist(id, result.id, result.prompt, result.answer || '');
        return get(id, scope);
      },
    );
  }
  function cancelPending() {
    stopping = true;
    active?.abort();
    for (const controller of retentionControllers) controller.abort();
  }
  return {
    chatgpt,
    settings,
    saveSettings,
    saveBranding,
    saveConversationSettings,
    disconnect,
    completeChatGPTSignIn,
    list,
    listPage,
    archive,
    async purgeExpired(
      now = Date.now(),
      resolveVisibility?: VisibilityResolver,
    ) {
      if (stopping) throw new ChatBusyError(503, 'Rove is restarting.');
      const controller = new AbortController();
      retentionControllers.add(controller);
      const running = purgeTranscripts(
        now,
        resolveVisibility,
        AbortSignal.any([state.signal, controller.signal]),
        (action) => work({ kind: 'retention' }, action),
      );
      pending.add(running);
      try {
        return await running;
      } finally {
        retentionControllers.delete(controller);
        pending.delete(running);
      }
    },
    get,
    create,
    send,
    requestAction,
    decide,
    cancelPending,
    async close() {
      cancelPending();
      await Promise.allSettled(pending);
    },
  };
}
