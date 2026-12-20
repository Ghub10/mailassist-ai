/// <reference types="node" />

export const config = { runtime: 'edge' };

// Drafts email replies with OpenAI so the API key stays server-side and is
// never shipped in the client bundle.
//
// This endpoint spends real money, so it only answers requests that are:
//   1. from a signed-in user (a valid Google or Microsoft access token),
//   2. within a small per-user rate limit, and
//   3. small: the email text must be under the size limit.
//
// The browser sends ONLY the email text, the tone and the name to sign with.
// The server writes the prompt, picks the model and sets the reply length.
// Anything else the browser sends (model, prompt, settings) is ignored.

const MODEL = 'gpt-4o-mini'; // fixed on purpose: never taken from the request
const MAX_TOKENS = 500; // the longest reply we agree to pay for
const TEMPERATURE = 0.7;
const MAX_EMAIL_CHARS = 8_000; // reject longer email text
const AI_CONTEXT_CHARS = 3_000; // how much of the email the model actually sees
const MAX_NAME_CHARS = 100;
const MAX_BODY_CHARS = 12_000; // whole request, so we never parse huge payloads
const RATE_LIMIT_MAX = 30; // drafts...
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // ...per hour, per user

function errorResponse(status: number, message: string, code?: string): Response {
  return new Response(JSON.stringify({ error: { message, code } }), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

// ── 1. Who is asking? ────────────────────────────────────────────────────────
// Each check returns a stable user id, or null when the token isn't valid.
// Any failure (including a network error) counts as "not signed in".

async function verifyGoogle(token: string): Promise<string | null> {
  try {
    const res = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token)}`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (!res.ok) return null;
    const info = (await res.json()) as { aud?: string; sub?: string; email?: string; expires_in?: string };
    // The token must have been issued to THIS app, not to some other Google app.
    const expectedClientId = process.env.GOOGLE_CLIENT_ID ?? process.env.VITE_GOOGLE_CLIENT_ID;
    if (!expectedClientId || info.aud !== expectedClientId) return null;
    if (!(Number(info.expires_in) > 0)) return null;
    const id = info.sub ?? info.email;
    return id ? `google:${id}` : null;
  } catch {
    return null;
  }
}

// Microsoft tokens can't be traced back to our app from the token alone, so this
// only proves "a real, current Microsoft account". Google is checked more strictly.
async function verifyMicrosoft(token: string): Promise<string | null> {
  try {
    const res = await fetch('https://graph.microsoft.com/v1.0/me?$select=id', {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const me = (await res.json()) as { id?: string };
    return me.id ? `microsoft:${me.id}` : null;
  } catch {
    return null;
  }
}

async function identify(request: Request): Promise<string | null> {
  const header = request.headers.get('Authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return null;
  const provider = request.headers.get('X-Auth-Provider');
  if (provider === 'google') return verifyGoogle(token);
  if (provider === 'microsoft') return verifyMicrosoft(token);
  return null;
}

// ── 2. How often? ────────────────────────────────────────────────────────────
// Kept in memory, so each server instance counts on its own. That makes this a
// speed bump, not a hard wall; a shared store (Upstash/KV) would make it exact.

const recentRequests = new Map<string, number[]>();

function isRateLimited(userId: string): boolean {
  const now = Date.now();
  const recent = (recentRequests.get(userId) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) {
    recentRequests.set(userId, recent);
    return true;
  }
  recent.push(now);
  recentRequests.set(userId, recent);
  if (recentRequests.size > 5000) {
    for (const [key, times] of recentRequests) {
      if (!times.some((t) => now - t < RATE_LIMIT_WINDOW_MS)) recentRequests.delete(key);
    }
  }
  return false;
}

// ── 3. What exactly? ─────────────────────────────────────────────────────────
// The prompt is written here, on the server. Only the fields below are read
// from the request.

const TONES = {
  friendly: 'warm, approachable, and conversational — like writing to someone you know',
  formal: 'professional, structured, and polite — appropriate for business correspondence',
  concise: 'brief and direct — get to the point quickly, avoid unnecessary words',
} as const;

type Tone = keyof typeof TONES;

function buildReplyPrompt(emailBody: string, tone: Tone, signerName: string): string {
  return `You are a professional email assistant. Draft a helpful, complete reply to the following email.

Tone: ${TONES[tone]}

Instructions:
- Reply in the same language as the email
- Address the sender's question or request directly
- Do not include a subject line
- Do not add "Subject:" or "To:" headers
- Sign off with the name "${signerName}"
- Keep the reply focused and relevant

Email to reply to:
---
${emailBody}
---

Draft reply:`;
}

type Checked = { payload: Record<string, unknown> } | { error: string; status: number };

function buildPayload(input: unknown): Checked {
  if (typeof input !== 'object' || input === null) return { error: 'Invalid request.', status: 400 };
  const body = input as Record<string, unknown>;

  const emailText = body.emailText;
  if (typeof emailText !== 'string' || emailText.trim().length === 0) {
    return { error: 'Invalid request.', status: 400 };
  }
  if (emailText.length > MAX_EMAIL_CHARS) {
    return { error: `The email is too long (over ${MAX_EMAIL_CHARS} characters).`, status: 413 };
  }

  const tone = body.tone;
  if (typeof tone !== 'string' || !Object.prototype.hasOwnProperty.call(TONES, tone)) {
    return { error: 'Invalid tone.', status: 400 };
  }

  // The name goes into the prompt, so keep it to a short single line.
  const rawName = typeof body.signerName === 'string' ? body.signerName : '';
  const signerName = rawName.replace(/[\r\n"]+/g, ' ').trim().slice(0, MAX_NAME_CHARS) || 'Your name';

  const visibleText =
    emailText.length <= AI_CONTEXT_CHARS
      ? emailText
      : emailText.slice(0, AI_CONTEXT_CHARS) + '\n\n[Email was shortened for AI processing]';

  const payload: Record<string, unknown> = {
    model: MODEL,
    messages: [{ role: 'user', content: buildReplyPrompt(visibleText, tone as Tone, signerName) }],
    max_tokens: MAX_TOKENS,
    temperature: TEMPERATURE,
  };
  if (body.stream === true) payload.stream = true;
  return { payload };
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return errorResponse(500, 'OPENAI_API_KEY is not configured on the server.');
  }

  const userId = await identify(request);
  if (!userId) {
    return errorResponse(401, 'Sign in to use the assistant.', 'sign_in_required');
  }
  if (isRateLimited(userId)) {
    return errorResponse(429, 'Too many requests. Please wait a few minutes.', 'rate_limited');
  }

  let parsed: unknown;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_CHARS) return errorResponse(413, 'The request is too large.');
    parsed = JSON.parse(text);
  } catch {
    return errorResponse(400, 'Invalid request.');
  }

  const checked = buildPayload(parsed);
  if ('error' in checked) return errorResponse(checked.status, checked.error);

  const upstream = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(checked.payload),
  });

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      'Content-Type': upstream.headers.get('Content-Type') ?? 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}
