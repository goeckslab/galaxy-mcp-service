# Manual test

Run this before tagging each release, after the automated checks in [CONTRIBUTING](../CONTRIBUTING.md#before-each-commit) pass. When a change adds or alters something a user sees (a tool, a page, a step of connecting or signing in), add its check here in the same change.

By default, test locally. Use a [staging server](#staging-when-needed) too when the change touches what only a hosted AI client or the deployed setup can show.

## Run locally

```sh
docker run -d --rm --name galaxy-broker-local -e POSTGRES_PASSWORD=local \
  -e POSTGRES_DB=galaxy_broker -p 127.0.0.1:5433:5432 postgres:17-alpine
mkdir -p ~/galaxy-mcp-test && node deploy/test-settings.mjs local ~/galaxy-mcp-test   # new keys
pnpm build
node --env-file=$HOME/galaxy-mcp-test/broker.env apps/broker/dist/index.js
env -u GALAXY_URL -u GALAXY_API_KEY node --env-file=$HOME/galaxy-mcp-test/service.env apps/service/dist/index.js
```

Run the two `node` commands in separate terminals; the service refuses to start in this mode while `GALAXY_URL` or `GALAXY_API_KEY` is set. Then start [MCP Inspector](https://github.com/modelcontextprotocol/inspector) (`npx @modelcontextprotocol/inspector`) and connect it to `http://127.0.0.1:8080/mcp` with the client ID `test-inspector`.

## Checks

Use an account on test.galaxyproject.org. A connect form expires after ten minutes, and an access token after ten minutes; refresh it as a client would.

| Area | Do | Expect |
| --- | --- | --- |
| Pages | Open `/`, `/support`, `/privacy`, `/terms`, `/favicon.png` | 200; images and styles show; the setup steps on `/` name both ways to connect a site (sign in, API key) |
| Connect | Read the connect page | It names the app that is connecting, for example "Claude Code" when connecting from Claude Code |
| Connect | Submit a wrong key; a key with a space or an invisible character; a ticked site with no key; no site | 400 with a message saying which |
| Connect | Press Cancel on the connect page | "Connection cancelled. Returning to your AI app…", then the client reports that access was denied |
| Connect | Submit the test account's key | The client gets a token; `get_galaxy_connections` lists the site as connected |
| Token | Refresh after ten minutes | New access token; the refresh token changes |
| Tools | `get_user`, `get_histories`, `create_history` with a purpose | Results, each naming its site under `server`; the history's annotation is the purpose |
| Tools | `upload_file_from_url`, then `wait_for_datasets` without ids | It lists the upload while it runs, then reports nothing processing |
| Tools | `run_tool` (`cat1` on the upload) with a purpose, then `wait_for_datasets` with the output's id from the reply | Done; the output's annotation is the purpose |
| Tools | `get_tool_input_template` for DESeq2, fill in the datasets and `run_tool` with the rest unchanged | Accepted; the output selector is a list, `["pdf"]` |
| Tools | `get_tool_input_template` for Cutadapt, `run_tool` with only the reads filled in, then again with one 3' adapter added | The template holds no adapter; the first run leaves the adapter in the reads, the second trims it |
| Tools | In a client, ask what a finished FastQC run shows, with a plot | It reads the text output, not the HTML report, draws the plot from it, and points to Galaxy for the report |
| Tools | `update_dataset` and `update_history`: rename each, delete it, then restore it | Galaxy shows each change; the restored items open as before |
| Tools | Delete a history, then in a new chat ask to restore it by its name | Found with `get_histories` and `deleted: true`, then restored |
| Tools | `update_history` with `published: true` | Refused; the history stays private |
| Tools | `run_tool`, then `cancel_job` with its job's id while it waits or runs, then `cancel_job` again | Cancelled, and Galaxy shows the outputs as deleted; then "had already ended or was being cancelled" |
| Tools | `run_tool` with an input the tool does not have | Refused, with the input's name; nothing runs |
| Tools | With two sites connected, `get_histories` without `server`, then with each | Refused, naming both; then each site's own histories |
| Tools | `start_file_upload`, send the file to its `upload_url`, `finish_file_upload`, then `wait_for_datasets` | The file is a dataset in the history |
| Management | `get_connection_management_link`, open it | The connection and its sites; Change, Add a Galaxy site, Remove site, Disconnect |
| Management | Add a site with a wrong key | "API key not accepted"; "Back to the form" reopens the form |
| Management | Open the same link again | "This link no longer works" at once |
| Faults | The broker's and the service's output | No "failed" lines from the checks above |

Then stop the two processes and the database, and delete the test histories.

## Staging, when needed

Hosted AI clients such as claude.ai and ChatGPT cannot reach your computer. Add a staging run when the change touches:

- cards: in claude.ai and ChatGPT, rescan the tools, ask for your histories, for one history and for chosen datasets; open a row, upload a file from the card, open Galaxy and "Manage connections"; clients without cards must still work;
- how a client registers or connects (built-in clients, client metadata documents): connect from that client; for Cursor's published identity, from both Cursor and Grok Bot;
- the deployed setup: the Dockerfile, [`deploy/lightsail.compose.json`](../deploy/lightsail.compose.json), the [Caddyfile](../deploy/Caddyfile) or the [release playbook](../deploy/server/release.yml).

To bring one up:

1. Create a Lightsail instance: Ubuntu 24.04, 2 GB. As its launch script, add your SSH public key to `/home/ubuntu/.ssh/authorized_keys` and run `apt-get install -y docker.io docker-compose-v2` and `usermod -aG docker ubuntu`. Allow HTTPS (443) in its firewall.
2. Its hostname is its IP with dashes plus `.sslip.io`, for example `203-0-113-10.sslip.io`, so Caddy gets a certificate without a DNS change.
3. Copy the code, write new settings and start it:

   ```sh
   git archive HEAD | ssh ubuntu@IP 'mkdir -p gms/data && tar -x -C gms'
   node deploy/test-settings.mjs staging HOST && scp lightsail.env ubuntu@IP:gms/data/ && rm lightsail.env
   ssh ubuntu@IP 'cd gms && docker build -t galaxy-mcp-staging . && docker compose --project-name galaxy-mcp \
     --env-file data/lightsail.env -f deploy/lightsail.compose.json up -d --wait'
   ```

4. For a change to the release process, also [set up the server](operations.md#set-up-the-server) with `live_dir=/home/ubuntu/gms` and release a published tag to it with `release.yml`, as in [Rehearse on a test server](operations.md#rehearse-on-a-test-server).
5. Connect the client to `https://HOST/mcp`, run the checks above that the change touches, then delete the instance.

## After the release

Sign-in through a login provider works only in production, which the provider's callback names.

1. Run [Verify](operations.md#4-verify).
2. On usegalaxy.org, connect by signing in: once with an account that has not linked its sign-in (the two linking steps), once with one that has.
3. On the management page, add a site by signing in, but open the provider's address in a private window. Signing in there ends with "This sign-in was started in another browser" and changes nothing; finishing in the first window adds the site.
4. With the signed-in connection, upload a local file and run a tool on it, as in the checks above. Signed-in connections reach Galaxy differently from API keys.

Keep transcripts, account identifiers and screenshots out of public docs.
