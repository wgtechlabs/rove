import { mountManage } from './manage.js';

// Static markup only. Conversation and account values always use textContent/value.
async function streamApi(path, body, onText) {
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      Accept: 'text/event-stream',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const failure = new Error(
      data.message || 'This request could not be completed. Try again.',
    );
    failure.status = response.status;
    throw failure;
  }
  if (!response.body) throw new Error('Rove returned an empty response.');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  let eventName = '';
  let eventData = '';
  let result;
  function dispatchEvent() {
    if (!eventData) {
      eventName = '';
      return;
    }
    const data = JSON.parse(eventData);
    if (eventName === 'delta' && typeof data.text === 'string')
      onText(data.text);
    else if (eventName === 'done') result = data;
    else if (eventName === 'error') {
      const failure = new Error(
        data.message || 'Rove could not finish the reply.',
      );
      failure.status = data.status;
      throw failure;
    }
    eventName = '';
    eventData = '';
  }
  function processLine(line) {
    if (line.startsWith('event: ')) eventName = line.slice(7);
    else if (line.startsWith('data: '))
      eventData += `${eventData ? '\n' : ''}${line.slice(6)}`;
    else if (!line) dispatchEvent();
  }
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      let newline = buffered.indexOf('\n');
      while (newline !== -1) {
        processLine(buffered.slice(0, newline).replace(/\r$/, ''));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf('\n');
      }
    }
    buffered += decoder.decode();
    if (buffered) processLine(buffered.replace(/\r$/, ''));
    dispatchEvent();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (!result) throw new Error('Rove ended the reply before it was complete.');
  return result;
}

export function mountChat(main, admin, api, expire, signout) {
  let alive = true;
  let busy = false;
  let settings;
  let current;
  let sending;
  let conversations = [];
  let listState = 'active';
  let nextCursor = null;
  let manager;
  const modelCatalogues = Object.create(null);
  const drafts = new Map();
  const actionRequests = new Map();
  const avatar = document.querySelector('.brand-mark');
  const brandImage = document.createElement('img');
  brandImage.className = 'brand-image';
  brandImage.alt = '';
  brandImage.hidden = true;
  avatar.after(brandImage);
  let brandName = 'Rove';
  let agentName = 'Rove';
  let brandLogo = '';
  let logoDraft;
  avatar.dataset.expression = 'idle';
  document.title = `${brandName} · Chat`;
  document.body.classList.add('app-shell');
  main.className = 'workspace';
  main.innerHTML = `
    <aside class="sidebar" aria-label="Conversations">
      <div class="sidebar-heading"><h2>Conversations</h2><button id="new-chat" class="secondary" type="button">New chat</button></div>
      <label class="small" for="conversation-filter">Show conversations</label><select id="conversation-filter"><option value="active">Active</option><option value="archived">Archived</option></select>
      <p id="list-status" class="small" role="status">Loading conversations…</p>
      <nav id="conversation-list" aria-label="Saved conversations"></nav>
      <button id="load-conversations" class="secondary" type="button" hidden>Load more conversations</button>
      <div class="sidebar-account"><button id="manage-open" class="secondary nav-action" type="button"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 3.5 14 5l2.4-.2.8 2.2 2 1.3-.7 2.3.7 2.3-2 1.3-.8 2.2L14 16.2 12 18l-2-1.8-2.4.4-.8-2.2-2-1.3.7-2.3-.7-2.3 2-1.3.8-2.2 2.4.2L12 3.5Z"/><circle cx="12" cy="11.5" r="2.4"/></svg>Customize</button><button id="settings-open" class="secondary nav-action" type="button"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="9" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="8" cy="18" r="2"/></svg>Settings</button><strong id="account-name"></strong><span id="account-email" class="small"></span><span class="small">Administrator</span></div>
    </aside>
    <div class="workspace-content">
      <p id="workspace-error" class="error" role="alert" tabindex="-1"></p><button id="reload-workspace" class="secondary" type="button" hidden>Reload workspace</button>
      <section id="chat-view" class="chat-view" aria-labelledby="chat-title">
        <div class="chat-heading"><div class="chat-heading-copy"><h1 id="chat-title" tabindex="-1">Start a conversation</h1></div><div class="chat-actions"><button id="archive-chat" class="secondary" type="button" hidden>Archive conversation</button><button id="proposals-open" class="secondary" type="button">View proposals</button></div></div><div id="proposal-list" hidden></div>
        <p id="conversation-notice" class="hint" role="status" hidden></p>
        <div id="messages" class="messages" role="log" aria-label="Messages" aria-live="polite" aria-relevant="additions"></div>
        <div id="chat-empty" class="chat-empty"><h2>A place to think things through.</h2><p id="empty-description">Connect a model, then start a conversation.</p><button id="connect-model" class="primary" type="button" hidden>Connect a model</button></div>
        <form id="composer" class="composer"><label for="message" id="message-label">Message Rove</label><textarea id="message" name="content" rows="3" maxlength="4000" placeholder="Ask Rove anything…" required aria-describedby="composer-hint"></textarea><p id="composer-hint" class="small">Enter for a new line. Ctrl or ⌘ + Enter to send.</p><div class="composer-toolbar"><div id="session-picker" class="session-picker" hidden><button id="session-picker-trigger" class="session-picker-trigger" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="session-picker-popover"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="9" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="8" cy="18" r="2"/></svg><span id="session-picker-summary">Model · Reasoning</span><svg class="picker-chevron" aria-hidden="true" viewBox="0 0 24 24"><path d="m7 10 5 5 5-5"/></svg></button><div id="session-picker-popover" class="session-picker-popover" role="dialog" aria-label="Model and reasoning options" hidden><div class="session-picker-heading"><h2>Response settings</h2><button id="session-picker-close" class="picker-close" type="button" aria-label="Close model options">×</button></div><label id="session-provider-wrap" for="session-provider" hidden>Provider<select id="session-provider"><option value="default">Rove default</option></select></label><label for="session-model">Model<select id="session-model"></select></label><fieldset class="session-reasoning"><legend>Reasoning effort</legend><div id="session-reasoning-options" class="session-reasoning-options" role="group" aria-label="Reasoning effort"><button type="button" data-reasoning="default" aria-pressed="false">Default</button><button type="button" data-reasoning="low" aria-pressed="false">Low</button><button type="button" data-reasoning="medium" aria-pressed="false">Medium</button><button type="button" data-reasoning="high" aria-pressed="false">High</button></div></fieldset></div></div><button id="send-message" class="primary" type="submit">Send</button></div><p id="send-status" class="small" role="status"></p><p id="retention-notice" class="small">Private chat content expires after 14 days of inactivity. Archiving does not change this period.</p></form>
      </section>
      <section id="manage-view" class="settings-view" hidden></section>
      <section id="settings-view" class="settings-view" aria-labelledby="settings-title" hidden>
        <div class="settings-heading"><div><h1 id="settings-title" tabindex="-1">Settings</h1><p class="description">Connect providers and choose defaults for new chats.</p></div><button id="settings-close" class="secondary icon-button" type="button"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="m14.5 5-7 7 7 7M8 12h12"/></svg>Back to chat</button></div>
        <section class="provider-settings" aria-labelledby="providers-title"><h2 id="providers-title">Providers</h2><div class="provider-row"><div class="provider-identity"><span class="provider-icon provider-openai" aria-hidden="true"><img src="/brand/providers/openai.svg" alt=""></span><div><h3>OpenAI</h3><p id="chatgpt-account" class="hint" role="status"></p></div></div><div class="provider-actions"><button id="connect-chatgpt" class="secondary icon-button" type="button"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5"/></svg>Continue with ChatGPT</button><button id="disconnect-model" class="secondary icon-button" type="button" hidden><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2M5 7h14l-1 14H6L5 7ZM3 7h18"/></svg>Disconnect</button></div></div><p id="local-only-hint" class="hint">ChatGPT sign-in currently works with a local Rove install only.</p></section>
        <form id="model-settings" class="default-model-settings"><h2>Defaults for new chats</h2><label for="model-id">Model</label><select id="model-id" name="model" required></select><fieldset class="reasoning-picker"><legend>Reasoning effort</legend><div class="reasoning-options"><label for="reasoning-low"><input type="radio" id="reasoning-low" name="reasoning" value="low"><span>Low</span></label><label for="reasoning-medium"><input type="radio" id="reasoning-medium" name="reasoning" value="medium"><span>Medium</span></label><label for="reasoning-high"><input type="radio" id="reasoning-high" name="reasoning" value="high"><span>High</span></label></div></fieldset><label for="system-prompt">System instructions <span class="optional">(optional)</span></label><textarea id="system-prompt" name="systemPrompt" rows="5" maxlength="2000" placeholder="Describe how Rove should respond." aria-describedby="system-hint"></textarea><p id="system-hint" class="hint">Applied to new messages in every conversation. Up to 2,000 characters.</p><div class="settings-actions"><button id="save-settings" class="primary" type="submit">Save defaults</button></div></form>
        <p id="settings-status" class="hint" role="status"></p>
      </section>
    </div>`;
  const find = (selector) => main.querySelector(selector);
  const error = find('#workspace-error');
  const composer = find('#composer');
  const message = find('#message');
  const settingsView = find('#settings-view');
  const providerSettings =
    typeof settingsView?.querySelector === 'function'
      ? settingsView.querySelector('.provider-settings')
      : undefined;
  if (typeof providerSettings?.insertAdjacentHTML === 'function')
    providerSettings.insertAdjacentHTML(
      'beforebegin',
      `<section class="branding-settings" aria-labelledby="branding-title">
      <h2 id="branding-title">Workspace identity</h2>
      <p class="hint">Name your AI agent and brand the webchat for your company.</p>
      <form id="branding-form">
        <label for="agent-name">AI agent name</label>
        <input id="agent-name" name="agentName" type="text" maxlength="40" autocomplete="off" required aria-describedby="agent-name-hint">
        <p id="agent-name-hint" class="hint">Shown as the assistant in chat and used in connected integrations.</p>
        <label for="brand-name">Company name</label>
        <input id="brand-name" name="name" type="text" maxlength="60" autocomplete="organization">
        <label for="brand-logo-file">Company logo <span class="optional">(optional)</span></label>
        <div class="branding-logo-row"><img id="brand-logo-preview" alt="" hidden><input id="brand-logo-file" type="file" accept="image/png,image/jpeg,image/webp" aria-describedby="brand-logo-hint"></div>
        <p id="brand-logo-hint" class="hint">PNG, JPEG or WebP, up to 280 KB. The logo appears in the webchat header.</p>
        <div class="settings-actions"><button class="primary" type="submit">Save identity</button><button id="brand-logo-remove" class="secondary" type="button">Remove logo</button></div>
        <p id="branding-status" class="hint" role="status"></p>
      </form>
    </section>`,
    );
  const chatView = find('#chat-view');
  const send = find('#send-message');
  find('#account-name').textContent = admin.name;
  find('#account-email').textContent = admin.email;

  function setBusy(value) {
    busy = value;
    main.setAttribute('aria-busy', String(value));
    for (const control of main.querySelectorAll(
      'button, input, textarea, select',
    )) {
      control.disabled = value || control.dataset.unavailable === 'true';
    }
    signout.disabled = value;
    find('#settings-open').disabled = value || !settings;
    find('#new-chat').disabled = value || !settings;
    find('#proposals-open').disabled = value || !current;
    find('#archive-chat').disabled = value || !current;
    message.disabled =
      value || !settings?.configured || Boolean(current?.pending);
    send.disabled = value || !settings?.configured || Boolean(current?.pending);
    for (const control of main.querySelectorAll(
      '.session-picker select, .session-picker-trigger, .session-reasoning-options button',
    ))
      control.disabled = value || control.dataset.unavailable === 'true';
  }

  function handleFailure(failure) {
    if (!alive) return;
    if (failure.status === 401) {
      expire();
      return;
    }
    if (avatar.dataset.expression === 'thinking')
      avatar.dataset.expression = 'unsure';
    error.textContent =
      failure instanceof TypeError
        ? 'Rove could not be reached. Check your connection and try again.'
        : failure.message;
    if (!settings) {
      find('#reload-workspace').hidden = false;
      find('#list-status').textContent = 'Conversations could not be loaded.';
      composer.hidden = true;
    }
    error.focus();
  }

  async function run(action) {
    if (busy || !alive) return;
    error.textContent = '';
    avatar.dataset.expression = 'idle';
    setBusy(true);
    try {
      await action();
    } catch (failure) {
      handleFailure(failure);
    } finally {
      if (alive) setBusy(false);
    }
  }

  function renderList() {
    const list = find('#conversation-list');
    list.replaceChildren();
    find('#list-status').textContent = conversations.length
      ? ''
      : listState === 'archived'
        ? 'No archived conversations.'
        : 'Your active conversations will appear here.';
    find('#load-conversations').hidden = !nextCursor;
    for (const conversation of conversations) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'conversation-link';
      button.textContent = conversation.title;
      button.title = conversation.title;
      if (current?.id === conversation.id)
        button.setAttribute('aria-current', 'page');
      button.onclick = () =>
        run(async () => {
          const result = await api(
            `/api/admin/conversations/${conversation.id}`,
          );
          if (!alive) return;
          current = result;
          showChat({ scrollToBottom: true });
          renderList();
        });
      button.disabled = busy;
      list.append(button);
    }
  }

  async function loadList(append = false, state = listState) {
    const query = `?state=${state}${append && nextCursor ? `&cursor=${encodeURIComponent(nextCursor)}` : ''}`;
    const result = await api(`/api/admin/conversations${query}`);
    if (!alive) return;
    listState = state;
    find('#conversation-filter').value = state;
    const incoming = result.conversations;
    conversations = append
      ? [
          ...conversations,
          ...incoming.filter(
            (item) => !conversations.some((saved) => saved.id === item.id),
          ),
        ]
      : incoming;
    nextCursor = result.nextCursor;
    renderList();
  }

  function updateConversation(conversation) {
    current = conversation;
    renderSessionModelControls();
    find('#proposal-list').hidden = true;
    conversations = [
      ...(Boolean(conversation.archivedAt) === (listState === 'archived')
        ? [conversation]
        : []),
      ...conversations.filter((item) => item.id !== conversation.id),
    ];
    renderList();
  }

  function applyBranding(config) {
    brandName = config.brandName || 'Rove';
    agentName = config.agentName || 'Rove';
    brandLogo = config.brandLogo || '';
    find('#manage-open').lastChild.textContent = 'Customize';
    find('#message-label').textContent = `Message ${agentName}`;
    find('#message').placeholder = `Ask ${agentName} anything…`;
    const wordmark = document.querySelector('.wordmark');
    wordmark.querySelector('span').textContent = brandName;
    wordmark.setAttribute('aria-label', `${brandName} home`);
    document.title = settingsView.hidden
      ? find('#manage-view').hidden
        ? `${brandName} · Chat`
        : `${brandName} · Customize`
      : `${brandName} · Settings`;
    avatar.hidden = Boolean(brandLogo);
    brandImage.hidden = !brandLogo;
    if (brandLogo) brandImage.src = brandLogo;
    let favicon = document.querySelector('#company-favicon');
    if (brandLogo) {
      if (!favicon) {
        favicon = document.createElement('link');
        favicon.id = 'company-favicon';
        favicon.rel = 'icon';
        document.head.append(favicon);
      }
      favicon.href = brandLogo;
    } else {
      favicon?.remove();
    }
  }

  function renderMessages({ scrollToBottom = false } = {}) {
    const messages = find('#messages');
    messages.replaceChildren();
    for (const item of current?.messages ?? []) {
      const article = document.createElement('article');
      article.className = `message message-${item.role === 'user' ? 'user' : 'assistant'}`;
      const label = document.createElement('h2');
      label.textContent = item.role === 'user' ? 'You' : agentName;
      const content = document.createElement('div');
      content.className = 'message-content';
      content.textContent = item.content;
      article.append(label, content);
      messages.append(article);
    }
    if (sending?.conversationId === current?.id) {
      const userMessage = document.createElement('article');
      userMessage.className = 'message message-user';
      const userLabel = document.createElement('h2');
      userLabel.textContent = 'You';
      const userContent = document.createElement('div');
      userContent.className = 'message-content';
      userContent.textContent = sending.content;
      userMessage.append(userLabel, userContent);
      messages.append(userMessage);

      if (sending.reply) {
        const reply = document.createElement('article');
        reply.className = 'message message-assistant message-streaming';
        const replyLabel = document.createElement('h2');
        replyLabel.textContent = agentName;
        const replyContent = document.createElement('div');
        replyContent.className = 'message-content';
        replyContent.textContent = sending.reply;
        reply.append(replyLabel, replyContent);
        messages.append(reply);
      } else {
        const thinking = document.createElement('article');
        thinking.className = 'message message-assistant message-thinking';
        thinking.setAttribute('role', 'status');
        const thinkingLabel = document.createElement('h2');
        thinkingLabel.textContent = agentName;
        const thinkingContent = document.createElement('div');
        thinkingContent.className = 'message-content';
        thinkingContent.textContent = 'Thinking';
        const dots = document.createElement('span');
        dots.className = 'thinking-dots';
        dots.setAttribute('aria-hidden', 'true');
        dots.textContent = '•••';
        thinkingContent.append(dots);
        thinking.append(thinkingLabel, thinkingContent);
        messages.append(thinking);
      }
    }
    if (current?.pending) {
      const pending = current.pending;
      const panel = document.createElement('section');
      panel.className = 'approval';
      const heading = document.createElement('h2');
      heading.textContent =
        pending.status === 'waiting'
          ? 'Review this action'
          : 'Continue after the saved result';
      const description = document.createElement('p');
      description.textContent = `${pending.label || pending.name}: ${pending.description || 'Proposed action.'} Administrator approval is required. Review the exact arguments below. Approval expires after 15 minutes.`;
      const args = document.createElement('pre');
      try {
        args.textContent = JSON.stringify(
          pending.detail ? JSON.parse(pending.detail) : pending.arguments,
          null,
          2,
        );
      } catch {
        args.textContent = pending.detail;
      }
      const actions = document.createElement('div');
      actions.className = 'settings-actions';
      for (const decision of pending.status === 'waiting'
        ? ['approve', 'deny']
        : ['approve']) {
        const control = document.createElement('button');
        control.type = 'button';
        control.className = decision === 'approve' ? 'primary' : 'secondary';
        control.textContent =
          pending.status !== 'waiting'
            ? 'Continue reply'
            : decision === 'approve'
              ? 'Approve this action'
              : 'Deny action';
        control.onclick = () =>
          run(async () => {
            avatar.dataset.expression = 'thinking';
            const result = await api(
              `/api/admin/conversations/${current.id}/approval`,
              { approvalId: pending.id, decision },
            );
            if (!alive) return;
            avatar.dataset.expression = 'idle';
            updateConversation(result);
            renderMessages();
          });
        actions.append(control);
      }
      panel.append(heading, description, args, actions);
      messages.append(panel);
    }
    find('#chat-empty').hidden = Boolean(
      current?.messages.length || current?.pending,
    );
    find('#proposals-open').hidden = !current;
    find('#chat-title').textContent = current?.title || 'Start a conversation';
    const archive = find('#archive-chat');
    archive.hidden = !current;
    archive.textContent = current?.archivedAt
      ? 'Restore conversation'
      : 'Archive conversation';
    const notice = find('#conversation-notice');
    notice.textContent = [
      current?.archivedAt
        ? 'Archived. Restore it or send a new message to return it to Active.'
        : '',
      current?.expiredAt
        ? 'Earlier messages expired under the retention policy. They cannot be restored. You can continue with a new message.'
        : '',
    ]
      .filter(Boolean)
      .join(' ');
    notice.hidden = !notice.textContent;
    message.value = drafts.get(current?.id)?.content || '';
    send.textContent = drafts.get(current?.id)?.requestId
      ? 'Retry message'
      : 'Send message';
    if (scrollToBottom) {
      requestAnimationFrame(() => {
        messages.scrollTop = messages.scrollHeight;
      });
    }
  }

  function showChat({ scrollToBottom = false } = {}) {
    find('#manage-view').hidden = true;
    settingsView.hidden = true;
    chatView.hidden = false;
    document.title = `${brandName} · Chat`;
    renderSessionModelControls();
    renderMessages({ scrollToBottom });
    find('#chat-title').focus();
  }

  function renderSettings() {
    applyBranding(settings);
    find('#agent-name').value = settings.agentName || 'Rove';
    find('#brand-name').value = settings.brandName || 'Rove';
    const preview = find('#brand-logo-preview');
    preview.src = settings.brandLogo || '';
    preview.hidden = !settings.brandLogo;
    find('#system-prompt').value = settings.systemPrompt;
    find(`#reasoning-${settings.reasoning}`).checked = true;
    find('#chatgpt-account').textContent = settings.connected
      ? `Connected to ChatGPT${settings.email ? ` as ${settings.email}` : ''}.`
      : 'Use your ChatGPT account to authorize Rove.';
    find('#connect-chatgpt').hidden = settings.connected || !settings.available;
    find('#connect-chatgpt').disabled = !settings.available;
    find('#local-only-hint').hidden = settings.available;
    find('#disconnect-model').hidden = !settings.connected;
    find('#connect-model').hidden = settings.configured;
    find('#empty-description').textContent = settings.configured
      ? `Ask ${agentName} a question, explore an idea, or work through a draft. Conversations are saved in this Rove instance.`
      : 'Connect ChatGPT in Settings to start chatting. Your conversations stay available.';
    composer.hidden = !settings.configured;
    renderSessionModelControls();
  }

  function displaySettings() {
    if (busy || !settings) return;
    error.textContent = '';
    avatar.dataset.expression = 'idle';
    find('#settings-status').textContent = '';
    renderSettings();
    find('#manage-view').hidden = true;
    chatView.hidden = true;
    settingsView.hidden = false;
    document.title = `${brandName} · Settings`;
    find('#settings-title').focus();
  }

  function connectedProviders() {
    if (Array.isArray(settings?.providers))
      return settings.providers.filter(
        (provider) => provider.connected !== false,
      );
    return settings?.connected
      ? [
          {
            id: 'chatgpt',
            name: 'OpenAI',
            modelsPath: '/api/admin/chatgpt/models',
          },
        ]
      : [];
  }

  function providerFor(id) {
    return connectedProviders().find((provider) => provider.id === id);
  }

  async function loadModels(providerId, selected = '') {
    const provider = providerFor(providerId);
    if (!provider?.modelsPath)
      throw new Error('Connect a provider in Settings to browse its models.');
    if (!modelCatalogues[providerId])
      modelCatalogues[providerId] = await api(provider.modelsPath);
    const models = modelCatalogues[providerId];
    return (
      models.find((item) => item.slug === selected)?.slug ||
      models[0]?.slug ||
      ''
    );
  }

  function selectedReasoning() {
    return (
      find('#session-reasoning-options [aria-pressed="true"]')?.dataset
        .reasoning || 'default'
    );
  }

  function updateSessionPickerSummary() {
    const providers = connectedProviders();
    const providerChoice =
      providers.length > 1
        ? find('#session-provider').value
        : current?.provider === 'default'
          ? 'default'
          : settings.defaultProvider;
    const model = find('#session-model');
    const modelText = model.selectedOptions[0]?.textContent || 'Choose a model';
    const readableModel = modelText.replace(/\s+\([^)]*\)$/, '');
    const reasoning = selectedReasoning();
    const reasoningText =
      reasoning === 'default'
        ? `Default · ${(settings.reasoning || 'medium')[0].toUpperCase()}${(settings.reasoning || 'medium').slice(1)}`
        : reasoning[0].toUpperCase() + reasoning.slice(1);
    const providerText =
      providers.length > 1 && providerChoice !== 'default'
        ? `${providerFor(providerChoice)?.name || providerChoice} · `
        : '';
    find('#session-picker-summary').textContent =
      `${providerText}${readableModel} · ${reasoningText}`;
  }

  async function renderSessionModelControls() {
    const picker = find('#session-picker');
    const trigger = find('#session-picker-trigger');
    const popover = find('#session-picker-popover');
    picker.hidden = !current || !settings?.configured;
    if (!current || !settings) {
      popover.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      return;
    }
    const conversationId = current.id;
    const providers = connectedProviders();
    const providerWrap = find('#session-provider-wrap');
    const providerSelect = find('#session-provider');
    providerWrap.hidden = providers.length < 2;
    providerSelect.replaceChildren();
    const defaultOption = document.createElement('option');
    defaultOption.value = 'default';
    defaultOption.textContent = 'Rove default';
    providerSelect.append(defaultOption);
    for (const provider of providers) {
      const option = document.createElement('option');
      option.value = provider.id;
      option.textContent = provider.name;
      providerSelect.append(option);
    }
    providerSelect.value = current.provider || 'default';
    const resolvedProvider =
      providerSelect.value === 'default'
        ? settings.defaultProvider
        : providerSelect.value;
    const model = find('#session-model');
    model.replaceChildren();
    const inherited = document.createElement('option');
    inherited.value = '';
    inherited.textContent = `Rove default · ${settings.model || 'not set'}`;
    model.append(inherited);
    try {
      await loadModels(resolvedProvider, current.model);
      if (!alive || current?.id !== conversationId) return;
      const defaultModel = (modelCatalogues[resolvedProvider] || []).find(
        (item) => item.slug === settings.model,
      );
      inherited.textContent = `Rove default · ${defaultModel?.display_name || settings.model || 'not set'}`;
      for (const item of modelCatalogues[resolvedProvider] || []) {
        const option = document.createElement('option');
        option.value = item.slug;
        option.textContent = `${item.display_name} (${item.slug})`;
        model.append(option);
      }
    } catch {}
    model.value = current.provider === 'default' ? '' : current.model || '';
    for (const option of find('#session-reasoning-options').querySelectorAll(
      '[data-reasoning]',
    ))
      option.setAttribute(
        'aria-pressed',
        String(option.dataset.reasoning === (current.reasoning || 'default')),
      );
    updateSessionPickerSummary();
    trigger.disabled = busy;
  }

  async function persistSessionControls() {
    if (!current) return;
    const providers = connectedProviders();
    const providerSelection =
      providers.length > 1
        ? find('#session-provider').value
        : find('#session-model').value
          ? settings.defaultProvider
          : 'default';
    let model = find('#session-model').value;
    const chosenProvider =
      providerSelection === 'default' && model
        ? settings.defaultProvider
        : providerSelection;
    if (chosenProvider !== 'default' && !model)
      model = await loadModels(chosenProvider, settings.model);
    const result = await api(
      `/api/admin/conversations/${current.id}/settings`,
      {
        provider: chosenProvider,
        model: chosenProvider === 'default' ? '' : model,
        reasoning: selectedReasoning(),
      },
    );
    if (!alive) return;
    updateConversation(result);
    await renderSessionModelControls();
  }

  function setSessionPickerOpen(open, focus = false) {
    const popover = find('#session-picker-popover');
    const trigger = find('#session-picker-trigger');
    popover.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
    if (focus && open)
      requestAnimationFrame(() => find('#session-model').focus());
    if (!open && focus) trigger.focus();
  }

  find('#session-picker-trigger').onclick = () =>
    setSessionPickerOpen(find('#session-picker-popover').hidden, true);
  find('#session-picker-close').onclick = () =>
    setSessionPickerOpen(false, true);
  find('#session-picker').addEventListener('click', (event) => {
    if (
      !find('#session-picker-popover').hidden &&
      event.target === find('#session-picker')
    )
      setSessionPickerOpen(false);
  });
  document.addEventListener('click', (event) => {
    const picker = find('#session-picker');
    if (!picker.hidden && !picker.contains(event.target))
      setSessionPickerOpen(false);
  });
  main.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !find('#session-picker-popover').hidden) {
      event.preventDefault();
      setSessionPickerOpen(false, true);
    }
  });
  find('#session-provider').onchange = () =>
    run(async () => {
      find('#session-model').value = '';
      await persistSessionControls();
    });
  find('#session-model').onchange = () =>
    run(async () => persistSessionControls());
  find('#session-reasoning-options').onclick = (event) => {
    const button = event.target.closest('[data-reasoning]');
    if (!button || busy) return;
    for (const option of find('#session-reasoning-options').querySelectorAll(
      '[data-reasoning]',
    ))
      option.setAttribute('aria-pressed', String(option === button));
    updateSessionPickerSummary();
    run(async () => persistSessionControls());
  };

  async function loadDefaultModels() {
    if (!alive) return;
    const select = find('#model-id');
    select.replaceChildren();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Choose a model';
    select.append(placeholder);
    try {
      const selected = settings.model;
      const provider = settings.defaultProvider;
      const preferred = await loadModels(provider, selected);
      for (const model of modelCatalogues[provider] || []) {
        const option = document.createElement('option');
        option.value = model.slug;
        option.textContent = `${model.display_name} (${model.slug})`;
        select.append(option);
      }
      select.value = (modelCatalogues[provider] || []).some(
        (item) => item.slug === selected,
      )
        ? selected
        : preferred;
    } catch {}
  }

  async function openSettings() {
    if (busy || !settings) return;
    displaySettings();
    await run(async () => loadDefaultModels());
  }

  find('#conversation-filter').onchange = () =>
    run(async () => {
      try {
        await loadList(false, find('#conversation-filter').value);
      } catch (failure) {
        find('#conversation-filter').value = listState;
        throw failure;
      }
    });
  find('#load-conversations').onclick = () => run(() => loadList(true));
  find('#archive-chat').onclick = () =>
    run(async () => {
      const result = await api(
        `/api/admin/conversations/${current.id}/archive`,
        {
          archived: !current.archivedAt,
          expectedUpdatedAt: current.updatedAt,
        },
      );
      if (!alive) return;
      updateConversation(result);
      renderMessages();
      await loadList();
      requestAnimationFrame(() => {
        if (alive) find('#archive-chat').focus();
      });
    });

  find('#proposals-open').onclick = () =>
    run(async () => {
      const { aips } = await api(`/api/admin/aips/${current.id}`);
      if (!alive) return;
      const list = find('#proposal-list');
      list.replaceChildren();
      list.hidden = false;
      if (!aips.length) {
        const empty = document.createElement('p');
        empty.className = 'hint';
        empty.textContent = `No proposals in this conversation. Connect GitHub in Customize ${agentName}, then ask ${agentName} to draft an AIP.`;
        list.append(empty);
      }
      for (const aip of aips) {
        const details = document.createElement('details');
        details.className = 'configuration-row';
        const title = document.createElement('summary');
        title.textContent = `${aip.title} · ${aip.status}`;
        const content = document.createElement('pre');
        content.className = 'proposal-content';
        content.textContent = JSON.stringify(aip, null, 2);
        details.append(title, content);
        list.append(details);
      }
    });
  find('#manage-open').onclick = () =>
    run(async () => {
      const view = find('#manage-view');
      manager?.dispose();
      manager = mountManage(
        view,
        api,
        run,
        showChat,
        async (action) => {
          // Retain the target and ID if a response is lost, even after switching chats.
          const key = JSON.stringify(action);
          let request = actionRequests.get(key);
          if (!request) {
            request = {
              requestId: crypto.randomUUID(),
              conversationId: current?.pending ? undefined : current?.id,
            };
            actionRequests.set(key, request);
          }
          if (!request.conversationId) {
            const conversation = await api('/api/admin/conversations', {});
            if (!alive) return;
            request.conversationId = conversation.id;
            updateConversation(conversation);
          }
          const conversation = await api(
            `/api/admin/conversations/${request.conversationId}/actions`,
            { ...action, requestId: request.requestId },
          );
          if (!alive) return;
          actionRequests.delete(key);
          updateConversation(conversation);
          showChat();
        },
        handleFailure,
        agentName,
      );
      await manager.load();
      if (!alive) return;
      chatView.hidden = true;
      settingsView.hidden = true;
      view.hidden = false;
      document.title = `${brandName} · Customize`;
      view.querySelector('h1').focus();
    });
  find('#settings-open').onclick = openSettings;
  find('#connect-model').onclick = openSettings;
  find('#settings-close').onclick = showChat;
  find('#new-chat').onclick = () => {
    if (!settings?.configured) return openSettings();
    run(async () => {
      const conversation = await api('/api/admin/conversations', {});
      if (!alive) return;
      updateConversation(conversation);
      showChat();
      // Focus after run() enables the composer.
      requestAnimationFrame(() => {
        if (alive) message.focus();
      });
    });
  };
  message.oninput = () => {
    const previous = drafts.get(current?.id);
    drafts.set(current?.id, {
      content: message.value,
      requestId:
        previous?.content === message.value ? previous.requestId : undefined,
    });
    send.textContent = 'Send message';
  };
  message.onkeydown = (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (!busy) composer.requestSubmit();
    }
  };
  composer.onsubmit = (event) => {
    event.preventDefault();
    if (!message.value.trim() || busy) return;
    const draft = drafts.get(current?.id);
    const content = message.value;
    const requestId =
      draft?.content === content && draft.requestId
        ? draft.requestId
        : crypto.randomUUID();
    drafts.set(current?.id, { content, requestId });
    message.value = '';
    run(async () => {
      find('#send-status').textContent =
        `Waiting for ${agentName}… You can retry if the request fails.`;
      send.textContent = 'Waiting…';
      try {
        if (!current) {
          const conversation = await api('/api/admin/conversations', {});
          if (!alive) return;
          drafts.delete(undefined);
          drafts.set(conversation.id, { content, requestId });
          updateConversation(conversation);
        }
        sending = { conversationId: current.id, content, reply: '' };
        renderMessages();
        message.scrollIntoView({ block: 'nearest' });
        avatar.dataset.expression = 'thinking';
        const conversation = await streamApi(
          `/api/admin/conversations/${current.id}/messages`,
          { content, requestId },
          (delta) => {
            if (!alive || !sending) return;
            if (!sending.reply) {
              find('#send-status').textContent = `${agentName} is replying…`;
              avatar.dataset.expression = 'idle';
            }
            const messages = find('#messages');
            const followReply =
              messages.scrollHeight -
                messages.scrollTop -
                messages.clientHeight <
              120;
            sending.reply += delta;
            let output = messages.querySelector(
              '.message-streaming .message-content',
            );
            if (output) output.textContent += delta;
            else {
              renderMessages();
              output = messages.querySelector(
                '.message-streaming .message-content',
              );
            }
            if (followReply) messages.scrollTop = messages.scrollHeight;
          },
        );
        if (!alive) return;
        avatar.dataset.expression = 'idle';
        sending = undefined;
        drafts.delete(current.id);
        updateConversation(conversation);
        renderMessages();
        message.scrollIntoView({ block: 'nearest' });
        requestAnimationFrame(() => {
          if (alive) message.focus();
        });
      } catch (failure) {
        if (alive) {
          avatar.dataset.expression = 'unsure';
          sending = undefined;
          renderMessages();
          message.value = content;
        }
        throw failure;
      } finally {
        if (alive) {
          find('#send-status').textContent = '';
          send.textContent = drafts.get(current?.id)?.requestId
            ? 'Retry message'
            : 'Send message';
        }
      }
    });
  };
  find('#connect-chatgpt').onclick = () =>
    run(async () => {
      find('#settings-status').textContent = 'Opening ChatGPT sign-in…';
      const result = await api('/api/admin/chatgpt/start', {});
      if (alive) window.location.assign(result.authorizationUrl);
    });
  find('#brand-logo-file').onchange = async (event) => {
    const file = event.currentTarget.files?.[0];
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      find('#branding-status').textContent = 'Use a PNG, JPEG or WebP image.';
      event.currentTarget.value = '';
      return;
    }
    if (file.size > 280 * 1024) {
      find('#branding-status').textContent =
        'Choose an image smaller than 280 KB.';
      event.currentTarget.value = '';
      return;
    }
    const reader = new FileReader();
    let result;
    try {
      result = await new Promise((resolve, reject) => {
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('The logo could not be read.'));
        reader.readAsDataURL(file);
      });
    } catch {
      find('#branding-status').textContent = 'The logo could not be read.';
      return;
    }
    logoDraft = String(result);
    const preview = find('#brand-logo-preview');
    preview.src = logoDraft;
    preview.hidden = false;
    find('#branding-status').textContent = '';
  };
  find('#brand-logo-remove').onclick = () => {
    logoDraft = '';
    find('#brand-logo-file').value = '';
    find('#brand-logo-preview').hidden = true;
    find('#brand-logo-preview').removeAttribute('src');
  };
  find('#branding-form').onsubmit = (event) => {
    event.preventDefault();
    const values = {
      name: find('#brand-name').value.trim(),
      agentName: find('#agent-name').value.trim(),
      logo: logoDraft ?? brandLogo,
    };
    run(async () => {
      find('#branding-status').textContent = 'Saving identity…';
      try {
        settings = await api('/api/admin/branding', values);
        if (!alive) return;
        logoDraft = undefined;
        renderSettings();
        find('#branding-status').textContent = 'Identity saved.';
      } catch (failure) {
        if (alive) find('#branding-status').textContent = '';
        throw failure;
      }
    });
  };
  find('#model-settings').onsubmit = (event) => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    run(async () => {
      find('#settings-status').textContent = 'Saving settings…';
      try {
        const result = await api('/api/admin/settings', {
          ...values,
          provider: 'chatgpt',
        });
        if (!alive) return;
        settings = result;
        renderSettings();
        find('#settings-status').textContent = 'Settings saved.';
      } catch (failure) {
        if (alive) find('#settings-status').textContent = '';
        throw failure;
      }
    });
  };
  find('#disconnect-model').onclick = () =>
    run(async () => {
      const result = await api('/api/admin/settings/disconnect', {});
      if (!alive) return;
      settings = result;
      renderSettings();
      find('#settings-status').textContent =
        'ChatGPT disconnected. Your saved conversations are still available.';
    });

  const initialize = () =>
    run(async () => {
      const [config, result] = await Promise.all([
        api('/api/admin/settings'),
        api('/api/admin/conversations'),
      ]);
      if (!alive) return;
      settings = config;
      find('#reload-workspace').hidden = true;
      conversations = result.conversations;
      nextCursor = result.nextCursor;
      renderSettings();
      renderList();
      const authStatus = new URLSearchParams(location.search).get('chatgpt');
      if (authStatus) {
        if (authStatus === 'connected' && settings.connected)
          await loadDefaultModels();
        find('#manage-view').hidden = true;
        chatView.hidden = true;
        settingsView.hidden = false;
        document.title = `${brandName} · Settings`;
        find('#settings-title').focus();
        find('#settings-status').textContent =
          authStatus === 'connected'
            ? 'ChatGPT connected. Choose a model to finish setup.'
            : 'ChatGPT sign-in did not complete. Try again.';
        history.replaceState(null, '', location.pathname);
      }
      find('#chat-title').focus();
    });
  find('#reload-workspace').onclick = initialize;
  initialize();
  return () => {
    alive = false;
    manager?.dispose();
    avatar.dataset.expression = 'idle';
    signout.disabled = false;
    drafts.clear();
    actionRequests.clear();
  };
}
