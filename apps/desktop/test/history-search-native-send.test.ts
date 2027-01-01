// @vitest-environment node
import { randomUUID } from "node:crypto";
import { promises as fs, watch } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RUNTIME_METHODS,
  type HistoryLocatedRecord,
  type HistoryReference,
  type HistorySearchResult,
} from "@agentkib/runtime-protocol";
import { BackendStore } from "../../../packages/backend/src/store";
import { acquirePortableFileLease } from "../../../packages/backend/src/managed-session-lock";
import { DesktopRuntimeHost } from "../electron/main/runtime-host";
import { RuntimeRouter } from "../electron/main/runtime-router";
import { createStdioTransport } from "../electron/main/runtime-transport";
import { WebAccessService } from "../electron/main/web/service";

const { createIsolatedWorkerEnvironment } = createRequire(import.meta.url)(
  "../scripts/backend-worker-smoke-environment.cjs",
) as { createIsolatedWorkerEnvironment(root: string): NodeJS.ProcessEnv };
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Frame = {
  method: string;
  params: Record<string, unknown>;
  type?: string;
  uuid?: string;
  message?: { role: string; content: unknown };
};
type Live = { revision: number; runtimeBootId: string; turnId: string | null; status: string };
const sourceBody = "Historical decision native-marker-73ad: preserve the blue release channel. 🙂";

// Only the external CLI boundary is synthetic. The packaged Backend owns command
// admission, the durable ledger and native writes; references use its real Workers.
const appServer = String.raw`
if (process.argv.includes('--version')) {
  console.log('codex-cli ' + process.env.FIXTURE_CODEX_VERSION);
  process.exit(0);
}
const fs = require('node:fs');
const readline = require('node:readline');
const id = process.env.FIXTURE_NATIVE_ID;
const cwd = process.cwd();
const frame = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const thread = () => ({ id, cwd, turns: [], status: { type: 'idle' } });
const originalTurn = { id: '01900000-0000-7000-8000-000000000001', status: 'inProgress', items: [] };
const otherTurn = { ...originalTurn, id: '01900000-0000-7000-8000-000000000002' };
const thirdTurn = { ...originalTurn, id: '01900000-0000-7000-8000-000000000003' };
const fourthTurn = { ...originalTurn, id: '01900000-0000-7000-8000-000000000004' };
const queued = [];
let originalClient;
let deferredTurnEvidence;
let deferredOpening;
let deferredRefusal;
const withQueuedInput = (turn, index) => ({
  ...turn, items: [{ type: 'userMessage', id: 'queue-item-' + index, clientId: queued[index],
    content: [{ type: 'text', text: 'Queued ' + index }] }],
});
const advanceQueue = (phase) => {
  const second = withQueuedInput(otherTurn, 0);
  const third = withQueuedInput(thirdTurn, 1);
  const fourth = { ...fourthTurn };
  const complete = (turn) => notifyTurn('turn/completed', { ...turn, status: 'completed' });
  if (phase === 'settle-third') { complete(third); return; }
  if (phase === 'advance-after-later-end') { notifyTurn('turn/started', fourth); return; }
  complete(originalTurn);
  notifyTurn('turn/started', second);
  if (phase === 'other-thread') {
    frame({ method: 'turn/started', params: { threadId: 'different-thread', turn: third } });
    return;
  }
  if (phase === 'single') return;
  if (phase === 'in-order') complete(second);
  notifyTurn('turn/started', third);
};
const notifyTurn = (method, turn) => frame({ method, params: { threadId: id, turn } });
const modelTurnFailure = (turn, busy = false) => ({ ...turn, status: 'failed', error: {
  message: busy ? 'server_busy' : 'Model is unavailable',
  codexErrorInfo: busy ? 'serverOverloaded' : 'modelNotFound',
  additionalDetails: busy ? null : 'model_not_in_accessible_catalog',
} });
const turnWithClient = (turn, clientId, content) => ({ ...turn, items: [{
  type: 'userMessage', id: 'input-' + turn.id, clientId, content,
}] });
function observeAttributedTurn(variant, p) {
  const own = turnWithClient(otherTurn, p.clientUserMessageId, p.input);
  const foreign = turnWithClient(otherTurn, originalClient, p.input);
  const started = (turn) => notifyTurn('turn/started', turn);
  const completed = (turn) => notifyTurn('turn/completed', turn);
  const refuse = (turn) => completed(modelTurnFailure(turn));
  const replayOld = () => { started(originalTurn); refuse(originalTurn); };
  if (variant.startsWith('evicted-') || variant.startsWith('resumed-')) {
    if (!variant.endsWith('-clean')) replayOld();
    if (variant.endsWith('-with-new')) started(own);
    if (variant.endsWith('-real-refusal')) { started(own); refuse(own); }
    return own;
  }
  if (variant === 'started-foreign') { started(foreign); refuse(otherTurn); return own; }
  if (variant === 'started-own') { started(own); refuse(otherTurn); return own; }
  if (variant === 'conflicting-started') {
    started({ ...own, items: [...own.items, ...foreign.items] });
    refuse(otherTurn);
    return own;
  }
  if (variant === 'conflicting-terminal' || variant === 'conflicting-terminal-reversed') {
    started(otherTurn);
    const items = variant === 'conflicting-terminal' ? [...own.items, ...foreign.items] :
      [...foreign.items, ...own.items];
    refuse({ ...own, items });
    return own;
  }
  if (variant.startsWith('terminal-')) {
    started(otherTurn);
    const end = () => refuse(variant.includes('foreign') ? foreign : own);
    if (variant.endsWith('-late')) deferredTurnEvidence = end;
    else end();
    return own;
  }
  if (variant === 'ack-competing') {
    started(thirdTurn);
    return own;
  }
  if (variant === 'ack-foreign') {
    started(otherTurn);
    refuse(otherTurn);
    return foreign;
  }
  if (variant.startsWith('ack-terminal-budget-')) {
    const [, size, evidence, acknowledgment] =
      /^ack-terminal-budget-(\d+)-(foreign|own|anonymous)-(exact|anonymous)$/.exec(variant);
    const count = Number(size);
    for (let index = 0; index < count; index++) {
      const turn = { ...own, id: '01900000-0000-7000-8002-' + String(index).padStart(12, '0') };
      const client = index === count - 1 && evidence === 'own'
        ? p.clientUserMessageId : 'other-customer-' + index;
      const terminal = evidence === 'anonymous' ? { ...turn, items: [] } : turnWithClient(turn, client, p.input);
      completed({ ...terminal, status: 'completed' });
    }
    return acknowledgment === 'anonymous' ? otherTurn : own;
  }
  if (variant === 'await-terminal') {
    started(own);
    return own;
  }
  if (variant === 'no-client-refusal' || variant === 'no-client-foreign-start') {
    if (variant === 'no-client-foreign-start') {
      const competing = turnWithClient(thirdTurn, originalClient, p.input);
      started(competing);
      completed({ ...competing, status: 'completed' });
    }
    started(otherTurn);
    refuse(otherTurn);
    return own;
  }
  if (variant === 'weak-first') {
    started(otherTurn);
    refuse(otherTurn);
    deferredRefusal = {
      competing: { method: 'turn/started', params: { threadId: id, turn: thirdTurn } },
      'competing-done': { method: 'turn/completed', params: {
        threadId: id, turn: { ...thirdTurn, status: 'completed' },
      } },
      own: { method: 'turn/completed', params: {
        threadId: id, turn: { ...own, status: 'failed', error: null },
      } },
      foreign: { method: 'turn/completed', params: {
        threadId: id, turn: {
          ...turnWithClient(otherTurn, 'external-request', p.input), status: 'failed', error: null,
        },
      } },
    };
    return own;
  }
  if (variant === 'await-ack') {
    started(own);
    deferredTurnEvidence = () => {
      completed({ ...own, status: 'failed', error: null });
      frame({ id: p.requestToken, result: { turn: own } });
    };
    frame({ method: 'error', params: { threadId: id, turnId: own.id,
      willRetry: false, error: modelTurnFailure(own).error } });
    // Only the native process waiting for this ACK needs a mode-file listener.
    const release = fs.watch(process.env.FIXTURE_MODE, { persistent: false }, () => {
      if (fs.readFileSync(process.env.FIXTURE_MODE, 'utf8') !== 'deliver-attributed-reply') return;
      release.close();
      const end = deferredTurnEvidence;
      deferredTurnEvidence = undefined;
      fs.writeFileSync(process.env.FIXTURE_MODE, 'offer-other');
      end?.();
    });
    fs.writeFileSync(process.env.FIXTURE_MODE, 'attribution-awaiting-reply');
    return own;
  }
  started(own);
  const end = () => {
    if (variant.startsWith('split-')) {
      frame({ method: 'error', params: { threadId: id, turnId: own.id,
        willRetry: variant === 'split-retry', error: modelTurnFailure(own).error } });
      completed(variant === 'split-busy' ? modelTurnFailure(own, true) :
        { ...own, status: 'failed', error: null });
    } else if (variant === 'refusal-with-contradictory-packet') {
      refuse(own);
      const busy = modelTurnFailure(own, true);
      completed({ ...busy, error: { ...busy.error, message: 'model_not_in_accessible_catalog' } });
    } else if (variant === 'failed-then-refused') {
      completed(modelTurnFailure(own, true));
      refuse(own);
    } else if (variant === 'success-then-refused') {
      completed({ ...own, status: 'completed' });
      refuse(own);
    } else if (variant === 'refused-then-success') {
      refuse(own);
      completed({ ...own, status: 'completed' });
    } else if (variant === 'ordinary-busy') completed(modelTurnFailure(own, true));
    else refuse(own);
  };
  if (variant.endsWith('-late')) deferredTurnEvidence = end;
  else end();
  return own;
}
const notifySettings = (model, threadId = id, nested = model) => frame({
  method: 'thread/settings/updated',
  params: { threadId, threadSettings: { model, effort: null, serviceTier: null,
    collaborationMode: { mode: 'default', settings: { model: nested, reasoning_effort: null } } } },
});
function observeRefusal(variant) {
  if (variant === 'ordinary-terminal') {
    notifyTurn('turn/completed', { ...originalTurn, status: 'completed' });
    return;
  }
  if (variant === 'terminal-only') {
    notifyTurn('turn/completed', modelTurnFailure(originalTurn));
    return;
  }
  if (variant.startsWith('queued-')) {
    const order = variant.slice('queued-'.length);
    const next = withQueuedInput(otherTurn, 0);
    if (order === 'before') notifyTurn('turn/completed', modelTurnFailure(originalTurn));
    notifyTurn('turn/started', next);
    if (order === 'during' || order === 'busy')
      notifyTurn('turn/completed', modelTurnFailure(originalTurn, order === 'busy'));
    notifyTurn('turn/completed', { ...next, status: 'completed' });
    if (order === 'after') notifyTurn('turn/completed', modelTurnFailure(originalTurn));
    return;
  }
  const terminal = () => {
    const busy = variant === 'busy';
    const turn = variant === 'wrong-turn' ? otherTurn : originalTurn;
    notifyTurn('turn/completed', modelTurnFailure(turn, busy));
  };
  const settings = (effort = null, serviceTier = null, mode = 'default') => frame({
    method: 'thread/settings/updated', params: {
      threadId: variant === 'other-thread' ? 'different-thread' : id,
      threadSettings: { model: 'offline-model', effort, serviceTier,
        collaborationMode: { mode, settings: { model: 'offline-model', reasoning_effort: effort } },
      },
    },
  });
  if (variant === 'terminal-first') terminal();
  if (variant === 'model' || variant === 'model-next-choice') notifySettings('other-model');
  else if (variant === 'model-conflict') notifySettings('offline-model', id, 'other-model');
  else if (variant === 'tier') settings(null, 'priority');
  else if (variant === 'mode') settings(null, null, 'plan');
  else if (!['stable', 'next-choice'].includes(variant)) settings('high');
  settings();
  if (variant !== 'terminal-first') terminal();
}
const input = readline.createInterface({ input: process.stdin });
input.on('close', () => {
  if (process.env.FIXTURE_DELAY_EXIT === '1') setTimeout(() => {
    fs.writeFileSync(process.env.FIXTURE_EXIT_FILE, 'closed');
    process.exit(0);
  }, 150);
});
input.on('line', (line) => {
  const request = JSON.parse(line), p = request.params || {};
  fs.appendFileSync(process.env.FIXTURE_FRAMES, JSON.stringify(request) + '\n');
  if (request.id === undefined) return;
  let result;
  switch (request.method) {
    case 'initialize': result = { userAgent: 'agentkib/' + process.env.FIXTURE_CODEX_VERSION }; break;
    case 'account/read': {
      const mode = fs.readFileSync(process.env.FIXTURE_MODE, 'utf8');
      if (mode.startsWith('complete-target-')) {
        const variant = mode.slice('complete-target-'.length);
        if (variant === 'unchanged') notifySettings('offline-model');
        else if (variant === 'other-thread') notifySettings('other-model', 'different-thread');
        else if (variant === 'nested-conflict') notifySettings('offline-model', id, 'other-model');
        else notifySettings('other-model');
        if (variant === 'returned') notifySettings('offline-model');
        fs.writeFileSync(process.env.FIXTURE_MODE, 'narrowed');
        notifyTurn('turn/completed', { ...originalTurn, status: variant === 'failed' ? 'failed' : 'completed' });
      }
      if (mode.startsWith('refusal-')) {
        fs.writeFileSync(process.env.FIXTURE_MODE, 'offer-other');
        observeRefusal(mode.slice('refusal-'.length));
      }
      if (mode.startsWith('account-switch-')) {
        fs.writeFileSync(process.env.FIXTURE_ACCOUNT, mode.slice('account-switch-'.length));
        fs.writeFileSync(process.env.FIXTURE_MODE, 'offer-other');
      }
      if (mode === 'deliver-attributed-terminal' && deferredTurnEvidence) {
        const end = deferredTurnEvidence;
        deferredTurnEvidence = undefined;
        fs.writeFileSync(process.env.FIXTURE_MODE, 'offer-other');
        end();
      }
      if (mode === 'deliver-post-ack-opening' && deferredOpening) {
        const opening = deferredOpening;
        deferredOpening = undefined;
        fs.writeFileSync(process.env.FIXTURE_MODE, 'offer-other');
        frame(opening);
      }
      if (mode.startsWith('deliver-post-error-') && deferredRefusal) {
        const [step, count = '0'] = mode.slice('deliver-post-error-'.length).split(':');
        fs.writeFileSync(process.env.FIXTURE_MODE, 'offer-other');
        // Fill the evidence window with other rounds before releasing the original event.
        const terminal = step === 'terminal';
        for (let index = 0; index < Number(count); index++) {
          const turn = turnWithClient({
            ...otherTurn,
            id: '01900000-0000-7000-8002-' + String(index).padStart(12, '0'),
            status: terminal ? 'completed' : 'inProgress',
          }, 'other-customer-' + index, []);
          notifyTurn(terminal ? 'turn/completed' : 'turn/started', turn);
        }
        frame(deferredRefusal[step]);
      }
      if (mode.startsWith('omit-b-after-')) {
        fs.writeFileSync(process.env.FIXTURE_MODE, 'omit-b');
        const terminal = mode.endsWith('-busy') ? modelTurnFailure(otherTurn, true) :
          mode.endsWith('-refusal') ? modelTurnFailure(otherTurn) : { ...otherTurn, status: 'completed' };
        notifyTurn('turn/completed', terminal);
      }
      if (mode.startsWith('age-closed-history')) {
        fs.writeFileSync(process.env.FIXTURE_MODE, 'offer-other');
        const count = Number(mode.slice('age-closed-history'.length) || 32);
        for (let index = 0; index < count; index++) {
          const turn = { ...originalTurn, id: '01900000-0000-7000-8001-' + String(index).padStart(12, '0') };
          notifyTurn('turn/started', turn);
          notifyTurn('turn/completed', { ...turn, status: 'completed' });
        }
      }
      if (fs.readFileSync(process.env.FIXTURE_MODE, 'utf8') === 'report-late-turn') {
        fs.writeFileSync(process.env.FIXTURE_MODE, 'respond');
        notifyTurn('turn/started', originalTurn);
      }
      const fifo = fs.readFileSync(process.env.FIXTURE_MODE, 'utf8');
      if (fifo.startsWith('advance-fifo-')) {
        fs.writeFileSync(process.env.FIXTURE_MODE, 'respond');
        advanceQueue(fifo.slice('advance-fifo-'.length));
      }
      const accountUser = fs.readFileSync(process.env.FIXTURE_ACCOUNT, 'utf8');
      result = accountUser
        ? { account: { type: 'chatgpt', email: 'fixture@example.invalid', planType: 'plus' },
            userId: accountUser, workspaceRouting: { chatgptAccountId: 'fixture-workspace',
            backendOrigin: 'https://fixture.example.invalid', accountRoutingOverride: 'NO_CONSTRAINT' },
            requiresOpenaiAuth: true }
        : { account: { type: 'apiKey' }, requiresOpenaiAuth: true };
      break;
    }
    case 'model/list': {
      const mode = fs.readFileSync(process.env.FIXTURE_MODE, 'utf8');
      const models = mode.startsWith('omit-b') ? ['offline-model'] : mode === 'narrowed' ? ['other-model'] : mode === 'offer-other' ||
        mode === 'resume-old-terminal' || mode.startsWith('closed-replay-') || mode.startsWith('attribution-')
        ? ['offline-model', 'other-model'] : ['offline-model'];
      result = { data: models.map((model) => ({ id: model, model, displayName: model, description: 'Fixture model', hidden: false, isDefault: true, defaultReasoningEffort: 'low', supportedReasoningEfforts: [] })), nextCursor: null };
      break;
    }
    case 'thread/start':
    case 'thread/resume': {
      const createOther = request.method === 'thread/start' && p.model === 'other-model';
      const mode = fs.readFileSync(process.env.FIXTURE_MODE, 'utf8');
      const cold = request.method === 'thread/resume' &&
        (mode === 'resume-old-terminal' || mode.startsWith('attribution-resumed-'));
      result = { thread: createOther ? { ...thread(), id: require('node:crypto').randomUUID() } : thread(), cwd,
      model: p.model || 'offline-model', reasoningEffort: null, serviceTier: null,
      approvalPolicy: 'on-request', approvalsReviewer: 'user',
      sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false,
        excludeTmpdirEnvVar: true, excludeSlashTmp: true },
      ...(cold ? { initialTurnsPage: { data: [{ ...modelTurnFailure(originalTurn), itemsView: 'full' }], nextCursor: null } } : {}) };
      break;
    }
    case 'thread/read': result = { thread: thread() }; break;
    case 'thread/goal/get': result = { goal: null }; break;
    case 'turn/start':
      // Close after recording the actual received native frame, before any ack.
      const mode = fs.readFileSync(process.env.FIXTURE_MODE, 'utf8');
      if (mode === 'disconnect') process.exit(0);
      if (mode.startsWith('attribution-ordered-ack-')) {
        fs.writeFileSync(process.env.FIXTURE_MODE, 'offer-other');
        const reply = { id: request.id, result: { turn: originalTurn } };
        const opening = { method: 'turn/started', params: { threadId: id, turn: otherTurn } };
        if (mode.endsWith('-split')) {
          deferredOpening = opening;
          frame(reply);
        } else {
          const packets = mode.endsWith('-before') ? [opening, reply] : [reply, opening];
          process.stdout.write(packets.map((packet) => JSON.stringify(packet) + '\n').join(''));
        }
        return;
      }
      if (mode.startsWith('attribution-error-first-')) {
        fs.writeFileSync(process.env.FIXTURE_MODE, 'offer-other');
        const variant = mode.slice('attribution-error-first-'.length);
        const clientId = variant === 'foreign-client' ? 'external-request' : p.clientUserMessageId;
        const failed = { ...turnWithClient(otherTurn, clientId, p.input), status: 'failed', error: null };
        deferredRefusal = {
          error: variant === 'conflicting-client'
            ? { method: 'turn/started', params: {
              threadId: id, turn: turnWithClient(otherTurn, 'external-request', p.input),
            } }
            : { method: 'error', params: {
              threadId: variant === 'foreign-thread' ? 'different-thread' : id,
              turnId: otherTurn.id, willRetry: false, error: modelTurnFailure(otherTurn).error,
            } },
          terminal: { method: 'turn/completed', params: {
            threadId: id, turn: variant === 'conflicting-client' ? modelTurnFailure(failed) : failed,
          } },
        };
        frame({ id: request.id, error: { code: -32603, message: 'failed to confirm turn' } });
        return;
      }
      if (mode.startsWith('attribution-')) {
        const [variant, reply] = mode.slice('attribution-'.length).split(':');
        fs.writeFileSync(process.env.FIXTURE_MODE, 'offer-other');
        const ackTurn = observeAttributedTurn(variant, { ...p, requestToken: request.id });
        if (variant === 'await-ack') return;
        if (reply === 'error') frame({ id: request.id, error: { code: -32603, message: 'failed to confirm turn' } });
        else frame({ id: request.id, result: { turn: ackTurn } });
        return;
      }
      if (mode.startsWith('closed-replay-')) {
        const [replay, reply] = mode.slice('closed-replay-'.length).split(':');
        fs.writeFileSync(process.env.FIXTURE_MODE, 'offer-other');
        if (replay === 'both' || replay === 'started') notifyTurn('turn/started', originalTurn);
        if (replay === 'both' || replay === 'terminal')
          notifyTurn('turn/completed', modelTurnFailure(originalTurn));
        if (replay === 'fresh' || replay === 'fresh-unmarked' || replay === 'different-client') {
          const turn = replay === 'fresh-unmarked' ? otherTurn : {
            ...otherTurn, items: [{ ...withQueuedInput(otherTurn, 0).items[0],
              clientId: replay === 'fresh' ? p.clientUserMessageId : 'someone-else' }],
          };
          notifyTurn('turn/started', turn);
          notifyTurn('turn/completed', modelTurnFailure(turn));
        }
        if (reply === 'error') {
          frame({ id: request.id, error: { code: -32603, message: 'failed to confirm turn' } });
          return;
        }
        if (reply === 'exit') return process.exit(0);
        frame({ id: request.id, result: { turn: otherTurn } });
        return;
      }
      if (mode.startsWith('turn-identity-')) {
        if (mode.endsWith('late')) {
          frame({ id: request.id, result: { turn: otherTurn } });
        } else {
          notifyTurn('turn/started', originalTurn);
          if (mode.endsWith('completed'))
            notifyTurn('turn/completed', { ...originalTurn, status: 'completed' });
          frame({ id: request.id, result: { turn: mode.endsWith('same') ? originalTurn : otherTurn } });
        }
        return;
      }
      if (mode === 'target-wait') {
        originalClient = p.clientUserMessageId;
        notifyTurn('turn/started', originalTurn);
        frame({ id: request.id, result: { turn: originalTurn } });
        return;
      }
      if (mode === 'terminal-restrict' || mode === 'terminal-busy') {
        const turn = { id: '01900000-0000-7000-8000-000000000002', status: 'inProgress', items: [] };
        frame({ method: 'turn/started', params: { threadId: id, turn } });
        frame({ id: request.id, result: { turn } });
        frame({ method: 'turn/completed', params: { threadId: id, turn: { ...turn, status: 'failed', error: { message: mode === 'terminal-restrict' ? 'private-fixture@example.invalid' : 'server_busy', codexErrorInfo: mode === 'terminal-restrict' ? 'modelNotFound' : 'serverOverloaded', additionalDetails: mode === 'terminal-restrict' ? 'model_not_in_accessible_catalog' : null } } } });
        return;
      }
      if (mode === 'restrict' || mode === 'restrict-after-start') {
        if (mode === 'restrict-after-start') frame({ method: 'turn/started', params: { threadId: id, turn: { id: '01900000-0000-7000-8000-000000000001', status: 'inProgress', items: [] } } });
        frame({ id: request.id, error: { code: 400, message: 'private-fixture@example.invalid', data: { error: { code: 'model_not_found', subreason: 'model_not_in_accessible_catalog' } } } });
        return;
      }
      result = { turn: { id: 'offline-turn', status: 'inProgress' } }; break;
    case 'turn/steer': result = { turnId: p.expectedTurnId }; break;
    case 'thread/queue/add': {
      const mode = fs.readFileSync(process.env.FIXTURE_MODE, 'utf8');
      if (mode === 'queue-denied' || mode === 'queue-busy') {
        frame({ id: request.id, error: { code: 400, message: 'synthetic queue refusal',
          data: { error: { subreason: mode === 'queue-denied' ? 'model_not_in_accessible_catalog' : 'server_busy' } } } });
        return;
      }
      queued.push(p.clientUserMessageId);
      result = { queuedSubmission: { id: 'offline-queued-' + queued.length,
        clientUserMessageId: p.clientUserMessageId, input: p.input } };
      break;
    }
    case 'thread/queue/list': result = { data: [], nextCursor: null }; break;
    case 'turn/interrupt': {
      const mode = fs.readFileSync(process.env.FIXTURE_MODE, 'utf8');
      if (mode.startsWith('turn-identity-'))
        notifyTurn('turn/completed', { ...originalTurn, status: 'interrupted' });
      result = {};
      break;
    }
    default: frame({ id: request.id, error: { code: -32601, message: 'unexpected-offline-method' } }); return;
  }
  frame({ id: request.id, result });
});
`;

const claudeCli = String.raw`
if (process.argv.includes('--version')) {
  console.log('2.1.286 (Claude Code)');
  process.exit(0);
}
const fs = require('node:fs');
const readline = require('node:readline');
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const value = JSON.parse(line);
  fs.appendFileSync(process.env.FIXTURE_FRAMES, JSON.stringify(value) + '\n');
  if (value.type === 'control_request')
    send({ type: 'control_response', response: { subtype: 'success', request_id: value.request_id } });
  else if (value.type === 'user') {
    send({ type: 'assistant', session_id: value.session_id, parent_tool_use_id: null,
      message: { id: value.uuid, model: 'offline-model', content: [{ type: 'text', text: 'Offline acknowledgement' }] } });
    send({ type: 'result', session_id: value.session_id, subtype: 'success' });
  }
});
`;

async function fixture(
  agent: "codex" | "claude-code" = "codex",
  delayExit = false,
  codexVersion = "0.147.0",
  fixtureKind: "with-history" | "control-only" = "with-history",
) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "history-native-send-")));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data"),
    workspace = path.join(root, "project"),
    dist = path.join(root, "dist"),
    bin = path.join(root, "bin"),
    history = path.join(root, ".claude/projects/fixture");
  await Promise.all(
    [dataDir, workspace, dist, bin, history, path.join(root, ".codex"), path.join(root, "tmp")].map(
      (directory) => fs.mkdir(directory, { recursive: true }),
    ),
  );
  const sourceNative = randomUUID(),
    nativeId = randomUUID(),
    timestamp = "2026-10-08T00:00:00Z",
    sourceFile = path.join(history, `${sourceNative}.jsonl`),
    source = {
      type: "assistant",
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: sourceNative,
      cwd: workspace,
      timestamp,
      message: { role: "assistant", content: sourceBody },
    };
  const title = { type: "custom-title", sessionId: sourceNative, customTitle: "Source decision" };
  await fs.writeFile(
    sourceFile,
    [source, title].map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
  const store = new BackendStore(path.join(dataDir, "agentkib.db"));
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,manifest_workspace_id,status,last_discovered_at) VALUES(?,?,?,?,?,?)",
    "fixture",
    workspace,
    "Fixture",
    "fixture",
    "healthy",
    timestamp,
  );
  store.sessions.sync("fixture", "claude-code", [
    {
      native_ref: sourceNative,
      agent: "claude-code",
      title: "Source decision",
      created_at: timestamp,
      updated_at: timestamp,
      message_count: null,
      cwd: workspace,
      git_branch: null,
      archived: false,
      sidechain: false,
      availability: "readable",
      origin: "interactive",
    },
  ]);
  store.close();

  const framesFile = path.join(root, "frames.jsonl"),
    modeFile = path.join(root, "mode"),
    accountFile = path.join(root, "account"),
    exitFile = path.join(root, "native-closed"),
    script = path.join(bin, "app-server.cjs");
  await fs.writeFile(framesFile, "");
  await fs.writeFile(modeFile, "respond");
  await fs.writeFile(accountFile, "");
  await fs.writeFile(script, agent === "codex" ? appServer : claudeCli);
  const command = agent === "codex" ? "codex" : "claude";
  const executable = path.join(bin, process.platform === "win32" ? `${command}.CMD` : command);
  await fs.writeFile(
    executable,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!${process.execPath}\nrequire(${JSON.stringify(script)});\n`,
    { mode: 0o700 },
  );
  const environment = {
    ...createIsolatedWorkerEnvironment(root),
    PATH: bin,
    AGENTKIB_SEARCH_PASS_INTERVAL_MS: "0",
    AGENTKIB_SEARCH_RETRY_WAIT_MS: "0",
    FIXTURE_NATIVE_ID: nativeId,
    FIXTURE_FRAMES: framesFile,
    FIXTURE_MODE: modeFile,
    FIXTURE_ACCOUNT: accountFile,
    FIXTURE_CODEX_VERSION: codexVersion,
    FIXTURE_DELAY_EXIT: delayExit ? "1" : "0",
    FIXTURE_EXIT_FILE: exitFile,
  };
  if (process.platform === "win32") {
    if (!environment.SystemRoot) throw new Error("Windows fixture requires SystemRoot");
    // Keep Agent discovery isolated while allowing the Windows command interpreter.
    environment.PATH += path.delimiter + path.join(environment.SystemRoot, "System32");
  }
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = (listener.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );
  await fs.writeFile(
    path.join(dataDir, "preferences.json"),
    JSON.stringify({
      mcp_network: { port, lan_enabled: false, lan_risk_accepted: false },
      session_index_enabled: true,
    }),
  );
  for (const name of await fs.readdir("dist-electron"))
    if (name.startsWith("backend") && name.endsWith(".cjs"))
      await fs.copyFile(path.join("dist-electron", name), path.join(dist, name));
  await fs.cp("dist-electron/native", path.join(dist, "native"), { recursive: true });

  let router: RuntimeRouter;
  async function start() {
    router = new RuntimeRouter(
      new DesktopRuntimeHost({
        executablePath: process.execPath,
        args: [path.join(dist, "backend.cjs")],
        clientVersion: "0.15.1",
        maxRestarts: 0,
        createTransport: (options) => createStdioTransport({ ...options, environment }),
      }),
      dataDir,
    );
    await router.start();
  }
  cleanups.push(() => router.stop());
  await start();
  const request = <T = unknown>(method: string, params: unknown = {}) =>
    router.request<T>(method, params);
  const service = new WebAccessService({
    dataDir,
    staticDir: root,
    verifiedCodex: true,
    verifiedExperimental: true,
    verifiedClaudeManaged: true,
    runtimeRequest: (params) => request(RUNTIME_METHODS.webRequest, params),
    managedRequest: (params) => request(RUNTIME_METHODS.codexManaged, params),
    claudeManagedRequest: (params) => request(RUNTIME_METHODS.claudeManaged, params),
    historyRequest: (method, params) => request(method, params),
    receiptRequest: (params) => request(RUNTIME_METHODS.controlReceipt, params),
    workspaceRequest: () => request(RUNTIME_METHODS.listWorkspaces),
  });
  cleanups.push(() => service.shutdown());
  await service.initialize();
  const local = async <T = Record<string, unknown>>(route: string, body?: unknown) => {
    const response = await service.localRequest(route, body);
    return { status: response.status, body: response.body as T };
  };
  const access = await local<{ bootId: string }>("/access"),
    bootId = access.body.bootId;
  const searchSource = async () => {
    expect(await local("/history/configure", { enabled: true })).toMatchObject({ status: 200 });
    const result = await vi.waitFor(
      async () => {
        const response = await local<HistorySearchResult>("/history/search", {
          query: "native-marker-73ad",
        });
        expect(response.status).toBe(200);
        expect(response.body.hits).toHaveLength(1);
        // Startup discovery can replace the indexed generation between these read-only requests.
        const location = response.body.hits[0]!.location;
        const located = await local<HistoryLocatedRecord>("/history/locate", location);
        expect(located).toMatchObject({ status: 200, body: { content: sourceBody } });
        const reference: HistoryReference = {
          ...location,
          start: 0,
          end: sourceBody.length,
          contentHash: located.body.contentHash,
        };
        const preview = await local<{ text: string }>("/history/references", {
          references: [reference],
        });
        expect(preview.status, JSON.stringify(preview.body)).toBe(200);
        return { reference, preview };
      },
      { timeout: 10_000, interval: 25 },
    );
    expect(result.preview.body.text).toContain(
      "[History reference: Source decision · claude-code · assistant]",
    );
    expect(result.preview.body.text).toContain(sourceBody);
    return result;
  };
  const historySource = fixtureKind === "control-only" ? undefined : await searchSource();
  const created =
    agent === "codex"
      ? await local<{ sessionId: string }>("/managed/create", {
          workspaceId: "fixture",
          requestId: randomUUID(),
          bootId,
        })
      : {
          status: 200,
          body: (await service.localClaude({
            operation: "create",
            workspaceId: "fixture",
            requestId: randomUUID(),
          })) as { sessionId: string },
        };
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  expect(created.body.sessionId).toEqual(expect.any(String));
  const sessionId = created.body.sessionId;
  const live = async () => {
    if (agent === "claude-code")
      return (await service.localClaude({ operation: "live", sessionId })) as Live;
    const result = await local<Live>(`/live?sessionId=${sessionId}`);
    expect(result.status).toBe(200);
    return result.body;
  };
  let currentBootId = bootId;
  const refreshBootId = async () => {
    const response = await local<{ bootId: string }>("/access");
    expect(response.status).toBe(200);
    currentBootId = response.body.bootId;
  };
  const input = async (text = "") => ({
    sessionId,
    requestId: randomUUID(),
    bootId: currentBootId,
    expectedRevision: (await live()).revision,
    text,
    ...(historySource && { historyReferences: [historySource.reference] }),
  });
  const frames = async () =>
    (await fs.readFile(framesFile, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Frame);
  const mutationFrames = async () =>
    (await frames()).filter((row) =>
      ["turn/start", "turn/steer", "thread/queue/add"].includes(row.method),
    );
  const receipt = (requestId: string) => local(`/requests/${requestId}`);
  const waitForNativeCase = async (name: string) => {
    const abort = AbortSignal.timeout(5_000);
    await new Promise<void>((resolve, reject) => {
      const done = (error?: unknown) => {
        handle.close();
        abort.removeEventListener("abort", timeout);
        if (error instanceof Error) reject(error);
        else resolve();
      };
      const timeout = () => done(new Error(`Native fixture did not reach ${name}`));
      const check = async () => {
        if ((await fs.readFile(modeFile, "utf8")) === name) done();
      };
      const handle = watch(modeFile, () => void check().catch(done));
      abort.addEventListener("abort", timeout, { once: true });
      void check().catch(done);
    });
  };
  const rewriteSource = async () => {
    source.message.content = "rewritten source must never replace frozen accepted input";
    const title = { type: "custom-title", sessionId: sourceNative, customTitle: "Source decision" };
    await fs.writeFile(
      sourceFile,
      [source, title].map((row) => JSON.stringify(row)).join("\n") + "\n",
    );
  };
  return {
    root,
    dataDir,
    nativeId,
    preview: historySource?.preview.body.text,
    local,
    input,
    live,
    frames,
    mutationFrames,
    receipt,
    managed: (params: unknown) => request(RUNTIME_METHODS.codexManaged, params),
    rewriteSource,
    stop: () => router.stop(),
    exitFile,
    claude: (value: unknown) => service.localClaude(value),
    disconnect: () => fs.writeFile(modeFile, "disconnect"),
    restrictModel: (afterStart: boolean) =>
      fs.writeFile(modeFile, afterStart ? "restrict-after-start" : "restrict"),
    failAcceptedTurn: (restricted: boolean) =>
      fs.writeFile(modeFile, restricted ? "terminal-restrict" : "terminal-busy"),
    failNativeAdd: (restricted: boolean) =>
      fs.writeFile(modeFile, restricted ? "queue-denied" : "queue-busy"),
    respond: () => fs.writeFile(modeFile, "respond"),
    setNativeCase: (name: string) => fs.writeFile(modeFile, name),
    waitForNativeCase,
    restart: async () => {
      await router.stop();
      await start();
      await refreshBootId();
    },
  };
}

describe("history references through the real Backend and native protocol", () => {
  it.each(["single", "in-order", "other-thread", "overlap", "end-later-first"] as const)(
    "authorizes live FIFO input only with a unique current native turn (%s)",
    async (phase) => {
      const f = await fixture();
      await f.setNativeCase("target-wait");
      const first = await f.input("Open the managed turn");
      expect(await f.local("/send", first)).toMatchObject({ status: 200 });
      const queue = [];
      for (const text of ["First queued message", "Second queued message"]) {
        const entry = { ...(await f.input(text)), turnId: (await f.live()).turnId };
        expect(await f.local("/codex/queue-add", entry)).toMatchObject({ status: 200 });
        queue.push(entry.requestId);
      }
      const advance = async (event: string) => {
        await f.setNativeCase(`advance-fifo-${event}`);
        expect(await f.local(`/managed/settings?sessionId=${first.sessionId}`)).toMatchObject({
          status: 200,
        });
      };
      await advance(phase);
      if (phase === "end-later-first") {
        await advance("settle-third");
        expect(await f.live()).toMatchObject({ status: "idle" });
        await advance("advance-after-later-end");
      }
      const expectedTurn =
        phase === "single" || phase === "other-thread"
          ? "2"
          : phase === "end-later-first"
            ? "4"
            : "3";
      const turnId = `01900000-0000-7000-8000-00000000000${expectedTurn}`;
      expect(await f.live()).toMatchObject({ status: "running", turnId });
      const steer = { ...(await f.input("Follow the currently reported turn")), turnId };
      const allowed = phase !== "overlap" && phase !== "end-later-first";
      expect(await f.local("/codex/steer", steer)).toMatchObject({ status: allowed ? 200 : 409 });
      expect(await f.local("/codex/steer", steer)).toMatchObject({ status: allowed ? 200 : 409 });
      const frames = await f.mutationFrames();
      expect(frames.map(({ method }) => method)).toEqual([
        "turn/start",
        "thread/queue/add",
        "thread/queue/add",
        ...(allowed ? ["turn/steer"] : []),
      ]);
      expect(frames.slice(1, 3).map(({ params }) => params.clientUserMessageId)).toEqual(queue);
      if (allowed)
        expect(frames.at(-1)?.params).toMatchObject({
          expectedTurnId: turnId,
          clientUserMessageId: steer.requestId,
        });
      for (const requestId of [first.requestId, ...queue])
        expect(await f.receipt(requestId)).toMatchObject({ body: { status: "accepted" } });
      expect(await f.receipt(steer.requestId)).toMatchObject({
        body: { status: allowed ? "accepted" : "not-dispatched" },
      });
    },
    25_000,
  );

  it.each(["same", "conflicting", "completed", "late"] as const)(
    "keeps native turn ownership separate from the original receipt (%s)",
    async (variant) => {
      const f = await fixture();
      await f.setNativeCase(`turn-identity-${variant}`);
      const first = await f.input("Start an identified native turn");
      const opened = await f.local("/send", first);
      const matching = variant === "same";
      const accepted = matching || variant === "late";
      expect(opened).toMatchObject(
        accepted ? { status: 200, body: { accepted: true } } : { status: 502 },
      );
      const originalTurn = "01900000-0000-7000-8000-000000000001";
      if (variant === "late") {
        expect(await f.live()).toMatchObject({
          status: "running",
          turnId: "01900000-0000-7000-8000-000000000002",
        });
        await f.setNativeCase("report-late-turn");
        await f.local(`/managed/settings?sessionId=${first.sessionId}`);
      }
      const live = await f.live();
      if (variant !== "completed")
        expect(live).toMatchObject({ status: "running", turnId: originalTurn });
      const additional = {
        ...(await f.input("Continue the active native turn")),
        turnId: originalTurn,
      };
      const result = await f.local("/codex/steer", additional);
      expect(result.status).toBe(matching ? 200 : 409);
      expect((await f.mutationFrames()).map((row) => row.method)).toEqual(
        matching ? ["turn/start", "turn/steer"] : ["turn/start"],
      );
      expect(await f.receipt(first.requestId)).toMatchObject({
        body: { status: accepted ? "accepted" : "unknown" },
      });
      expect((await f.local("/send", first)).status).toBe(accepted ? 200 : 409);
      if (variant === "conflicting") {
        expect(live).toMatchObject({ stopEnabled: true });
        const { historyReferences: _references, text: _text, ...stop } = await f.input();
        expect(await f.local("/stop", { ...stop, turnId: originalTurn })).toMatchObject({
          status: 200,
        });
        expect((await f.frames()).filter((row) => row.method === "turn/interrupt")).toEqual([
          expect.objectContaining({ params: expect.objectContaining({ turnId: originalTurn }) }),
        ]);
        expect(await f.receipt(first.requestId)).toMatchObject({ body: { status: "unknown" } });
      }
    },
    25_000,
  );

  it.each(["same", "split", "before"] as const)(
    "settles an unnumbered ACK by its native receive order (%s)",
    async (variant) => {
      const f = await fixture("codex", false, "0.177.1", "control-only");
      await f.setNativeCase(`attribution-ordered-ack-${variant}`);
      const request = await f.input("Open the original round");
      const sent = await f.local("/send", request);
      if (variant === "split") {
        await f.setNativeCase("deliver-post-ack-opening");
        await f.local(`/managed/settings?sessionId=${request.sessionId}`);
      }
      const live = await f.live();
      const steer = await f.local("/codex/steer", {
        ...(await f.input("Continue the currently displayed round")),
        turnId: live.turnId,
      });
      const receipt = await f.receipt(request.requestId);
      expect(steer.status).toBe(409);
      expect(
        (await f.mutationFrames()).map(({ method, params }) => [
          method,
          params.clientUserMessageId,
        ]),
      ).toEqual([["turn/start", request.requestId]]);
      expect([sent.status, receipt.body.status]).toEqual(
        variant === "before" ? [502, "unknown"] : [200, "accepted"],
      );
    },
    25_000,
  );

  it.each([
    ["same-client", 0, 0],
    ["foreign-client", 0, 0],
    ["foreign-thread", 0, 0],
    ["conflicting-client", 0, 0],
    ["conflicting-client", 31, 0],
    ["conflicting-client", 32, 0],
    ["conflicting-client", 33, 0],
    ["same-client", 33, 0],
    ["conflicting-client", 0, 33],
  ] as const)(
    "collects an unassigned final error before a late terminal (%s, %s closed, %s open)",
    async (variant, closed, open) => {
      const f = await fixture("codex", false, "0.177.1", "control-only");
      await f.setNativeCase("account-switch-account-late-error");
      const { text: _text, ...choice } = await f.input();
      const settings = () => f.local(`/managed/settings?sessionId=${choice.sessionId}`);
      expect(await settings()).toMatchObject({ status: 200 });
      expect(await f.local("/codex/settings", { ...choice, model: "other-model" })).toMatchObject({
        status: 200,
        body: { accepted: true },
      });
      const request = await f.input("Open a round before losing the native response");
      await f.setNativeCase(`attribution-error-first-${variant}`);
      expect(await f.local("/send", request)).toMatchObject({ status: 502 });
      expect(await f.receipt(request.requestId)).toMatchObject({ body: { status: "unknown" } });
      await f.setNativeCase(`deliver-post-error-error:${open}`);
      expect(await settings()).toMatchObject({ status: 200 });
      const errorOnly = await f.local("/managed/options");
      expect(errorOnly.body.models).not.toContainEqual(
        expect.objectContaining({
          id: "other-model",
          availability: { available: false, reason: "account-restricted" },
        }),
      );
      await f.setNativeCase(`deliver-post-error-terminal:${closed}`);
      expect(await settings()).toMatchObject({ status: 200 });
      const denied = variant === "same-client";
      const conflicted = variant === "conflicting-client";
      const independent = await f.local("/managed/create", {
        workspaceId: "fixture",
        requestId: randomUUID(),
        bootId: request.bootId,
        model: "other-model",
      });
      expect(await f.receipt(request.requestId)).toMatchObject({ body: { status: "unknown" } });
      expect(
        (await f.mutationFrames()).map(({ method, params }) => [
          method,
          params.clientUserMessageId,
        ]),
      ).toEqual([["turn/start", request.requestId]]);
      expect(
        (await f.frames())
          .filter(({ method }) => method === "thread/start")
          .map(({ params }) => params.model ?? null),
      ).toEqual(denied || conflicted ? [null] : [null, "other-model"]);
      expect(independent).toMatchObject(
        denied || conflicted
          ? { status: 409, body: { error: denied ? "account-restricted" : "model-unverified" } }
          : { status: 200 },
      );
    },
    25_000,
  );

  it.each([
    "unidentified",
    "competing opening",
    "foreign client",
    "independent confirmation",
  ] as const)(
    "keeps an unnumbered refusal unassigned until the terminal identifies its original dispatch (%s)",
    async (variant) => {
      const f = await fixture("codex", false, "0.177.1", "control-only");
      await f.setNativeCase("account-switch-account-weak-refusal");
      const { text: _text, ...choice } = await f.input();
      const settings = () => f.local(`/managed/settings?sessionId=${choice.sessionId}`);
      expect(await settings()).toMatchObject({ status: 200 });
      expect(await f.local("/codex/settings", { ...choice, model: "other-model" })).toMatchObject({
        status: 200,
        body: { accepted: true },
      });
      const request = await f.input("Open an unnumbered round before losing the native response");
      await f.setNativeCase("attribution-weak-first:error");
      expect(await f.local("/send", request)).toMatchObject({ status: 502 });
      expect(await f.receipt(request.requestId)).toMatchObject({ body: { status: "unknown" } });
      const availability = async () =>
        (
          await f.local<{ models: { id: string; availability: unknown }[] }>("/managed/options")
        ).body.models.find(({ id }) => id === "other-model")?.availability;
      expect(await availability()).toEqual({ available: true, verification: "on-use" });
      const release = async (event: string) => {
        await f.setNativeCase(`deliver-post-error-${event}`);
        expect(await settings()).toMatchObject({ status: 200 });
      };
      if (variant === "competing opening") {
        await release("competing");
        await release("competing-done");
      } else if (variant !== "unidentified") {
        await release(variant === "foreign client" ? "foreign" : "own");
      }
      const denied = variant === "independent confirmation";
      expect(await availability()).toEqual(
        denied
          ? { available: false, reason: "account-restricted" }
          : { available: true, verification: "on-use" },
      );
      const independent = await f.local("/managed/create", {
        workspaceId: "fixture",
        requestId: randomUUID(),
        bootId: request.bootId,
        model: "other-model",
      });
      expect(independent.status).toBe(denied ? 409 : 200);
      expect((await f.local("/send", request)).status).toBe(409);
      expect(await f.receipt(request.requestId)).toMatchObject({ body: { status: "unknown" } });
      expect(
        (await f.mutationFrames()).map(({ method, params }) => [
          method,
          params.clientUserMessageId,
        ]),
      ).toEqual([["turn/start", request.requestId]]);
      expect(
        (await f.frames())
          .filter(({ method }) => method === "thread/start")
          .map(({ params }) => params.model ?? null),
      ).toEqual(denied ? [null] : [null, "other-model"]);
    },
    25_000,
  );

  it.each([
    [31, "foreign", "exact"],
    [32, "foreign", "exact"],
    [33, "foreign", "exact"],
    [33, "own", "exact"],
    [33, "foreign", "anonymous"],
    [33, "anonymous", "exact"],
    [33, "anonymous", "anonymous"],
  ] as const)(
    "keeps ACK attribution independent of the foreign terminal budget (%s, %s, %s)",
    async (count, customer, acknowledgment) => {
      const f = await fixture("codex", false, "0.177.1", "control-only");
      await f.setNativeCase(
        `attribution-ack-terminal-budget-${count}-${customer}-${acknowledgment}:ack`,
      );
      const request = await f.input("Send once with competing terminal evidence");
      const result = await f.local("/send", request);
      const receipt = await f.receipt(request.requestId);
      expect(
        (await f.mutationFrames()).map(({ method, params }) => [
          method,
          params.clientUserMessageId,
        ]),
      ).toEqual([["turn/start", request.requestId]]);
      const confirmed =
        customer === "foreign" || (customer === "anonymous" && acknowledgment === "exact");
      expect([result.status, receipt.body.status]).toEqual(
        confirmed ? [200, "accepted"] : [502, "unknown"],
      );
    },
    25_000,
  );

  it.each([
    "unchanged",
    "other-thread",
    "swapped",
    "returned",
    "nested-conflict",
    "failed",
  ] as const)(
    "only continues an unlisted model after success on the same operative target (%s)",
    async (variant) => {
      const f = await fixture();
      await f.setNativeCase("target-wait");
      const first = await f.input("Establish the original model target");
      expect(await f.local("/send", first)).toMatchObject({
        status: 200,
        body: { accepted: true },
      });
      await f.setNativeCase(`complete-target-${variant}`);
      expect(await f.local(`/managed/settings?sessionId=${first.sessionId}`)).toMatchObject({
        status: 200,
      });
      expect(await f.live()).toMatchObject({ status: "idle" });
      const next = await f.input("Check independent evidence for reusing the model");
      const supported = variant === "unchanged" || variant === "other-thread";
      expect(await f.local("/send", next)).toMatchObject(
        supported
          ? { status: 200, body: { accepted: true } }
          : { status: 409, body: { error: "model-unverified", controlOutcome: "not-dispatched" } },
      );
      const starts = (await f.mutationFrames()).filter((row) => row.method === "turn/start");
      expect(starts.map((row) => row.params.clientUserMessageId)).toEqual(
        supported ? [first.requestId, next.requestId] : [first.requestId],
      );
      expect(starts.every((row) => row.params.model === "offline-model")).toBe(true);
      expect(await f.receipt(first.requestId)).toMatchObject({ body: { status: "accepted" } });
    },
    25_000,
  );

  it.each([
    "stable",
    "effort",
    "tier",
    "mode",
    "busy",
    "other-thread",
    "terminal-first",
    "model",
    "model-conflict",
    "next-choice",
    "model-next-choice",
    "wrong-turn",
  ] as const)(
    "keeps a model-level refusal separate from execution continuity (%s)",
    async (variant) => {
      const f = await fixture();
      await f.setNativeCase("target-wait");
      const original = await f.input("A model request whose outcome is recorded separately");
      expect(await f.local("/send", original)).toMatchObject({
        status: 200,
        body: { accepted: true },
      });
      expect(await f.live()).toMatchObject({ status: "running" });
      const choosesNewModel = variant === "next-choice" || variant === "model-next-choice";
      const ambiguous =
        variant === "model" || variant === "model-conflict" || variant === "model-next-choice";
      if (choosesNewModel) {
        await f.setNativeCase("offer-other");
        const { historyReferences: _references, text: _text, ...settings } = await f.input();
        expect(
          await f.local("/codex/settings", { ...settings, model: "other-model" }),
        ).toMatchObject({
          status: 200,
          body: { accepted: true },
        });
      }
      await f.setNativeCase(`refusal-${variant}`);
      await f.local(`/managed/settings?sessionId=${original.sessionId}`);
      const wrongTurn = variant === "wrong-turn";
      expect(await f.live()).toMatchObject({ status: wrongTurn ? "running" : "idle" });
      expect(await f.receipt(original.requestId)).toMatchObject({ body: { status: "accepted" } });
      const restricted = !ambiguous && variant !== "busy" && !wrongTurn;
      expect(await f.local("/managed/options")).toMatchObject({
        status: 200,
        body: {
          models: [
            {
              id: "offline-model",
              availability: restricted
                ? { available: false, reason: "account-restricted" }
                : { available: true, verification: "on-use" },
            },
            { id: "other-model", availability: { available: true, verification: "on-use" } },
          ],
        },
      });
      const next = await f.input("Send the next draft using the selected model");
      const canSend = variant === "busy" || choosesNewModel;
      if (!wrongTurn) {
        expect(await f.local("/send", next)).toMatchObject(
          canSend
            ? { status: 200, body: { accepted: true } }
            : {
                status: 409,
                body: {
                  error: restricted ? "account-restricted" : "model-unverified",
                  controlOutcome: "not-dispatched",
                },
              },
        );
        expect(await f.receipt(next.requestId)).toMatchObject({
          body: { status: canSend ? "accepted" : "not-dispatched" },
        });
      }
      const starts = (await f.mutationFrames()).filter(({ method }) => method === "turn/start");
      expect(starts.map(({ params }) => [params.model, params.clientUserMessageId])).toEqual([
        ["offline-model", original.requestId],
        ...(canSend ? [[choosesNewModel ? "other-model" : "offline-model", next.requestId]] : []),
      ]);
    },
    25_000,
  );

  it.each([
    ["both", "error"],
    ["both", "exit"],
    ["both", "accepted"],
    ["none", "error"],
    ["none", "accepted"],
    ["started", "error"],
    ["terminal", "error"],
    ["different-client", "error"],
    ["fresh", "error"],
    ["fresh", "accepted"],
  ] as const)(
    "routes refusals to the original model and turn (%s notifications, %s RPC)",
    async (replay, reply) => {
      const f = await fixture("codex", false, "0.177.1");
      const options = () => f.local("/managed/options");
      const available = { available: true, verification: "on-use" };
      const denied = { available: false, reason: "account-restricted" };
      await f.setNativeCase("target-wait");
      const original = await f.input("Dispatch model A");
      expect(await f.local("/send", original)).toMatchObject({ status: 200 });
      await f.setNativeCase("refusal-terminal-only");
      expect(await f.local(`/managed/settings?sessionId=${original.sessionId}`)).toMatchObject({
        status: 200,
      });
      expect(await f.live()).toMatchObject({ status: "idle" });
      expect(await options()).toMatchObject({
        status: 200,
        body: {
          models: [
            { id: "offline-model", availability: denied },
            { id: "other-model", availability: available },
          ],
        },
      });
      const { historyReferences: _references, text: _text, ...settings } = await f.input();
      expect(await f.local("/codex/settings", { ...settings, model: "other-model" })).toMatchObject(
        {
          status: 200,
          body: { accepted: true },
        },
      );
      await f.setNativeCase(`closed-replay-${replay}:${reply}`);
      const next = await f.input("Dispatch model B");
      expect(await f.local("/send", next)).toMatchObject(
        reply === "accepted"
          ? { status: 200, body: { accepted: true } }
          : { status: 502, body: { error: "outcome_unknown" } },
      );
      expect(await f.receipt(original.requestId)).toMatchObject({ body: { status: "accepted" } });
      expect(await f.receipt(next.requestId)).toMatchObject({
        body: { status: reply === "accepted" ? "accepted" : "unknown" },
      });
      expect(await options()).toMatchObject({
        status: 200,
        body: {
          models: [
            { id: "offline-model", availability: denied },
            { id: "other-model", availability: replay === "fresh" ? denied : available },
          ],
        },
      });
      expect(
        (await f.mutationFrames()).map(({ method, params }) => [
          method,
          params.model,
          params.clientUserMessageId,
        ]),
      ).toEqual([
        ["turn/start", "offline-model", original.requestId],
        ["turn/start", "other-model", next.requestId],
      ]);
    },
    25_000,
  );

  it.each([
    ["both", "error", false],
    ["fresh-unmarked", "error", false],
    ["fresh", "error", true],
    ["fresh-unmarked", "accepted", true],
  ] as const)(
    "requires positive request correlation after bounded turn history ages out (%s notifications, %s RPC)",
    async (replay, reply, restricted) => {
      const f = await fixture("codex", false, "0.177.1");
      const original = await f.input("Dispatch model A before aging in-memory history");
      const settings = () => f.local(`/managed/settings?sessionId=${original.sessionId}`);
      await f.setNativeCase("target-wait");
      expect(await f.local("/send", original)).toMatchObject({ status: 200 });
      await f.setNativeCase("refusal-terminal-only");
      expect(await settings()).toMatchObject({ status: 200 });
      await f.setNativeCase("age-closed-history");
      expect(await settings()).toMatchObject({ status: 200 });
      expect(await f.live()).toMatchObject({ status: "idle" });
      const { historyReferences: _references, text: _text, ...choice } = await f.input();
      expect(await f.local("/codex/settings", { ...choice, model: "other-model" })).toMatchObject({
        status: 200,
        body: { accepted: true },
      });
      await f.setNativeCase(`closed-replay-${replay}:${reply}`);
      const next = await f.input("Dispatch B after history refresh");
      expect(await f.local("/send", next)).toMatchObject({
        status: reply === "accepted" ? 200 : 502,
      });
      expect(await f.receipt(original.requestId)).toMatchObject({ body: { status: "accepted" } });
      expect(await f.receipt(next.requestId)).toMatchObject({
        body: { status: reply === "accepted" ? "accepted" : "unknown" },
      });
      expect(await f.local("/managed/options")).toMatchObject({
        status: 200,
        body: {
          models: [
            {
              id: "offline-model",
              availability: { available: false, reason: "account-restricted" },
            },
            {
              id: "other-model",
              availability: restricted
                ? { available: false, reason: "account-restricted" }
                : { available: true, verification: "on-use" },
            },
          ],
        },
      });
      expect((await f.mutationFrames()).map(({ params }) => params.clientUserMessageId)).toEqual([
        original.requestId,
        next.requestId,
      ]);
    },
    25_000,
  );

  it.each([
    { variant: "inline", reply: "ack", denied: true, idle: true },
    { variant: "split-early", reply: "ack", denied: true, idle: true },
    { variant: "split-early", reply: "error", denied: true, idle: true },
    { variant: "split-late", reply: "ack", denied: true, idle: true },
    { variant: "split-retry", reply: "ack", denied: false, idle: true },
    { variant: "split-busy", reply: "ack", denied: false, idle: true },
    { variant: "refusal-with-contradictory-packet", reply: "ack", denied: true, idle: true },
    { variant: "ordinary-busy", reply: "ack", denied: false, idle: true },
    { variant: "failed-then-refused", reply: "ack", denied: true, idle: true },
    { variant: "success-then-refused", reply: "ack", denied: true, idle: true },
    { variant: "refused-then-success", reply: "ack", denied: true, idle: true },
    { variant: "started-foreign", reply: "error", denied: false, idle: true },
    { variant: "started-own", reply: "error", denied: true, idle: true },
    {
      variant: "conflicting-started",
      reply: "ack",
      expectedAck: false,
      denied: false,
      uncertain: true,
      idle: true,
    },
    {
      variant: "conflicting-terminal",
      reply: "ack",
      expectedAck: false,
      denied: false,
      uncertain: true,
      idle: true,
    },
    {
      variant: "conflicting-terminal-reversed",
      reply: "ack",
      expectedAck: false,
      denied: false,
      uncertain: true,
      idle: true,
    },
    { variant: "terminal-foreign", reply: "error", denied: false, idle: true },
    { variant: "terminal-foreign-late", reply: "error", denied: false, idle: true },
    { variant: "terminal-own", reply: "error", denied: true, idle: true },
    { variant: "terminal-own-late", reply: "error", denied: true, idle: true },
    { variant: "ack-foreign", reply: "ack", expectedAck: false, denied: false, idle: true },
    { variant: "ack-competing", reply: "ack", denied: false, idle: false },
    { variant: "evicted-clean", reply: "ack", age: 32, denied: false, idle: false },
    { variant: "evicted-old", reply: "ack", age: 31, denied: false, idle: false },
    { variant: "evicted-old", reply: "ack", age: 32, denied: false, idle: false },
    { variant: "evicted-with-new", reply: "ack", age: 33, denied: false, idle: false },
    { variant: "no-client-refusal", reply: "error", denied: false, idle: true },
    { variant: "no-client-foreign-start", reply: "error", denied: false, idle: true },
    { variant: "no-client-refusal", reply: "error", age: 33, denied: false, idle: true },
    { variant: "terminal-own", reply: "error", age: 33, denied: true, idle: true },
    { variant: "started-own", reply: "error", age: 33, denied: true, idle: true },
    { variant: "terminal-foreign", reply: "error", age: 33, denied: false, idle: true },
    { variant: "resumed-clean", reply: "ack", cold: true, denied: false, idle: false },
    { variant: "resumed-old", reply: "error", cold: true, denied: false, idle: true },
    { variant: "resumed-old", reply: "ack", cold: true, denied: false, idle: false },
    { variant: "resumed-with-new", reply: "ack", cold: true, denied: false, idle: false },
    { variant: "resumed-real-refusal", reply: "error", cold: true, denied: true, idle: true },
  ])(
    "separates native turn attribution, refusal and delivery ($variant, $reply, age=$age)",
    async ({ variant, reply, expectedAck, denied, uncertain, age, cold, idle }) => {
      const f = await fixture("codex", false, "0.177.1", "control-only");
      const original = await f.input("Run model A before choosing B");
      const readSettings = () => f.local(`/managed/settings?sessionId=${original.sessionId}`);
      const options = () => f.local("/managed/options");
      const available = { available: true, verification: "on-use" } as const;
      const accountRestricted = { available: false, reason: "account-restricted" } as const;
      const unverified = { available: false, reason: "model-unverified" } as const;
      const expectedModelB = denied ? accountRestricted : uncertain ? unverified : available;
      // Keep the resident and independently launched options CLI on one comparable login.
      await f.setNativeCase("account-switch-account-algebra");
      expect(await readSettings()).toMatchObject({ status: 200 });
      const select = async (model: string) => {
        const { text: _text, ...choice } = await f.input();
        expect(await f.local("/codex/settings", { ...choice, model })).toMatchObject({
          status: 200,
          body: { accepted: true },
        });
      };
      await select("offline-model");
      await f.setNativeCase("target-wait");
      expect(
        await f.local("/send", { ...original, expectedRevision: (await f.live()).revision }),
      ).toMatchObject({ status: 200, body: { accepted: true } });
      // In eviction cases replay the same refusal for A, including a complete payload.
      // A already has a denial basis, so this replay only tests reconstruction for B.
      const priorDenied = variant.startsWith("evicted-");
      await f.setNativeCase(priorDenied ? "refusal-terminal-only" : "refusal-ordinary-terminal");
      expect(await readSettings()).toMatchObject({ status: 200 });
      if (age) {
        await f.setNativeCase(`age-closed-history${age}`);
        expect(await readSettings()).toMatchObject({ status: 200 });
      }
      expect(await f.live()).toMatchObject({ status: "idle" });
      if (cold) {
        await f.restart();
        await f.setNativeCase("resume-old-terminal");
      }
      await select("other-model");
      await f.setNativeCase(`attribution-${variant}:${reply}`);
      const request = await f.input("Run model B with independently observed turn evidence");
      const beforeSend = (await f.frames()).length;
      const ack = await f.local("/send", request);
      if (variant === "no-client-refusal")
        expect((await f.frames()).slice(beforeSend).map(({ method }) => method)).not.toContain(
          "thread/queue/list",
        );
      const accepted = expectedAck ?? reply === "ack";
      if (variant.endsWith("-late")) await f.setNativeCase("deliver-attributed-terminal");
      expect(await readSettings()).toMatchObject({ status: 200 });
      const initialReceipt = await f.receipt(original.requestId);
      const requestReceipt = await f.receipt(request.requestId);
      expect(initialReceipt).toMatchObject({ body: { status: "accepted" } });
      expect(
        (await f.mutationFrames()).map(({ method, params }) => [
          method,
          params.model,
          params.clientUserMessageId,
        ]),
      ).toEqual([
        ["turn/start", "offline-model", original.requestId],
        ["turn/start", "other-model", request.requestId],
      ]);
      if (cold)
        expect((await f.frames()).filter(({ method }) => method === "thread/resume")).toEqual([
          expect.objectContaining({ params: expect.objectContaining({ threadId: f.nativeId }) }),
        ]);

      const availability = await options();
      const added = (await f.frames()).filter(({ method }) => method === "thread/start").length;
      const independent = await f.local("/managed/create", {
        workspaceId: "fixture",
        requestId: randomUUID(),
        bootId: request.bootId,
        model: "other-model",
      });
      const independentStarts = (await f.frames())
        .filter(({ method }) => method === "thread/start")
        .slice(added);
      expect([ack.status, requestReceipt.body.status]).toEqual(
        accepted ? [200, "accepted"] : [502, "unknown"],
      );
      expect(availability).toMatchObject({
        status: 200,
        body: {
          models: [
            { id: "offline-model", availability: priorDenied ? accountRestricted : available },
            { id: "other-model", availability: expectedModelB },
          ],
        },
      });
      expect(independent).toMatchObject(
        expectedModelB.available
          ? { status: 200 }
          : { status: 409, body: { error: expectedModelB.reason } },
      );
      expect(independentStarts.map(({ params }) => params.model)).toEqual(
        expectedModelB.available ? ["other-model"] : [],
      );
      const live = await f.live();
      if (accepted) expect(live.status).toBe(idle ? "idle" : "running");
      if (accepted && denied) {
        const next = await f.input("Check the in-session effect of model B's refusal");
        const nextSend = await f.local("/send", next);
        const nextReceipt = await f.receipt(next.requestId);
        expect([
          nextSend.status,
          nextSend.body.error,
          nextReceipt.body.status,
          (await f.mutationFrames()).length,
        ]).toEqual([409, "account-restricted", "not-dispatched", 2]);
      }
    },
    25_000,
  );

  it("holds a related model across connections while an identifiable refusal is awaiting its terminal", async () => {
    const f = await fixture("codex", false, "0.177.1", "control-only");
    await f.setNativeCase("account-switch-account-concurrent");
    const { text: _text, ...choice } = await f.input();
    expect(await f.local(`/managed/settings?sessionId=${choice.sessionId}`)).toMatchObject({
      status: 200,
    });
    expect(await f.local("/codex/settings", { ...choice, model: "other-model" })).toMatchObject({
      status: 200,
      body: { accepted: true },
    });
    const original = await f.input("Native error is already observed, but its terminal is pending");
    await f.setNativeCase("attribution-await-ack:ack");
    const pending = f.local("/send", original);
    // The HTTP service serializes mutations before they reach the Backend. The canonical
    // desktop RPC calls the same Provider independently while the Web send is still in flight.
    const create = (model: string) =>
      f.managed({
        operation: "create",
        workspaceId: "fixture",
        requestId: randomUUID(),
        deviceId: "desktop-local",
        policyId: "workspace-write-on-request",
        model,
      });
    try {
      await f.waitForNativeCase("attribution-awaiting-reply");
      await expect(create("other-model")).resolves.toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "model-unverified",
      });
      await expect(create("offline-model")).resolves.toMatchObject({
        sessionId: expect.any(String),
      });
    } finally {
      await f.setNativeCase("deliver-attributed-reply");
      expect(await pending).toMatchObject({ status: 200, body: { accepted: true } });
    }
    expect(await f.receipt(original.requestId)).toMatchObject({ body: { status: "accepted" } });
    await expect(create("other-model")).resolves.toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "account-restricted",
    });
    expect(
      (await f.mutationFrames()).map(({ params }) => [params.model, params.clientUserMessageId]),
    ).toEqual([["other-model", original.requestId]]);
    expect(
      (await f.frames())
        .filter(({ method }) => method === "thread/start")
        .map(({ params }) => params.model ?? null),
    ).toEqual([null, "offline-model"]);
  }, 25_000);

  it.each(["successful", "busy", "contradicted", "later-failed"] as const)(
    "requires independent successful execution evidence to continue omitted model B (%s)",
    async (outcome) => {
      const f = await fixture("codex", false, "0.177.1", "control-only");
      const original = await f.input("Establish a live session on model A");
      const settings = () => f.local(`/managed/settings?sessionId=${original.sessionId}`);
      await f.setNativeCase("account-switch-account-execution");
      expect(await settings()).toMatchObject({ status: 200 });
      const { text: _oldText, ...originalChoice } = original;
      expect(
        await f.local("/codex/settings", { ...originalChoice, model: "offline-model" }),
      ).toMatchObject({ status: 200, body: { accepted: true } });
      const originalSend = await f.input("Confirm model A's first round");
      await f.setNativeCase("target-wait");
      expect(await f.local("/send", originalSend)).toMatchObject({ status: 200 });
      await f.setNativeCase("refusal-ordinary-terminal");
      expect(await settings()).toMatchObject({ status: 200 });
      const { text: _newText, ...nextChoice } = await f.input();
      expect(
        await f.local("/codex/settings", { ...nextChoice, model: "other-model" }),
      ).toMatchObject({ status: 200, body: { accepted: true } });
      await f.setNativeCase("attribution-await-terminal:ack");
      const accepted = await f.input("Confirm the next round without its execution result");
      expect(await f.local("/send", accepted)).toMatchObject({ status: 200 });
      expect(await f.live()).toMatchObject({ status: "running" });
      await f.setNativeCase(outcome === "busy" ? "omit-b-after-busy" : "omit-b-after-success");
      expect(await settings()).toMatchObject({ status: 200 });
      expect(await f.live()).toMatchObject({ status: "idle" });
      if (outcome === "contradicted" || outcome === "later-failed") {
        await f.setNativeCase(
          outcome === "later-failed" ? "omit-b-after-busy" : "omit-b-after-refusal",
        );
        expect(await settings()).toMatchObject({ status: 200 });
      }
      const next = await f.input("Continue with omitted model B");
      const result = await f.local("/send", next);
      const receipt = await f.receipt(next.requestId);
      const originalReceipt = await f.receipt(accepted.requestId);
      const expected =
        outcome === "successful"
          ? [200, undefined, "accepted"]
          : [
              409,
              outcome === "contradicted" ? "account-restricted" : "model-unverified",
              "not-dispatched",
            ];
      expect([result.status, result.body.error, receipt.body.status]).toEqual(expected);
      expect(originalReceipt).toMatchObject({ body: { status: "accepted" } });
      expect(
        (await f.mutationFrames()).map(({ params }) => [params.model, params.clientUserMessageId]),
      ).toEqual([
        ["offline-model", originalSend.requestId],
        ["other-model", accepted.requestId],
        ...(outcome === "successful" ? [["other-model", next.requestId]] : []),
      ]);
    },
    25_000,
  );

  it.each(["same-login", "new-login"] as const)(
    "keeps a late refusal in its original login generation (%s)",
    async (variant) => {
      const f = await fixture("codex", false, "0.177.1");
      const original = await f.input("Dispatch with account A");
      const settings = () => f.local(`/managed/settings?sessionId=${original.sessionId}`);
      await f.setNativeCase("account-switch-account-a");
      expect(await settings()).toMatchObject({ status: 200 });
      const { historyReferences: _references, text: _text, ...choice } = await f.input();
      expect(await f.local("/codex/settings", { ...choice, model: "offline-model" })).toMatchObject(
        {
          status: 200,
          body: { accepted: true },
        },
      );
      await f.setNativeCase("target-wait");
      expect(
        await f.local("/send", { ...original, expectedRevision: (await f.live()).revision }),
      ).toMatchObject({ status: 200, body: { accepted: true } });
      if (variant === "new-login") {
        await f.setNativeCase("account-switch-account-b");
        expect(await settings()).toMatchObject({ status: 200 });
      }
      await f.setNativeCase("refusal-terminal-only");
      expect(await settings()).toMatchObject({ status: 200 });
      expect(await f.live()).toMatchObject({ status: "idle" });
      expect(await f.receipt(original.requestId)).toMatchObject({ body: { status: "accepted" } });
      const restricted = variant === "same-login";
      expect(await f.local("/managed/options")).toMatchObject({
        status: 200,
        body: {
          models: [
            {
              id: "offline-model",
              availability: restricted
                ? { available: false, reason: "account-restricted" }
                : { available: true, verification: "on-use" },
            },
            { id: "other-model", availability: { available: true, verification: "on-use" } },
          ],
        },
      });
      const create = await f.local("/managed/create", {
        workspaceId: "fixture",
        requestId: randomUUID(),
        bootId: original.bootId,
        model: "offline-model",
      });
      expect(create).toMatchObject(
        restricted ? { status: 409, body: { error: "account-restricted" } } : { status: 200 },
      );
      expect((await f.frames()).filter(({ method }) => method === "thread/start")).toHaveLength(
        restricted ? 1 : 2,
      );
    },
    25_000,
  );

  it.each(["before", "during", "after", "busy"] as const)(
    "retains an accepted turn's refusal across autonomous FIFO progress (%s)",
    async (order) => {
      const f = await fixture("codex", false, "0.177.1");
      const { historyReferences: _references, text: _text, ...settings } = await f.input();
      expect(
        await f.local("/codex/settings", { ...settings, model: "offline-model" }),
      ).toMatchObject({ status: 200, body: { accepted: true } });
      await f.setNativeCase("target-wait");
      const original = await f.input("Dispatch model A before queued input");
      expect(await f.local("/send", original)).toMatchObject({ status: 200 });
      const queued = { ...(await f.input("Queued 0")), turnId: (await f.live()).turnId };
      expect(await f.local("/codex/queue-add", queued)).toMatchObject({ status: 200 });
      await f.setNativeCase(`refusal-queued-${order}`);
      expect(await f.local(`/managed/settings?sessionId=${original.sessionId}`)).toMatchObject({
        status: 200,
      });
      expect(await f.live()).toMatchObject({ status: "idle" });
      for (const { requestId } of [original, queued])
        expect(await f.receipt(requestId)).toMatchObject({ body: { status: "accepted" } });
      const restricted = order !== "busy";
      expect(await f.local("/managed/options")).toMatchObject({
        status: 200,
        body: {
          models: [
            {
              id: "offline-model",
              availability: restricted
                ? { available: false, reason: "account-restricted" }
                : { available: true, verification: "on-use" },
            },
            { id: "other-model", availability: { available: true, verification: "on-use" } },
          ],
        },
      });
      const next = await f.input("Use the same model after the two native turns finish");
      expect(await f.local("/send", next)).toMatchObject(
        restricted
          ? { status: 409, body: { error: "account-restricted", controlOutcome: "not-dispatched" } }
          : { status: 200, body: { accepted: true } },
      );
      expect(await f.receipt(next.requestId)).toMatchObject({
        body: { status: restricted ? "not-dispatched" : "accepted" },
      });
      expect(
        (await f.mutationFrames()).map(({ method, params }) => [
          method,
          params.clientUserMessageId,
        ]),
      ).toEqual([
        ["turn/start", original.requestId],
        ["thread/queue/add", queued.requestId],
        ...(!restricted ? [["turn/start", next.requestId]] : []),
      ]);
    },
    25_000,
  );

  it.each([true, false])(
    "updates model options only for a catalog rejection on an accepted turn (%s)",
    async (restricted) => {
      const f = await fixture();
      await f.failAcceptedTurn(restricted);
      const request = await f.input("Keep the original receipt");
      expect(await f.local("/send", request)).toMatchObject({
        status: 200,
        body: { accepted: true },
      });
      await vi.waitFor(async () => expect(await f.live()).toMatchObject({ status: "idle" }));
      expect(await f.receipt(request.requestId)).toMatchObject({ body: { status: "accepted" } });
      const options = await f.local("/managed/options");
      expect(options).toMatchObject({
        status: 200,
        body: {
          defaults: { model: null },
          models: [
            {
              id: "offline-model",
              availability: restricted
                ? { available: false, reason: "account-restricted" }
                : { available: true, verification: "on-use" },
            },
          ],
        },
      });
      if (restricted)
        expect(options).toMatchObject({
          body: {
            models: [
              {
                id: "offline-model",
                availability: { available: false, reason: "account-restricted" },
              },
            ],
          },
        });
      await f.respond();
      expect(await f.local("/send", await f.input("A separate request"))).toMatchObject({
        status: restricted ? 409 : 200,
      });
      expect(await f.mutationFrames()).toHaveLength(restricted ? 1 : 2);
    },
  );
  it.each([false, true])(
    "preserves the public account refusal phase after native start=%s",
    async (afterStart) => {
      const f = await fixture();
      await f.restrictModel(afterStart);
      const request = await f.input("Keep this draft");
      const first = await f.local("/send", request);
      const replay = await f.local("/send", request);
      const receipt = await f.receipt(request.requestId);
      expect(
        (await f.mutationFrames()).filter(({ method }) => method === "turn/start"),
      ).toHaveLength(1);
      expect(receipt.body).toMatchObject({ status: afterStart ? "unknown" : "not-dispatched" });
      if (!afterStart) {
        expect(first).toMatchObject({ status: 409, body: { error: "account-restricted" } });
        expect(replay).toMatchObject({ status: 409, body: { error: "account-restricted" } });
        expect(receipt.body).toMatchObject({ ack: { reason: "account-restricted" } });
      }
      expect(JSON.stringify({ first, replay, receipt })).not.toContain(
        "private-fixture@example.invalid",
      );
    },
  );
  it.each([true, false])(
    "applies a direct native queue refusal across requests while keeping the first receipt unknown (%s)",
    async (restricted) => {
      const f = await fixture();
      expect(await f.local("/send", await f.input("Open a turn first"))).toMatchObject({
        status: 200,
      });
      await f.failNativeAdd(restricted);
      const queued = await f.input("Preserve the original queue request");
      expect(await f.local("/codex/queue-add", queued)).toMatchObject({
        status: 502,
        body: { error: "outcome_unknown" },
      });
      expect(await f.local("/codex/queue-add", queued)).toMatchObject({ status: 409 });
      expect((await f.receipt(queued.requestId)).body).toMatchObject({ status: "unknown" });
      expect(
        (await f.mutationFrames()).filter(({ method }) => method === "thread/queue/add"),
      ).toEqual([
        expect.objectContaining({
          params: expect.objectContaining({ clientUserMessageId: queued.requestId }),
        }),
      ]);
      const options = await f.local("/managed/options?agent=codex");
      expect(options).toMatchObject({
        status: 200,
        body: {
          models: [
            {
              id: "offline-model",
              availability: restricted
                ? { available: false, reason: "account-restricted" }
                : { available: true, verification: "on-use" },
            },
          ],
        },
      });
    },
  );

  it("waits for the managed native process to close before Runtime shutdown completes", async () => {
    const f = await fixture("codex", true);
    expect(await f.local("/send", await f.input())).toMatchObject({
      status: 200,
      body: { accepted: true },
    });
    await f.stop();
    // A native CLI can still hold its cwd after stdin ends. Runtime shutdown
    // must await it before callers can remove the workspace on Windows.
    expect(await fs.readFile(f.exitFile, "utf8")).toBe("closed");
  }, 25_000);

  it("sends only references once, freezes accepted text across source changes and rejects conflicting reuse", async () => {
    const f = await fixture(),
      body = await f.input();
    const sent = await f.local("/send", body);
    expect(sent).toMatchObject({
      status: 200,
      body: { accepted: true, requestId: body.requestId },
    });
    expect(await f.mutationFrames()).toEqual([
      expect.objectContaining({
        method: "turn/start",
        params: expect.objectContaining({
          threadId: f.nativeId,
          clientUserMessageId: body.requestId,
          input: [{ type: "text", text: f.preview }],
        }),
      }),
    ]);
    const receipt = await f.receipt(body.requestId);
    expect(receipt).toMatchObject({
      status: 200,
      body: {
        status: "accepted",
        operation: "send",
        historyInputHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    await f.rewriteSource();
    expect(await f.local("/send", body)).toEqual(sent);
    expect(await f.local("/send", { ...body, text: "different request" })).toMatchObject({
      status: 409,
      body: { error: "request_id_conflict" },
    });
    expect(await f.mutationFrames()).toHaveLength(1);
    // Restart must read the accepted receipt without resolving the now-stale source or re-importing/sending.
    await f.restart();
    expect(await f.local("/send", body)).toEqual(sent);
    expect(await f.mutationFrames()).toHaveLength(1);
  }, 25_000);

  it("expands references for native steer and queue-add while preserving their distinct receipts", async () => {
    const f = await fixture(),
      first = await f.input("Continue from the decision");
    expect(await f.local("/send", first)).toMatchObject({ status: 200, body: { accepted: true } });
    const running = await f.live();
    expect(running).toMatchObject({ status: "running", turnId: "offline-turn" });
    for (const [route, method] of [
      ["steer", "turn/steer"],
      ["queue-add", "thread/queue/add"],
    ]) {
      const body = { ...(await f.input()), turnId: running.turnId };
      const result = await f.local(`/codex/${route}`, body);
      expect(result).toMatchObject({
        status: 200,
        body: { accepted: true, requestId: body.requestId },
      });
      const rows = (await f.mutationFrames()).filter((row) => row.method === method);
      expect(rows).toEqual([
        expect.objectContaining({
          params: expect.objectContaining({
            clientUserMessageId: body.requestId,
            input: [{ type: "text", text: f.preview }],
          }),
        }),
      ]);
      if (route === "steer") expect(rows[0]!.params.expectedTurnId).toBe("offline-turn");
      expect(await f.receipt(body.requestId)).toMatchObject({
        status: 200,
        body: { status: "accepted", operation: route, historyInputHash: expect.any(String) },
      });
      expect(await f.local(`/codex/${route}`, body)).toEqual(result);
      expect((await f.mutationFrames()).filter((row) => row.method === method)).toHaveLength(1);
    }
    const frames = await f.mutationFrames();
    expect(frames.map((row) => row.method)).toEqual([
      "turn/start",
      "turn/steer",
      "thread/queue/add",
    ]);
    expect(frames[0]!.params.input).toEqual([
      { type: "text", text: `Continue from the decision\n\n${f.preview}` },
    ]);
  }, 25_000);

  it("rejects steer and queue-add on an idle target before dispatching native input", async () => {
    const f = await fixture();
    for (const operation of ["steer", "queue-add"]) {
      const body = { ...(await f.input()), turnId: "stale-turn" };
      expect(await f.local(`/codex/${operation}`, body)).toMatchObject({
        status: 409,
        body: { error: "capability_unavailable", controlOutcome: "not-dispatched" },
      });
      expect(await f.receipt(body.requestId)).toMatchObject({
        status: 200,
        body: { found: false },
      });
    }
    expect(await f.mutationFrames()).toEqual([]);
  }, 25_000);

  it("keeps a received native write with a lost acknowledgement unknown across duplicates and Runtime restart", async () => {
    const f = await fixture(),
      body = await f.input();
    await f.disconnect();
    expect(await f.local("/send", body)).toMatchObject({
      status: 502,
      body: { error: "outcome_unknown", controlOutcome: "unknown" },
    });
    expect(await f.mutationFrames()).toEqual([
      expect.objectContaining({
        method: "turn/start",
        params: expect.objectContaining({
          clientUserMessageId: body.requestId,
          input: [{ type: "text", text: f.preview }],
        }),
      }),
    ]);
    expect(await f.receipt(body.requestId)).toMatchObject({
      status: 200,
      body: { status: "unknown", historyInputHash: expect.any(String) },
    });
    const fresh = await f.input();
    // This writer exited after receiving the previous input. The missing transport,
    // rather than the old receipt, makes an independent native write unavailable.
    expect(await f.local("/send", fresh)).toMatchObject({
      status: 409,
      body: { error: "control_unavailable", controlOutcome: "not-dispatched" },
    });
    expect(await f.receipt(fresh.requestId)).toMatchObject({
      status: 200,
      body: { found: false },
    });
    await f.rewriteSource();
    expect(await f.local("/send", body)).toMatchObject({
      status: 409,
      body: { error: "outcome_unknown", controlOutcome: "unknown" },
    });
    await f.restart();
    expect(await f.receipt(body.requestId)).toMatchObject({
      status: 200,
      body: { status: "unknown" },
    });
    expect(await f.local("/send", body)).toMatchObject({
      status: 409,
      body: { error: "outcome_unknown", controlOutcome: "unknown" },
    });
    expect(await f.mutationFrames()).toHaveLength(1);
  }, 25_000);

  // The managed Claude process transport explicitly requires Unix; Windows
  // remains capability-gated, while Codex native protocol tests run on all OSes.
  it.skipIf(!["darwin", "linux"].includes(process.platform))(
    "dispatches only references through the real Claude runner and replays its frozen receipt without another native user frame",
    async () => {
      const f = await fixture("claude-code"),
        body = { ...(await f.input()), operation: "send" };
      expect((await f.frames()).filter((frame) => frame.type === "user")).toEqual([]);
      // This Vitest process competes with the real Backend process's lease.
      const competingLease = () => {
        const release = acquirePortableFileLease(
          path.join(f.dataDir, "claude-managed", `${body.sessionId}.lock`),
        );
        release();
      };
      expect(competingLease).toThrow("session-managed-by-another-runtime");
      const accepted = await f.claude(body).catch((cause: unknown) => {
        throw new Error("Claude initial reference send failed", { cause });
      });
      expect(accepted).toMatchObject({ accepted: true, requestId: body.requestId });
      expect(competingLease).toThrow("session-managed-by-another-runtime");
      await vi.waitFor(async () => expect((await f.live()).status).toBe("idle"), {
        timeout: 5000,
        interval: 20,
      });
      const users = (await f.frames()).filter((frame) => frame.type === "user");
      expect(users).toEqual([
        expect.objectContaining({
          uuid: body.requestId,
          message: { role: "user", content: f.preview },
        }),
      ]);
      const receipt = await f.claude({ operation: "receipt", requestId: body.requestId });
      expect(receipt).toMatchObject({
        status: "accepted",
        operation: "send",
        historyInputHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      await f.rewriteSource();
      expect(await f.claude(body)).toEqual(accepted);
      expect(await f.claude({ ...body, text: "different request" })).toMatchObject({
        accepted: false,
        error: "request_id_conflict",
      });
      await f.restart();
      expect(await f.claude(body)).toEqual(accepted);
      expect((await f.frames()).filter((frame) => frame.type === "user")).toEqual(users);
    },
    25_000,
  );
});
