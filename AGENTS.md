# BrejaMap: notes for coding agents

Read this first when starting work in a new session.

## Project

- Crowdsourced map of beer prices in bars (Brazil, starting in São Carlos/SP). Production: https://brejamap.vercel.app (Vercel).
- Stack: Next.js 15.5 (App Router) + React 19 + TypeScript + Tailwind CSS + Google Maps (`@react-google-maps/api`) + Supabase Postgres (project `marksrnjlviagfteprbd`).
- Every migration in `supabase/migrations/` is live in production: each one is run before its PR merges (see `docs/deploy.md`). Writes are on (`USER_EDITS_ENABLED=true`).
- Known limit: GET /api/venues returns at most 500 venues per bbox (priced, then user-added, then nearest to the centre) with `truncated: true` and a "zoom in" hint when the area holds more; see docs/features.md §3.1.

## Where things live

- `docs/ROADMAP.md`: what's done, the current phase and the prioritized backlog. It's the only place for project status; update it when the backlog moves.
- `docs/features.md`: detailed spec of every implemented feature, API contracts, DB schema and files.
- `docs/setup.md`: environment variables, keys, migrations and login setup.
- `docs/deploy.md`: deploy order (migration before merge), env vars, monitoring, OSM duplicate evidence and the manual test script.
- `supabase/migrations/`: the database schema, one numbered file per migration.

## Conventions

- Never push directly to `master`; work on a feature branch and open a PR.
- Commit messages, branch names, code comments and PR titles/bodies are in **English**.
- User-facing UI strings and all documentation under `docs/` are in **Portuguese (pt-BR)**.
- When adding a feature or changing behavior, update `docs/features.md`; list any new doc in the `docs/README.md` table.
- Secrets go in Vercel environment variables and `.env.local`, never in git or a `NEXT_PUBLIC_*` variable.
- UI: concise, self-explanatory controls; don't add explanatory paragraphs that repeat what labels and buttons already say.
- New API logic goes in `src/lib/handlers/*` (dependencies injected, plain `Response`) so it can be tested with fakes; `src/app/api/**/route.ts` files only wire the Supabase client and `process.env`.
- A migration that creates a table must also turn RLS on, `revoke all` from `anon`/`authenticated` and `grant` access to `service_role`: Supabase grants nothing on new tables by default.
- Run `npm run lint`, `npm run typecheck`, `npm run test:scripts`, `npm run test:db` and `npm run build` before pushing (CI runs the same on every PR, see `.github/workflows/ci.yml`); all must pass with no errors or warnings. `test:db` applies every migration to an in-memory Postgres (PGlite devDependency) and must never be skipped.
