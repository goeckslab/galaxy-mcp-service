# Operations runbook

How to release, check, roll back and look after the hosted service. It is for whoever operates the server; it assumes the server is already set up as in the [AWS guide](aws-deployment.md).

A release changes one thing on the server: the image the `mcp` and `broker` containers run. The command [`galaxy-mcp-deploy`](../deploy/galaxy-mcp-deploy) does it, run by release automation or by hand. Compose, Caddy and settings changes are a [separate, manual step](#change-the-configuration). Never print `data/lightsail.env` or container environments: they hold the service's secrets.

## The server at a glance

One Lightsail instance runs four containers with Docker Compose (project `galaxy-mcp`, file [`deploy/lightsail.compose.json`](../deploy/lightsail.compose.json)):

| Container | What it does |
| --- | --- |
| `proxy` | Caddy. Serves HTTPS on port 443, redirects HTTP on port 80, and routes each hostname (see [`deploy/Caddyfile`](../deploy/Caddyfile)). |
| `mcp` | The MCP service (`apps/service`). |
| `broker` | The OAuth broker (`apps/broker`), on the same hostname as `mcp`. |
| `postgres` | The broker's database. Only the broker can reach it. |

Files on the server:

| Path | Contents |
| --- | --- |
| Live directory | `deploy/lightsail.compose.json`, `deploy/Caddyfile` (may carry routes added on the server), `deploy/CONFIG_FORMAT` and `data/`. Releases never change these files, except the image line of the settings. |
| `data/lightsail.env` | Secrets and settings, mode 0600, owned by root. Hence `sudo` on every command. |
| `data/lightsail.env.pre-release-*` | The settings before each release or rollback. The last five are kept. |
| `/usr/local/sbin/galaxy-mcp-deploy` | The deploy command. [`setup.yml`](#set-up-the-server) installs it with its configuration, `/etc/galaxy-mcp/deploy.conf`. |
| `/var/lib/galaxy-mcp-deploy/` | `lock`, `transaction.json` (the last release or rollback), `last-release.json` (the last successful release, until it is rolled back) and `deploy.log` (Docker's output). Root only. |
| Docker volumes `galaxy-mcp_postgres-data`, `galaxy-mcp_caddy-data`, `galaxy-mcp_usage-data` | Database, certificates and usage counts. Volumes are not backups. |

For Compose commands, go to the live directory and set this shorthand in each console session:

```sh
C="sudo docker compose --project-name galaxy-mcp --env-file data/lightsail.env -f deploy/lightsail.compose.json"
```

## 1. Get access

1. Ask the service owner for access to the release automation, if you will release or roll back.
2. For work on the server itself, ask for an AWS console login with access to the Lightsail instance. In **Lightsail → Instances**, choose the instance, then **Connect using SSH**. A browser terminal opens on the server.
3. Check the server there with `sudo galaxy-mcp-deploy status`.

## 2. Tag the release

A release ships a reviewed commit of `main`, named by a tag. On your machine:

1. Make sure the commit is on `main`, reviewed, and its checks pass (`pnpm check:all`).
2. Pick a new name: `release-`, the date, an optional letter and a short name, such as `release-20261213-run-status`. Never reuse a name, even after a failed release.
3. Tag the commit and push the tag:

   ```sh
   git tag -a release-YYYYMMDD-NAME COMMIT -m "Release galaxy-mcp-service:release-YYYYMMDD-NAME"
   git push origin release-YYYYMMDD-NAME
   ```

Pushing the tag starts the [release-image workflow](../.github/workflows/release-image.yml). It:

- refuses a tag whose commit is not on `main`, and an image tag that is already published;
- builds the image with the `Dockerfile`, which runs the lint, type and service tests;
- publishes it as `ghcr.io/goeckslab/galaxy-mcp-service:<tag>` with a provenance attestation that names the tag, the commit and the workflow;
- labels it with the commit, the tag and the configuration format it needs (`deploy/CONFIG_FORMAT`);
- shows the commit and the image digest in its summary.

If it fails before publishing, such as on a registry error, re-run the failed run. If the image was published but not attested, it can never be released: release a new tag.

Release tags should never move. A repository ruleset for `refs/tags/release-*` that restricts creating, updating and deleting them to maintainers enforces this.

## 3. Release

Check the image's provenance, then run the deploy command on the server with the tag and the digest from the workflow summary. Release automation does both.

The server does not check provenance itself: it trusts whoever runs the command. Through the automation, that means whoever can change the release workflow can deploy any image of this repository that carries the right labels, attested or not.

By hand, on your machine:

```sh
gh attestation verify oci://ghcr.io/goeckslab/galaxy-mcp-service@sha256:DIGEST \
  --repo goeckslab/galaxy-mcp-service \
  --signer-workflow goeckslab/galaxy-mcp-service/.github/workflows/release-image.yml \
  --source-ref refs/tags/release-YYYYMMDD-NAME --deny-self-hosted-runners
```

Then on the server:

```sh
sudo galaxy-mcp-deploy release release-YYYYMMDD-NAME sha256:DIGEST
```

```mermaid
flowchart TD
  A["Take the lock; refuse if the last release or rollback did not finish"] --> B["Containers healthy, image pulled by digest, labels match, public checks pass"]
  B -- fails --> X["Stop: nothing changed"]
  B --> C["Record the images broker and mcp run; back up the settings"]
  C --> D["Write the new image to the settings; recreate the broker, then mcp"]
  D --> E{"Both run the new image, healthy, and public checks pass?"}
  E -- yes --> F["Released"]
  E -- no --> G["Restore the settings and each container's previous image"]
  G -- restore fails --> Y["Recovery needed: rollback TAG"]

  classDef step fill:#E8F0FE,stroke:#4C7BD9,stroke-width:1.5px,color:#1B2A4A
  classDef check fill:#FFF4E0,stroke:#E08E00,stroke-width:1.5px,color:#4A2C00
  classDef ok fill:#E6F4EA,stroke:#2E9B4F,stroke-width:2px,color:#0F3D1E
  classDef stop fill:#F1F3F4,stroke:#9AA0A6,stroke-width:1.5px,color:#3C4043
  classDef bad fill:#FCE8E6,stroke:#D93025,stroke-width:2px,color:#5C1A14
  class A,C,D step
  class B,E check
  class F ok
  class X stop
  class G,Y bad
```

- It holds one lock from before it reads anything until the end, and so do the Docker commands it starts. A second release or rollback waits five seconds, then refuses.
- It refuses an image without the tag's label or a commit label, and one that needs a newer `CONFIG_FORMAT` than the live directory has: [change the configuration](#change-the-configuration) first.
- The settings get `GALAXY_MCP_IMAGE='ghcr.io/goeckslab/galaxy-mcp-service@sha256:DIGEST'`. Nothing else in them changes. The containers are created from the image ID, so a moved tag cannot change what runs.
- Once started it cannot be cancelled; every Docker call has a time limit. A killed run leaves `transaction.json` without an outcome. Releases then refuse until [`rollback`](#5-roll-back) has finished the work.
- Afterwards it removes images of this repository that no container uses, except the new and the previous ones. A failure there does not fail the release.
- It never touches the proxy, PostgreSQL, volumes or other settings, and never prints settings.

Tool names, schemas or UI metadata that change may need a client catalog refresh or the [OpenAI app review flow](https://developers.openai.com/plugins/deploy/app-review#how-published-mcp-metadata-versions-work).

## 4. Verify

The deploy command ends with these checks. By hand, on the server:

```sh
sudo galaxy-mcp-deploy status
```

On your machine:

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://mcp.galaxyproject.org/readyz
curl -s -o /dev/null -w '%{http_code}\n' https://mcp.galaxyproject.org/mcp
curl -s -o /dev/null -w '%{http_code}\n' https://mcp.galaxyproject.org/.well-known/oauth-authorization-server
```

Expect `200`, `401` and `200`. Then, in a real client, connect a test Galaxy account, call `get_galaxy_connections` and one tool the release changed. Health checks alone do not prove that sign-in or Galaxy calls work.

## 5. Roll back

Use this when a release passed its checks but turns out to be wrong, or when status says a release or rollback did not finish:

```sh
sudo galaxy-mcp-deploy rollback release-YYYYMMDD-NAME
```

- It runs the images `broker` and `mcp` ran before that release again, each its own, and sets `GALAXY_MCP_IMAGE` back. Other settings changed since, such as a rotated key, stay.
- It undoes the last successful release, once. A later release that failed, or was interrupted and then finished with `rollback`, does not replace it.
- It refuses when the images are gone or `GALAXY_MCP_IMAGE` was changed by hand since.
- If it stops, fix the cause and run it again.
- Never roll back to a release from before the [legacy removal](#remove-the-legacy-hostnames-from-the-server) once it is done.

### Roll back by hand

When the command cannot help, take the lock first, in a root shell that holds it until you exit. Touching the lock tells the monitor when the work started; it skips its checks for 30 minutes, then warns.

```sh
L=/var/lib/galaxy-mcp-deploy/lock; sudo touch $L && sudo flock $L bash
```

In that shell, read the images to go back to:

```sh
python3 -m json.tool /var/lib/galaxy-mcp-deploy/transaction.json
python3 -m json.tool /var/lib/galaxy-mcp-deploy/last-release.json
```

- `transaction.json` of an unfinished release: `previous.setting`, `previous.broker` and `previous.mcp`, the images from before it.
- `transaction.json` of an unfinished rollback: the same under `release.previous`.
- To undo the last successful release: `previous` in `last-release.json`.

In the live directory, set `GALAXY_MCP_IMAGE` in `data/lightsail.env` to that `setting`, then recreate the broker, then mcp, each on its own image:

```sh
C="docker compose --project-name galaxy-mcp --env-file data/lightsail.env -f deploy/lightsail.compose.json"
GALAXY_MCP_IMAGE=BROKER_IMAGE_ID $C up -d --no-deps --wait --wait-timeout 180 --force-recreate broker
GALAXY_MCP_IMAGE=MCP_IMAGE_ID $C up -d --no-deps --wait --wait-timeout 180 --force-recreate mcp
```

Run the checks in [Verify](#4-verify). Then set `last-release.json`, so that `rollback` undoes the right release:

- You undid an unfinished release: replace the file's content with that release's `last_before` from `transaction.json` (under `release` for an unfinished rollback), or move the file to `/root` if `last_before` is `null`.
- You undid the release the file names: move it to `/root`.
- Otherwise leave it.

Finally move `transaction.json` to `/root`, so that releases run again, and exit the shell.

## 6. Release without the automation

When the automation is unavailable but the registry works, release from the Lightsail terminal with the same command as in [Release](#3-release). Check the provenance on your machine first.

Only when the registry or the release-image workflow is unavailable, build on the server. This is a last resort: the image skips CI and has no attestation, and the 2 GB server builds slowly.

Set `T` to the tag and `R` to its commit, from `git rev-list -n 1 TAG` in your own clone:

```sh
T=release-YYYYMMDD-NAME; R=COMMIT; D=$(mktemp -d) && git init -q "$D/src" && cd "$D/src" && \
git fetch -q --depth 1 https://github.com/goeckslab/galaxy-mcp-service "refs/tags/$T:refs/tags/$T" && \
git checkout -q "refs/tags/$T" && test "$(git rev-parse HEAD)" = "$R" && \
sudo docker build -t galaxy-mcp-service:$T --label org.opencontainers.image.version=$T \
  --label org.opencontainers.image.revision=$R \
  --label org.galaxyproject.mcp.config-format=$(cat deploy/CONFIG_FORMAT) . && \
sudo galaxy-mcp-deploy release $T local || echo Stopped.
```

Each step runs only if the one before succeeded, in a new directory only you can write. It fetches the tag itself, never a branch of the same name, and stops unless the tag points at `R`.

## Change the configuration

Changes to the Compose file, the Caddyfile or the settings a release needs are rare and done by hand, before the release that needs them. A release that needs one has a higher number in `deploy/CONFIG_FORMAT`; the deploy command refuses it until the live directory has that number. The new configuration must also work with the image that runs now.

1. Hold the deploy lock in a root shell, as in [Roll back by hand](#roll-back-by-hand), go to the live directory, keep a copy, and note the image each application container runs; the broker and mcp may run different ones:

   ```sh
   L=/var/lib/galaxy-mcp-deploy/lock; sudo touch $L && sudo flock $L bash
   tar -czf /root/config-$(date +%Y%m%d%H%M).tar.gz deploy data/lightsail.env
   C="docker compose --project-name galaxy-mcp --env-file data/lightsail.env -f deploy/lightsail.compose.json"
   B=$(docker inspect --format '{{.Image}}' $($C ps -q broker)) && M=$(docker inspect --format '{{.Image}}' $($C ps -q mcp)) && echo "broker $B mcp $M"
   ```

2. Get the files of the release tag's commit and apply them:
   - `deploy/lightsail.compose.json` and `deploy/CONFIG_FORMAT`: replace them, for example with `curl -fsSL https://raw.githubusercontent.com/goeckslab/galaxy-mcp-service/COMMIT/deploy/lightsail.compose.json -o deploy/lightsail.compose.json`, where `COMMIT` is the full commit of the tag.
   - `deploy/Caddyfile`: merge the change by hand; the live file may carry routes added on the server.
   - New settings: add them to `data/lightsail.env` as the release notes say.

3. Check, without printing settings:

   ```sh
   $C config --quiet && $C run --rm --no-deps proxy caddy validate --config /etc/caddy/Caddyfile
   ```

4. Apply what changed:
   - the Caddyfile: `$C up -d --no-deps --force-recreate proxy`;
   - settings the running image already reads, such as the site map: recreate the broker, then mcp, each on its own image, then run the checks in [Verify](#4-verify):

     ```sh
     GALAXY_MCP_IMAGE=$B $C up -d --no-deps --wait --wait-timeout 180 --force-recreate broker && \
     GALAXY_MCP_IMAGE=$M $C up -d --no-deps --wait --wait-timeout 180 --force-recreate mcp
     ```

   - Compose or settings for a new release: nothing; the release applies them.

   Exit the shell, then release if needed.

To undo, unpack the copy from step 1 and recreate what you recreated, the broker and mcp again on `$B` and `$M`.

## Set up the server

[`deploy/server/setup.yml`](../deploy/server/setup.yml) installs the deploy command and its configuration, the [monitor](#health-alerts), the GitHub Actions runner's files and systemd unit, and a sudo rule that lets the runner run only `galaxy-mcp-deploy release`, `rollback` and `status` with checked arguments. It changes no container or setting, and it can run again. Run it again after a release that changes `deploy/galaxy-mcp-deploy` or anything in `deploy/server/`.

On the server, set `T` to the tag and `R` to its commit, from `git rev-list -n 1 TAG` in your own clone, and paste this as one block. Each step runs only if the one before succeeded, from a new directory only you can write. It fetches the tag itself, never a branch of the same name, and stops unless the tag points at `R`. At the `cat` step, paste the variables (`live_dir`, `public_host`, `server_name`), then press Ctrl-D:

```sh
T=release-YYYYMMDD-NAME; R=COMMIT; D=$(mktemp -d) && git init -q "$D/src" && \
git -C "$D/src" fetch -q --depth 1 https://github.com/goeckslab/galaxy-mcp-service "refs/tags/$T:refs/tags/$T" && \
git -C "$D/src" checkout -q "refs/tags/$T" && test "$(git -C "$D/src" rev-parse HEAD)" = "$R" && \
cat > "$D/vars.yml" && sudo apt-get install -y python3-venv && \
sudo python3 -m venv /opt/ansible && \
sudo /opt/ansible/bin/pip install --require-hashes -r "$D/src/deploy/server/ansible-requirements.txt" && \
sudo /opt/ansible/bin/ansible-playbook -c local -i localhost, -e @"$D/vars.yml" "$D/src/deploy/server/setup.yml" || echo Stopped.
```

Then put the Slack webhook in `/etc/galaxy-mcp/slack.env` with `sudo nano`, and test the monitor with `sudo bash -c 'set -a; . /etc/galaxy-mcp/monitor.env; . /etc/galaxy-mcp/slack.env; /usr/local/lib/galaxy-mcp-monitor/monitor.sh --test'`.

The runner lives in `/opt/actions-runner`, which it can write; root never runs a file from there. To register it, create a registration token in the repository's **Settings → Actions → Runners → New self-hosted runner**, run `sudo -u actions-runner -H bash -c 'cd /opt/actions-runner && ./config.sh'` and paste the token at the prompt, not on the command line. Then start it with `sudo systemctl enable --now actions-runner`. Stopping the unit stops the listener too, while a deploy it started finishes; after a stop, `pgrep -u actions-runner -f Runner.Listener` prints nothing. To remove it, run `sudo systemctl disable --now actions-runner`, then `config.sh remove` the same way with a removal token.

## Health alerts

Two checks post to Slack when their state changes. A post that fails is retried by the next run, because the state delivered to Slack changes only when Slack accepts the post.

- The [Public health workflow](../.github/workflows/public-health.yml) checks `/readyz`, `/mcp` and `/.well-known/oauth-authorization-server` every 15 minutes and posts when the service goes down or recovers. After a failed check it checks again 30 seconds later. Its secrets, `SLACK_WEBHOOK_URL` (an incoming webhook) and `SLACK_MENTION_USER_ID`, live in the environment `alerts`, limited to `main`; the variable `PUBLIC_HOST` is optional. A run fails only when its Slack post fails.
- The server monitor, a systemd timer installed by `setup.yml`, runs every 15 minutes. It is red when a container is missing, stopped or unhealthy, or Docker does not answer; amber on low disk or memory, a deploy that runs too long or did not finish, or when the Public health workflow has had no successful run for an hour. It skips its checks while a deploy runs. `monitor.sh --test` posts the current state once and leaves the delivered state alone.

GitHub turns off scheduled workflows after 60 days without activity in the repository; the server monitor then turns amber. Turn the workflow back on under **Actions → Public health**.

## Rehearse on a test server

Rehearse changes to the release process on a new, temporary Lightsail instance, never on the server or a copy of it. A snapshot would carry the production database, with users' Galaxy sign-ins, and its containers start on boot: a copy could refresh those sign-ins, which ends them on the server, or act for users.

1. Create the instance as in the [AWS guide](aws-deployment.md), with its own test hostname and address, and test-only values: new secrets, an empty database, one test client in `BROKER_CLIENTS_JSON` (the broker does not start without one), and no Galaxy site but `test` (`https://test.galaxyproject.org`) in `GALAXY_INSTANCES_JSON`. Use only test Galaxy accounts.
2. [Set up the server](#set-up-the-server) on it with the test hostname as `public_host`, and a test Slack channel's webhook. Register no runner: run the deploy command in its terminal.
3. Run each case and check `sudo galaxy-mcp-deploy status` after each. Build each local image just before its release: a successful release removes images no container uses.
   - a release of a published tag;
   - a failed release that restores itself: build a broken image locally, for example with `HEALTHCHECK CMD false` added, labelled as in [Release without the automation](#6-release-without-the-automation), and release it with `local`;
   - a cancelled release: press Ctrl-C or close the terminal tab during a release; it must finish anyway;
   - a rollback of the release;
   - an interrupted release: during a release, `sudo kill -KILL` the pid that `status` names, then the rollback that finishes it;
   - a Slack failure: set a wrong webhook and run `monitor.sh --test`; it must fail and leave `/var/lib/galaxy-mcp-monitor/delivered` alone.
4. Delete the instance and its DNS record.

## Read logs

```sh
$C ps
$C logs --since 1h --tail 200 mcp
$C logs --since 1h --tail 200 broker
$C logs --since 1h --tail 200 proxy
sudo tail -n 50 /var/lib/galaxy-mcp-deploy/deploy.log
```

- `mcp` logs JSON lines with protocol metadata only (`request_complete`, `mcp_error`, `request_error`), never credentials or user content. Health checks and public pages are not logged.
- The broker logs only startup and short error lines, such as `Broker request failed.`
- Logs start when a container is created, so every release starts them afresh.
- Each container keeps at most 30 MB of logs (three 10 MB files). `deploy.log` keeps one older 5 MB file.
- Do not turn on Caddy request-error or debug logging: those can record OAuth callback URLs.

## Read usage

```sh
sudo python3 -B deploy/usage-report.py /var/lib/docker/volumes/galaxy-mcp_usage-data/_data
```

It prints user counts by month, user counts by day and tool calls by tool, app and site; days and tool calls cover the last 30 days (`--days N` to change). It prints counts and names of tools, apps and sites, never user identities. The counts depend on `USAGE_HASH_KEY`: if that key changes, every returning user counts as new.

## Add a Galaxy site

1. Check that the site is public HTTPS Galaxy and that its API works with the service. Requests arrive as [GitHub issues](https://mcp.galaxyproject.org/support#request-site).
2. In the repository, in one commit:
   - `deploy/galaxy-instances.json`: add `"alias": "https://canonical.url"`. Aliases are up to 64 lowercase letters, digits, `_` and `-`, starting with a letter or digit. Never change or remove an existing line.
   - `apps/broker/src/broker.ts`: add the display name to `knownSites`; otherwise the authorization page shows the alias.
   - `apps/service/src/public-pages.ts`: add the site to the home page list and the `/support` sentence.
   - `docs/broker.md`: add it to [Curated Galaxy sites](broker.md#curated-galaxy-sites).
3. In [galaxy-hosted-plugin](https://github.com/galaxyproject/galaxy-hosted-plugin), add it to the README's supported sites.
4. Release as usual. Then add the new entries to `GALAXY_INSTANCES_JSON` in `data/lightsail.env` as a [configuration change](#change-the-configuration): only add, never change or remove an existing alias, and keep the value one line of single-quoted JSON. Recreate the broker, then mcp, as its step 4 says.

5. Verify that the authorization page lists the site. Existing connections do not gain the site; users add it from the connection-management page.

## Remove the legacy hostnames from the server

Do this once, after the first release without the legacy hostnames is verified. Until then the old `legacy-mcp` and `legacy-broker` containers keep running on their last image. It is a [configuration change](#change-the-configuration): follow those steps, holding the lock, with these in step 2:

1. Check that no connection made through the legacy hostnames is still valid. Replace `MCP_HOST` with the main hostname; the count must be `0`:

   ```sh
   $C exec -T postgres psql -U galaxy_broker -d galaxy_broker -tAc \
     "SELECT count(*) FROM galaxy_broker_credentials WHERE audience <> 'https://MCP_HOST/mcp' AND expires_at > extract(epoch FROM now()) * 1000"
   ```

2. Remove the two legacy blocks (`{$LEGACY_MCP_HOST}` and `{$LEGACY_BROKER_HOST}`) from the live `deploy/Caddyfile`, and the `LEGACY_MCP_HOST` and `LEGACY_BROKER_HOST` lines from `data/lightsail.env`. Take the release's Compose file.
3. Run the check in step 1 again: a user may have connected through a legacy hostname meanwhile. If it is not `0`, put the copy back and try another day.
4. Recreate the proxy, which also removes the two legacy containers:

   ```sh
   $C up -d --no-deps --force-recreate --remove-orphans proxy
   ```

5. Run the checks in [Verify](#4-verify).

- Drop no database table before this step: the legacy broker keeps using its tables, such as `galaxy_broker_events`, while it runs.
- Afterwards, do not roll back to a release from before the legacy removal: it expects the legacy routes and settings.
