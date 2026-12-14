# Checks and client acceptance

## Checks

From the repository root, as CI runs them ([check.yml](../.github/workflows/check.yml)):

```sh
pnpm check
python3 -B -m unittest discover -s tests/deploy
pnpm test:broker   # needs Docker
```

Without Docker: [broker test notes](broker.md#reproduce-the-integration-checks).

## Client acceptance

1. After a release, run [Verify](operations.md#4-verify).
2. For a changed panel or run events, rescan the client's tool catalog, then in the target client:
   - panel: open it globally and in a thread, switch sites, open histories and reports, check selection context;
   - events: subscribe to a known run, confirm callback verification and delivery, then renewal, unsubscribe, and site and grant revocation; confirm no analysis was submitted;
   - clients without these features still work.
3. Keep transcripts, account identifiers and screenshots out of public docs.
