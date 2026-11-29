import {
  createHash,
  createPublicKey,
  createVerify,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { HttpError } from './auth.js';
import type { Database } from './database.js';
import type { RuntimeConfig } from './runtime.js';
import { createSecrets } from './secrets.js';

const issuer = 'https://auth.openai.com';
const authorizationEndpoint = `${issuer}/api/accounts/authorize`;
const tokenEndpoint = `${issuer}/api/accounts/oauth/token`;
const apiOrigin = 'https://api.openai.com/v1';
const requiredScope = 'chatgpt.tokens.use.direct';

export interface ChatGPTModel {
  slug: string;
  display_name: string;
}

interface ChatGPTRow {
  client_id: string | null;
  host_id: string;
  subject: string | null;
  email: string | null;
  name: string | null;
  id_token: string;
  access_token: string;
  refresh_token: string;
  expires_at: number;
  scopes: string;
}

function localCallback(config: RuntimeConfig): string | undefined {
  const url = new URL(config.baseURL);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const serverPort = Number(process.env.PORT || 3000);
  const configuredPort = Number(
    url.port || (url.protocol === 'https:' ? 443 : 80),
  );
  if (
    url.protocol !== 'http:' ||
    !local ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    !Number.isInteger(serverPort) ||
    serverPort < 1 ||
    serverPort > 65535 ||
    configuredPort !== serverPort
  )
    return undefined;
  return `http://127.0.0.1:${serverPort}/auth/callback`;
}

function base64url(value: Buffer | string) {
  return Buffer.from(value).toString('base64url');
}

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

async function responseJson(response: Response, maxBytes = 256_000) {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes)
    throw new HttpError(502, 'OpenAI returned an oversized response.');
  const text = await response.text();
  if (Buffer.byteLength(text) > maxBytes)
    throw new HttpError(502, 'OpenAI returned an oversized response.');
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new HttpError(502, 'OpenAI returned an unreadable response.');
  }
}

async function openAiFetch(url: string, init: RequestInit = {}) {
  try {
    return await fetch(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.any([
        init.signal ?? new AbortController().signal,
        AbortSignal.timeout(20_000),
      ]),
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, 'OpenAI could not be reached. Try again.');
  }
}

async function verifyIdToken(
  token: string,
  clientId: string,
  nonce: string,
  signal: AbortSignal,
): Promise<{ subject: string; email: string; name: string }> {
  const parts = token.split('.');
  const [encodedHeader, encodedClaims, encodedSignature] = parts;
  if (
    parts.length !== 3 ||
    !encodedHeader ||
    !encodedClaims ||
    !encodedSignature
  )
    throw new HttpError(502, 'ChatGPT sign-in returned an invalid identity.');
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString());
    claims = JSON.parse(Buffer.from(encodedClaims, 'base64url').toString());
  } catch {
    throw new HttpError(502, 'ChatGPT sign-in returned an invalid identity.');
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string')
    throw new HttpError(
      502,
      'ChatGPT sign-in used an unsupported identity key.',
    );
  const discoveryResponse = await openAiFetch(
    `${issuer}/.well-known/openid-configuration`,
    { signal },
  );
  if (!discoveryResponse.ok)
    throw new HttpError(503, 'ChatGPT identity verification is unavailable.');
  const discovery = await responseJson(discoveryResponse);
  if (
    discovery.issuer !== issuer ||
    typeof discovery.jwks_uri !== 'string' ||
    new URL(discovery.jwks_uri).origin !== issuer
  )
    throw new HttpError(502, 'ChatGPT identity configuration was invalid.');
  const keyResponse = await openAiFetch(discovery.jwks_uri, { signal });
  if (!keyResponse.ok)
    throw new HttpError(503, 'ChatGPT identity verification is unavailable.');
  const keySet = await responseJson(keyResponse);
  const keys = Array.isArray(keySet.keys) ? keySet.keys : [];
  const jwk = keys.find(
    (key) =>
      key &&
      typeof key === 'object' &&
      (key as Record<string, unknown>).kid === header.kid &&
      (key as Record<string, unknown>).kty === 'RSA',
  ) as import('node:crypto').JsonWebKey | undefined;
  if (!jwk) throw new HttpError(502, 'ChatGPT identity verification failed.');
  let valid = false;
  try {
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${encodedHeader}.${encodedClaims}`);
    verifier.end();
    valid = verifier.verify(
      createPublicKey({ key: jwk, format: 'jwk' }),
      Buffer.from(encodedSignature, 'base64url'),
    );
  } catch {
    valid = false;
  }
  const audience = claims.aud;
  const audiences = Array.isArray(audience) ? audience : [audience];
  const expiresAt = typeof claims.exp === 'number' ? claims.exp : 0;
  const issuedAt = typeof claims.iat === 'number' ? claims.iat : 0;
  if (
    !valid ||
    claims.iss !== issuer ||
    !audiences.includes(clientId) ||
    (audiences.length > 1 && claims.azp !== clientId) ||
    claims.nonce !== nonce ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now() / 1000 ||
    !Number.isFinite(issuedAt) ||
    issuedAt > Date.now() / 1000 + 60 ||
    typeof claims.sub !== 'string' ||
    !claims.sub
  )
    throw new HttpError(502, 'ChatGPT identity verification failed.');
  return {
    subject: claims.sub,
    email: typeof claims.email === 'string' ? claims.email : '',
    name: typeof claims.name === 'string' ? claims.name : '',
  };
}

export async function createChatGPT(config: RuntimeConfig, db: Database) {
  const secrets = createSecrets(config.authSecret);
  const callbackUrl = localCallback(config);
  await db.migrate(`
    CREATE TABLE IF NOT EXISTS rove_chatgpt (
      singleton INTEGER PRIMARY KEY CHECK (singleton=1),
      client_id TEXT,
      host_id TEXT NOT NULL,
      subject TEXT,
      email TEXT,
      name TEXT,
      id_token TEXT NOT NULL DEFAULT '',
      access_token TEXT NOT NULL DEFAULT '',
      refresh_token TEXT NOT NULL DEFAULT '',
      expires_at BIGINT NOT NULL DEFAULT 0,
      scopes TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS rove_chatgpt_pending (
      singleton INTEGER PRIMARY KEY CHECK (singleton=1),
      state_hash TEXT NOT NULL,
      nonce TEXT NOT NULL,
      verifier TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      client_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      expires_at BIGINT NOT NULL
    );
  `);
  await db.run(
    'INSERT INTO rove_chatgpt(singleton,host_id) VALUES(1,$1) ON CONFLICT(singleton) DO NOTHING',
    [`urn:uuid:${randomUUID()}`],
  );

  const row = () =>
    db.get<ChatGPTRow>('SELECT * FROM rove_chatgpt WHERE singleton=1');
  let refresh: Promise<string> | undefined;

  async function accessToken(): Promise<string> {
    const saved = await row();
    if (!saved?.access_token || !saved.refresh_token || !saved.client_id)
      throw new HttpError(
        409,
        'Connect ChatGPT in model settings before sending a message.',
      );
    if (Number(saved.expires_at) > Date.now() + 60_000)
      return secrets.decrypt(saved.access_token);
    if (!refresh) {
      refresh = (async () => {
        const latest = await row();
        if (!latest?.refresh_token || !latest.client_id)
          throw new HttpError(
            409,
            'Your ChatGPT sign-in expired. Continue with ChatGPT again.',
          );
        const form = new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: latest.client_id,
          refresh_token: secrets.decrypt(latest.refresh_token),
          resource: apiOrigin,
        });
        const response = await openAiFetch(tokenEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form,
        });
        const body = await responseJson(response);
        if (!response.ok) {
          if (body.error === 'invalid_grant')
            await db.run(
              `UPDATE rove_chatgpt SET access_token='', refresh_token='', expires_at=0
              WHERE singleton=1`,
            );
          throw new HttpError(
            409,
            'Your ChatGPT sign-in expired. Continue with ChatGPT again.',
          );
        }
        if (
          typeof body.access_token !== 'string' ||
          typeof body.refresh_token !== 'string' ||
          typeof body.expires_in !== 'number' ||
          !Number.isFinite(body.expires_in) ||
          body.expires_in <= 0
        )
          throw new HttpError(502, 'ChatGPT returned an invalid session.');
        const scopes =
          typeof body.scope === 'string' ? body.scope : latest.scopes;
        if (!scopes.split(/\s+/).includes(requiredScope))
          throw new HttpError(
            403,
            'ChatGPT plan access is no longer authorized. Reconnect your account.',
          );
        await db.run(
          `UPDATE rove_chatgpt SET access_token=$1,refresh_token=$2,expires_at=$3,
            scopes=$4 WHERE singleton=1`,
          [
            secrets.encrypt(body.access_token),
            secrets.encrypt(body.refresh_token),
            Date.now() + body.expires_in * 1000,
            scopes,
          ],
        );
        return body.access_token;
      })().finally(() => {
        refresh = undefined;
      });
    }
    return refresh;
  }

  async function settings() {
    const saved = await row();
    const connected = Boolean(
      saved?.client_id &&
        saved.access_token &&
        saved.refresh_token &&
        saved.scopes.split(/\s+/).includes(requiredScope),
    );
    return {
      available: Boolean(callbackUrl),
      configured:
        connected &&
        Boolean(
          (
            await db.get<{ model: string }>(
              'SELECT model FROM rove_model WHERE singleton=1',
            )
          )?.model,
        ),
      connected,
      email: connected ? saved?.email || '' : '',
      model: String(
        (
          await db.get<{ model: string }>(
            'SELECT model FROM rove_model WHERE singleton=1',
          )
        )?.model ?? '',
      ),
      systemPrompt: String(
        (
          await db.get<{ system_prompt: string }>(
            'SELECT system_prompt FROM rove_model WHERE singleton=1',
          )
        )?.system_prompt ?? '',
      ),
    };
  }

  async function startSignIn() {
    if (!callbackUrl)
      throw new HttpError(
        409,
        'Continue with ChatGPT is available when Rove runs locally on this computer.',
      );
    const current = await row();
    if (!current) throw new HttpError(503, 'Rove could not prepare sign-in.');
    const state = base64url(randomBytes(32));
    const nonce = base64url(randomBytes(32));
    const verifier = base64url(randomBytes(32));
    const clientId = current.client_id || 'dynamic_agent_client';
    const authorization = new URL(authorizationEndpoint);
    authorization.search = new URLSearchParams({
      client_id: clientId,
      ...(clientId === 'dynamic_agent_client'
        ? { agent_name_hint: 'Rove' }
        : {}),
      ext_agent_host_id: current.host_id,
      ...(current.id_token
        ? { id_token_hint: secrets.decrypt(current.id_token) }
        : {}),
      ...(current.email ? { login_hint: current.email } : {}),
      response_type: 'code',
      redirect_uri: callbackUrl,
      scope:
        'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
      resource: apiOrigin,
      state,
      nonce,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString();
    await db.run(
      `INSERT INTO rove_chatgpt_pending VALUES(1,$1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT(singleton) DO UPDATE SET state_hash=excluded.state_hash,
        nonce=excluded.nonce,verifier=excluded.verifier,redirect_uri=excluded.redirect_uri,
        client_id=excluded.client_id,host_id=excluded.host_id,expires_at=excluded.expires_at`,
      [
        hash(state),
        nonce,
        secrets.encrypt(verifier),
        callbackUrl,
        clientId,
        current.host_id,
        Date.now() + 10 * 60_000,
      ],
    );
    return { authorizationUrl: authorization.toString() };
  }

  async function completeSignIn(params: URLSearchParams, signal: AbortSignal) {
    if (!callbackUrl)
      throw new HttpError(409, 'Local ChatGPT sign-in is not available.');
    const state = params.get('state') || '';
    const pending = await db.get<{
      state_hash: string;
      nonce: string;
      verifier: string;
      redirect_uri: string;
      client_id: string;
      host_id: string;
      expires_at: number;
    }>('SELECT * FROM rove_chatgpt_pending WHERE singleton=1');
    const actual = Buffer.from(hash(state), 'hex');
    const expected = Buffer.from(pending?.state_hash ?? '', 'hex');
    if (
      !pending ||
      !state ||
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected) ||
      Number(pending.expires_at) <= Date.now()
    )
      throw new HttpError(400, 'This ChatGPT sign-in expired. Start again.');
    signal.throwIfAborted();
    await db.run('DELETE FROM rove_chatgpt_pending WHERE singleton=1');
    if (params.has('error'))
      throw new HttpError(400, 'ChatGPT sign-in was cancelled.');
    const code = params.get('code') || '';
    const returnedClientId = params.get('client_id') || '';
    if (
      !code ||
      code.length > 4096 ||
      pending.redirect_uri !== callbackUrl ||
      (pending.client_id !== 'dynamic_agent_client' &&
        returnedClientId &&
        returnedClientId !== pending.client_id)
    )
      throw new HttpError(400, 'ChatGPT returned an invalid sign-in response.');
    const clientId =
      pending.client_id === 'dynamic_agent_client'
        ? returnedClientId
        : pending.client_id;
    if (
      !clientId ||
      clientId === 'dynamic_agent_client' ||
      clientId.length > 256 ||
      !/^[a-zA-Z0-9_-]+$/.test(clientId)
    )
      throw new HttpError(400, 'ChatGPT did not register this Rove host.');
    signal.throwIfAborted();
    if (pending.client_id === 'dynamic_agent_client')
      await db.run('UPDATE rove_chatgpt SET client_id=$1 WHERE singleton=1', [
        clientId,
      ]);
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: secrets.decrypt(pending.verifier),
      redirect_uri: pending.redirect_uri,
      resource: apiOrigin,
    });
    const response = await openAiFetch(tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
      signal,
    });
    const body = await responseJson(response);
    if (!response.ok)
      throw new HttpError(
        502,
        'ChatGPT could not complete sign-in. Start again.',
      );
    const grantedScopes = typeof body.scope === 'string' ? body.scope : '';
    if (!grantedScopes.split(/\s+/).includes(requiredScope))
      throw new HttpError(
        403,
        'Allow Rove to use your ChatGPT plan, then continue sign-in again.',
      );
    if (
      typeof body.id_token !== 'string' ||
      typeof body.access_token !== 'string' ||
      typeof body.refresh_token !== 'string' ||
      typeof body.expires_in !== 'number' ||
      body.expires_in <= 0
    )
      throw new HttpError(502, 'ChatGPT returned an invalid sign-in response.');
    const identity = await verifyIdToken(
      body.id_token,
      clientId,
      pending.nonce,
      signal,
    );
    const current = await row();
    if (current?.subject && current.subject !== identity.subject)
      throw new HttpError(
        409,
        'Disconnect the current ChatGPT account before connecting another one.',
      );
    signal.throwIfAborted();
    await db.run(
      `UPDATE rove_chatgpt SET client_id=$1,subject=$2,email=$3,name=$4,id_token=$5,
        access_token=$6,refresh_token=$7,expires_at=$8,scopes=$9
      WHERE singleton=1`,
      [
        clientId,
        identity.subject,
        identity.email,
        identity.name,
        secrets.encrypt(body.id_token),
        secrets.encrypt(body.access_token),
        secrets.encrypt(body.refresh_token),
        Date.now() + body.expires_in * 1000,
        grantedScopes,
      ],
    );
    return 'ChatGPT is connected. You can close this window.';
  }

  async function models(): Promise<ChatGPTModel[]> {
    const token = await accessToken();
    const response = await openAiFetch(`${apiOrigin}/models`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await responseJson(response, 4_000_000);
    if (!response.ok)
      throw new HttpError(502, 'Rove could not load your ChatGPT models.');
    const source = Array.isArray(body.models) ? body.models : [];
    return source
      .filter(
        (model) =>
          model &&
          typeof model === 'object' &&
          (model as Record<string, unknown>).visibility === 'list' &&
          typeof (model as Record<string, unknown>).slug === 'string' &&
          typeof (model as Record<string, unknown>).display_name === 'string',
      )
      .slice(0, 200)
      .map((model) => ({
        slug: String((model as Record<string, unknown>).slug),
        display_name: String((model as Record<string, unknown>).display_name),
      }));
  }

  async function disconnect() {
    await db.run(
      `UPDATE rove_chatgpt SET client_id=NULL,subject=NULL,email=NULL,name=NULL,
        id_token='',access_token='',refresh_token='',expires_at=0,scopes=''
      WHERE singleton=1`,
    );
    await db.run('DELETE FROM rove_chatgpt_pending WHERE singleton=1');
    return settings();
  }

  return {
    accessToken,
    completeSignIn,
    disconnect,
    models,
    settings,
    startSignIn,
  };
}
