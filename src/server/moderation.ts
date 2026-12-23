import type { LlmClient } from './llm.js';

const LEET_MAP: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '!': 'i',
  '3': 'e',
  '4': 'a',
  '@': 'a',
  '5': 's',
  '$': 's',
  '7': 't',
  '8': 'b',
  '9': 'g'
};

// Normalised lowercase blocklist (English + Hindi/Hinglish abuse)
const BLOCKED_TERMS = [
  'fuck',
  'fucker',
  'fucking',
  'shit',
  'bitch',
  'bastard',
  'asshole',
  'dick',
  'cunt',
  'whore',
  'slut',
  'nigger',
  'faggot',
  'retard',
  'kys',
  'kill yourself',
  'motherfucker',
  'madarchod',
  'mc',
  'bhenchod',
  'behenchod',
  'bc',
  'chutiya',
  'chutiye',
  'chut',
  'bhosdike',
  'bhosdi',
  'bsdk',
  'harami',
  'kamina',
  'kamine',
  'randi',
  'gandu',
  'gaand',
  'loda',
  'lauda',
  'lavda',
  'lund',
  'jhatu',
  'kutte',
  'kutta',
  'suar',
  'saala'
];

// Short abbreviations matched only as standalone tokens to avoid false positives
const TOKEN_ONLY_TERMS = new Set(['mc', 'bc', 'kys']);

export function normalizeText(input: string): { spaced: string; compact: string; tokens: string[] } {
  const lowered = input
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u200B-\u200D\uFEFF]/g, '');

  let mapped = '';
  for (const ch of lowered) {
    mapped += LEET_MAP[ch] ?? ch;
  }

  // Replace punctuation/separators with spaces
  const cleaned = mapped.replace(/[^a-z0-9\s]/g, ' ');
  const rawTokens = cleaned.split(/\s+/).filter(Boolean);

  // Collapse single-letter spaced tricks: e.g. "f u c k" -> "fuck", "b h e n c h o d" -> "bhenchod"
  const collapsedTokens: string[] = [];
  let buf = '';
  for (const tok of rawTokens) {
    if (tok.length === 1) {
      buf += tok;
    } else {
      if (buf) {
        collapsedTokens.push(buf);
        buf = '';
      }
      collapsedTokens.push(tok);
    }
  }
  if (buf) collapsedTokens.push(buf);

  const squashRepeats = (s: string) => s.replace(/(.)\1{2,}/g, '$1$1').replace(/(.)\1+/g, '$1');
  const spaced = collapsedTokens.join(' ');
  const compact = collapsedTokens.join('');
  const tokens = rawTokens.map((t) => t.replace(/(.)\1{2,}/g, '$1'));
  const squashedCollapsed = collapsedTokens.map((t) => squashRepeats(t));
  return {
    spaced,
    compact: squashRepeats(compact),
    tokens: [...new Set([...tokens, ...collapsedTokens, ...squashedCollapsed])]
  };
}

export function isBlocklisted(text: string): boolean {
  const { spaced, compact, tokens } = normalizeText(text);
  const compactNoRepeat = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .split('')
    .map((c) => LEET_MAP[c] ?? c)
    .join('')
    .replace(/[^a-z]/g, '');
  const compactRaw = compactNoRepeat.replace(/(.)\1{2,}/g, '$1$1');

  for (const term of BLOCKED_TERMS) {
    if (TOKEN_ONLY_TERMS.has(term)) {
      if (tokens.includes(term)) return true;
      continue;
    }
    if (term.includes(' ')) {
      if (spaced.includes(term)) return true;
      continue;
    }
    const termSquashed = term.replace(/(.)\1+/g, '$1');
    if (
      tokens.includes(term) ||
      tokens.includes(termSquashed) ||
      spaced.includes(term) ||
      compact.includes(termSquashed) ||
      compactRaw.includes(term)
    ) {
      return true;
    }
  }
  return false;
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export async function moderateMessage(
  text: string,
  llm?: LlmClient
): Promise<{ allowed: boolean; reason?: string }> {
  if (isBlocklisted(text)) {
    return { allowed: false, reason: 'blocklist' };
  }

  if (llm && llm.hasProvider()) {
    try {
      const verdict = await llm.classifyAbuse(text);
      if (verdict === 'abusive') {
        return { allowed: false, reason: 'llm' };
      }
    } catch {
      // On LLM failure, blocklist decides (already passed)
    }
  }

  return { allowed: true };
}
