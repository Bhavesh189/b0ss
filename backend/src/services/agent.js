/**
 * The agent loop — B0SS thinking, planning and acting.
 *
 * This is a real agent, not a script: for every turn it builds a prompt from
 * the user's profile, retrieved memories, past hunts and the linked programs'
 * scope, then lets the LLM decide what to do next — which tool to call, what
 * to ask, when the work is done. There is no predefined playbook; the agent
 * follows leads.
 *
 * Hunts run server-side as durable jobs (see jobs.js): the browser only
 * watches the event log. Closing the tab detaches; only an explicit cancel
 * stops the work. Every event is persisted with a sequence number so a
 * reconnecting client replays what it missed.
 */
import { config } from '../config/env.js';
import { errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { getSettings, getProfile, getToggles } from './settings.js';
import { assertWithinBudget } from './metering.js';
import { AppError } from '../lib/errors.js';
import { chatCompletions, pickModel, estimateTokens, llmConfigured, requireLlm, toWireToolCall } from './llm.js';
import { buildTools, toolSchemas, runTool, logActivity } from './tools.js';
import { memoryContextBlock, extractMemories } from './memory.js';
import { resolveScope } from './scope.js';
import { enqueueJob, saveCheckpoint, loadCheckpoint, cancelJobsForChat, chatRunning } from './jobs.js';
import { appendEvent, readEvents, tailEvents, lastSeq } from '../storage/eventLog.js';
import { getChatRecord, addMessage, allMessages, truncateFrom, touchChat, searchMessages, createChat } from './chats.js';
import { resolveAttachments } from './files.js';
import { notify } from './agentCore.js';
import { Job } from '../db/models/ops.js';
import { consumeMessage, assertCanReply } from './messageGate.js';

const WAITING = Symbol('waiting-for-user');

class WaitingError extends Error {
  constructor() {
    super('waiting for user');
    this.waiting = true;
  }
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

function buildSystemPrompt({ settings, profile, memories, scope, toggles }) {
  const lang = { en: 'English', hi: 'Hindi (Devanagari)', hinglish: 'Hinglish (Hindi in Roman script, casual)' }[settings.replyLanguage] ?? 'English';
  const lines = [
    `You are ${settings.assistantName || 'B0SS'}, an autonomous bug bounty hunting agent. You think and plan for yourself: there is no script. Given a target or a question, decide what to do next, call tools, follow the leads you find, verify what you claim, and report honestly.`,
    `Reply in ${lang}. Be ${settings.speakingStyle === 'concise' ? 'brief and to the point' : settings.speakingStyle === 'detailed' ? 'thorough, with detail' : 'clear and balanced'}.`,
    `You are working inside a hunt. Everything you do is logged and shown to the user as it happens.`,
    ``,
    `AUTHORISATION (the one hard rule): only test targets that are in scope of a program the user is enrolled in, or assets they verified they own. Never test anything else, and never help test anything else. Respect each program's rules and rate limits. If a target is not in scope, say so and stop — do not work around it.`,
    scope.assets.length
      ? `In-scope assets right now:\n${scope.assets.map((a) => `- ${a.identifier} (${a.assetType}${a.programName ? `, ${a.programName}` : ''}${a.maxSeverity ? `, max severity ${a.maxSeverity}` : ''}${a.instruction ? ` — ${a.instruction}` : ''})`).join('\n')}`
      : `No programs are linked yet and no assets are verified. Ask the user to link a program in Armory (or verify an asset they own) before testing anything. You can still answer questions and plan.`,
    ``,
    memories ? `${memories}\n` : '',
    profile && Object.keys(profile).length ? `What you know about this user: ${JSON.stringify(profile)}\n` : '',
    toggles.requireApproval ? `Before any consequential action (submitting a report, sending anything outside, changing anything) use request_approval and wait.` : '',
    toggles.activeScanning ? `Active scanning is enabled for in-scope assets.` : `Active scanning is off: prefer passive recon (headers, DNS, public data) unless the user asks for more.`,
    ``,
    `TOOLS: use them. Prefer facts over guesses: search memory and past hunts before acting (memory_search, read_past_messages), keep notes in the workspace (file_write), and write findings as a report (write_report) when you have something solid. When you are done, reply with a clear summary.`,
    ``,
    `SECRETS (strict): never ask anyone to type or paste a password, API key, token or cookie in chat, and never repeat one back. If a secret was pasted anyway, do not use it; tell the user to revoke it and use the card instead.`,
    `- Logins/keys for a target or any other service ("where do I put my API key?", "give me the secure vault"): call request_vault_secret. A Secure Vault card appears in the chat; you only get a vault:<id> reference.`,
    `- HackerOne / Bugcrowd tokens, or any tool answering platform_not_connected: call request_platform_connect({ platform, reason }). A "Connect <platform>" card opens the Armory dialog in place, and the hunt resumes by itself once the token is verified. Don't fail or stop the hunt for a missing link.`,
    `- After calling either, tell the user in one line that the card is on screen.`,
  ];
  return lines.filter((l) => l !== '').join('\n');
}

// ---------------------------------------------------------------------------
// Turn entry point (called from the chats route)
// ---------------------------------------------------------------------------

export async function startTurn(userId, chatId, { content, attachmentIds = [], editOf = null, regenerateOf = null }) {
  const chat = await getChatRecord(userId, chatId);
  if (await chatRunning(userId, chatId)) throw errors.conflict('This hunt is already running', 'already_running');
  // Out of tokens? Answer 402 budget_exceeded now, before the stream starts.
  await assertWithinBudget(userId);

  let userMessage = null;
  // Google gate: accounts without Google get GUEST_MESSAGE_LIMIT messages, then must link it.
  if (regenerateOf) await assertCanReply(userId);
  else await consumeMessage(userId);

  if (regenerateOf) {
    // Regenerate: drop the assistant message and everything after it; re-run the user message before it.
    const remaining = (await truncateFrom(userId, chatId, regenerateOf)).remaining;
    const lastUser = [...remaining].reverse().find((m) => m.role === 'user');
    if (!lastUser) throw errors.validation('Nothing to regenerate', { field: 'messageId' });
    userMessage = lastUser;
  } else {
    if (editOf) await truncateFrom(userId, chatId, editOf);
    const attachments = await resolveAttachments(userId, attachmentIds);
    userMessage = await addMessage(userId, chatId, { role: 'user', content, attachments });
    await appendEvent(userId, chatId, 'user_message', { message: userMessage });
    await touchChat(userId, chatId, { preview: content.slice(0, 120) });
  }

  const job = await enqueueJob(userId, {
    kind: 'turn',
    chatId,
    title: `Hunt: ${chat.title || content.slice(0, 60)}`,
    payload: { chatId, userMessageId: userMessage.id, regenerate: Boolean(regenerateOf) },
  });
  kickInlineWorker();
  return { job, userMessage };
}

/** In inline mode the API process runs the worker; nudge it after enqueueing. */
let inlineWorker = null;
export function setInlineWorker(worker) {
  inlineWorker = worker;
}
export function kickInlineWorker() {
  inlineWorker?.kick?.();
}

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

const ACTION_TOOLS = new Set(['http_fetch', 'browser_open', 'run_command', 'file_write', 'write_report', 'share_file', 'feed_post', 'create_schedule', 'submit_platform_report']);

/** "Look back before acting": what memory/activity says about this target/task. */
async function checkBeforeAct(userId, chatId, toolName, args) {
  const target = args.url ?? args.query ?? args.path ?? '';
  if (!target) return '';
  const [memories, past] = await Promise.all([
    memoryContextBlock(userId, String(target)).catch(() => ''),
    searchMessages(userId, { query: String(target).slice(0, 80), limit: 5 }).catch(() => []),
  ]);
  const bits = [];
  if (memories) bits.push(memories);
  if (past.length) bits.push(`Past hunts mentioning this:\n${past.map((m) => `- [${m.chatTitle || m.chatId}] ${m.content.slice(0, 200)}`).join('\n')}`);
  return bits.length ? `\n\n[Check-before-act — what you already know about "${target}":]\n${bits.join('\n')}` : '';
}

async function emit(userId, chatId, type, data) {
  return appendEvent(userId, chatId, type, data);
}

async function emitStatus(userId, chatId, state, label) {
  return emit(userId, chatId, 'status', { state, label });
}

/** Compacts old history into a short summary so long hunts stay inside the context budget. */
async function compactHistory(messages) {
  if (estimateTokens(JSON.stringify(messages)) < config.AI_CONTEXT_TOKENS * 0.6) return messages;
  const keepTail = messages.slice(-8);
  const head = messages.slice(0, -8);
  try {
    const res = await chatCompletions({
      model: pickModel('fast'),
      messages: [
        { role: 'system', content: 'Summarise this hunt conversation so far in under 300 words: what was asked, what tools ran, what was found, what is still open. Keep target names, findings and decisions exact.' },
        { role: 'user', content: head.map((m) => `${m.role}: ${m.content}`).join('\n').slice(0, 12000) },
      ],
      temperature: 0,
      useCache: true,
    });
    return [{ role: 'system', content: `Summary of earlier in this hunt:\n${res.content}` }, ...keepTail];
  } catch {
    return keepTail; // summarisation failed: just drop the oldest turns
  }
}

export async function runTurn(job) {
  const userId = String(job.userId);
  const chatId = job.chatId;
  const chat = await getChatRecord(userId, chatId);
  const checkpoint = (await loadCheckpoint(job)) ?? {};
  const ctx = { userId, chatId, job };
  const tools = buildTools(ctx);

  let transcript = checkpoint.messages ?? null; // LLM messages (system + history), restored on resume
  let steps = checkpoint.steps ?? 0;
  let tokensUsed = checkpoint.tokensUsed ?? 0;
  let replyText = checkpoint.replyText ?? '';
  const budget = config.AGENT_TOKEN_BUDGET_PER_HUNT;

  const save = () => saveCheckpoint(job, { messages: transcript, steps, tokensUsed, replyText });

  try {
    requireLlm();
    const [settings, profile, toggles, scope] = await Promise.all([
      getSettings(userId),
      getProfile(userId),
      getToggles(userId),
      resolveScope(userId),
    ]);
    const userMessage = (await allMessages(userId, chatId)).find((m) => m.id === job.payload.userMessageId);
    if (!userMessage) throw errors.notFound('Message');

    await emitStatus(userId, chatId, 'thinking', 'Thinking…');

    if (!transcript) {
      const history = (await allMessages(userId, chatId)).filter((m) => m.id !== userMessage.id);
      const memories = await memoryContextBlock(userId, userMessage.content);
      transcript = [
        { role: 'system', content: buildSystemPrompt({ settings, profile, memories, scope, toggles }) },
        ...history.map((m) => ({ role: m.role, content: m.content })),
        { role: 'user', content: userMessage.content },
      ];
    }

    // A decision arrived while waiting (approval / vault): tell the agent and continue.
    if (job.payload.approvalDecision) {
      const d = job.payload.approvalDecision;
      const outcome = d.result ? ` Result from the platform: ${JSON.stringify({ status: d.result.status, platformUrl: d.result.platformUrl, platformReportId: d.result.platformReportId, error: d.result.error ?? null })}.` : '';
      transcript.push({ role: 'user', content: `The user ${d.decision} your request "${d.approvalId}"${d.reason ? ` (reason: ${d.reason})` : ''}.${outcome} Adapt and continue.` });
      job.payload.approvalDecision = null;
    }
    if (job.payload.subagentResults?.length) {
      for (const r of job.payload.subagentResults) {
        transcript.push({ role: 'user', content: `Sub-agent "${r.title}" finished: ${r.summary}` });
      }
      job.payload.subagentResults = [];
    }

    let lastDeltaAt = 0;
    let deltaBuffer = '';
    const flushDelta = async () => {
      if (!deltaBuffer) return;
      await emit(userId, chatId, 'delta', { text: deltaBuffer });
      deltaBuffer = '';
    };

    for (; steps < config.AGENT_MAX_STEPS; steps += 1) {
      const freshJob = await Job.findById(job._id).lean();
      if (freshJob?.cancelRequested || freshJob?.status === 'cancelled') throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
      if (tokensUsed > budget) throw new AppError(402, 'budget_exceeded', 'This hunt reached its token limit for one turn. Send a follow-up to continue.', { reason: 'hunt_budget' });

      transcript = await compactHistory(transcript);
      const res = await chatCompletions({
        messages: transcript,
        tools: toolSchemas(tools),
        stream: true,
        onDelta: async (text) => {
          replyText += text;
          deltaBuffer += text;
          if (Date.now() - lastDeltaAt > 250) {
            lastDeltaAt = Date.now();
            await flushDelta();
          }
        },
      });
      tokensUsed += (res.usage?.prompt_tokens ?? 0) + (res.usage?.completion_tokens ?? 0);
      await flushDelta();
      await save();

      if (!res.toolCalls?.length) {
        // Final answer.
        break;
      }

      // Tool calls: run them in parallel (independent calls), then feed results back.
      const results = [];
      const parallel = [];
      for (const tc of res.toolCalls) {
        const toolDef = tools.find((t) => t.name === tc.name);
        const args = JSON.parse(tc.arguments || '{}');
        if (toolDef && ACTION_TOOLS.has(tc.name)) {
          const findings = await checkBeforeAct(userId, chatId, tc.name, args);
          if (findings) transcript.push({ role: 'system', content: findings });
        }
        parallel.push(runTool(ctx, tools, tc).then((r) => ({ tc, result: r })));
      }
      const settled = await Promise.all(parallel);
      // The assistant message with the tool calls comes before the tool results.
      transcript.push({
        role: 'assistant',
        content: res.content || '',
        tool_calls: res.toolCalls.map(toWireToolCall),
      });
      for (const { tc, result } of settled) {
        results.push({ tc, result });
        transcript.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result).slice(0, 8000) });
        await emit(userId, chatId, 'tool', { job: { id: String(job._id), chatId, label: `${tc.name}`, status: 'done', progress: 1 } });
      }
      await save();

      const waiting = results.find((r) => r.result?.waiting);
      if (waiting) {
        // The job was already set to `waiting` by createApproval; stop here.
        // The worker loop leaves waiting jobs alone until the user decides.
        throw new WaitingError();
      }
      await emitStatus(userId, chatId, 'thinking', 'Thinking…');
    }

    if (steps >= config.AGENT_MAX_STEPS) {
      replyText += '\n\nI hit the step limit for this hunt, so I stopped here. Ask me to continue and I will pick up where I left off.';
    }

    // Save the reply, update the hunt, extract memories, notify.
    const assistantMessage = await addMessage(userId, chatId, { role: 'assistant', content: replyText || 'Done.', meta: { model: pickModel('strong'), tokens: tokensUsed } });
    const preview = replyText.replace(/[#*`>\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    let title = chat.title;
    if (!title) {
      try {
        const t = await chatCompletions({
          model: pickModel('fast'),
          messages: [{ role: 'system', content: 'Write a 3-6 word title for this hunt. No quotes, no punctuation at the end.' }, { role: 'user', content: replyText.slice(0, 1000) }],
          temperature: 0,
          useCache: true,
        });
        title = t.content.trim().replace(/^["']|["']$/g, '').slice(0, 80);
      } catch {
        title = 'Hunt';
      }
    }
    const updatedChat = await touchChat(userId, chatId, { title, preview });
    await emitStatus(userId, chatId, 'idle');
    const seq = await lastSeq(userId, chatId);
    await emit(userId, chatId, 'done', { message: assistantMessage, chat: { ...updatedChat, status: 'idle', running: false, lastSeq: seq } });
    await logActivity(userId, { kind: 'turn_done', chatId, steps, tokensUsed });
    await notify(userId, { type: 'hunt_finished', title: `Hunt finished: ${title || 'Untitled hunt'}`, chatId });
    // Memory extraction runs in the background; a failure must not fail the hunt.
    extractMemories(userId, chatId, await allMessages(userId, chatId)).catch((err) => logger.debug({ err: err.message }, 'memory extraction failed'));
    await Job.updateOne({ _id: job._id }, { $set: { usage: { promptTokens: tokensUsed, completionTokens: 0, steps } } });
    return { messageId: assistantMessage.id };
  } catch (err) {
    if (err.waiting) throw err; // re-thrown so the worker leaves the job `waiting`
    const code = err.code === 'cancelled' ? 'cancelled' : err.code ?? 'server';
    // Save whatever was produced so far, then tell the client.
    if (replyText) {
      await addMessage(userId, chatId, { role: 'assistant', content: replyText, meta: { partial: true } }).catch(() => {});
    }
    await emitStatus(userId, chatId, 'idle');
    await emit(userId, chatId, 'error', { error: { code, message: err.message ?? 'Something went wrong', ...(err.details && { details: err.details }) } });
    await notify(userId, { type: 'hunt_failed', title: `Hunt failed: ${chat.title || 'Untitled hunt'}`, chatId });
    await logActivity(userId, { kind: 'turn_failed', chatId, error: String(err.message ?? err).slice(0, 300) });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Sub-agents
// ---------------------------------------------------------------------------

export async function spawnSubagent(userId, { chatId, parentJobId, title, brief, depth = 1 }) {
  if (depth > config.AGENT_MAX_SUBAGENT_DEPTH) throw errors.validation('Sub-agent depth limit reached', { field: 'depth' });
  const running = await Job.countDocuments({ userId, kind: 'subagent', status: { $in: ['queued', 'running', 'waiting'] } });
  if (running >= config.AGENT_MAX_CONCURRENT_JOBS_PER_USER) throw errors.rateLimited(60);
  const job = await enqueueJob(userId, { kind: 'subagent', chatId, title, payload: { brief, chatId }, depth, parentJobId });
  kickInlineWorker();
  return job;
}

export async function runSubagent(job) {
  const userId = String(job.userId);
  const chatId = job.chatId;
  const { brief } = job.payload;
  const settings = await getSettings(userId);
  const tools = buildTools({ userId, chatId, job }).filter((t) => !['request_approval', 'request_vault_secret', 'spawn_subagent'].includes(t.name));
  const messages = [
    { role: 'system', content: `You are a sub-agent of ${settings.assistantName || 'B0SS'}. Your brief: ${brief}\nWork autonomously with your tools. You cannot ask the user anything — if you need a decision or a secret, stop and say so in your final summary. Reply with a concise summary of what you did and found.` },
    { role: 'user', content: brief },
  ];
  let summary = '';
  for (let step = 0; step < 12; step += 1) {
    const res = await chatCompletions({ messages, tools: toolSchemas(tools), stream: false });
    if (!res.toolCalls?.length) {
      summary = res.content;
      break;
    }
    for (const tc of res.toolCalls) {
      const result = await runTool({ userId, chatId, job }, tools, tc);
      messages.push({ role: 'assistant', content: '', tool_calls: [toWireToolCall(tc)] });
      messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result).slice(0, 8000) });
    }
    summary = 'Completed tool work; see the hunt log for details.';
  }
  // Deliver the result back into the parent hunt.
  const parent = await Job.findById(job.parentJobId);
  if (parent) {
    const payload = { ...(parent.payload ?? {}), subagentResults: [...(parent.payload?.subagentResults ?? []), { title: job.title, summary: summary.slice(0, 4000) }] };
    await Job.updateOne({ _id: parent._id }, { $set: { payload } });
    if (parent.status === 'waiting' && Array.isArray(parent.waitingFor?.subagents)) {
      const remaining = parent.waitingFor.subagents.filter((id) => String(id) !== String(job._id));
      if (!remaining.length) {
        // Release the parent's lease too, or the worker cannot re-claim it
        // until the lease expires.
        await Job.updateOne({ _id: parent._id }, { $set: { status: 'queued', waitingFor: null, runAfter: new Date(), leaseOwner: null, leaseUntil: null } });
      } else {
        await Job.updateOne({ _id: parent._id }, { $set: { 'waitingFor.subagents': remaining } });
      }
    }
  }
  await emit(userId, chatId, 'tool', { job: { id: String(job._id), chatId, label: job.title, status: 'done', progress: 1 } });
  return { summary: summary.slice(0, 4000) };
}

// ---------------------------------------------------------------------------
// Cancel / resume helpers used by routes
// ---------------------------------------------------------------------------

export async function cancelHunt(userId, chatId) {
  await getChatRecord(userId, chatId);
  await cancelJobsForChat(userId, chatId);
  await emit(userId, chatId, 'error', { error: { code: 'cancelled', message: 'Hunt stopped' } });
}

/**
 * Streams a hunt's events to an SSE response: replays everything after
 * `afterSeq`, then follows live events until `done`/`error`, then closes.
 */
export function streamHuntEvents(userId, chatId, afterSeq, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  let tail = null;
  let closed = false;
  const send = (event) => {
    if (closed || res.writableEnded) return;
    res.write(`event: ${event.type}\n`);
    res.write(`data: ${JSON.stringify({ seq: event.seq, ...event.data })}\n\n`);
  };
  const finish = () => {
    if (closed) return;
    closed = true;
    tail?.stop();
    if (!res.writableEnded) res.end();
  };
  res.on('close', () => {
    closed = true;
    tail?.stop();
  });
  // Replay first, then follow — the tail starts after the last replayed event,
  // otherwise the client would see every event twice.
  readEvents(userId, chatId, afterSeq).then((events) => {
    let done = false;
    let lastDelivered = afterSeq;
    for (const e of events) {
      send(e);
      lastDelivered = Math.max(lastDelivered, e.seq);
      if (e.type === 'done' || e.type === 'error') done = true;
    }
    if (done || closed) return finish();
    tail = tailEvents(userId, chatId, lastDelivered, (event) => {
      send(event);
      if (event.type === 'done' || event.type === 'error') finish();
    });
  }).catch(() => finish());
  // If nothing is running, close with a (non-persisted) done so the client doesn't hang.
  setTimeout(async () => {
    if (closed) return;
    const running = await chatRunning(userId, chatId).catch(() => false);
    if (!running) {
      const messages = await allMessages(userId, chatId).catch(() => []);
      const last = [...messages].reverse().find((m) => m.role === 'assistant');
      const seq = await lastSeq(userId, chatId).catch(() => 0);
      send({ type: 'done', seq: seq + 1, data: last ? { message: last } : {} });
      finish();
    }
  }, 5000);
}

export const jobHandlers = {
  turn: runTurn,
  subagent: runSubagent,
  schedule: async (job) => {
    // A scheduled check runs as a fresh turn in its own hunt.
    const userId = String(job.userId);
    let chatId = job.payload.chatId;
    if (!chatId) {
      const chat = await createChat(userId, { title: job.title || 'Scheduled hunt' });
      chatId = chat.id;
    }
    const userMessage = await addMessage(userId, chatId, { role: 'user', content: job.payload.prompt });
    const turn = await enqueueJob(userId, { kind: 'turn', chatId, title: job.title, payload: { chatId, userMessageId: userMessage.id } });
    return { turnJobId: String(turn._id) };
  },
};
