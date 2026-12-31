# Voice training (course C1-F2)

Five spoken exercises: the learner talks to a simulated customer (Amara, Fatou, Ibrahima, Kader, Awa), then reads a
qualitative feedback and fills in a self-assessment. One engine runs the five; each customer is configuration.

**Voice training is closed by default.** With no variable set, the lesson page asks for nothing and shows nothing, and
every server action answers « pas encore ouvert » before doing anything else.

## The three states

| State | Variables | Who gets the exercise |
|---|---|---|
| Closed (default) | none | nobody |
| Restricted test | `VOICE_UAT_USER_IDS` (server-only, at most 5 user ids) and `NEXT_PUBLIC_VOICE_UAT=true` | the listed accounts only |
| Open | `NEXT_PUBLIC_AI_VOICE_ENABLED=true` and `NEXT_PUBLIC_VOICE_LEGAL_TEXTS_VERSION` equal to `VOICE_CONSENT_VERSION` (`lib/voice/consent-version.ts`) | every learner with an active access to C1-F2 |

- The legal-texts variable is set only once the published legal texts describe voice training. Any other value,
  including an older consent version, keeps it closed.
- In every state the server still requires a signed-in learner, access to the course, the consent, a free attempt and a
  published scenario with an agent. `ELEVENLABS_API_KEY` is server-only.
- `NEXT_PUBLIC_` values are fixed at build time, and an environment change reaches new deployments only.
- To close again: empty the variables and redeploy.

## Rules the server enforces

| Rule | Where |
|---|---|
| Consent to the voice processing, per version, before any conversation | `lib/voice/session-policy.ts`, `app/actions/voice-consent.ts` |
| 5 attempts per lesson and per access period; a renewed access gives 5 new ones | `voice_start_attempt()` in migration 066, atomic, one lock per learner |
| One live conversation per learner; one left open by a closed tab is closed a minute past the cap | same |
| 5 minutes per conversation (`VOICE_MAX_CONVERSATION_SECONDS`) | the agent's own setting; the screen ends the call 15 seconds later if the agent did not |
| Only the five reviewed customers, only in their own course | `personaBySlug`, `personaRunsInCourse` in `app/actions/ai-practice.ts` |

**When an attempt counts.** The server records the session and its attempt just before the browser connects. A refused
microphone, a refusal by the server or a provider error before that point uses none. A drop once the conversation has
started uses it.

**When the conversation never starts** (the line cannot open, does not answer within 30 seconds, or the learner cancels or
leaves first), the screen reports it (`reportVoiceNotStarted`) and the attempt is given back:

- The ledger row stays. The session is marked « abandoned » after 0 seconds, and those are subtracted from the count.
  Only the server writes a 0; a 0 sent by a browser is stored as unknown.
- The server has only the browser's word for it. It refuses when the session has a saved turn or the report comes more
  than 2 minutes after the start, and gives back at most 5 attempts per lesson and access period.
- Erasing the voice data removes those marks with the sessions: an attempt given back before the erasure counts again.

## The learner's data

- Withdrawing the consent, or « Supprimer mes données vocales », erases the voice sessions here and at the provider. A
  provider copy that cannot be deleted now goes to a queue that names no learner. Both stay available when voice is
  closed. Attempts already used stay counted.
- An administrator can do the same from the user's page. Deleting an account handles the provider copies first.
- Voice content is kept 30 days. `GET /api/voice/retention` (authenticated by `CRON_SECRET`) purges what is older and
  retries the queue; `?dryRun=1` only counts. `vercel.json` runs it every day at 03:41 UTC, open or closed: the screens
  and the consent rely on it. It answers 500 when a run failed or a provider copy is late by more than 3 days.

## Changing a customer

1. Edit `lib/voice/personas.ts` (or the common rules in `lib/voice/agent-rules.ts`).
2. Regenerate the agents' exact configuration and review the diff of `lib/voice/agents.manifest.json`:
   `VOICE_GOLDEN_WRITE=1 npx vitest run __tests__/learning/xp-f2-03-scenarios.test.ts`
3. To produce the approval document in French, add `VOICE_DOSSIER_OUT=<file>` to the same command. It is not committed.
4. Update the live agents by hand, then check them, read-only:
   `ELEVENLABS_API_KEY=… node scripts/voice/compare-agents.mjs amara=<agent_id> …`

Nothing in this repository creates or changes an agent. Agent ids live in `ai_scenarios.agent_id` and never reach the
browser.
