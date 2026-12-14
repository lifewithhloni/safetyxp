// Phase 8 Stage S1: Jest runs with AI generation enabled by default, so existing tests exercise the
// normal authorised workflow. Tests of the kill switch unset or override AI_GENERATION_ENABLED
// themselves. This never runs outside Jest and sets no provider, key or model.
process.env.AI_GENERATION_ENABLED = "true";
