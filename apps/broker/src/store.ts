import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";

import { errors, type Adapter, type AdapterConstructor, type AdapterPayload } from "oidc-provider";
import pg from "pg";

import { BrokerError, logFault } from "./faults.js";
import { LoginExpired, type LoginTokens } from "./galaxy-login.js";

/** A site authorized with the user's API key, or by signing in to the site's login provider. */
export type Connection =
  | { instance: string; baseUrl: string; apiKey: string }
  | { instance: string; baseUrl: string; login: LoginTokens & { expired?: boolean } };

/** What a Galaxy request runs with: an API key, or a sign-in's access token sent as a bearer. */
export type UsableConnection = {
  instance: string;
  baseUrl: string;
  apiKey: string;
  tokenType?: "bearer";
};

export interface Credential {
  accountId: string;
  clientId: string;
  instance: string;
  audience: string;
  connections: Connection[];
}

// Access tokens are refreshed when less than this remains, so a request rarely outlives its token.
const REFRESH_BEFORE_MS = 120000;
// The MCP service waits ten seconds for the whole credential, which may hold other sites too.
const REFRESH_WAIT_MS = 5000;
const needsRefresh = (connection: Connection) =>
  "login" in connection &&
  !connection.login.expired &&
  connection.login.expiresAt - Date.now() < REFRESH_BEFORE_MS;
/** An expired sign-in is left out: Galaxy would refuse it, and the user has to sign in again. */
export const usableConnections = (connections: Connection[]): UsableConnection[] =>
  connections.flatMap((connection) =>
    !("login" in connection)
      ? [{ instance: connection.instance, baseUrl: connection.baseUrl, apiKey: connection.apiKey }]
      : connection.login.expired
        ? []
        : [
            {
              instance: connection.instance,
              baseUrl: connection.baseUrl,
              apiKey: connection.login.accessToken,
              tokenType: "bearer" as const,
            },
          ],
  );

export interface ManagedCredential {
  clientId: string;
  expiresAt: number;
  /** How each site is connected; an expired sign-in has to be renewed by signing in again. */
  connections: { instance: string; baseUrl: string; method: "key" | "login"; expired: boolean }[];
}

/** Most sites one connection can hold, as on the consent page. */
export const MAX_CONNECTIONS = 10;

/** A random one-time token: 32 bytes, base64url. */
export const newToken = () => randomBytes(32).toString("base64url");

/**
 * One kind of the broker's own short-lived state (a form token, a sign-in in progress), stored
 * encrypted next to the OAuth provider's models for `seconds`, under a new one-time token. The
 * broker writes every record it reads back.
 */
export function records<T extends object>(adapter: Adapter, seconds: number) {
  const put = (token: string, value: T) =>
    adapter.upsert(token, value as unknown as AdapterPayload, seconds);
  return {
    seconds,
    put,
    /** Stores a record under a new token and returns the token. */
    async add(value: T) {
      const token = newToken();
      await put(token, value);
      return token;
    },
    find: async (token: string) =>
      (await adapter.find(token)) as (T & { consumed?: number }) | undefined,
    consume: (token: string) => adapter.consume(token),
  };
}
export type Records<T extends object> = ReturnType<typeof records<T>>;

/**
 * Keys for stored state. New state is encrypted with `encryption`; `previous` keys still decrypt
 * state written before a rotation. Lookup IDs use `lookup`, which stays the same across rotations.
 */
export interface StoreKeys {
  encryption: Buffer;
  previous?: Buffer[] | undefined;
  lookup?: Buffer | undefined;
}

export async function createStore(
  connectionString: string,
  keys: Buffer | StoreKeys,
  refresh?: (instance: string, refreshToken: string) => Promise<LoginTokens>,
) {
  const {
    encryption,
    previous = [],
    lookup = encryption,
  } = Buffer.isBuffer(keys) ? { encryption: keys } : keys;
  if ([encryption, ...previous, lookup].some((key) => key.length !== 32))
    throw new BrokerError("Broker encryption key must contain 32 bytes.");
  const pool = new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 5000 });
  const connectionLost = (error: Error) => logFault("database connection", error);
  pool.on("error", connectionLost);
  try {
    await pool.query(`
    CREATE TABLE IF NOT EXISTS galaxy_broker_models (
      model text NOT NULL, id text NOT NULL, payload bytea NOT NULL,
      expires_at bigint NOT NULL, grant_id text, uid text, user_code text, consumed bigint,
      PRIMARY KEY (model, id)
    );
    CREATE INDEX IF NOT EXISTS galaxy_broker_grants ON galaxy_broker_models (grant_id);
    CREATE INDEX IF NOT EXISTS galaxy_broker_uids ON galaxy_broker_models (model, uid);
    CREATE TABLE IF NOT EXISTS galaxy_broker_credentials (
      grant_id text PRIMARY KEY, account_id text NOT NULL, client_id text NOT NULL,
      instance text NOT NULL, audience text NOT NULL, payload bytea NOT NULL, expires_at bigint NOT NULL
    );
    CREATE TABLE IF NOT EXISTS galaxy_broker_limits (
      id text PRIMARY KEY, count integer NOT NULL, expires_at bigint NOT NULL
    );
  `);
  } catch (error) {
    await pool.end();
    throw error;
  }
  const hash = (value: string) => createHmac("sha256", lookup).update(value).digest("hex");
  function encrypt(value: unknown, aad: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", encryption, iv);
    cipher.setAAD(Buffer.from(aad));
    const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]);
  }
  function decryptWith(key: Buffer, data: Buffer, aad: string) {
    const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
  }
  // GCM authentication rejects a wrong key, so each key is tried in turn, the current one first.
  function decrypt<T>(data: Buffer, aad: string): T {
    let failure: unknown;
    for (const key of [encryption, ...previous]) {
      let plain: Buffer;
      try {
        plain = decryptWith(key, data, aad);
      } catch (error) {
        failure = error;
        continue;
      }
      return JSON.parse(plain.toString("utf8")) as T;
    }
    throw failure;
  }
  async function transaction<T>(work: (db: pg.PoolClient) => Promise<T>): Promise<T> {
    const db = await pool.connect();
    // The pool listens only to idle connections; an error nobody listens to ends the process.
    db.on("error", connectionLost);
    try {
      await db.query("BEGIN");
      const result = await work(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.off("error", connectionLost);
      db.release();
    }
  }
  /** Deletes a grant's credential and every token issued under it. */
  const revoke = (grant: string) => transaction((db) => deleteGrant(db, grant));
  async function deleteGrant(db: pg.PoolClient, grant: string) {
    await db.query("DELETE FROM galaxy_broker_models WHERE grant_id = $1", [grant]);
    await db.query("DELETE FROM galaxy_broker_credentials WHERE grant_id = $1", [grant]);
  }
  class PostgresAdapter implements Adapter {
    constructor(private readonly name: string) {}
    async upsert(id: string, payload: AdapterPayload, expiresIn?: number) {
      if (!expiresIn || !Number.isFinite(expiresIn) || expiresIn <= 0) {
        throw new BrokerError("Broker state must have a finite lifetime.");
      }
      const lookup = hash(`${this.name}:${id}`);
      const grantId = this.name === "Grant" ? id : payload.grantId;
      await pool.query(
        `INSERT INTO galaxy_broker_models
        (model, id, payload, expires_at, grant_id, uid, user_code)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (model,id) DO UPDATE SET payload = EXCLUDED.payload,
          expires_at = EXCLUDED.expires_at, grant_id = EXCLUDED.grant_id,
          uid = EXCLUDED.uid, user_code = EXCLUDED.user_code`,
        [
          this.name,
          lookup,
          encrypt(payload, `${this.name}:${lookup}`),
          Date.now() + expiresIn * 1000,
          grantId ? hash(`grant:${grantId}`) : null,
          payload.uid ? hash(`uid:${payload.uid}`) : null,
          payload.userCode ? hash(`user-code:${payload.userCode}`) : null,
        ],
      );
    }
    private async lookup(column: "id" | "uid" | "user_code", value: string) {
      const result = await pool.query<{ id: string; payload: Buffer; consumed: string | null }>(
        `SELECT id,payload,consumed FROM galaxy_broker_models WHERE model=$1 AND ${column}=$2 AND expires_at>$3`,
        [this.name, value, Date.now()],
      );
      const row = result.rows[0];
      if (!row) return undefined;
      const payload = decrypt<AdapterPayload>(row.payload, `${this.name}:${row.id}`);
      if (row.consumed) payload.consumed = Number(row.consumed);
      return payload;
    }
    find(id: string) {
      return this.lookup("id", hash(`${this.name}:${id}`));
    }
    findByUid(uid: string) {
      return this.lookup("uid", hash(`uid:${uid}`));
    }
    findByUserCode(code: string) {
      return this.lookup("user_code", hash(`user-code:${code}`));
    }
    async consume(id: string) {
      const lookup = hash(`${this.name}:${id}`);
      const result = await pool.query(
        `UPDATE galaxy_broker_models SET consumed=$4
        WHERE model=$1 AND id=$2 AND consumed IS NULL AND expires_at>$3 RETURNING id`,
        [this.name, lookup, Date.now(), Math.floor(Date.now() / 1000)],
      );
      if (result.rowCount !== 1) {
        const existing = await pool.query<{ grant_id: string | null }>(
          "SELECT grant_id FROM galaxy_broker_models WHERE model=$1 AND id=$2",
          [this.name, lookup],
        );
        if (existing.rows[0]?.grant_id) await revoke(existing.rows[0].grant_id);
        throw new errors.InvalidGrant("Authorization is no longer valid.");
      }
    }
    async destroy(id: string) {
      if (this.name === "Grant") return revoke(hash(`grant:${id}`));
      await pool.query("DELETE FROM galaxy_broker_models WHERE model=$1 AND id=$2", [
        this.name,
        hash(`${this.name}:${id}`),
      ]);
    }
    revokeByGrantId(grantId: string) {
      return revoke(hash(`grant:${grantId}`));
    }
  }
  const binding = (grant: string, value: Omit<Credential, "connections">) =>
    JSON.stringify([grant, value.accountId, value.clientId, value.instance, value.audience]);
  type CredentialRow = {
    grant_id: string;
    account_id: string;
    client_id: string;
    instance: string;
    audience: string;
    payload: Buffer;
    expires_at: string;
  };
  /** A credential row with its connections decrypted. */
  const readRow = (row: CredentialRow) => {
    const value = {
      accountId: row.account_id,
      clientId: row.client_id,
      instance: row.instance,
      audience: row.audience,
    };
    const { connections } = decrypt<Pick<Credential, "connections">>(
      row.payload,
      binding(row.grant_id, value),
    );
    return { value, connections };
  };
  /** Locks an unexpired credential row for the rest of the transaction. */
  const lockRow = async (db: pg.PoolClient, grant: string, accountId?: string) =>
    (
      await db.query<CredentialRow>(
        `SELECT * FROM galaxy_broker_credentials WHERE grant_id=$1 AND expires_at>$2${accountId === undefined ? "" : " AND account_id=$3"} FOR UPDATE`,
        accountId === undefined ? [grant, Date.now()] : [grant, Date.now(), accountId],
      )
    ).rows[0];
  /** Stores new connections; `instance` is the first site's, as part of the encryption binding. */
  const writeConnections = async (
    db: pg.PoolClient,
    grant: string,
    value: Omit<Credential, "connections">,
    connections: Connection[],
  ) => {
    const next = { ...value, instance: connections[0]!.instance };
    await db.query(
      "UPDATE galaxy_broker_credentials SET instance=$1,payload=$2 WHERE grant_id=$3",
      [next.instance, encrypt({ connections }, binding(grant, next)), grant],
    );
  };
  /** An unexpired credential row, read without locking it. */
  const findRow = async (grant: string) =>
    (
      await pool.query<CredentialRow>(
        "SELECT * FROM galaxy_broker_credentials WHERE grant_id=$1 AND expires_at>$2",
        [grant, Date.now()],
      )
    ).rows[0];
  const refreshing = new Map<string, Promise<Connection[] | undefined>>();
  /**
   * Refreshes the sign-ins of a grant that are about to expire. Concurrent requests share one
   * refresh: the provider accepts each refresh token only once.
   */
  function refreshLogins(grant: string) {
    let pending = refreshing.get(grant);
    if (!pending) {
      pending = refreshOnce(grant).finally(() => refreshing.delete(grant));
      refreshing.set(grant, pending);
    }
    return pending;
  }
  async function refreshOnce(grant: string): Promise<Connection[] | undefined> {
    // Read again: a refresh may have ended since the caller read the credential.
    const row = await findRow(grant);
    if (!row) return undefined;
    const { connections } = readRow(row);
    /** The new state of each sign-in, by the refresh token it used. */
    const renewed = new Map<string, LoginTokens & { expired?: boolean }>();
    // No database connection is held here: a provider that does not answer would use up the pool.
    await Promise.all(
      connections.map(async (connection) => {
        if (!refresh || !needsRefresh(connection) || !("login" in connection)) return;
        const { instance, login } = connection;
        try {
          renewed.set(login.refreshToken, await refresh(instance, login.refreshToken));
        } catch (error) {
          // A temporary failure keeps the current token; the next request tries again.
          if (error instanceof LoginExpired)
            renewed.set(login.refreshToken, { ...login, expired: true });
        }
      }),
    );
    if (!renewed.size) {
      // Read again: the user may have changed or ended the connection while the provider was asked.
      const latest = await findRow(grant);
      return latest && readRow(latest).connections;
    }
    const save = () =>
      transaction(async (db) => {
        const latest = await lockRow(db, grant);
        if (!latest) return undefined;
        const { value, connections: current } = readRow(latest);
        // A site changed on the management page in the meantime stays as it was changed.
        const next = current.map((connection) => {
          const login = "login" in connection && renewed.get(connection.login.refreshToken);
          return login ? { ...connection, login } : connection;
        });
        await writeConnections(db, grant, value, next);
        return next;
      });
    // The provider no longer takes the old tokens: losing the new ones would end the sign-ins.
    return save().catch(save);
  }
  return {
    adapter: PostgresAdapter as AdapterConstructor,
    async saveCredential(grantId: string, value: Credential, expiresAt: number) {
      const grant = hash(`grant:${grantId}`);
      // No upsert: an existing grant must never be redirected to a different account/instance/key.
      await pool.query(
        `INSERT INTO galaxy_broker_credentials
        (grant_id,account_id,client_id,instance,audience,payload,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          grant,
          value.accountId,
          value.clientId,
          value.instance,
          value.audience,
          encrypt({ connections: value.connections }, binding(grant, value)),
          expiresAt,
        ],
      );
    },
    async credential(grantId: string): Promise<Credential | undefined> {
      const grant = hash(`grant:${grantId}`);
      const row = await findRow(grant);
      if (!row) return undefined;
      const { value, connections } = readRow(row);
      return { ...value, connections };
    },
    /**
     * The grant's credential with sign-ins refreshed when they are about to expire. When a provider
     * is slow, this answers with the tokens at hand, and the refresh goes on: the provider may
     * already have replaced the refresh token, so giving up would end the sign-in.
     */
    async freshCredential(grantId: string): Promise<Credential | undefined> {
      const credential = await this.credential(grantId);
      if (!credential?.connections.some(needsRefresh)) return credential;
      const connections = await Promise.race([
        refreshLogins(hash(`grant:${grantId}`)),
        pause(REFRESH_WAIT_MS, "slow" as const, { ref: false }),
      ]);
      // Read again: the user may have changed or ended the connection in the meantime.
      if (connections === "slow") return this.credential(grantId);
      return connections && { ...credential, connections };
    },
    async hasAccount(accountId: string) {
      const result = await pool.query(
        "SELECT 1 FROM galaxy_broker_credentials WHERE account_id=$1 AND expires_at>$2 LIMIT 1",
        [accountId, Date.now()],
      );
      return result.rowCount === 1;
    },
    async managedCredential(
      accountId: string,
      grantId: string,
    ): Promise<ManagedCredential | undefined> {
      const result = await pool.query<CredentialRow>(
        "SELECT * FROM galaxy_broker_credentials WHERE grant_id=$1 AND account_id=$2 AND expires_at>$3",
        [hash(`grant:${grantId}`), accountId, Date.now()],
      );
      const row = result.rows[0];
      if (!row) return undefined;
      return {
        clientId: row.client_id,
        expiresAt: Number(row.expires_at),
        connections: readRow(row).connections.map((connection) => ({
          instance: connection.instance,
          baseUrl: connection.baseUrl,
          method: "login" in connection ? ("login" as const) : ("key" as const),
          expired: "login" in connection && connection.login.expired === true,
        })),
      };
    },
    /**
     * Adds sites to a connection or replaces how existing sites are connected, keeping the grant.
     */
    updateConnections(accountId: string, grantId: string, changes: Connection[]) {
      return transaction(async (db) => {
        const row = await lockRow(db, hash(`grant:${grantId}`), accountId);
        if (!row) return false;
        const { value, connections: current } = readRow(row);
        const replaced = new Set(changes.map((change) => change.instance));
        const connections = [
          ...current.filter((connection) => !replaced.has(connection.instance)),
          ...changes,
        ].sort((a, b) => a.instance.localeCompare(b.instance));
        if (!changes.length || connections.length > MAX_CONNECTIONS) return false;
        await writeConnections(db, row.grant_id, value, connections);
        return true;
      });
    },
    /** Removes one site; removing the last one revokes the whole connection. */
    removeConnection(accountId: string, grantId: string, instance: string) {
      return transaction(async (db) => {
        const row = await lockRow(db, hash(`grant:${grantId}`), accountId);
        if (!row) return false;
        const { value, connections: current } = readRow(row);
        const connections = current.filter((connection) => connection.instance !== instance);
        if (connections.length === current.length) return false;
        if (connections.length) await writeConnections(db, row.grant_id, value, connections);
        else await deleteGrant(db, row.grant_id);
        return true;
      });
    },
    async revokeCredential(accountId: string, grantId: string) {
      const grant = hash(`grant:${grantId}`);
      const owned = await pool.query(
        "SELECT 1 FROM galaxy_broker_credentials WHERE grant_id=$1 AND account_id=$2 AND expires_at>$3",
        [grant, accountId, Date.now()],
      );
      if (owned.rowCount !== 1) return false;
      await revoke(grant);
      return true;
    },
    async rateLimit(ip: string) {
      const now = Date.now();
      const result = await pool.query<{ count: number }>(
        `INSERT INTO galaxy_broker_limits (id,count,expires_at)
        VALUES ($1,1,$2) ON CONFLICT (id) DO UPDATE SET count=galaxy_broker_limits.count+1 RETURNING count`,
        [hash(`rate:${Math.floor(now / 60000)}:${ip}`), now + 120000],
      );
      return result.rows[0]!.count <= 30;
    },
    async cleanup() {
      await pool.query("DELETE FROM galaxy_broker_models WHERE expires_at<=$1", [Date.now()]);
      await pool.query("DELETE FROM galaxy_broker_credentials WHERE expires_at<=$1", [Date.now()]);
      await pool.query("DELETE FROM galaxy_broker_limits WHERE expires_at<=$1", [Date.now()]);
    },
    async close() {
      // A sign-in being renewed is saved first: the provider no longer takes its old token.
      await Promise.allSettled(refreshing.values());
      await pool.end();
    },
    ready: () => pool.query("SELECT 1"),
  };
}
