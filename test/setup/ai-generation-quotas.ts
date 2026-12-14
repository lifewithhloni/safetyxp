// Phase 8 Stage S2.1: Jest-only defaults for the daily AI attempt quotas, so suites that are not about
// quotas (and may claim the same company's job more than three times in one test) are not limited by
// them. These are NOT the approved values: production uses 10 (global) and 3 (per company), and the
// quota tests set those explicitly. Tests of invalid configuration unset or override these.
process.env.AI_GENERATION_DAILY_GLOBAL_ATTEMPT_LIMIT = "1000";
process.env.AI_GENERATION_DAILY_COMPANY_ATTEMPT_LIMIT = "1000";
