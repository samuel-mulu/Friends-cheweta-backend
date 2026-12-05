import { RedisLock, RedisService } from '../redis/redis.service';

/** What duplicate detection needs; events are not replayed from here. */
export type StoredCommandRecord = {
  fingerprint: string;
  resultingVersion: number;
};

/**
 * A committed command whose history is not yet in PostgreSQL. Written in the
 * same atomic step as the snapshot, removed once PostgreSQL has it, so a
 * crash or a database error in between can always be finished later.
 */
export type PendingCommand<E = unknown> = {
  commandId: string;
  resultingVersion: number;
  events: E[];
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
 * ARGV: lock token, version the command was computed from, new state JSON,
 * snapshot TTL, command record JSON, command TTL, command id, pending JSON,
 * match id.
 */
const COMMIT_SCRIPT = `
if redis.call('get', KEYS[1]) ~= ARGV[1] then return 'LOCK_LOST' end
if redis.call('exists', KEYS[3]) == 1 then return 'DUPLICATE' end
local current = redis.call('get', KEYS[2])
if current then
  local ok, decoded = pcall(cjson.decode, current)
  if not ok or tonumber(decoded['game']['version']) ~= tonumber(ARGV[2]) then
    return 'VERSION_CONFLICT'
  end
end
redis.call('set', KEYS[2], ARGV[3], 'EX', ARGV[4])
redis.call('set', KEYS[3], ARGV[5], 'EX', ARGV[6])
redis.call('hset', KEYS[4], ARGV[7], ARGV[8])
redis.call('expire', KEYS[4], ARGV[4])
redis.call('sadd', KEYS[5], ARGV[9])
return 'OK'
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
   * One atomic, fenced write: only while [lock] is still held, only if the
   * snapshot is still at [previousVersion] (what the command was computed
   * from), and only once per command id. Writes the snapshot, the command
   * record and the pending-history entry together. Throws
   * RuntimeCommitRefusedError (nothing written) otherwise.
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
  }): Promise<void> {
    const record: StoredCommandRecord = {
      fingerprint: input.fingerprint,
      resultingVersion: input.resultingVersion,
    };
    const pending: PendingCommand<E> = {
      commandId: input.commandId,
      resultingVersion: input.resultingVersion,
      events: input.events,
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
        JSON.stringify(input.state),
        String(this.runtimeTtlSeconds),
        JSON.stringify(record),
        String(this.commandTtlSeconds),
        input.commandId,
        JSON.stringify(pending),
        input.matchId,
      ],
    })) as string;
    if (result !== 'OK') throw new RuntimeCommitRefusedError(result as CommitRefusal);
  }

  /** Committed commands whose history is not yet in PostgreSQL, oldest first. */
  async getPending<E>(matchId: string): Promise<PendingCommand<E>[]> {
    const entries = await this.redis.raw().hVals(this.pendingKey(matchId));
    return entries
      .map((entry) => JSON.parse(entry) as PendingCommand<E>)
      .sort((a, b) => a.resultingVersion - b.resultingVersion);
  }

  /** Remove these entries; returns the ids this call removed (another finisher may have). */
  async clearPending(matchId: string, commandIds: string[]): Promise<string[]> {
    const removed: string[] = [];
    for (const commandId of commandIds) {
      if (Number(await this.redis.raw().hDel(this.pendingKey(matchId), commandId)) > 0) {
        removed.push(commandId);
      }
    }
    return removed;
  }

  /**
   * Drop commands of a stale branch (never acknowledged): their pending
   * entries and command records, so a retry is judged against the durable
   * state instead of being called a duplicate.
   */
  async discardPending(matchId: string, commandIds: string[]): Promise<void> {
    if (commandIds.length === 0) return;
    const tx = this.redis.raw().multi();
    tx.hDel(this.pendingKey(matchId), commandIds);
    tx.del(commandIds.map((commandId) => this.commandKey(matchId, commandId)));
    await tx.exec();
  }

  async refreshSnapshotTtl(matchId: string): Promise<void> {
    await this.redis.raw().expire(this.snapshotKey(matchId), this.runtimeTtlSeconds);
  }
}
