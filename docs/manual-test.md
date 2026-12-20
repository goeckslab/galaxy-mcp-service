# Manual test

Run this on a staging server before tagging each release; the automated checks in [CONTRIBUTING](../CONTRIBUTING.md#before-each-commit) pass first. When a change adds or alters something a user sees (a tool, a page, a step of connecting or signing in), add its check here in the same change.

## Staging server

1. Create a Lightsail instance: Ubuntu 24.04, 2 GB. As its launch script, add your SSH public key to `/home/ubuntu/.ssh/authorized_keys` and run `apt-get install -y docker.io docker-compose-v2` and `usermod -aG docker ubuntu`. Allow HTTPS (443) in its firewall.
2. Its hostname is its IP with dashes plus `.sslip.io`, for example `3-149-250-122.sslip.io`: it resolves to that IP, so Caddy gets a certificate without a DNS change.
3. Copy the code and build:

   ```sh
   git archive HEAD | ssh ubuntu@HOST 'mkdir -p gms/data && tar -x -C gms'
   ssh ubuntu@HOST 'cd gms && docker build -t galaxy-mcp-staging .'
   ```

4. Write `gms/data/lightsail.env` with **new** values, never production's: the settings in [`deploy/lightsail.compose.json`](../deploy/lightsail.compose.json), `MCP_HOST` set to the hostname, `GALAXY_INSTANCES_JSON` including `https://test.galaxyproject.org`, and in `BROKER_CLIENTS_JSON` an [MCP Inspector](https://github.com/modelcontextprotocol/inspector) client with the callback `http://localhost:6274/oauth/callback`.
5. Start it:

   ```sh
   GALAXY_MCP_IMAGE=galaxy-mcp-staging docker compose --project-name galaxy-mcp \
     --env-file data/lightsail.env -f deploy/lightsail.compose.json up -d --wait
   ```

Sign-in through a login provider cannot be tested here: the provider accepts only the production callback. Check it after the release (below).

## Checks

Connect MCP Inspector, or a custom connector in claude.ai, to `https://HOST/mcp` with an account on test.galaxyproject.org. A connect form expires after ten minutes, and an access token after ten minutes; refresh it as a client would.

| Area | Do | Expect |
| --- | --- | --- |
| Pages | Open `/`, `/support`, `/privacy`, `/terms`, `/favicon.png` | 200; images and styles show |
| Connect | Submit a wrong key; a key with a space or an invisible character; a ticked site with no key; no site | 400 with a message saying which |
| Connect | Submit the test account's key | The client gets a token; `get_galaxy_connections` lists the site |
| Token | Refresh after ten minutes | New access token; the refresh token changes |
| Tools | `get_user`, `get_histories`, `create_history` with a purpose | Results; the history's annotation is the purpose |
| Tools | `upload_file_from_url`, then `wait_for_datasets` without ids | It lists the upload while it runs, then reports nothing processing |
| Tools | `run_tool` (`cat1` on the upload) with a purpose, then `wait_for_datasets` with the output's id and `"42"` | Done; `42` reported missing with the history-item-number hint |
| Cards | In claude.ai, ask for a history | The card shows |
| Panel | If changed: rescan the client's tools, open the panel in a thread and globally, switch sites, open histories and reports | All work; clients without the panel still work |
| Management | `get_connection_management_link`, open it | The connection and its sites; Change, Add a Galaxy site, Remove site, Disconnect |
| Management | Add a site with a wrong key | "API key not accepted"; "Back to the form" reopens the form |
| Management | Open the same link again | "This link no longer works" |
| Faults | `docker logs galaxy-mcp-broker-1` and `galaxy-mcp-mcp-1` | No "failed" lines from the checks above |

Then delete the instance and the test histories.

## After the release

1. Run [Verify](operations.md#4-verify).
2. On usegalaxy.org, connect by signing in: once with an account that has not linked its sign-in (the two linking steps), once with one that has.

Keep transcripts, account identifiers and screenshots out of public docs.
