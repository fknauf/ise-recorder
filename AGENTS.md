# Working on ise-recorder

## Who writes what

The application code is written by hand. Agents write tests.

- Do not change application code: `frontend/src/`, `backend/src/`, and the build and
  deployment setup around them (Dockerfiles, compose files, `next.config.ts`,
  `package.json`, `pyproject.toml`). Reviewing it is welcome; propose changes in your
  reply and leave them for a human to make.
- Tests are yours: `frontend/__tests__/` and `backend/tests/`, with their helpers,
  fixtures and test configuration (`vitest.config.mts`, `conftest.py`).
- If a test can only pass with a change to application code, say so and stop. Do not
  weaken the test or work around the code in it.

## Test dependencies

Ask before adding a test dependency, and say what it is for and what it pulls in. Ask
especially for a large or niche one. Prefer packages that are widely used, small, and
actively maintained, and use what the project already has where it will do.

## Next.js

The frontend runs a version of Next.js newer than most models' training data, with
breaking changes to APIs, conventions and file structure. Before writing code that
touches Next.js, read the relevant guide in `frontend/node_modules/next/dist/docs/`,
and heed deprecation notices.
