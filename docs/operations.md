# Operations runbook

How to release, check, roll back and look after the hosted service. It is for whoever operates the server; it assumes the server is already set up as in the [AWS guide](aws-deployment.md).

Every command below runs from the live checkout on the server (its path is in the operator playbook) unless it says "on your machine". Never print `data/lightsail.env` or container environments: they hold the service's secrets.

## The server at a glance

One Lightsail instance runs six containers with Docker Compose (project `galaxy-mcp`, file [`deploy/lightsail.compose.json`](../deploy/lightsail.compose.json)):

| Container | What it does |
| --- | --- |
| `proxy` | Caddy. Serves HTTPS on port 443, redirects HTTP on port 80, and routes each hostname (see [`deploy/Caddyfile`](../deploy/Caddyfile)). |
| `mcp` | The MCP service (`apps/service`) for the main hostname. |
| `broker` | The OAuth broker (`apps/broker`), on the same hostname as `mcp`. |
| `legacy-mcp`, `legacy-broker` | The same image for the two legacy hostnames; see [Legacy hostnames](#legacy-hostnames). |
| `postgres` | The broker's database. Only the brokers can reach it. |

Files and volumes on the server:

| Path | Contents |
| --- | --- |
| Live checkout | The repository on the server. Compose, `release.py` and the site map are read from here. Its `deploy/Caddyfile` may carry operator-only routes, so it can differ from the repository. |
| `data/lightsail.env` | Secrets and settings, mode 0600, owned by root. Hence `sudo` on every command. |
| `data/lightsail.env.pre-release-*` | The settings from before each release, written by `release.py`. Used for [manual rollback](#5-roll-back-by-hand). |
| `artifacts/release-YYYYMMDD-NAME/` | One directory per release: `public-source/` (the clean source the image was built from), `source-before.tar.gz` and `release.log`. |
| Docker volumes `galaxy-mcp_postgres-data`, `galaxy-mcp_caddy-data`, `galaxy-mcp_usage-data` | Database, certificates and usage counts. Volumes are not backups. |

Set this shorthand in each console session; later sections use it:

```sh
cd LIVE_CHECKOUT
C="sudo docker compose --project-name galaxy-mcp --env-file data/lightsail.env -f deploy/lightsail.compose.json"
```

## 1. Get access

1. Ask the service owner for an AWS console login with access to the Lightsail instance, and for the operator playbook, which names the instance, the live checkout's path and the contacts.
2. In the AWS console, open **Lightsail → Instances**, choose the instance, and choose **Connect using SSH**. A browser terminal opens on the server.
3. Go to the live checkout and run `sudo docker ps --format '{{.Names}} {{.Image}} {{.Status}}'`. All six containers should be `Up` and, except `proxy`, `(healthy)`.

Source reaches the server as pasted text through this terminal, as in the next step.

## 2. Get reviewed source onto the server

A release ships a reviewed commit as a patch against what the server runs. The patch is applied twice: to a copy of the last release's `public-source/` (the build context) and to the live checkout (so Compose, `release.py` and the site map match).

On your machine, in your clone:

1. Make sure the commit is reviewed and its checks pass (`pnpm check:all`).
2. Make the patch against the deployed release tag (see [step 6](#6-tag-the-release)):

   ```sh
   git diff --no-renames release-PREVIOUS COMMIT > release.patch
   gzip -9c release.patch | base64 | fold -w 76 > release.patch.b64
   shasum -a 256 release.patch
   ```

   Text changes only: `patch` cannot apply binary files such as images. Copy those separately, and back up the server's copies by hand first. If there is no tag yet, find the deployed commit by comparing `sha256sum` of a few changed files on the server with your clone. A dry run below that fails on any file other than `deploy/Caddyfile` means the base is wrong; a passing one does not prove it right.

On the server:

3. Paste the base64 text. Run `cat > /tmp/release.patch.b64`, paste, press Enter, then Ctrl-D. For a large patch, paste in parts with `cat >> /tmp/release.patch.b64`.
4. Decode it and compare the checksum with the one from step 2:

   ```sh
   base64 -d /tmp/release.patch.b64 | gunzip > /tmp/release.patch
   sha256sum /tmp/release.patch
   ```

5. Stage the new release directory. Pick the name now: the same `release-YYYYMMDD-NAME` is the directory, the image tag and the git tag. `PREV` must be the release that is running: delete the directory of any release that failed or was rolled back.

   ```sh
   PREV=$(sudo sh -c 'ls -td artifacts/release-*/' | head -1)
   R=artifacts/release-YYYYMMDD-NAME
   sudo mkdir -m 700 $R && \
   sudo cp -a ${PREV}public-source $R/public-source && \
   sudo tar -czf $R/source-before.tar.gz --ignore-failed-read $(grep -E '^(\+\+\+|---) [ab]/' /tmp/release.patch | cut -c7- | sort -u) && \
   sudo patch -p1 --dry-run -d $R/public-source < /tmp/release.patch && \
   sudo patch -p1 -d $R/public-source < /tmp/release.patch && echo STAGED
   ```

   `source-before.tar.gz` keeps the live checkout's copies of the files the patch changes. Then patch the live checkout:

   ```sh
   sudo patch -p1 --dry-run < /tmp/release.patch && sudo patch -p1 < /tmp/release.patch && echo PATCHED
   ```

   If `artifacts/` has no release directory yet, create the first `public-source/` by hand: copy the live checkout without `data/`, `artifacts/` and `node_modules/`, and put the repository's `deploy/Caddyfile` in it.

   If this dry run fails only on `deploy/Caddyfile`, the live file has operator-only routes. On your machine, make a second patch without it, `git diff --no-renames release-PREVIOUS COMMIT -- . ':!deploy/Caddyfile'`, and apply that one to the live checkout the same way; then merge the Caddyfile change by hand. Routine releases never reload the proxy.

## 3. Release

```mermaid
flowchart TD
  A["Reviewed patch applied to public-source and the live checkout"] --> B["release.py: containers to update healthy, tag unused, public checks pass"]
  B -- fails --> X
  B --> C["Build the image from public-source (runs pnpm check)"]
  C -- fails --> X["Stop: nothing running changed"]
  C --> D["Back up data/lightsail.env, write the new image tag and site map"]
  D --> E["Replace mcp, then the brokers, then recreate mcp"]
  E --> F{"Containers healthy and public checks pass?"}
  F -- yes --> G["New image live"]
  F -- no --> H["Restore the settings and previous images automatically"]
  H -- restore fails --> Y["Script reports it: recover by hand"]

  classDef step fill:#E8F0FE,stroke:#4C7BD9,stroke-width:1.5px,color:#1B2A4A
  classDef check fill:#FFF4E0,stroke:#E08E00,stroke-width:1.5px,color:#4A2C00
  classDef ok fill:#E6F4EA,stroke:#2E9B4F,stroke-width:2px,color:#0F3D1E
  classDef stop fill:#F1F3F4,stroke:#9AA0A6,stroke-width:1.5px,color:#3C4043
  classDef bad fill:#FCE8E6,stroke:#D93025,stroke-width:2px,color:#5C1A14
  class A,C,D,E step
  class B,F check
  class G ok
  class X stop
  class H,Y bad
  linkStyle 1,3 stroke:#9AA0A6
  linkStyle 8,9 stroke:#D93025
  linkStyle 7 stroke:#2E9B4F
```

Start the release detached, so a dropped browser session does not stop it. In a new console session, set `C` and `R` again first:

```sh
R=artifacts/release-YYYYMMDD-NAME
IMAGE=galaxy-mcp-service:release-YYYYMMDD-NAME
sudo nohup sh -c "python3 -B deploy/release.py $IMAGE --with-broker --instances deploy/galaxy-instances.json --build-context $R/public-source > $R/release.log 2>&1; echo release exit \$? >> $R/release.log" > /dev/null 2>&1 &
sleep 2; sudo tail -f $R/release.log
```

- Use a new tag every time: `release-` plus the date and a short name. The script refuses a tag that already exists.
- The build runs the lint, type and service tests and takes several minutes.
- On success the log contains `MCP healthy: ... Broker updated and healthy.` and ends with `release exit 0`. Stop `tail` with Ctrl-C.
- If a check before the build, or the build itself, fails, nothing running changed. If activation or a check fails, the script restores the previous settings and images and says so; if that restore also fails, it says so too and the server needs recovery by hand. Either way the live checkout still holds the patched files: undo them as in [Roll back by hand](#5-roll-back-by-hand), step 5.

What the options do:

- `--with-broker` updates the brokers too: MCP first, then each broker and its discovery check, then MCP again so it reads the new broker's capabilities. Without it (and then also without `--instances`, which needs it) only `mcp` and `legacy-mcp` change.
- `--instances deploy/galaxy-instances.json` writes the repository's site map into the settings. It only adds sites: an alias that is removed or points to a new URL is refused.
- `--build-context $R/public-source` builds from the clean copy, so operator-only Caddy routes never reach the image or its tests.

The script also refuses to run while another release runs, or when a container it would update is unhealthy. It never touches the proxy, PostgreSQL or volumes, and never prints settings.

Tool names, schemas or UI metadata that change may need a client catalog refresh or the [OpenAI app review flow](https://developers.openai.com/plugins/deploy/app-review#how-published-mcp-metadata-versions-work). Topology or database changes are not routine releases; see the [AWS guide](aws-deployment.md).

## 4. Verify

On the server:

```sh
sudo docker ps --format '{{.Names}} {{.Image}} {{.Status}}'
```

`mcp` and `legacy-mcp` (and both brokers, after `--with-broker`) show the new tag and `(healthy)`.

On your machine:

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://mcp.galaxyproject.org/readyz
curl -s -o /dev/null -w '%{http_code}\n' https://mcp.galaxyproject.org/mcp
curl -s -o /dev/null -w '%{http_code}\n' https://mcp.galaxyproject.org/.well-known/oauth-authorization-server
```

Expect `200`, `401` and `200`. Then, in a real client, connect a test Galaxy account, call `get_galaxy_connections` and one tool the release changed. Health checks alone do not prove that sign-in or Galaxy calls work.

## 5. Roll back by hand

Use this when a release passed its checks but turns out to be wrong. Each `data/lightsail.env.pre-release-*` file holds the settings from just before a release, including the previous `GALAXY_MCP_IMAGE` and site map. Old images stay on the server.

1. Find the backup the bad release wrote (the newest, unless releases followed it) and the image it names:

   ```sh
   sudo sh -c 'ls -lt data/lightsail.env.pre-release-*'
   BACKUP=data/lightsail.env.pre-release-XXXXXXXX
   sudo grep '^GALAXY_MCP_IMAGE=' $BACKUP
   sudo docker image inspect "galaxy-mcp-service:release-PREVIOUS" > /dev/null && echo image present
   ```

2. Keep the current settings, then restore the backup with its owner and mode:

   ```sh
   sudo cp -p data/lightsail.env data/lightsail.env.rolled-back-$(date +%Y%m%d%H%M)
   sudo cp -p $BACKUP data/lightsail.env
   ```

3. Recreate the containers, brokers first, as the release script does:

   ```sh
   $C up -d --no-deps --wait --wait-timeout 180 broker legacy-broker && \
   $C up -d --no-deps --wait --wait-timeout 180 --force-recreate mcp legacy-mcp
   ```

   If the bad release did not use `--with-broker`, run only the second command. This assumes the release before the bad one used `--with-broker`, as the standard command does, so all four containers ran the image the backup names. If it did not, the brokers ran an older image. Find the tag of the last release made with `--with-broker`: its `artifacts/release-*/release.log` contains `Broker updated and healthy.` Run the broker command with that image instead:

   ```sh
   sudo GALAXY_MCP_IMAGE=galaxy-mcp-service:release-OLDER docker compose --project-name galaxy-mcp --env-file data/lightsail.env -f deploy/lightsail.compose.json up -d --no-deps --wait --wait-timeout 180 broker legacy-broker
   ```

4. Run the checks in [Verify](#4-verify). The containers should show the previous tag.
5. Put the live checkout's source back, so the next patch applies: `sudo tar -xzf artifacts/release-BAD/source-before.tar.gz`. Files the bad release added are not in that archive; delete them by hand. Delete `artifacts/release-BAD/` too, so the next release copies the right `public-source/`.

Restoring a backup also restores its site map. A site added by the bad release disappears again, and every connection that includes it stops working until the user connects again.

## 6. Tag the release

After a release is verified, tag the deployed commit on your machine. The tag name is the image tag without `galaxy-mcp-service:`:

```sh
git tag -a release-YYYYMMDD-NAME COMMIT -m "Deployed as galaxy-mcp-service:release-YYYYMMDD-NAME"
git push origin release-YYYYMMDD-NAME
```

The next release diffs against this tag. After a manual rollback, tag nothing new: the previous tag is again what runs.

## Read logs

```sh
$C ps
$C logs --since 1h --tail 200 mcp
$C logs --since 1h --tail 200 broker
$C logs --since 1h --tail 200 proxy
```

- `mcp` logs JSON lines with protocol metadata only (`request_complete`, `mcp_error`, `request_error`), never credentials or user content. Health checks and public pages are not logged.
- The broker logs only startup and short error lines, such as `Broker request failed.`
- Logs start when a container is created, so every release that recreates a container starts its log afresh.
- Each container keeps at most 30 MB of logs (three 10 MB files).
- Do not turn on Caddy request-error or debug logging: those can record OAuth callback URLs.
- The last release's build and check output is in `artifacts/release-*/release.log`.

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
4. Release as usual. The standard command already passes `--with-broker --instances deploy/galaxy-instances.json`.
5. Verify that the authorization page lists the site. Existing connections do not gain the site; users add it from the connection-management page.

## Legacy hostnames

`legacy-mcp`, `legacy-broker` and their two Caddy blocks serve the hostnames of the original deployment, with the same image, secrets and database, so connections made through them keep working.

**Removal criterion:** remove them once `legacy-mcp` has served no tool call for 30 consecutive days. No one has then used them for longer than a connection can last (30 days).

Logs start when a container is created, and releases recreate `legacy-mcp`, so check before each release and at least weekly, and add up the periods:

```sh
$C ps legacy-mcp
$C logs --no-log-prefix legacy-mcp > /tmp/legacy-mcp.log && grep -c '"body_method":"tools/call"' /tmp/legacy-mcp.log
```

The `STATUS` column says how long the log covers, unless the container has reached its 30 MB log limit. A count of `0` from the second line means no tool call in that time; an error from `logs` prints no count.

To remove them, in one reviewed change: delete both services from `deploy/lightsail.compose.json`, together with the `LEGACY_*` references in the proxy service (its environment and network aliases); delete both blocks from `deploy/Caddyfile`; delete the `LEGACY_*` handling in `deploy/release.py`; and update their tests. On the server, after that release: remove the legacy blocks from the live `deploy/Caddyfile` by hand, remove the `LEGACY_*` lines from `data/lightsail.env`, then run `$C up -d --no-deps --force-recreate --remove-orphans proxy`. That recreates the proxy and removes the two legacy containers.
