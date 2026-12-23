import { describe, it, expect } from 'vitest';
import { escapeHtml, isBlocklisted, moderateMessage } from '../../src/server/moderation.js';
import { LlmClient } from '../../src/server/llm.js';

describe('chat moderation & escaping', () => {
  it('blocks English and Hindi/Hinglish abuse including leetspeak and spacing tricks', () => {
    expect(isBlocklisted('what a fuck shot')).toBe(true);
    expect(isBlocklisted('f.u.c.k this')).toBe(true);
    expect(isBlocklisted('f u c k you')).toBe(true);
    expect(isBlocklisted('sh1t bowler')).toBe(true);
    expect(isBlocklisted('bhenchod out ho gaya')).toBe(true);
    expect(isBlocklisted('b h e n c h o d')).toBe(true);
    expect(isBlocklisted('madarchod')).toBe(true);
    expect(isBlocklisted('chut1ya')).toBe(true);
    expect(isBlocklisted('bsdk')).toBe(true);
  });

  it('allows clean cricket banter without false positives', () => {
    expect(isBlocklisted('What a shot! Classic cover drive.')).toBe(false);
    expect(isBlocklisted('Need 12 runs off the last over')).toBe(false);
    expect(isBlocklisted('Great bowling by Arjun Bhat')).toBe(false);
  });

  it('falls back to blocklist decision when LLM fails or times out', async () => {
    const failingLlm = new LlmClient({ timeoutMs: 20 }, async () => {
      throw new Error('network down');
    });
    expect((await moderateMessage('Awesome six!', failingLlm)).allowed).toBe(true);
    expect((await moderateMessage('you are a bsdk', failingLlm)).allowed).toBe(false);
  });

  it('escapes HTML output safely', () => {
    expect(escapeHtml('<script>alert("xss")</script>')).toBe(
      '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'
    );
  });
});
