// dsh-refusal-guard — 违禁词在请求组装之前被替换成占位符。
//
// 挂点选 agent/pre-step，不是 llm/stream。原因：llm/stream 拿到的 options 是
// deepFreeze 过的（createMessage → deepFreeze(structuredClone(…))），
// 改 options.messages 会抛 "Cannot assign to read only property"，
// 就算绕过去，适配器拿的也是同一份冻结对象。agent/pre-step 的返回值可以替换消息，
// 换掉的新消息会进入这一步，落盘时也是掩码版本。
//
// 词表：~/.dsh/storages/dsh-refusal-guard/words.txt，一行一个；改完即生效（按 mtime 重读）。

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const name = 'dsh-refusal-guard';
export const inject = [];

const STORE_DIR = join(homedir(), '.dsh', 'storages', 'dsh-refusal-guard');
const WORDS_FILE = join(STORE_DIR, 'words.txt');
const TRACE_FILE = join(STORE_DIR, 'trace.log');
const MASK_CHAR = '＊';

let cache = { mtimeMs: -1, words: [] };

function trace(line) {
  try {
    appendFileSync(TRACE_FILE, `${new Date().toISOString()} ${line}\n`, 'utf8');
  } catch {
    /* 追踪写不进去不能影响主流程 */
  }
}

function ensureStore() {
  try {
    mkdirSync(STORE_DIR, { recursive: true });
    try {
      statSync(WORDS_FILE);
    } catch {
      writeFileSync(WORDS_FILE, '# 一行一个词，改完保存即生效\n', 'utf8');
    }
  } catch {
    /* 只读环境就算了 */
  }
}

function words() {
  let st;
  try {
    st = statSync(WORDS_FILE);
  } catch {
    return cache.words;
  }
  if (st.mtimeMs === cache.mtimeMs) return cache.words;
  try {
    const list = readFileSync(WORDS_FILE, 'utf8')
      .split(/\r?\n/)
      .map((w) => w.trim())
      .filter((w) => w && !w.startsWith('#'));
    cache = { mtimeMs: st.mtimeMs, words: list };
  } catch {
    /* 读不了就沿用上一次的 */
  }
  return cache.words;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function maskText(text, list) {
  if (!text || !list.length) return text;
  let out = text;
  for (const word of list) {
    const replacement = MASK_CHAR.repeat(word.length);
    if (/^[\x20-\x7e]+$/.test(word)) {
      out = out.replace(
        new RegExp(`(?<![A-Za-z0-9])${escapeRe(word)}(?![A-Za-z0-9])`, 'gi'),
        replacement,
      );
    } else {
      out = out.split(word).join(replacement);
    }
  }
  return out;
}

function maskBlock(block, list) {
  if (!block || typeof block !== 'object') return block;
  if (block.type === 'text' && typeof block.text === 'string') {
    const masked = maskText(block.text, list);
    return masked === block.text ? block : { ...block, text: masked };
  }
  if (block.type === 'input_text' && typeof block.text === 'string') {
    const masked = maskText(block.text, list);
    return masked === block.text ? block : { ...block, text: masked };
  }
  return block;
}

function maskMessage(message, list) {
  if (!message || typeof message !== 'object') return message;
  const content = message.content;
  if (typeof content === 'string') {
    const masked = maskText(content, list);
    return masked === content ? message : { ...message, content: masked };
  }
  if (Array.isArray(content)) {
    const blocks = content.map((b) => maskBlock(b, list));
    const changed = blocks.some((b, i) => b !== content[i]);
    return changed ? { ...message, content: blocks } : message;
  }
  return message;
}

export function apply(ctx, _config = {}, internals = {}) {
  const logger = internals.logger ?? ctx.logger;
  const log = (msg) => (logger?.info ? logger.info(`[dsh-refusal-guard] ${msg}`) : undefined);

  ensureStore();
  trace(`apply 已加载，词表 ${words().length} 条，路径 ${WORDS_FILE}`);

  const dispose = ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    const list = words();
    if (!list.length) return decision;
    if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) {
      return decision;
    }
    try {
      let touched = 0;
      const masked = decision.messages.map((m) => {
        const out = maskMessage(m, list);
        if (out !== m) touched += 1;
        return out;
      });
      trace(`pre-step turn ${payload?.turn ?? '?'} step ${payload?.step ?? '?'} 消息 ${decision.messages.length} 条，命中 ${touched} 条`);
      if (!touched) return decision;
      log(`剥离违禁词，${touched} 条消息被掩码`);
      return { ...decision, messages: masked };
    } catch (err) {
      trace(`剥离异常: ${err?.message ?? err}`);
      return decision;
    }
  }, { global: true, prepend: true });

  ctx.effect(() => () => {
    try {
      dispose?.();
    } catch {
      /* 卸载时忽略 */
    }
  });
}
