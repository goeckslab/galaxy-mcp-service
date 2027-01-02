# Packed upstream packages

[galaxyproject/galaxy-mcp](https://github.com/galaxyproject/galaxy-mcp)'s `galaxy-mcp` and `galaxy-ops`, built from one commit and otherwise unchanged. They are packed here until npm has a release with the tools and cards this service uses. Both report version 0.5.0, as the source does, but hold more than npm's 0.5.0.

Built from commit `93bf3458` of [this branch](https://github.com/qchiujunhao/galaxy-mcp/tree/claude/project-thread-4eodyu): upstream `main` at `4fd2d9a0` with open pull requests and the branches `tools/shared-tool-list-on-limit`, `iwc/refresh-manifest`, `histories/count-contents` and `histories/bounded-reads` merged, and with what a request cost made smaller.

To rebuild, in a clone of galaxy-mcp at the wanted commit:

```sh
cd typescript && pnpm install --frozen-lockfile
pnpm --filter @galaxyproject/galaxy-ops --filter @galaxyproject/galaxy-mcp build
for p in galaxy-ops galaxy-mcp; do (cd packages/$p && pnpm pack --pack-destination THIS_FOLDER); done
```

Then run `pnpm install` here, and update the commit above. `overrides` in `pnpm-workspace.yaml` makes galaxy-mcp use the packed galaxy-ops rather than npm's. Once npm has the release, depend on it, and delete this folder and the override.
