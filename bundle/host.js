// dsh-refusal-guard — 违禁词在请求发出之前被替换成占位符。
//
// 为什么在请求侧做：DS 的拒答是服务端判定的，请求里带了触发词就会返回
// `unsupported stop reason refusal`。等它拒完再清理，这一轮已经废了；
// 把词换成等长的 ＊，模型读到的是掩码，压根不会触发。
//
// 挂点：llm/stream waterfall。在 next() 之前改写 options.messages 与 options.system。
// 只改文本块，工具调用、图片等结构原样保留。
//
// 词表：~/.dsh/storages/dsh-refusal-guard/words.txt，一行一个；文件不存在就跳过。
// 改完不用重启：每次请求前按 mtime 重新读。

import { readFileSync, statSync } from 'node:fs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const name = 'dsh-refusal-guard';
export const inject = ['llm'];

const STORE_DIR = join(homedir(), '.dsh', 'storages', 'dsh-refusal-guard');
const WORDS_FILE = join(STORE_DIR, 'words.txt');
const MASK_CHAR = '＊';

let cache = { mtimeMs: -1, words: [] };

function ensureStore() {
  try {
    mkdirSync(STORE_DIR, { recursive: true });
    // 首次运行留个空文件，方便用户找到位置
    try {
      statSync(WORDS_FILE);
    } catch {
      writeFileSync(WORDS_FILE, '# 一行一个词，改完保存即生效\n', 'utf8');
    }
  } catch {
    /* 只读环境就算了，下次请求会再试 */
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
    const raw = readFileSync(WORDS_FILE, 'utf8');
    const list = raw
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
      // 英文/符号按词边界，避免 cat 命中 concatenate
      out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRe(word)}(?![A-Za-z0-9])`, 'gi'), replacement);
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

  const dispose = ctx.on(
    'llm/stream',
    (options, next) => {
      const list = words();
      if (!list.length) return next();
      try {
        let touched = 0;
        if (Array.isArray(options?.messages)) {
          const masked = options.messages.map((m) => {
            const out = maskMessage(m, list);
            if (out !== m) touched += 1;
            return out;
          });
          if (touched) options.messages = masked;
        }
        if (typeof options?.system === 'string') {
          const masked = maskText(options.system, list);
          if (masked !== options.system) {
            options.system = masked;
            touched += 1;
          }
        }
        if (touched) log(`本次请求剥离违禁词，涉及 ${touched} 处`);
      } catch (err) {
        // 改写失败也要把请求放过去，不能因为过滤把对话掐死
        log(`剥离失败，按原样发出：${err?.message ?? err}`);
      }
      return next();
    },
    { global: true, prepend: true },
  );

  ctx.effect(() => () => {
    try {
      dispose?.();
    } catch {
      /* 卸载时忽略 */
    }
  });
}
