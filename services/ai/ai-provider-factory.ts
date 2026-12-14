import { MockAIProvider } from "@/services/ai/mock-ai-provider";
import type { AIProvider, AIProviderConfig } from "@/services/ai/ai-provider";
import { OpenAIProvider } from "@/services/ai/providers/openai.provider";
import { assertAiGenerationEnabled } from "@/services/ai/ai-generation-switch";

/**
 * The AI provider environment is missing or invalid. Distinct from provider
 * failures (OpenAI errors surface as unsuccessful AiProviderResponse values).
 * Messages name variables only and never include their values.
 */
export class AIProviderConfigurationError extends Error {
  constructor(message: string) {
    super(`AI provider configuration error: ${message}`);
    this.name = "AIProviderConfigurationError";
  }
}

export type ResolvedAIProviderConfig =
  | { provider: "mock" }
  | { provider: "openai"; apiKey: string; model: string };

/**
 * Resolves the provider from explicit config, falling back to AI_PROVIDER,
 * OPENAI_API_KEY and OPENAI_MODEL. There is no silent fallback to the mock
 * provider: AI_PROVIDER must be set explicitly, except under Jest
 * (NODE_ENV=test), where it defaults to "mock" so tests never need an API key.
 * Production (NODE_ENV=production, which includes Staging deployments) only
 * accepts "openai".
 */
export function resolveAIProviderConfig(config?: Partial<AIProviderConfig>): ResolvedAIProviderConfig {
  const nodeEnv = process.env.NODE_ENV;
  const isProduction = nodeEnv === "production";
  const rawProvider = (config?.provider ?? process.env.AI_PROVIDER ?? "").trim();
  const provider = rawProvider || (nodeEnv === "test" ? "mock" : "");

  if (!provider) {
    throw new AIProviderConfigurationError(
      isProduction ? 'AI_PROVIDER is required and must be "openai" in production.' : 'AI_PROVIDER is required; set it to "openai" or "mock".'
    );
  }

  if (provider === "mock") {
    if (isProduction) {
      throw new AIProviderConfigurationError('AI_PROVIDER=mock is not allowed in production; set AI_PROVIDER to "openai".');
    }
    return { provider: "mock" };
  }

  if (provider !== "openai") {
    // The value is deliberately not echoed: a misplaced secret must not reach logs.
    throw new AIProviderConfigurationError('AI_PROVIDER has an unsupported value; expected "openai" or "mock".');
  }

  const apiKey = (config?.apiKey ?? process.env.OPENAI_API_KEY ?? "").trim();
  const model = (config?.model ?? process.env.OPENAI_MODEL ?? "").trim();
  const missing = [!apiKey && "OPENAI_API_KEY", !model && "OPENAI_MODEL"].filter(Boolean);

  if (missing.length > 0) {
    throw new AIProviderConfigurationError(`Missing required environment variable(s) for AI_PROVIDER=openai: ${missing.join(", ")}.`);
  }

  return { provider: "openai", apiKey, model };
}

/** Throws AIProviderConfigurationError unless a provider can be created. Makes no network calls. */
export function assertAIProviderConfiguration() {
  resolveAIProviderConfig();
}

/**
 * Creates the configured provider. Phase 8 Stage S1: refuses (AiGenerationDisabledError) while the
 * central kill switch is off, for every provider, before any configuration is resolved.
 */
export function getAIProvider(config?: AIProviderConfig): AIProvider {
  assertAiGenerationEnabled();
  const resolved = resolveAIProviderConfig(config);

  return resolved.provider === "openai"
    ? new OpenAIProvider(resolved.apiKey, resolved.model)
    : new MockAIProvider();
}
