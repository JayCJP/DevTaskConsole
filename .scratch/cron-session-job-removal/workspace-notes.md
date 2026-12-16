# Workspace notes for implementers

- Repo root: `d:/test-blanch/DevTaskConsole`
- Integration branch: `feat/cron-session-job-removal` (branched from current `main`; the existing uncommitted work from the instance-workbench + scheme docs lives here as its first commit — do not revert it).
- Spec: `.scratch/cron-session-job-removal/spec.md`; plan with all facts/decisions: `docs/定时任务与实例Session统一重构方案.md` (§1 facts, §2 structure, §3 Job replacement, §4.4 Q1–Q22, §4.5 field cleanup).
- Glossary: repo root `GLOSSARY.md`.
- Install/commands: pnpm; `pnpm typecheck`, `pnpm lint`, `pnpm test` at repo root; server tests live in `apps/server/src/**/*.test.ts`, web in `apps/web/src/**/*.test.ts`.
- Key seams: server HTTP via `buildServer` with injected fakes (see existing `server.crons.test.ts`, `server.agent-mcp.test.ts`, `server.sessions-acp.test.ts`, `server.page-data.test.ts`); aggregator pure tests (`snapshot.test.ts`, `story-context-cards` via `server.agent-cards.test.ts` / `server.agent-mcp.test.ts`); web `usePageData.test.ts`.
- Workflow: each implementer works in its own git worktree created by the orchestrator on a ticket branch based on `feat/cron-session-job-removal`, calls Skill `tdd`, uses `try/catch` for async per repo rules, JSDoc function comments with 函数作用/参数/返回值, no `git add -A`, do not skip pre-commit hooks. Before reporting done: merge the integration branch tip (`git merge feat/cron-session-job-removal`) and run the targeted tests plus typecheck.
- No GitHub/GitLab PR in this flow: ticket closing = set `**Status:** resolved` / checklist checked in the ticket file.
