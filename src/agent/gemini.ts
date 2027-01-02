import { linkAllowed } from '../tools/web.js';
import { GoogleGenAI, ApiError, Content, Part, ThinkingLevel } from '@google/genai';
import dotenv from 'dotenv';
import { toolsFor, executeTool, ownerContext } from '../tools/index.js';
import { ToolContext } from '../tools/types.js';
import { buildSystemPrompt } from './prompt.js';

dotenv.config();

const geminiApiKey = process.env.GEMINI_API_KEY || '';
// The primary model, then others to fall back to when its free daily quota runs out or it is overloaded.
// Lite models first (measured on the server, 30 Nov 2026, real prompt and 47 tools): flash-lite answers in ~1 s and
// picks the same tools, while the free tier of 3.5/3.6-flash allows only 20 requests a day per model (2-3 per
// message) and took 23-140 s a call. So flash is the last resort, not the default.
export const geminiModel = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
export const geminiModels = [
  geminiModel,
  ...(process.env.GEMINI_FALLBACK_MODELS || 'gemini-3.1-flash-lite,gemini-3.6-flash').split(',').map(s => s.trim()).filter(Boolean)
].filter((m, i, all) => all.indexOf(m) === i);
// One attempt per model with a time limit: when Google is overloaded the next model answers instead of the
// SDK retrying for minutes (its default is 5 attempts with delays up to 60 s)
const ATTEMPT_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS) || 40000;
// Lite models normally answer in 1-4 s; one that hangs is dropped after 12 s so the next model gets its turn
const LITE_TIMEOUT_MS = Number(process.env.GEMINI_LITE_TIMEOUT_MS) || 12000;
export const timeoutFor = (model: string) => (/lite/.test(model) ? Math.min(LITE_TIMEOUT_MS, ATTEMPT_TIMEOUT_MS) : ATTEMPT_TIMEOUT_MS);
export const gemini = geminiApiKey
  ? new GoogleGenAI({ apiKey: geminiApiKey, httpOptions: { timeout: ATTEMPT_TIMEOUT_MS, retryOptions: { attempts: 1 } } })
  : null;

// Google's free-tier latency swings: measured 30 Nov 2026, 3.5-flash-lite took 0.8 s in one hour and 9 s (with 503s)
// the next, while 3.1-flash-lite stayed at 1.2-1.7 s. So if the first model hasn't answered after HEDGE_MS (or fails),
// the second starts too and the first answer wins; the loser is cancelled. Costs an extra request only when slow.
const HEDGE_MS = Number(process.env.GEMINI_HEDGE_MS ?? 4000);

export async function hedged<T>(primary: string, backup: string, start: (model: string, signal: AbortSignal) => Promise<T>,
                                hedgeMs: number): Promise<{ result: T; model: string }> {
  return new Promise((resolve, reject) => {
    const controllers: AbortController[] = [];
    let settled = false, running = 0, backupStarted = false, timer: ReturnType<typeof setTimeout> | undefined;
    const run = (model: string) => {
      const c = new AbortController();
      controllers.push(c);
      running++;
      start(model, c.signal).then(result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        controllers.forEach(x => x !== c && x.abort());
        resolve({ result, model });
      }, err => {
        running--;
        if (settled) return;
        if (model === primary && !backupStarted) return startBackup();
        if (running === 0) { settled = true; clearTimeout(timer); reject(err); }
      });
    };
    const startBackup = () => {
      if (settled || backupStarted) return;
      backupStarted = true;
      run(backup);
    };
    run(primary);
    timer = setTimeout(startBackup, hedgeMs);
  });
}

// Guards against a model stuck calling tools in a loop; most replies need one or two rounds
const THINKING = ({ minimal: ThinkingLevel.MINIMAL, low: ThinkingLevel.LOW, medium: ThinkingLevel.MEDIUM, high: ThinkingLevel.HIGH } as Record<string, ThinkingLevel>)[
  (process.env.GEMINI_THINKING || 'low').toLowerCase()];
const MAX_TOOL_ROUNDS = 10;                 // several Ledger questions in one message need several reads

export const NOT_CONFIGURED_REPLY = "Meenace isn't connected to Gemini yet (GEMINI_API_KEY is not set), so I can't answer right now.";
export const QUOTA_EXHAUSTED_REPLY = "Sorry, I've used up my AI quota for now, so I can't answer properly at the moment. 🙏 Please try again a little later and I'll be right here!";
export const AGENT_UNAVAILABLE_REPLY = "Sorry, I'm having trouble thinking right now. 🙏 Please send your message again in a minute.";

// Quota (429), overload (500/503/504) or a timed-out attempt: worth trying the next model. Anything else is a real error.
export const retryable = (err: any) =>
  (err instanceof ApiError && [429, 500, 503, 504].includes(err.status)) ||
  /abort|timed? ?out|fetch failed|ECONNRESET|socket/i.test(`${err?.name} ${err?.message}`);

// WhatsApp formatting: *bold*, _italic_, no markdown headings
export function toWhatsApp(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '_$1_')
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/^(\s*)[-*] (?=\S)/gm, '$1• ');
}

export async function processWithAgent(params: {
  incomingText: string;
  user?: ToolContext & { relation?: string };
  conversationHistory?: Array<{ role: 'user' | 'assistant'; content: string }>;
  media?: Array<{ mimeType: string; data: string }>;
  earlier?: string;                          // notes for the prompt from conversation/context.ts
  pushed?: string;
}): Promise<{ reply: string; toolsUsed: string[]; reasoningTrace?: string; model?: string }> {
  const toolsUsed: string[] = [];
  const user = params.user || ownerContext();

  if (!gemini) {
    return { reply: NOT_CONFIGURED_REPLY, toolsUsed, reasoningTrace: 'GEMINI_API_KEY is not set' };
  }

  const contents: Content[] = (params.conversationHistory || []).map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }]
  }));
  const past = contents.length;
  const userParts: Part[] = (params.media || []).map(m => ({ inlineData: { mimeType: m.mimeType, data: m.data } }));
  if (params.incomingText) userParts.push({ text: params.incomingText });
  contents.push({ role: 'user', parts: userParts });

  const config = {
    systemInstruction: buildSystemPrompt(user, { earlier: params.earlier, pushed: params.pushed }),
    tools: [{ functionDeclarations: toolsFor(user).map(t => t.declaration) }],
    maxOutputTokens: 8192,
    // Some reasoning before answering: with none, the lite models agree with a leading question even when the
    // tool results they just read say otherwise (seen 4 Dec 2026 on a Ledger question). GEMINI_THINKING=minimal|low|medium|high.
    ...(THINKING ? { thinkingConfig: { thinkingLevel: THINKING } } : {})
  };

  // A model that has failed in this request isn't asked again; the conversation (including tool results) carries over.
  // While the next model is also a lite one, the two are hedged (see hedged()): the faster answer wins.
  let modelIndex = 0;
  let answeredBy = geminiModels[0];
  const call = (model: string, abortSignal?: AbortSignal) =>
    gemini.models.generateContent({ model, contents, config: { ...config, abortSignal, httpOptions: { timeout: timeoutFor(model) } } });
  const generate = async () => {
    for (;;) {
      const model = geminiModels[modelIndex];
      const backup = geminiModels[modelIndex + 1];
      const hedge = HEDGE_MS > 0 && /lite/.test(model) && backup && /lite/.test(backup);
      try {
        const { result, model: winner } = hedge
          ? await hedged(model, backup, call, HEDGE_MS)
          : { result: await call(model), model };
        answeredBy = winner;
        return result;
      } catch (err: any) {
        const step = hedge ? 2 : 1;                   // a failed hedge has used up both lite models
        if (!retryable(err) || modelIndex + step >= geminiModels.length) throw err;
        console.warn(`[GEMINI] ${hedge ? `${model} and ${backup}` : model} unavailable (${err.status ?? err.name}), trying ${geminiModels[modelIndex + step]}`);
        modelIndex += step;
      }
    }
  };

  try {
    let response = await generate();

    for (let round = 0; round < MAX_TOOL_ROUNDS && response.functionCalls?.length; round++) {
      // Send the model turn back unchanged so its thought signatures are preserved
      const modelTurn = response.candidates?.[0]?.content;
      if (modelTurn) contents.push(modelTurn);

      const conversation = contents.flatMap((c, i) => c.role === 'model' && i >= past ? [] : (c.parts || []).map(p => p.text || JSON.stringify(p.functionResponse?.response || ''))).join('\n');
      const responseParts = await Promise.all(response.functionCalls.map(async call => {
        const name = call.name || '';
        toolsUsed.push(name);
        const result = name === 'read_web_page' && !linkAllowed(String(call.args?.url || ''), conversation, round > 0 || Boolean(params.media?.length))
          ? { error: 'That link is not in the conversation, so it was not opened. Ask the person to send the link.' }
          : await executeTool(name, call.args || {}, user);
        return { functionResponse: { id: call.id, name, response: { result } } };
      }));
      contents.push({ role: 'user', parts: responseParts });

      response = await generate();
    }

    const reply = toWhatsApp(response.text?.trim() || 'Done.');
    return { reply, toolsUsed, model: answeredBy };
  } catch (apiError: any) {
    console.warn('[GEMINI API ERROR]', apiError.message);
    const quotaExhausted = apiError instanceof ApiError && apiError.status === 429;
    return {
      reply: quotaExhausted ? QUOTA_EXHAUSTED_REPLY : AGENT_UNAVAILABLE_REPLY,
      toolsUsed,
      reasoningTrace: `Gemini API error: ${apiError.message}`,
      model: geminiModels[modelIndex]
    };
  }
}

// A voice note as text, before anything else sees it: so "CONFIRM 1234" can be said aloud (matched outside the
// model like a typed one), and the chat history keeps what was said. The lite (fast) models first: it's plain transcription.
export const transcriptionOrder = (models: string[]) => [...models.filter(m => /lite/.test(m)), ...models.filter(m => !/lite/.test(m))];
// Names the speech model doesn't know: "Hi Meenace" came out as "Hi, my name is" and "Minnie" (16 Dec 2026)
export const TRANSCRIBE_HINT = 'The speaker is talking to an assistant called Meenace (say "MEE-nus"; never write "Minnie", "menace" or "my name is" for it). ' +
  'Words they often use: Kalvion, Alpha, Beta, Gamma, Delta, Beastorm, Chase-X, Result-Hunter, Financer, hourly update, Nifty, Reliance, sauda, kostak, GMP, IPO, QIB, retail, lot, allotment, Ledger, Upstox, Groww. Prefer these when the sound fits. ';
export async function transcribeAudio(media: { mimeType: string; data: string }): Promise<string | null> {
  if (!gemini) return null;
  const order = transcriptionOrder(geminiModels);
  for (const model of order) {
    try {
      const r = await gemini.models.generateContent({
        model,
        contents: [{ role: 'user', parts: [
          { inlineData: { mimeType: media.mimeType, data: media.data } },
          { text: TRANSCRIBE_HINT + 'Transcribe this voice note exactly as spoken, in its own language and script (Hindi in Devanagari, English or Hinglish in Latin letters). Write every number as digits (e.g. "confirm 7 6 4 9" or "confirm seven six four nine" becomes "confirm 7649"). Output only the transcript.' }
        ] }],
        config: { maxOutputTokens: 1024, httpOptions: { timeout: timeoutFor(model) } }
      });
      const text = r.text?.trim();
      if (text) return text;
    } catch (err: any) {
      if (!retryable(err)) return null;
    }
  }
  return null;
}
