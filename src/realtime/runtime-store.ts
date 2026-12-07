import { RedisLock, RedisService } from '../redis/redis.service';

/** What duplicate detection needs; events are not replayed from here. */
export type StoredCommandRecord = {
  fingerprint: string;
  resultingVersion: number;
};

/**
 * A staged command awaiting PostgreSQL and snapshot publication. Its own
 * state is kept with its events so recovery cannot pair it with another version.
 */
export type PendingCommand<E = unknown> = {
  commandId: string;
  resultingVersion: number;
  events: E[];
  /** Missing only on pending entries written by older servers. */
  fingerprint?: string;
  previousVersion?: number;
  stateJson?: string;
};

/** Why a commit was refused; nothing was written. */
export type CommitRefusal = 'LOCK_LOST' | 'VERSION_CONFLICT' | 'DUPLICATE';

export class RuntimeCommitRefusedError extends Error {
  constructor(readonly reason: CommitRefusal) {
    super(`RUNTIME_COMMIT_${reason}`);
  }
}

/**
 * KEYS: lock, snapshot, command record, pending hash, retry set.
 * ARGV: lock token, previous version, command id, pending JSON, pending TTL,
 * match id.
 */
const COMMIT_SCRIPT = `
if redis.call('get', KEYS[1]) ~= ARGV[1] then return 'LOCK_LOST' end
if redis.call('exists', KEYS[3]) == 1 or redis.call('hexists', KEYS[4], ARGV[3]) == 1 then
  return 'DUPLICATE'
end
local current = redis.call('get', KEYS[2])
if not current then return 'VERSION_CONFLICT' end
local ok, decoded = pcall(cjson.decode, current)
if not ok or tonumber(decoded['game']['version']) ~= tonumber(ARGV[2]) then
  return 'VERSION_CONFLICT'
end
redis.call('hset', KEYS[4], ARGV[3], ARGV[4])
redis.call('expire', KEYS[4], ARGV[5])
redis.call('sadd', KEYS[5], ARGV[6])
return 'OK'
`;

/** Publish a durable snapshot and receipt, and clear the exact pending record. */
const FINISH_SCRIPT = `
if redis.call('hget', KEYS[1], ARGV[1]) ~= ARGV[2] then return 0 end
local current = redis.call('get', KEYS[2])
if not current or tonumber(cjson.decode(current)['game']['version']) <= tonumber(ARGV[3]) then
  redis.call('set', KEYS[2], ARGV[4], 'EX', ARGV[5])
end
if ARGV[6] ~= '' then redis.call('set', KEYS[3], ARGV[6], 'EX', ARGV[7]) end
redis.call('hdel', KEYS[1], ARGV[1])
return 1
`;

/** Discard only the stale attempt that PostgreSQL rejected. */
const DISCARD_SCRIPT = `
if redis.call('hget', KEYS[1], ARGV[1]) ~= ARGV[2] then return 0 end
redis.call('hdel', KEYS[1], ARGV[1])
redis.call('del', KEYS[2])
return 1
`;

/** An older status sync cannot retire the recovery marker for a newer command. */
const CLEAR_RETRY_SCRIPT = `
if redis.call('hlen', KEYS[1]) ~= 0 then return 0 end
local current = redis.call('get', KEYS[2])
if current and tonumber(cjson.decode(current)['game']['version']) ~= tonumber(ARGV[1]) then
  return 0
end
return redis.call('srem', KEYS[3], ARGV[2])
`;

/** KEYS: snapshot. ARGV: expected current version, new state JSON, TTL. */
const REPLACE_IF_VERSION_SCRIPT = `
local current = redis.call('get', KEYS[1])
if current then
  local ok, decoded = pcall(cjson.decode, current)
  if ok and tonumber(decoded['game']['version']) ~= tonumber(ARGV[1]) then return 0 end
end
redis.call('set', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1
`;

/**
 * Redis storage of one game's live matches: the authoritative snapshot, the
 * per-command idempotency records and the per-match lock key. Keys are
 * namespaced by game (`runtime:<game>:<matchId>:…`).
 */
export class RuntimeStore<TState> {
  constructor(
    protected readonly redis: RedisService,
    private readonly game: string,
    private readonly runtimeTtlSeconds: number,
    private readonly commandTtlSeconds: number,
  ) {}

  snapshotKey(matchId: string): string {
    return this.redis.key('runtime', this.game, matchId, 'snapshot');
  }

  commandKey(matchId: string, commandId: string): string {
    return this.redis.key('runtime', this.game, matchId, 'command', commandId);
  }

  pendingKey(matchId: string): string {
    return this.redis.key('runtime', this.game, matchId, 'pending');
  }

  lockKey(matchId: string): string {
    return this.redis.key('lock', `${this.game}-match`, matchId);
  }

  postCommitRetryKey(): string {
    return this.redis.key('runtime', this.game, 'post-commit-retry');
  }

  getSnapshot(matchId: string): Promise<TState | null> {
    return this.redis.getJson<TState>(this.snapshotKey(matchId));
  }

  getCommand(matchId: string, commandId: string): Promise<StoredCommandRecord | null> {
    return this.redis.getJson<StoredCommandRecord>(this.commandKey(matchId, commandId));
  }

  async dropCommand(
    matchId: string,
    commandId: string,
    record: StoredCommandRecord,
  ): Promise<void> {
    await this.redis
      .raw()
      .eval(`if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end`, {
        keys: [this.commandKey(matchId, commandId)],
        arguments: [JSON.stringify(record)],
      });
  }

  /** Store only if no snapshot exists; returns the snapshot that is now authoritative. */
  async saveSnapshotIfAbsent(matchId: string, state: TState): Promise<TState> {
    const created = await this.redis.raw().set(this.snapshotKey(matchId), JSON.stringify(state), {
      NX: true,
      EX: this.runtimeTtlSeconds,
    });
    if (created === 'OK') return state;
    return (await this.getSnapshot(matchId)) ?? state;
  }

  /**
   * Replace the snapshot only if it is still at [expectedVersion] (or gone):
   * recovery from PostgreSQL must never overwrite a newer live state.
   */
  async replaceSnapshotIfVersion(
    matchId: string,
    expectedVersion: number,
    state: TState,
  ): Promise<boolean> {
    const replaced = await this.redis.raw().eval(REPLACE_IF_VERSION_SCRIPT, {
      keys: [this.snapshotKey(matchId)],
      arguments: [String(expectedVersion), JSON.stringify(state), String(this.runtimeTtlSeconds)],
    });
    return Number(replaced) === 1;
  }

  async deleteSnapshot(matchId: string): Promise<void> {
    await this.redis.raw().del(this.snapshotKey(matchId));
  }

  /**
   * Stage under the current lease and snapshot version. The visible snapshot
   * stays at the last durable version until PostgreSQL commits.
   */
  async commitCommand<E>(input: {
    matchId: string;
    commandId: string;
    fingerprint: string;
    state: TState;
    previousVersion: number;
    resultingVersion: number;
    events: E[];
    lock: RedisLock;
  }): Promise<PendingCommand<E>> {
    const pending: PendingCommand<E> = {
      commandId: input.commandId,
      resultingVersion: input.resultingVersion,
      events: input.events,
      fingerprint: input.fingerprint,
      previousVersion: input.previousVersion,
      stateJson: JSON.stringify(input.state),
    };
    const result = (await this.redis.raw().eval(COMMIT_SCRIPT, {
      keys: [
        input.lock.key,
        this.snapshotKey(input.matchId),
        this.commandKey(input.matchId, input.commandId),
        this.pendingKey(input.matchId),
        this.postCommitRetryKey(),
      ],
      arguments: [
        input.lock.token,
        String(input.previousVersion),
        input.commandId,
        JSON.stringify(pending),
        String(this.runtimeTtlSeconds),
        input.matchId,
      ],
    })) as string;
    if (result !== 'OK') throw new RuntimeCommitRefusedError(result as CommitRefusal);
    return pending;
  }

  /** Committed commands whose history is not yet in PostgreSQL, oldest first. */
  async getPending<E>(matchId: string): Promise<PendingCommand<E>[]> {
    const entries = await this.redis.raw().hVals(this.pendingKey(matchId));
    return entries
      .map((entry) => JSON.parse(entry) as PendingCommand<E>)
      .sort((a, b) => a.resultingVersion - b.resultingVersion);
  }

  async finishPending(
    matchId: string,
    pending: PendingCommand,
    version: number,
    stateJson: string,
    fingerprint: string | null,
  ): Promise<boolean> {
    const receipt = fingerprint && {
      fingerprint,
      resultingVersion: pending.resultingVersion,
    };
    const changed = await this.redis.raw().eval(FINISH_SCRIPT, {
      keys: [
        this.pendingKey(matchId),
        this.snapshotKey(matchId),
        this.commandKey(matchId, pending.commandId),
      ],
      arguments: [
        pending.commandId,
        JSON.stringify(pending),
        String(version),
        stateJson,
        String(this.runtimeTtlSeconds),
        receipt ? JSON.stringify(receipt) : '',
        String(this.commandTtlSeconds),
      ],
    });
    return Number(changed) === 1;
  }

  async discardPending(matchId: string, pending: PendingCommand): Promise<boolean> {
    const changed = await this.redis.raw().eval(DISCARD_SCRIPT, {
      keys: [this.pendingKey(matchId), this.commandKey(matchId, pending.commandId)],
      arguments: [pending.commandId, JSON.stringify(pending)],
    });
    return Number(changed) === 1;
  }

  async clearRetry(matchId: string, version: number): Promise<void> {
    await this.redis.raw().eval(CLEAR_RETRY_SCRIPT, {
      keys: [this.pendingKey(matchId), this.snapshotKey(matchId), this.postCommitRetryKey()],
      arguments: [String(version), matchId],
    });
  }

  async refreshSnapshotTtl(matchId: string): Promise<void> {
    await this.redis.raw().expire(this.snapshotKey(matchId), this.runtimeTtlSeconds);
  }
}
