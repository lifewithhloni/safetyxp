# AI Provider Configuration

SafetyXP chooses its AI provider in `services/ai/ai-provider-factory.ts`. Every AI path goes through `getAIProvider()`: the durable generation worker, the content service and the risk-insight service.

The factory never falls back to the mock provider without being told to. Missing or invalid configuration throws `AIProviderConfigurationError`. Its message starts with `AI provider configuration error:` and names the variables involved. It never includes their values.

## Variables

| Variable | Values | Notes |
| --- | --- | --- |
| `AI_PROVIDER` | `openai` or `mock` | Required. It must match exactly, in lowercase. Any other value is rejected, and the error doesn't repeat the value. |
| `OPENAI_API_KEY` | OpenAI secret key | Required when `AI_PROVIDER=openai`. Server-side only. Never prefix it with `NEXT_PUBLIC_`. |
| `OPENAI_MODEL` | OpenAI model ID | Required when `AI_PROVIDER=openai`. The factory doesn't fill in a default model. |

Blank or whitespace-only values count as missing.

## Requirements by environment

The production rules apply whenever `NODE_ENV=production`. That covers every deployed build (`next build` / `next start`), including Staging and Preview deployments, not only the Vercel Production environment.

| Environment | `AI_PROVIDER` | `OPENAI_API_KEY` | `OPENAI_MODEL` |
| --- | --- | --- | --- |
| Local development (`next dev`, `NODE_ENV=development`) | Required. Use `mock` for local work or `openai` to test against OpenAI | Only for `openai` | Only for `openai` |
| Automated tests (Jest, `NODE_ENV=test`) | Optional. Defaults to `mock` when unset | Not needed, and tests must not depend on one | Not needed |
| Staging (`NODE_ENV=production`) | Must be `openai` | Required (a Staging key, separate from Production) | Required |
| Production (`NODE_ENV=production`) | Must be `openai` | Required | Required |

The Jest default exists so tests stay isolated and never need an OpenAI key. It applies only when `NODE_ENV=test`.

## When configuration is invalid

- **Generation worker** (`POST /api/cron/process-ai-jobs`): `processQueuedAiGenerationJobs` checks the configuration before it claims any job. If the configuration is invalid, the run throws before claiming anything. The route returns 500 and reports the failure through `reportCronJobFailure`. Queued jobs stay `QUEUED` and keep their attempt counts, so fixing the configuration is enough to let them run.
- **Content and risk-insight services**: `getAIProvider()` throws `AIProviderConfigurationError` when called.
- **Telling failure types apart**: configuration failures are `AIProviderConfigurationError` instances (`error.name === "AIProviderConfigurationError"`). OpenAI request failures come back as unsuccessful provider responses, or as other error types, inside job processing.

## Staging writer freeze

Earlier Phase 8 freeze procedures say to set `AI_PROVIDER=mock` on any live Staging deployment. Staging deployments run with `NODE_ENV=production`, so that setting now fails the configuration check instead of producing mock content:

- the worker claims no jobs;
- AI service calls fail with a configuration error.

That still meets the freeze goal of no AI writes and no OpenAI spend. Expect the `process-ai-jobs` cron to return 500 while the freeze is in place.

## Checking configuration locally

Configuration validation never calls OpenAI. `scripts/verify-openai-config.ts` reports whether the variables are present and builds the provider without sending a request. Note that its model output still mentions the old `gpt-4.1-mini` default, which the factory no longer applies.
