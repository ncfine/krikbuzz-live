export interface LlmConfig {
  geminiApiKey?: string;
  geminiModel?: string;
  groqApiKey?: string;
  groqModel?: string;
  neonAiGatewayUrl?: string;
  timeoutMs?: number;
}

export type LlmProviderFn = (prompt: string, systemPrompt?: string, expectJson?: boolean) => Promise<string | null>;

export class LlmClient {
  private readonly timeoutMs: number;
  private readonly geminiApiKey: string;
  private readonly geminiModel: string;
  private readonly groqApiKey: string;
  private readonly groqModel: string;
  private readonly customProvider?: LlmProviderFn;

  constructor(config: LlmConfig = {}, customProvider?: LlmProviderFn) {
    this.timeoutMs = config.timeoutMs ?? 2500;
    this.geminiApiKey = config.geminiApiKey || '';
    this.geminiModel = config.geminiModel || '';
    this.groqApiKey = config.groqApiKey || '';
    this.groqModel = config.groqModel || '';
    this.customProvider = customProvider;
  }

  hasProvider(): boolean {
    if (this.customProvider) return true;
    return Boolean(
      (this.geminiApiKey && this.geminiModel) || (this.groqApiKey && this.groqModel)
    );
  }

  async generate(prompt: string, systemPrompt?: string, expectJson = false): Promise<string | null> {
    if (this.customProvider) {
      return this.withTimeout(this.customProvider(prompt, systemPrompt, expectJson));
    }

    if (this.geminiApiKey && this.geminiModel) {
      const res = await this.callGemini(prompt, systemPrompt, expectJson).catch(() => null);
      if (res) return res;
    }

    if (this.groqApiKey && this.groqModel) {
      const res = await this.callGroq(prompt, systemPrompt, expectJson).catch(() => null);
      if (res) return res;
    }

    return null;
  }

  async classifyAbuse(text: string): Promise<'ok' | 'abusive' | 'unknown'> {
    if (!this.hasProvider()) return 'unknown';
    const systemPrompt =
      'You are a strict chat safety classifier for a live cricket watch-along. Reply with ONLY one word: OK or ABUSIVE. Detect English and Hindi/Hinglish profanity, slurs, harassment, or threats.';
    const res = await this.generate(`Classify this message:\n"""${text.slice(0, 300)}"""`, systemPrompt, false);
    if (!res) return 'unknown';
    const norm = res.trim().toUpperCase();
    if (norm.includes('ABUSIVE')) return 'abusive';
    if (norm.includes('OK')) return 'ok';
    return 'unknown';
  }

  private async withTimeout<T>(promise: Promise<T>): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), this.timeoutMs);
      });
      return await Promise.race([promise, timeoutPromise]);
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async callGemini(prompt: string, systemPrompt?: string, expectJson = false): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.geminiModel)}:generateContent?key=${encodeURIComponent(this.geminiApiKey)}`;
      const body: Record<string, unknown> = {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: expectJson ? 0 : 0.4,
          maxOutputTokens: 1024,
          ...(expectJson ? { responseMimeType: 'application/json' } : {})
        }
      };
      if (systemPrompt) {
        body.systemInstruction = { parts: [{ text: systemPrompt }] };
      }

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      return typeof text === 'string' && text.trim() ? text.trim() : null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async callGroq(prompt: string, systemPrompt?: string, expectJson = false): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const messages: Array<{ role: string; content: string }> = [];
      if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
      messages.push({ role: 'user', content: prompt });

      const body: Record<string, unknown> = {
        model: this.groqModel,
        messages,
        temperature: expectJson ? 0 : 0.4,
        max_tokens: 1024,
        ...(expectJson ? { response_format: { type: 'json_object' } } : {})
      };

      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.groqApiKey}`
        },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = data.choices?.[0]?.message?.content;
      return typeof text === 'string' && text.trim() ? text.trim() : null;
    } finally {
      clearTimeout(timer);
    }
  }
}
