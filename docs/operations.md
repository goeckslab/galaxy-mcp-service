# Operations runbook

Release, check, roll back and look after the hosted service, set up as in the [AWS guide](aws-deployment.md).

- A release changes only the image of the `mcp` and `broker` containers, through [`galaxy-mcp-deploy`](../deploy/galaxy-mcp-deploy). Compose, Caddy and settings changes are a [separate, manual step](#change-the-configuration).
- Never print `data/lightsail.env` or container environments: they hold the service's secrets.

## The server

One Lightsail instance, Compose project `galaxy-mcp` ([`deploy/lightsail.compose.json`](../deploy/lightsail.compose.json)): `proxy` (Caddy, [`deploy/Caddyfile`](../deploy/Caddyfile)), `mcp`, `broker` and `postgres`. A server set up before the legacy hostnames were removed also runs `legacy-mcp` and `legacy-broker` until [their removal](#remove-the-legacy-hostnames-from-the-server).

| Path | Contents |
| --- | --- |
| Live directory | `deploy/lightsail.compose.json`, `deploy/Caddyfile` (may carry routes added on the server), `deploy/CONFIG_FORMAT`, `data/`. Releases change only the image line of the settings. |
| `data/lightsail.env` | Secrets and settings, mode 0600, root. Hence `sudo`. |
| `data/lightsail.env.pre-release-*` | Settings before each release or rollback; the last five are kept. |
| `/usr/local/sbin/galaxy-mcp-deploy` | The deploy command, configured in `/etc/galaxy-mcp/deploy.conf`. |
| `/var/lib/galaxy-mcp-deploy/` | `lock`, `transaction.json` (last release or rollback), `last-release.json` (last successful release), `deploy.log`. |
| Volumes `galaxy-mcp_postgres-data`, `galaxy-mcp_caddy-data`, `galaxy-mcp_usage-data` | Database, certificates, usage counts. Volumes are not backups. |

For Compose commands, go to the live directory and set:

```sh
C="sudo docker compose --project-name galaxy-mcp --env-file data/lightsail.env -f deploy/lightsail.compose.json"
```

## 1. Get access

1. Server: an AWS console login with access to the instance. **Lightsail → Instances →** the instance **→ Connect using SSH** opens a terminal.
2. To release from your machine: ask the service owner to add your SSH public key to the server's `ubuntu` user (`~/.ssh/authorized_keys`), sign in to `gh`, and install Ansible in a virtualenv: `python3 -m venv .venv-ansible && .venv-ansible/bin/pip install ansible-core` (the server installs the versions in [`ansible-requirements.txt`](../deploy/server/ansible-requirements.txt)).
3. Check with `sudo galaxy-mcp-deploy status`.

## 2. Tag the release

1. The commit is the tip of a push to `main` (only that one gets a Check run), reviewed, its [checks](../CONTRIBUTING.md#before-each-commit) pass, and it passed the [manual test](manual-test.md).
2. Name: `release-YYYYMMDD[letter]-NAME`, such as `release-20261213-run-status`. Never reuse a name, even after a failed release.
3. Tag and push:

   ```sh
   git tag -a release-YYYYMMDD-NAME COMMIT -m "Release galaxy-mcp-service:release-YYYYMMDD-NAME"
   git push origin release-YYYYMMDD-NAME
   ```

The [release-image workflow](../.github/workflows/release-image.yml) builds and tests the image, publishes `ghcr.io/goeckslab/galaxy-mcp-service:<tag>` with a provenance attestation, and shows the commit and digest in its summary.

- Fails before publishing: re-run the failed run. It refuses a commit whose [Check run](../.github/workflows/check.yml) on `main` has not passed: wait for that run first.
- Published but not attested: never release it; tag a new release.
- Release tags never move. A repository ruleset on `refs/tags/release-*` limits creating, updating and deleting them to maintainers.

## 3. Release

From your machine:

```sh
.venv-ansible/bin/ansible-playbook -i SERVER, deploy/server/release.yml -e tag=release-YYYYMMDD-NAME
```

[`release.yml`](../deploy/server/release.yml) checks that the tag is on `main` and that the release-image workflow built and signed its image from that commit; the server does not check provenance itself. It then runs `galaxy-mcp-deploy release TAG DIGEST` on the server, checks `/readyz`, and posts the result to Slack with the server's webhook. The deploy command:

- refuses while another deploy runs, when the last one did not finish, and for an image that needs a higher `CONFIG_FORMAT` than the live directory: [change the configuration](#change-the-configuration) first.
- restores the previous images on failure. If that fails too, run `rollback TAG`.
- cannot be cancelled. If killed, releases refuse until [`rollback TAG`](#5-roll-back) finishes the work.
- Changed tool names, schemas or UI metadata may need a client catalog refresh or the [OpenAI app review flow](https://developers.openai.com/plugins/deploy/app-review#how-published-mcp-metadata-versions-work).

## 4. Verify

```sh
sudo galaxy-mcp-deploy status                                                                  # on the server
curl -s -o /dev/null -w '%{http_code}\n' https://mcp.galaxyproject.org/readyz                  # 200
curl -s -o /dev/null -w '%{http_code}\n' https://mcp.galaxyproject.org/mcp                     # 401
curl -s -o /dev/null -w '%{http_code}\n' https://mcp.galaxyproject.org/.well-known/oauth-authorization-server  # 200
```

Then, in a real client, connect a test Galaxy account and call `get_galaxy_connections` and one tool the release changed.

## 5. Roll back

When a release is wrong, or `status` says a release or rollback did not finish:

```sh
sudo galaxy-mcp-deploy rollback release-YYYYMMDD-NAME
```

- It restores the images `broker` and `mcp` ran before that release and `GALAXY_MCP_IMAGE`; other settings stay.
- It undoes only the last successful release, once.
- It refuses when those images are gone or `GALAXY_MCP_IMAGE` was changed by hand. If it stops, fix the cause and run it again.
- After the [legacy removal](#remove-the-legacy-hostnames-from-the-server), never roll back to a release from before it.
- A release from before the [user check](#set-up-the-user-check) does not know it: the check then fails daily and the monitor turns amber after 26 hours. Until the next release, stop the check on its machine (`sudo systemctl disable --now galaxy-mcp-user-check.timer`) and here run `sudo rm /var/lib/docker/volumes/galaxy-mcp_usage-data/_data/user-check`. Afterwards start it with `enable --now`.

### Roll back by hand

1. Take the lock in a root shell that holds it until you exit (the monitor skips its checks for 30 minutes, then warns):

   ```sh
   L=/var/lib/galaxy-mcp-deploy/lock; sudo touch $L && sudo flock $L bash
   python3 -m json.tool /var/lib/galaxy-mcp-deploy/transaction.json
   python3 -m json.tool /var/lib/galaxy-mcp-deploy/last-release.json
   ```

2. Find the images to go back to (`setting`, `broker`, `mcp`):
   - unfinished release: `previous` in `transaction.json`;
   - unfinished rollback: `release.previous` in `transaction.json`;
   - last successful release: `previous` in `last-release.json`.
3. In the live directory, set `GALAXY_MCP_IMAGE` in `data/lightsail.env` to `setting`, then:

   ```sh
   C="docker compose --project-name galaxy-mcp --env-file data/lightsail.env -f deploy/lightsail.compose.json"
   GALAXY_MCP_IMAGE=BROKER_IMAGE_ID $C up -d --no-deps --wait --wait-timeout 180 --force-recreate broker
   GALAXY_MCP_IMAGE=MCP_IMAGE_ID $C up -d --no-deps --wait --wait-timeout 180 --force-recreate mcp
   ```

4. [Verify](#4-verify).
5. Fix `last-release.json`:
   - undid an unfinished release: replace its content with that release's `last_before` from `transaction.json` (under `release` for an unfinished rollback), or move it to `/root` if `last_before` is `null`;
   - undid the release it names: move it to `/root`;
   - otherwise leave it.
6. Move `transaction.json` to `/root` and exit the shell.

## 6. Release by hand

Without Ansible: on your machine, verify the image as [`release.yml`](../deploy/server/release.yml) does (`gh attestation verify` with its arguments), then on the server run `sudo galaxy-mcp-deploy release release-YYYYMMDD-NAME sha256:DIGEST`.

Registry or release-image workflow down (last resort: no CI, no attestation, slow on the 2 GB server). Set `T` to the tag and `R` to its commit (`git rev-list -n 1 TAG` in your clone), then on the server:

```sh
T=release-YYYYMMDD-NAME; R=COMMIT; D=$(mktemp -d) && git init -q "$D/src" && cd "$D/src" && \
git fetch -q --depth 1 https://github.com/goeckslab/galaxy-mcp-service "refs/tags/$T:refs/tags/$T" && \
git checkout -q "refs/tags/$T" && test "$(git rev-parse HEAD)" = "$R" && \
sudo docker build -t galaxy-mcp-service:$T --label org.opencontainers.image.version=$T \
  --label org.opencontainers.image.revision=$R \
  --label org.galaxyproject.mcp.config-format=$(cat deploy/CONFIG_FORMAT) . && \
sudo galaxy-mcp-deploy release $T local || echo Stopped.
```

## Change the configuration

For Compose, Caddyfile or settings changes, done by hand before the release that needs them. The new configuration must also work with the running image.

1. Take the lock, keep a copy and note each container's image:

   ```sh
   L=/var/lib/galaxy-mcp-deploy/lock; sudo touch $L && sudo flock $L bash
   tar -czf /root/config-$(date +%Y%m%d%H%M).tar.gz deploy data/lightsail.env
   C="docker compose --project-name galaxy-mcp --env-file data/lightsail.env -f deploy/lightsail.compose.json"
   B=$(docker inspect --format '{{.Image}}' $($C ps -q broker)) && M=$(docker inspect --format '{{.Image}}' $($C ps -q mcp)) && echo "broker $B mcp $M"
   ```

2. Apply the files of the release tag's commit:
   - `deploy/lightsail.compose.json`, `deploy/CONFIG_FORMAT`: replace, e.g. `curl -fsSL https://raw.githubusercontent.com/goeckslab/galaxy-mcp-service/COMMIT/deploy/lightsail.compose.json -o deploy/lightsail.compose.json` (`COMMIT` in full).
   - `deploy/Caddyfile`: merge by hand; keep routes added on the server.
   - New settings: add to `data/lightsail.env`. `git diff OLD_TAG NEW_TAG -- .env.example` lists them.
3. Check, without printing settings:

   ```sh
   $C config --quiet && $C run --rm --no-deps proxy caddy validate --config /etc/caddy/Caddyfile
   ```

4. Apply:
   - Caddyfile: `$C up -d --no-deps --force-recreate proxy`.
   - Settings the running image reads (such as the site map), then [Verify](#4-verify):

     ```sh
     GALAXY_MCP_IMAGE=$B $C up -d --no-deps --wait --wait-timeout 180 --force-recreate broker && \
     GALAXY_MCP_IMAGE=$M $C up -d --no-deps --wait --wait-timeout 180 --force-recreate mcp
     ```

   - Compose or settings for a new release: nothing; the release applies them.
5. Exit the shell, then release if needed.

To undo: unpack the copy and recreate the same containers, broker and mcp on `$B` and `$M`.

## Set up the server

[`deploy/server/setup.yml`](../deploy/server/setup.yml) installs the deploy command, its configuration and the [monitor](#health-alerts). It touches no container or setting. Run it again after a release that changes `deploy/galaxy-mcp-deploy` or `deploy/server/`.

Set `T` and `R` as above, paste as one block, and at the `cat` step paste the variables (`live_dir`, `public_host`, `server_name`; on a test server also `max_user_check_hours: 0`), then Ctrl-D:

```sh
T=release-YYYYMMDD-NAME; R=COMMIT; D=$(mktemp -d) && git init -q "$D/src" && \
git -C "$D/src" fetch -q --depth 1 https://github.com/goeckslab/galaxy-mcp-service "refs/tags/$T:refs/tags/$T" && \
git -C "$D/src" checkout -q "refs/tags/$T" && test "$(git -C "$D/src" rev-parse HEAD)" = "$R" && \
cat > "$D/vars.yml" && sudo apt-get install -y python3-venv && \
sudo python3 -m venv /opt/ansible && \
sudo /opt/ansible/bin/pip install --require-hashes -r "$D/src/deploy/server/ansible-requirements.txt" && \
sudo /opt/ansible/bin/ansible-playbook -c local -i localhost, -e @"$D/vars.yml" "$D/src/deploy/server/setup.yml" || echo Stopped.
```

Then:

1. Put the Slack webhook in `/etc/galaxy-mcp/slack.env` (`sudo nano`) and test: `sudo bash -c 'set -a; . /etc/galaxy-mcp/monitor.env; . /etc/galaxy-mcp/slack.env; /usr/local/lib/galaxy-mcp-monitor/monitor.sh --test'`.

A server set up while releases went through a GitHub Actions runner still has it. Remove it once:

```sh
sudo systemctl disable --now actions-runner
sudo -u actions-runner -H bash -c 'cd /opt/actions-runner && ./config.sh remove'   # paste a removal token from the runner's repository settings
sudo rm /etc/sudoers.d/galaxy-mcp-deploy /etc/systemd/system/actions-runner.service /etc/tmpfiles.d/actions-runner-diag.conf
sudo systemctl daemon-reload && sudo userdel -r actions-runner
```

## Health alerts

All post to Slack when the state changes.

- [Public health workflow](../.github/workflows/public-health.yml), every 15 minutes: `/readyz`, `/mcp`, `/.well-known/oauth-authorization-server`. Secrets `SLACK_WEBHOOK_URL` and `SLACK_MENTION_USER_ID` in the environment `alerts` (limited to `main`); variable `PUBLIC_HOST` optional.
- Server monitor, a systemd timer every 15 minutes: red for a missing, stopped or unhealthy container or no Docker; amber for a service that crashed and was restarted, low disk or memory, a long or unfinished deploy, no successful public health run for an hour, or no call from the user check for 26 hours.
- [User check](../deploy/server/user-check.py), a systemd timer once a day on [another machine](#set-up-the-user-check): the rows marked "yes" in the [manual test](manual-test.md#checks), as a user, for each connection it holds. Red when something fails and the second try, five minutes later, fails too, which can also be Galaxy itself; amber when Galaxy's queue took over 30 minutes, three days before a sign-in ends and once it has ended, or when the check itself broke off. It does not try a login provider. Its calls are left out of the usage counts; the service keeps only the time of the last one, in `user-check` in the usage volume, which is how the server monitor knows that the check still runs.

GitHub turns off scheduled workflows after 60 days without repository activity (the monitor turns amber). Turn it back on under **Actions → Public health**.

### Set up the user check

It runs on a machine other than the production server, such as an always-on [staging server](manual-test.md#staging-when-needed): the test account's key then is never in a file on the production server, and the check comes from outside, as users do. It needs Python and systemd, about 30 MB of memory for a few minutes a day, and outgoing HTTPS. A copy of the service on the same machine can be released, rolled back or stopped without touching it. Deleting the machine ends the check: set it up elsewhere first.

1. On that machine, paste the block of [Set up the server](#set-up-the-server) with `user-check.yml` instead of `setup.yml` in its last line, and `{}` as the variables. Run it again after a release that changes `deploy/server/`.
2. Put a Slack webhook in `/etc/galaxy-mcp-user-check/slack.env` (`sudo nano`), one of its own for the same channel, so that either can be withdrawn alone. Test it: `sudo bash -c 'set -a; . /etc/galaxy-mcp-user-check/slack.env; python3 -I /usr/local/lib/galaxy-mcp-user-check/notify-slack.py success "Galaxy user check installed"'`.
3. Connect it, below. The production monitor expects it daily from its first call on. It also alerts when the check has nowhere to post: after a refused post, the check makes no calls until Slack takes one.

Use a dedicated test account on usegalaxy.org that holds nothing else (the site allows one account per person, so ask its administrators first): one connection with its API key, which also checks the public pages, connecting and disconnecting, and one signed in with Galaxy SSO, with only that site ticked. `us` is the site's name in `GALAXY_INSTANCES_JSON`. In that machine's terminal, not while the check runs:

```sh
sudo install -d -m 700 /var/lib/galaxy-mcp-user-check
CHECK="sudo python3 -I /usr/local/lib/galaxy-mcp-user-check/user-check.py"
$CHECK key usegalaxy-key https://mcp.galaxyproject.org/mcp us /var/lib/galaxy-mcp-user-check
$CHECK connect usegalaxy-sso https://mcp.galaxyproject.org/mcp /var/lib/galaxy-mcp-user-check
```

- The API key stays in that directory, readable by root only, until you delete the file. A check that breaks off before it disconnects also leaves it in the service, encrypted, for up to 30 days, as any connection does. Deleting the key in Galaxy ends both.
- The sign-in lasts 30 days: connect it again when an alert says so, and in the same browser delete last month's "Scheduled user check" history. The service cannot delete it. A day adds 22 datasets of under 1 KB.

Then run it once with `sudo systemctl start galaxy-mcp-user-check` and read the result with `journalctl -u galaxy-mcp-user-check`.

## Restore a lost server

When the server is gone or its disk is damaged. If it is only stuck, reboot it first: the containers start by themselves.

Lightsail snapshots hold the whole server: database, keys, settings, certificates, images and usage counts. Automatic ones are taken daily and the last seven are kept. **They are deleted together with the instance, so never delete the broken server before the new one works.**

1. **Lightsail → Instances →** the instance **→ Snapshots**: open the menu (⋮) of the newest snapshot from before the damage and choose **Keep snapshot**. A copy appears under **Manual snapshots**.
2. Stop the old instance and do not start it again. Two servers with the same connections would end each other's Galaxy sign-ins.
3. From the copy's menu, choose **Create new instance**: same Region, same or larger plan.
4. On the new instance's **Networking** tab:
   - Firewall: a snapshot does not carry its rules. Allow TCP 80 and 443 for everyone, restrict SSH, on IPv4 and IPv6.
   - Move the static IP over: detach it from the old instance and attach it here. The DNS A record stays as it is; an AAAA record, if there is one, needs the new IPv6 address.
5. Wait for the containers, which start by themselves, then [Verify](#4-verify). `sudo galaxy-mcp-deploy status` shows the release the snapshot had: if a newer one ran before the loss, redo the [configuration changes](#change-the-configuration) made since, then [release](#3-release) again.
6. Turn on automatic snapshots for the new instance.
7. Delete the old instance after a few days, and the copy from step 1 once the new one has its own snapshots.

What users notice: every connection made or used since the snapshot has to be connected again in its AI app, because its tokens changed after the copy. Connections not used since then go on working. Nothing in Galaxy is lost.

## Rehearse on a test server

Rehearse release-process changes on a new, temporary Lightsail instance. Never use the production server or a snapshot of it, except to [restore it](#restore-a-lost-server): the copy carries users' Galaxy sign-ins and could end them or act for users.

1. Create it as in the [AWS guide](aws-deployment.md) with its own hostname and address, new secrets, an empty database, one test client in `BROKER_CLIENTS_JSON`, only `test` (`https://test.galaxyproject.org`) in `GALAXY_INSTANCES_JSON`, and test Galaxy accounts only.
2. [Set up the server](#set-up-the-server) with the test hostname as `public_host`, `max_user_check_hours: 0` and a test Slack webhook.
3. Run each case, checking `sudo galaxy-mcp-deploy status` after each. Build each local image just before its release (a release removes unused images).
   - release of a published tag with `release.yml`, and of a tag that does not exist (it stops before the server);
   - failed release that restores itself: a local image with `HEALTHCHECK CMD false`, labelled as in [6](#6-release-by-hand), released with `local`;
   - Ctrl-C or closing the terminal during a release: it must finish;
   - rollback of the release;
   - `sudo kill -KILL` the pid `status` names during a release, then the rollback that finishes it;
   - wrong webhook and `monitor.sh --test`: it must fail and leave `/var/lib/galaxy-mcp-monitor/delivered` alone.
4. Delete the instance and its DNS record.

## Read logs

```sh
$C ps
$C logs --since 1h --tail 200 mcp      # or broker, proxy
sudo tail -n 50 /var/lib/galaxy-mcp-deploy/deploy.log
```

`mcp` writes a `request_complete` line for each `/mcp` request whose body it could read: `duration_ms` counts from there, and `http_status` gives way to `client_left` when the client hung up before the answer ended.

Logs restart with each container, so with each release. Never turn on Caddy request-error or debug logging: it can record OAuth callback URLs.

## Read usage

```sh
sudo python3 -B deploy/usage-report.py /var/lib/docker/volumes/galaxy-mcp_usage-data/_data   # --days N, default 30
```

Never change `USAGE_HASH_KEY`: every returning user would count as new.

## Add a Galaxy site

1. Check that the site is public HTTPS Galaxy and its API works with the service. Requests arrive as [GitHub issues](https://mcp.galaxyproject.org/support#request-site).
2. In one commit:
   - `deploy/galaxy-instances.json`: add `"alias": "https://canonical.url"` (up to 64 of `a-z`, `0-9`, `_`, `-`, starting with a letter or digit). Never change or remove an existing line.
   - `apps/broker/src/sites.ts`: add the display name to `knownSites`.
   - `apps/service/public/home.html` and `support.html`: add the site to the home page list and the `/support` sentence.
3. Add it to the supported sites in the [galaxy-hosted-plugin](https://github.com/galaxyproject/galaxy-hosted-plugin) README.
4. Release. Then add the entries to `GALAXY_INSTANCES_JSON` in `data/lightsail.env` as a [configuration change](#change-the-configuration), recreating broker then mcp: only add, keep the value one line of single-quoted JSON.
5. Check that the authorization page lists the site.

## Remove the legacy hostnames from the server

Once, after the first release without the legacy hostnames is verified. A [configuration change](#change-the-configuration), holding the lock, with these as step 2:

1. Count connections still valid through the legacy hostnames (`MCP_HOST` = main hostname); it must be `0`:

   ```sh
   $C exec -T postgres psql -U galaxy_broker -d galaxy_broker -tAc \
     "SELECT count(*) FROM galaxy_broker_credentials WHERE audience <> 'https://MCP_HOST/mcp' AND expires_at > extract(epoch FROM now()) * 1000"
   ```

2. Remove the `{$LEGACY_MCP_HOST}` and `{$LEGACY_BROKER_HOST}` blocks from the live `deploy/Caddyfile` and the `LEGACY_MCP_HOST` and `LEGACY_BROKER_HOST` lines from `data/lightsail.env`. Take the release's Compose file.
3. Count again. If not `0`, put the copy back and try another day.
4. `$C up -d --no-deps --force-recreate --remove-orphans proxy` (also removes the legacy containers).
5. [Verify](#4-verify).

- Drop no database table before this: the legacy broker uses its tables while it runs.
- Afterwards, never roll back to a release from before it.
