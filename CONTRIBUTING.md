# Contributing

How to make a change to this repository and get it reviewed. Set up first as in [Run locally](README.md#run-locally).

## Before each commit

Run the checks with no live Galaxy credentials in your environment:

```sh
env -u GALAXY_URL -u GALAXY_API_KEY pnpm check:all
```

- `pnpm check` alone covers lint, formatting, types and the service tests; `check:all` adds the Python lint and format check ([ruff](https://docs.astral.sh/ruff/), for example in a virtualenv), the deploy-script tests and the broker tests (Docker needed), as CI runs them.
- The container build runs `pnpm check` too, so a release with a failing lint, format, type or service test does not build. `pnpm format` fixes the formatting. The broker and deploy tests run only here and in CI.
- A change to a tool's name, schema or description usually needs `tests/contract` and `tests/integration` updated.

## Commits

- One commit per real step. A fix found in review is a new commit, not an amended or squashed one.
- Subject: a plain English sentence in the imperative, no prefix, no trailing period, for example `Name the missing broker variables and add dev:broker`.
- Body, when needed: why the change is made, in short lines or bullets.
- Never commit secrets, `.env` files, `data/` or anything from a server.

## Review

1. Open a pull request against `main`.
2. CI ([`.github/workflows/check.yml`](.github/workflows/check.yml)) must pass: the checks above, then a `linux/amd64` image build and a container smoke test.
3. A maintainer reviews it. Push fixes as new commits.
4. Merging does not deploy. A maintainer tags and releases as in the [operations runbook](docs/operations.md).

The repository is public: keep server addresses, account ids, usernames, settings values and keys out of code, docs, commits and pull requests.

## Changes that touch another repository

The [Galaxy plugin](https://github.com/galaxyproject/galaxy-hosted-plugin) depends on this service. Its own CONTRIBUTING.md lists the same rules from its side.

| Change here | Also do |
| --- | --- |
| Add a Galaxy site | [Add a Galaxy site](docs/operations.md#add-a-galaxy-site), which includes the supported-site list in the plugin README. |
| Rename or remove a tool | Update the plugin's skill and release it first, then release the service. Users with the old skill would otherwise call a missing tool. |
| Change a built-in client ID or callback (`galaxy-claude-code`, `galaxy-chatgpt`, `galaxy-grok-build`) | Installed plugins use these IDs. Add a new ID here and release it before the plugin switches to it; remove an old one only when no installed plugin uses it. They are in `publicClients` in `apps/broker/src/clients.ts` and the [broker guide](docs/broker.md#register-an-ai-client). |
| Change the hosted URL or the `/support`, `/privacy` or `/terms` pages | Check the plugin's manifests and README, which link to them. |
