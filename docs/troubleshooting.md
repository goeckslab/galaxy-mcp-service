# Troubleshooting

What to do about an alert or a user's report. Each section says who can fix it when the server cannot.

- Commands run in the server's terminal ([access](operations.md#1-get-access)), in the live directory with `$C` set as in [The server](operations.md#the-server).
- A fix that changes settings or recreates containers: take the lock and a copy first, as in [Change the configuration](operations.md#change-the-configuration).
- Slack posts "recovered" by itself, usually within 30 minutes, once you have left the shell that holds the lock.

## Look first

```sh
sudo galaxy-mcp-deploy status             # which version, and whether a deploy is unfinished
$C ps -a                                  # a service that is missing, restarting or unhealthy
df -h / /var/lib/docker; free -m
$C logs --since 1h --tail 50 broker       # or mcp, postgres, proxy
sudo sh -c 'ls -lt data | head; ls -lt /root | head'   # recent settings changes and copies
```

`/readyz` answering 200 says only that `mcp` runs. It also does so while the broker or the database is down.

| You see | Go to |
| --- | --- |
| No SSH, or the console's status checks fail | Reboot once, then [Restore a lost server](operations.md#restore-a-lost-server) |
| A deploy is unfinished, or trouble began with a release | [Roll back](operations.md#5-roll-back) |
| `broker` or `mcp` keeps restarting | [Broken settings](#broken-settings) |
| `disk … free` in the alert, `No space left on device` in a log | [Disk full](#disk-full) |
| `postgres` keeps restarting | Check the disk first, then [Damaged database](#damaged-database) |
| `memory … available` | `docker stats --no-stream` shows who uses it; `$C restart` that service |
| `crashed and was restarted` | The log of that service from before the restart; if it repeats, [roll back](operations.md#5-roll-back) the last release |
| `no public health check`, or the user check | [Health alerts](operations.md#health-alerts) |
| `certificate not renewed`, or browsers and clients refuse the certificate | [Certificate not renewed](#certificate-not-renewed) |
| One user cannot connect, while the service is up | [A user cannot connect](#a-user-cannot-connect) |

## Broken settings

`Broker startup failed: SyntaxError` or a stack trace in the log right after someone edited the settings. A reboot does not help.

1. See which settings changed, by name only, against the newest copy from before the edit, in `/root` or `data/lightsail.env.pre-release-*`:

   ```sh
   sudo bash -c 'diff <(tar -xOf /root/config-DATE.tar.gz data/lightsail.env) data/lightsail.env' | grep -oE '^[<>] [A-Z][A-Z0-9_]*='
   ```

2. Put the copy's line back. Correct the new value only if you know the change was finished: a new site, for example, needs [more than the setting](operations.md#add-a-galaxy-site). Run the [JSON check](operations.md#change-the-configuration).
3. Recreate broker, then mcp, on the images they run, as in step 4 there.

## Disk full

The database stops accepting writes, so users are disconnected although `/readyz` may pass.

1. Find what takes the space: `sudo docker system df -v | head -40`, `sudo docker ps -a --size`, `sudo du -xh -d2 /var /home /root | sort -h | tail`.
2. Delete only what you recognize: a stopped container that is not part of `galaxy-mcp` (`sudo docker rm NAME`), images named by hand for a test (`sudo docker image rm NAME`), build leftovers (`sudo docker builder prune`), old system logs (`sudo journalctl --vacuum-size=200M`).
3. `$C restart postgres broker` if their logs still show errors, then [Verify](operations.md#4-verify).

- Never run `docker system prune`, `docker volume prune` or `docker image prune -a`: depending on their options they delete a stopped service container, its volume (the database) or the image a rollback needs.
- Releases delete only old release images. Anything else you build or start on the server stays until you delete it: do it on a staging server.

## Damaged database

`postgres` does not start, the disk has space, and its log says `PANIC` or `invalid`. Do not delete the volume or repair it in place. Restoring a snapshot is the last choice: everyone who used the service since then has to connect again.

Needs free space for about four more copies of the database. In the root shell that holds the lock:

1. Stop, and keep the damaged files:

   ```sh
   umask 077; $C stop mcp broker postgres
   I=$($C config --images postgres | grep postgres); V=galaxy-mcp_postgres-data
   docker run --rm -v $V:/d:ro $I tar -C /d -cf - . > /root/postgres-damaged.tar
   ```

2. Start a copy:

   ```sh
   docker run --rm -i -v pg-repair:/d $I tar -C /d -xf - < /root/postgres-damaged.tar
   docker run -d --name pg-repair --network none -v pg-repair:/var/lib/postgresql/data $I; sleep 10
   docker logs --tail 5 pg-repair
   ```

   Only if the copy does not become `ready to accept connections` either, reset its write-ahead log and start it again. This can lose the last changes, or more:

   ```sh
   docker stop pg-repair; docker run --rm -v pg-repair:/d $I rm -f /d/postmaster.pid
   docker run --rm -u postgres -v pg-repair:/d $I pg_resetwal -f /d && docker start pg-repair; sleep 10
   ```

3. Check what the copy holds, and dump it:

   ```sh
   for T in galaxy_broker_credentials galaxy_broker_models; do docker exec pg-repair psql -U galaxy_broker -d galaxy_broker -tAc "SELECT '$T', count(*) FROM $T"; done
   docker exec pg-repair pg_dump -U galaxy_broker -d galaxy_broker > /root/postgres-dump.sql && tail -n 5 /root/postgres-dump.sql
   ```

   Go on only if both tables hold rows and the dump ends with `PostgreSQL database dump complete`. If not, change nothing more and [restore a snapshot](operations.md#restore-a-lost-server).

4. Load the dump into a new, empty database:

   ```sh
   $C rm -f postgres && docker volume rm $V && $C up -d --wait --no-deps postgres && \
   $C exec -T postgres psql -q -v ON_ERROR_STOP=1 -1 -U galaxy_broker -d galaxy_broker < /root/postgres-dump.sql && \
   $C start broker mcp
   ```

   If loading fails, nothing was loaded. Do not start the broker: it would create empty tables. Wait until `$C logs --tail 5 postgres` says `ready to accept connections`, then run only the last two commands again.

5. [Verify](operations.md#4-verify), with a connection made before the damage if you have one. Then `docker rm -f pg-repair && docker volume rm pg-repair`, and after a few days delete the two files in `/root`: they hold users' encrypted credentials.

## Certificate not renewed

Caddy renews the certificate by itself, weeks before it ends. Slack warns 10 days before; the service goes down for everyone when it ends.

```sh
echo | openssl s_client -connect mcp.galaxyproject.org:443 -servername mcp.galaxyproject.org 2>/dev/null | openssl x509 -noout -enddate
$C logs proxy | grep -E 'tls.(obtain|renew)' | tail -n 5
```

| The log says | Cause, and who fixes it |
| --- | --- |
| `caa` | A CAA record of `galaxyproject.org` does not allow Let's Encrypt. `dig CAA galaxyproject.org` shows it. Whoever manages that domain's DNS adds `mcp.galaxyproject.org. CAA 0 issue "letsencrypt.org"`. |
| `dns`, `connection`, `unauthorized` | The A or AAAA record points elsewhere (DNS, as above), or the instance's firewall blocks TCP 80 or 443 (Lightsail **Networking**, IPv4 and IPv6). |
| `rateLimited` | Too many attempts. Wait for the time it names; do not restart the proxy again. |

Once the cause is fixed, `$C restart proxy` tries again at once (a few seconds down). Check the end date again. Do not switch to another certificate authority or delete the `caddy-data` volume.

## A user cannot connect

Ask for the site, whether they paste an API key or sign in, the AI app, the time, and the exact text on the page. Never ask for a key.

| They see, or `$C logs broker` says | Meaning |
| --- | --- |
| "API key not accepted" | The key is wrong, or from another Galaxy site. They copy it again from **User → Preferences → Manage API Key**. |
| "Authorization could not be completed", at once and with nothing in the log | The app is not registered, or changed its callback: [Register an AI client](broker.md#register-an-ai-client). |
| "Galaxy is not connected yet" after choosing to sign in, and `Broker sign-in failed` or `Broker consent failed` in the log | The site's login provider failed or refused this service. It affects everyone who signs in there, also those already connected, once their access runs out. Check it, below. |
| A page with the steps to link the sign-in | Normal for an account that never used that provider on the site. They follow the steps once. |

Check the service's own login at each provider; it prints no secret:

```sh
$C exec -T broker node - <<'JS'
for (const [site, s] of Object.entries(JSON.parse(process.env.BROKER_GALAXY_LOGINS_JSON || "{}"))) (async () => {
  const { token_endpoint } = await (await fetch(s.issuer + "/.well-known/openid-configuration")).json();
  const answer = await fetch(token_endpoint, { method: "POST",
    headers: { authorization: "Basic " + btoa(encodeURIComponent(s.client_id) + ":" + encodeURIComponent(s.client_secret)) },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "none" }) });
  console.log(site, answer.status, (await answer.json()).error);
})().catch((error) => console.log(site, "no answer:", error.name));
JS
```

- `400 invalid_grant`: the login works.
- `no answer`: the provider is down or unreachable. Ask its administrators.
- `401`: the provider does not accept the client or its secret. Its administrators (for `auth.usegalaxy.org`, those of usegalaxy.org) re-enable the client or send a new secret privately. Put it in `BROKER_GALAXY_LOGINS_JSON` as a [configuration change](operations.md#change-the-configuration) and recreate the broker. Meanwhile users can connect with an API key.
