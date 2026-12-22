import { DatabaseSync, constants as sqliteConstants, type StatementSync } from 'node:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import type { Citation } from '../shared/agent/citations.ts'
import type { Exchange } from '../shared/agent/transcript.ts'
import {
  checkQuery,
  EXCHANGES_MAX,
  QUERY_LIMIT_DEFAULT,
  QUERY_LIMIT_MAX,
  type ArchivedStoreScope,
  type QueryRequest,
  type QueryResult,
  type RunRecord,
  type StoreStats,
} from '../shared/data/store.ts'
import {
  normalizeTaskNote,
  TASK_RUNS_PER_TASK_MAX,
  TASK_RUNS_READ_MAX,
  type NewTaskRun,
  type StoredTaskRun,
  type TaskMemoryState,
  type TaskRunQuery,
  type TaskRunStatus,
} from '../shared/tasks/runs.ts'

// The store itself: one SQLite file holding every run of every source, and the two ways to read it
// back. All of the logic is here so it can be opened on a temp file in a test; the process around
// it is the wire and nothing else.

/** Raised when the file on disk was written by a newer version of the app. */
export class StoreVersionError extends Error {}

const VERSION = 9
/** How many runs of the same `(source, args_hash)` or `source` are kept, so short refresh intervals do not grow without bound. */
const RUNS_PER_CALL_MAX = 20
const RUNS_PER_SOURCE_MAX = 100

/**
 * What the model cost, one row per run of the orchestrator. Here rather than in the state tree,
 * which is pushed whole to every window on every change, and rather than beside the tasks, since
 * this is what happened rather than what is. `day` is local, because a budget is a person's day.
 */
const USAGE = `
create table if not exists usage (
  id integer primary key,
  day text not null,
  at integer not null,
  origin text not null,
  provider text not null,
  model text not null,
  input integer not null,
  output integer not null,
  rounds integer not null
);
create index if not exists usage_day on usage(day, origin);
`

/**
 * What a watch saw, one row an observation, so the comparison is the last two and a history comes
 * free. Here rather than on the task, which lives in the tree and is pushed whole to every window.
 */
const WATCHED = `
create table if not exists watched (
  id integer primary key,
  task text not null,
  at integer not null,
  hash text not null,
  text text not null
);
create index if not exists watched_task on watched(task, at desc);
`

/**
 * Everything the app has told the user, kept. A notice said in the answer box is gone in fifteen
 * seconds, and a plugin's is not said there at all; this is the same line written down, so something
 * said at three in the morning is still there in the morning. Whatever raises one is `source`: a
 * plugin's id, `tasks`, or the app.
 */
const NOTIFICATIONS = `
create table if not exists notifications (
  id integer primary key,
  at integer not null,
  source text not null,
  text text not null,
  read integer not null default 0
);
create index if not exists notifications_at on notifications(at desc);
create index if not exists notifications_unread on notifications(read, at desc);
`

/**
 * Each chat's conversation, so quitting and coming back carries on rather than starting again. A chat
 * is a workspace's own, under its id, one of its loops', under `<workspace>/<loop>`, or a plugin's
 * build that was cut off, under `build/<plugin>`. One row a chat, replaced each time, with the model
 * it was held on: a thread belongs to the model it was started on, since an assistant turn replays
 * what that provider sent.
 */
const THREADS = `
create table if not exists threads (
  chat text primary key,
  at integer not null,
  model text not null,
  turns text not null
);
`

/**
 * Each chat as it was shown: what was asked and the reply that ended its run, with what the run did
 * and, when it failed, why; and what a task or the welcome said unasked. One row an exchange, and all of them kept. A thread is what the
 * model is given, which is cut to its last few exchanges, has room made in it when long, and is started over on
 * another model; this is what the user saw, and none of that touches it.
 */
const EXCHANGES = `
create table if not exists exchanges (
  id integer primary key,
  chat text not null,
  at integer not null,
  question text not null,
  answer text not null,
  task text,
  welcome integer not null default 0,
  citations text,
  session text,
  steps text,
  error text
);
create index if not exists exchanges_chat on exchanges(chat, id desc);
create index if not exists exchanges_session on exchanges(session, id desc);
`

/**
 * Full execution log for scheduled tasks: results, citations, steps, observed rooms, duration,
 * status, and token usage. Stored here rather than in `tasks.json` or `exchanges` so Central's
 * interactive log stays clean and task history survives restarts without bloating pushed state.
 */
const TASK_RUNS = `
create table if not exists task_runs (
  id integer primary key,
  task_id text not null,
  at integer not null,
  ms integer not null,
  ok integer not null,
  status text not null,
  changed integer not null default 0,
  observed_rooms text not null default '[]',
  result text not null default '',
  citations text,
  steps text,
  error text,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0
);
create index if not exists task_runs_task on task_runs(task_id, id desc);
create index if not exists task_runs_at on task_runs(at desc, id desc);
`

/**
 * Compact persisted per-task working memory and read/cooldown cursors: one row per task.
 */
const TASK_STATE = `
create table if not exists task_state (
  task_id text primary key,
  updated_at integer not null,
  note text not null default '',
  last_read_at integer not null default 0,
  last_alert_hash text,
  last_model_at integer
);
`

/**
 * Version 7 filed each exchange under its session, from 0.2.20 to 0.2.22, when every message was a
 * conversation of its own. Nothing reads or writes the column now, but those versions stamped their
 * files 7, and a file stamped newer than the app is refused: the column stays, and the version with
 * it. A file from before gains it, so every file at 7 has the same shape.
 */
function addSession(db: DatabaseSync): void {
  const columns = db.prepare('pragma table_info(exchanges)').all() as { name: string }[]
  if (!columns.some((one) => one.name === 'session')) db.exec('alter table exchanges add column session text')
  db.exec('create index if not exists exchanges_session on exchanges(session, id desc)')
}

/**
 * Version 8 names the column a thread and an exchange are filed under for what it holds: a chat's
 * key, which is a workspace's id for its own chat and `<workspace>/<loop>` for one of its loops'.
 * It was `workspace`, and held both from the day loops had chats. And an exchange gains what its run
 * did and why it failed. Each part is done only where it has not been, so a file caught between this
 * and the stamp is finished on the next open.
 */
function toEight(db: DatabaseSync): void {
  const columnsOf = (table: string): string[] =>
    (db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((one) => one.name)
  for (const table of ['threads', 'exchanges']) {
    if (columnsOf(table).includes('workspace')) db.exec(`alter table ${table} rename column workspace to chat`)
  }
  db.exec('drop index if exists exchanges_workspace')
  db.exec('create index if not exists exchanges_chat on exchanges(chat, id desc)')
  for (const column of ['steps', 'error']) {
    if (!columnsOf('exchanges').includes(column)) db.exec(`alter table exchanges add column ${column} text`)
  }
}

const RUN_INDEXES = `
create trigger if not exists runs_docs_delete before delete on runs when old.text is not null begin
  insert into docs(docs, rowid, text) values('delete', old.id, old.text);
end;
create index if not exists runs_args_symbol on runs(source, coalesce(json_extract(args, '$.symbol'), json_extract(args, '$.ticker')), fetched_at desc);
create index if not exists run_rows_symbol on run_rows(json_extract(data, '$.symbol'), run_id, json_extract(data, '$.date'));
create index if not exists run_rows_ticker on run_rows(json_extract(data, '$.ticker'), run_id, json_extract(data, '$.date'));
create index if not exists run_rows_coalesce_sym on run_rows(coalesce(json_extract(data, '$.symbol'), json_extract(data, '$.ticker')), run_id, json_extract(data, '$.date'));
create index if not exists run_rows_date on run_rows(json_extract(data, '$.date'), run_id);
`

/**
 * The shape of the file. `runs` is the call, `run_rows` is what came back (one row per row, so it
 * can be filtered and joined), and `docs` is a full text index over the text a run answered with,
 * external content so the text is not held twice.
 */
const SCHEMA = `
create table runs (
  id integer primary key,
  source text not null,
  args text not null,
  args_hash text not null,
  workspace text,
  fetched_at integer not null,
  row_count integer not null,
  meta text,
  text text,
  error text
);
create table run_rows (
  run_id integer not null references runs(id) on delete cascade,
  idx integer not null,
  data text not null,
  primary key (run_id, idx)
);
create virtual table docs using fts5(text, content='runs', content_rowid='id');
create index runs_source_at on runs(source, fetched_at desc);
create index runs_lookup on runs(source, args_hash, fetched_at desc);
${RUN_INDEXES}
${USAGE}
${WATCHED}
${NOTIFICATIONS}
${THREADS}
${EXCHANGES}
${TASK_RUNS}
${TASK_STATE}
`

/** One run of the orchestrator, as it goes to the store. */
export interface UsageRecord {
  day: string
  at: number
  origin: string
  provider: string
  model: string
  input: number
  output: number
  rounds: number
}

/** One thing a watch saw. The hash is the store's own doing, since it owns the column. */
export interface Observation {
  task: string
  at: number
  text: string
}

/** One thing the app told the user. */
export interface Notification {
  id: number
  at: number
  source: string
  text: string
  read: boolean
}

/** A conversation as it is kept: the turns as JSON, and the model they were held on. */
export interface StoredThread {
  at: number
  model: string
  turns: string
}

export interface Store {
  /** Keeps the end of one chat's conversation, replacing what was there. */
  saveThread(chat: string, thread: StoredThread): void
  /** What was kept for a chat, or null. */
  loadThread(chat: string): StoredThread | null
  /** Every chat's, by its key, for reading them all back at startup. */
  allThreads(): Record<string, StoredThread>
  /** Forgets one, which is what starting over means. */
  clearThread(chat: string): void
  /** Forgets a chat for good: its thread, and every exchange of its log. */
  forgetChat(chat: string): void
  /** Files one exchange of a chat, as it was shown. Answers its id. */
  fileExchange(chat: string, at: number, exchange: Exchange): number
  /**
   * The end of a chat, oldest first: its last `limit` exchanges, or with `before` the
   * last ones filed ahead of that id.
   */
  exchanges(chat: string, limit: number, before?: number): Exchange[]
  /** Every Central exchange (including legacy workspace-level Central chats), oldest first. */
  centralExchanges(): Exchange[]
  /** Clears active Central exchanges and legacy workspace-level Central threads after they are archived in Sessions. */
  clearCentralExchanges(): void
  /** Writes one down, and answers how many are unread now. */
  notify(at: number, source: string, text: string): { unread: number }
  /** The newest first, for the inbox. */
  notifications(limit: number): Notification[]
  /** Marks them read; no ids means all of them. Answers how many are unread after. */
  markRead(ids: number[]): { unread: number }
  unread(): number
  /** Files what a watch just saw, and answers what it saw before, or null the first time. */
  watch(seen: Observation): { previous: Observation | null }
  /** Reads the latest committed watch observation for a task without writing a new baseline. */
  readWatch(task: string): Observation | null
  /** Commits a watch baseline after a run succeeds (or initializes on first check). */
  commitWatch(seen: Observation): void
  /** Files one full scheduled-task run in SQLite and trims older rows past the per-task cap. */
  recordTaskRun(run: NewTaskRun): number
  /** Reads scheduled-task runs newest first, optionally filtered by task, cursor, unchanged, or failures. */
  taskRuns(query?: TaskRunQuery): StoredTaskRun[]
  /** Reads a task's persisted working-memory state, or null if none exists yet. */
  getTaskState(taskId: string): TaskMemoryState | null
  /** Upserts fields on a task's persisted working-memory state and returns the updated row. */
  saveTaskState(
    patch: Partial<Omit<TaskMemoryState, 'taskId'>> & { taskId: string; updatedAt: number },
  ): TaskMemoryState
  /** Clears a task's working-memory note while preserving read and cooldown cursors. */
  clearTaskNote(taskId: string, updatedAt: number): TaskMemoryState
  /** Marks runs of `taskId` up to `readAt` as read and returns updated unread counts per task. */
  markTaskRead(taskId: string, readAt: number): Record<string, number>
  /** Returns unread speaking/failed run counts keyed by task id. */
  taskUnreadCounts(): Record<string, number>
  /** Deletes all persisted run history, working memory, and watch baselines for a removed task. */
  forgetTask(taskId: string): void
  /** Deletes all persisted source runs (and cascaded rows / docs index entries) for a permanently deleted tab. */
  forgetWorkspaceRuns(workspaceId: string): void
  /** Updates which archived tabs, paused tasks, and room chats are hidden from agent queries and returns active sources. */
  setArchivedScope(scope: ArchivedStoreScope): string[]
  /** Returns the latest non-task-authored exchange id for a chat, or 0 when none exist. */
  latestNonTaskExchangeId(chat: string): number
  /** Files what one run of the model cost. */
  recordUsage(usage: UsageRecord): void
  /** What has been spent today, by origin, for the budget and for the Data pane. */
  usage(day: string): { origin: string; input: number; output: number; runs: number }[]
  /** Files one run. Answers its id, which is the rowid every other table hangs off. */
  record(run: RunRecord): number
  query(request: QueryRequest): QueryResult
  stats(): StoreStats
  /** Reclaims the space rows deleted by hand left behind. */
  compact(): void
  close(): void
}

/**
 * Opens the store, making it on the first run. Two connections: one that writes, and a read only
 * one for `query`, which refuses a write and cannot attach another file.
 */
export function openStore(file: string): Store {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file)
  db.exec('pragma journal_mode = wal')
  // The file holds everything the app fetched, so it is the user's to read and nobody else's, the
  // way state.json is. WAL makes two more files beside it, and they are opened after the pragma.
  restrict(file)
  db.exec('pragma foreign_keys = on')
  migrate(db)
  prepareRuns(db)

  const reader = new DatabaseSync(file, { readOnly: true })
  const archiveViewPrefix = `_av_${randomBytes(12).toString('hex')}_`
  const PROTECTED_MAIN_TABLES = new Set([
    'runs',
    'run_rows',
    'task_runs',
    'task_state',
    'watched',
    'threads',
    'exchanges',
    'notifications',
  ])
  const PROTECTED_DOCS_TABLES = new Set([
    'docs',
    'docs_data',
    'docs_idx',
    'docs_content',
    'docs_docsize',
    'docs_config',
  ])
  const INTERNAL_ARCHIVE_TABLES = new Set(['_archived_workspaces', '_archived_tasks', '_archived_chats'])
  const SQLITE_OK = sqliteConstants.SQLITE_OK
  const SQLITE_DENY = sqliteConstants.SQLITE_DENY
  const SQLITE_READ = sqliteConstants.SQLITE_READ

  db.exec('create temp table if not exists _archived_workspaces (id text primary key)')
  db.exec('create temp table if not exists _archived_tasks (id text primary key)')
  reader.exec('create temp table if not exists _archived_workspaces (id text primary key)')
  reader.exec('create temp table if not exists _archived_tasks (id text primary key)')
  reader.exec('create temp table if not exists _archived_chats (id text primary key)')
  const archivedTasks = new Set<string>()
  let tempScopeActive = false
  let tempDocsBuilt = false
  let tempDocsDirty = false

  type Authorizer = (
    actionCode: number,
    arg1: string | null,
    arg2: string | null,
    dbName: string | null,
    triggerOrView: string | null,
  ) => number
  const authorizableReader = reader as DatabaseSync & { setAuthorizer?: (cb: Authorizer | null) => void }
  const setReaderAuthorizer = (cb: Authorizer | null): void => {
    authorizableReader.setAuthorizer?.(cb)
  }
  const authorizeReader: Authorizer = (actionCode, arg1, _arg2, dbName, inner) => {
    if (actionCode !== SQLITE_READ || arg1 === null) return SQLITE_OK
    if (dbName === 'temp' && (arg1 === 'sqlite_temp_master' || arg1 === 'sqlite_temp_schema')) {
      return SQLITE_DENY
    }
    if (!tempScopeActive) return SQLITE_OK
    if (dbName === 'main' && PROTECTED_DOCS_TABLES.has(arg1)) return SQLITE_DENY
    if (dbName === 'main' && PROTECTED_MAIN_TABLES.has(arg1)) {
      return inner === `${archiveViewPrefix}${arg1}` ? SQLITE_OK : SQLITE_DENY
    }
    if (dbName === 'temp' && INTERNAL_ARCHIVE_TABLES.has(arg1)) {
      return inner !== null && inner.startsWith(archiveViewPrefix) ? SQLITE_OK : SQLITE_DENY
    }
    if (dbName === 'temp' && arg1.startsWith(archiveViewPrefix)) {
      const publicName = arg1.slice(archiveViewPrefix.length)
      return inner === publicName || (inner !== null && inner.startsWith(archiveViewPrefix)) ? SQLITE_OK : SQLITE_DENY
    }
    return SQLITE_OK
  }
  const withoutAuthorizer = <T>(fn: () => T): T => {
    setReaderAuthorizer(null)
    try {
      return fn()
    } finally {
      setReaderAuthorizer(authorizeReader)
    }
  }
  setReaderAuthorizer(authorizeReader)

  const clearDbArchivedWorkspaces = db.prepare('delete from temp._archived_workspaces')
  const insertDbArchivedWorkspace = db.prepare('insert or ignore into temp._archived_workspaces (id) values (?)')
  const clearDbArchivedTasks = db.prepare('delete from temp._archived_tasks')
  const insertDbArchivedTask = db.prepare('insert or ignore into temp._archived_tasks (id) values (?)')
  const readActiveSources = db.prepare(
    'select distinct source from runs where workspace is null or workspace not in (select id from temp._archived_workspaces) order by source',
  )
  const deleteWorkspaceRunsStmt = db.prepare('delete from runs where workspace = ?')
  const deleteTaskNotificationsStmt = db.prepare(
    "delete from notifications where source = 'tasks' and (text like ? || ':%' or text like ? || ' %')",
  )

  const clearReaderWorkspaces = withoutAuthorizer(() => reader.prepare('delete from temp._archived_workspaces'))
  const insertReaderWorkspace = withoutAuthorizer(() =>
    reader.prepare('insert or ignore into temp._archived_workspaces (id) values (?)'),
  )
  const clearReaderTasks = withoutAuthorizer(() => reader.prepare('delete from temp._archived_tasks'))
  const insertReaderTask = withoutAuthorizer(() =>
    reader.prepare('insert or ignore into temp._archived_tasks (id) values (?)'),
  )
  const clearReaderChats = withoutAuthorizer(() => reader.prepare('delete from temp._archived_chats'))
  const insertReaderChat = withoutAuthorizer(() =>
    reader.prepare('insert or ignore into temp._archived_chats (id) values (?)'),
  )

  const enableReaderArchiveViews = (): void => {
    const p = archiveViewPrefix
    withoutAuthorizer(() => {
      reader.exec(`
        create temp view if not exists ${p}runs as
          select * from main.runs where workspace is null or workspace not in (select id from temp._archived_workspaces);
        create temp view if not exists runs as select * from temp.${p}runs;
        create temp view if not exists ${p}run_rows as
          select * from main.run_rows where run_id in (select id from temp.${p}runs);
        create temp view if not exists run_rows as select * from temp.${p}run_rows;
        create temp view if not exists ${p}task_runs as
          select * from main.task_runs where task_id not in (select id from temp._archived_tasks);
        create temp view if not exists task_runs as select * from temp.${p}task_runs;
        create temp view if not exists ${p}task_state as
          select * from main.task_state where task_id not in (select id from temp._archived_tasks);
        create temp view if not exists task_state as select * from temp.${p}task_state;
        create temp view if not exists ${p}watched as
          select * from main.watched where task not in (select id from temp._archived_tasks);
        create temp view if not exists watched as select * from temp.${p}watched;
        create temp view if not exists ${p}threads as
          select * from main.threads where chat not in (select id from temp._archived_chats);
        create temp view if not exists threads as select * from temp.${p}threads;
        create temp view if not exists ${p}exchanges as
          select * from main.exchanges where chat not in (select id from temp._archived_chats);
        create temp view if not exists exchanges as select * from temp.${p}exchanges;
        create temp view if not exists ${p}notifications as
          select * from main.notifications
          where source != 'tasks'
             or not exists (
               select 1 from temp._archived_tasks t
               where main.notifications.text like t.id || ':%'
                  or main.notifications.text like t.id || ' %'
             );
        create temp view if not exists notifications as select * from temp.${p}notifications;
      `)
    })
    tempScopeActive = true
    tempDocsDirty = true
  }

  const disableReaderArchiveViews = (): void => {
    if (!tempScopeActive) return
    const p = archiveViewPrefix
    withoutAuthorizer(() => {
      reader.exec(`
        drop table if exists temp.docs;
        drop view if exists temp.notifications;
        drop view if exists temp.${p}notifications;
        drop view if exists temp.exchanges;
        drop view if exists temp.${p}exchanges;
        drop view if exists temp.threads;
        drop view if exists temp.${p}threads;
        drop view if exists temp.watched;
        drop view if exists temp.${p}watched;
        drop view if exists temp.task_state;
        drop view if exists temp.${p}task_state;
        drop view if exists temp.task_runs;
        drop view if exists temp.${p}task_runs;
        drop view if exists temp.run_rows;
        drop view if exists temp.${p}run_rows;
        drop view if exists temp.runs;
        drop view if exists temp.${p}runs;
      `)
    })
    tempScopeActive = false
    tempDocsBuilt = false
    tempDocsDirty = false
  }

  const ensureTempDocs = (sql: string): void => {
    if (!tempScopeActive || !/\bdocs\b/i.test(sql)) return
    if (tempDocsBuilt && !tempDocsDirty) return
    const p = archiveViewPrefix
    withoutAuthorizer(() => {
      if (!tempDocsBuilt) {
        reader.exec('create virtual table if not exists temp.docs using fts5(text);')
        tempDocsBuilt = true
      }
      reader.exec(`
        delete from temp.docs;
        insert into temp.docs(rowid, text) select id, text from temp.${p}runs where text is not null;
      `)
    })
    tempDocsDirty = false
  }

  const activeSourcesOf = (): string[] => (readActiveSources.all() as { source: string }[]).map((row) => row.source)
  const insertRun = db.prepare(
    'insert into runs (source, args, args_hash, workspace, fetched_at, row_count, meta, text, error) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const insertRow = db.prepare('insert into run_rows (run_id, idx, data) values (?, ?, ?)')
  // External content: `docs` indexes `runs.text` and stores no second copy, so a count over it
  // would count `runs`. Anything that wants the number of documents counts the text itself.
  const insertDoc = db.prepare('insert into docs (rowid, text) values (?, ?)')
  const replaceDatasetRuns = db.prepare(
    'delete from runs where source = ? and args_hash = ? and row_count > 0 and id != ?',
  )
  const replaceFailedRuns = db.prepare(
    'delete from runs where source = ? and args_hash = ? and error is not null and id != ?',
  )
  const trimCallRuns = db.prepare(
    `delete from runs where source = ? and args_hash = ? and row_count = 0 and id not in (select id from runs where source = ? and args_hash = ? order by fetched_at desc, id desc limit ${RUNS_PER_CALL_MAX})`,
  )
  const trimSourceRuns = db.prepare(
    `delete from runs where source = ? and id not in (select id from runs where source = ? order by fetched_at desc, id desc limit ${RUNS_PER_SOURCE_MAX})`,
  )
  const insertUsage = db.prepare(
    'insert into usage (day, at, origin, provider, model, input, output, rounds) values (?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const insertWatched = db.prepare('insert into watched (task, at, hash, text) values (?, ?, ?, ?)')
  const readWatched = db.prepare(
    'select task, at, hash, text from watched where task = ? order by at desc, id desc limit 1',
  )
  const trimWatched = db.prepare(
    'delete from watched where task = ? and id not in (select id from watched where task = ? order by at desc, id desc limit 20)',
  )
  const writeThread = db.prepare(
    'insert into threads (chat, at, model, turns) values (?, ?, ?, ?) on conflict(chat) do update set at = excluded.at, model = excluded.model, turns = excluded.turns',
  )
  const readThread = db.prepare('select at, model, turns from threads where chat = ?')
  const readThreads = db.prepare('select chat, at, model, turns from threads')
  const deleteThread = db.prepare('delete from threads where chat = ?')
  const deleteExchanges = db.prepare('delete from exchanges where chat = ?')
  const insertExchange = db.prepare(
    'insert into exchanges (chat, at, question, answer, task, welcome, citations, steps, error) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const readExchanges = db.prepare(
    'select id, at, question, answer, task, welcome, citations, steps, error from exchanges where chat = ? and id < ? order by id desc limit ?',
  )
  const readCentralExchanges = db.prepare(
    "select id, at, question, answer, task, welcome, citations, steps, error from exchanges where chat = 'central' or chat not like '%/%' order by at asc, id asc",
  )
  const deleteCentralExchanges = db.prepare("delete from exchanges where chat = 'central' or chat not like '%/%'")
  const deleteLegacyCentralThreads = db.prepare(
    "delete from threads where chat != 'central' and chat != 'sessions:log' and chat not like '%/%'",
  )
  interface ExchangeRow {
    id: number
    at: number
    question: string
    answer: string
    task: string | null
    welcome: number
    citations: string | null
    steps: string | null
    error: string | null
  }
  const toExchange = (row: ExchangeRow): Exchange => ({
    id: row.id,
    at: row.at,
    question: row.question,
    answer: row.answer,
    ...(row.task === null ? {} : { task: row.task }),
    ...(row.welcome === 1 ? { welcome: true as const } : {}),
    ...(row.citations === null ? {} : { citations: JSON.parse(row.citations) as Exchange['citations'] }),
    ...(row.steps === null ? {} : { steps: JSON.parse(row.steps) as string[] }),
    ...(row.error === null ? {} : { error: row.error }),
  })
  const insertNotification = db.prepare('insert into notifications (at, source, text) values (?, ?, ?)')
  const readNotifications = db.prepare(
    'select id, at, source, text, read from notifications order by at desc, id desc limit ?',
  )
  const countUnreadRow = db.prepare('select count(*) n from notifications where read = 0')
  const countUnread = (): number => (countUnreadRow.get() as { n: number }).n
  const readUsage = db.prepare(
    'select origin, sum(input) input, sum(output) output, count(*) runs from usage where day = ? group by origin order by origin',
  )
  const readLatestNonTaskExchange = db.prepare('select max(id) id from exchanges where chat = ? and task is null')
  const insertTaskRun = db.prepare(
    'insert into task_runs (task_id, at, ms, ok, status, changed, observed_rooms, result, citations, steps, error, input_tokens, output_tokens) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const trimTaskRuns = db.prepare(
    `delete from task_runs where task_id = ? and id not in (select id from task_runs where task_id = ? order by id desc limit ${TASK_RUNS_PER_TASK_MAX})`,
  )
  const readTaskRuns = db.prepare(
    `select id, task_id, at, ms, ok, status, changed, observed_rooms, result, citations, steps, error, input_tokens, output_tokens
     from task_runs
     where (? is null or task_id = ?)
       and task_id not in (select id from temp._archived_tasks)
       and id < ?
       and (? = 1 or status != 'unchanged')
       and (? = 0 or ok = 0)
     order by id desc
     limit ?`,
  )
  const readTaskState = db.prepare(
    'select task_id, updated_at, note, last_read_at, last_alert_hash, last_model_at from task_state where task_id = ?',
  )
  const upsertTaskState = db.prepare(
    `insert into task_state (task_id, updated_at, note, last_read_at, last_alert_hash, last_model_at)
     values (?, ?, ?, ?, ?, ?)
     on conflict(task_id) do update set
       updated_at = excluded.updated_at,
       note = excluded.note,
       last_read_at = excluded.last_read_at,
       last_alert_hash = excluded.last_alert_hash,
       last_model_at = excluded.last_model_at`,
  )
  const markTaskReadStmt = db.prepare(
    `insert into task_state (task_id, updated_at, note, last_read_at, last_alert_hash, last_model_at)
     values (?, ?, '', ?, null, null)
     on conflict(task_id) do update set
       updated_at = excluded.updated_at,
       last_read_at = max(task_state.last_read_at, excluded.last_read_at)`,
  )
  const readTaskUnread = db.prepare(
    `select r.task_id, count(*) n
     from task_runs r
     left join task_state s on s.task_id = r.task_id
     where r.task_id not in (select id from temp._archived_tasks)
       and r.status not in ('unchanged', 'skipped')
       and (r.ok = 0 or trim(r.result) != '')
       and r.at > coalesce(s.last_read_at, 0)
     group by r.task_id`,
  )
  const deleteTaskRuns = db.prepare('delete from task_runs where task_id = ?')
  const deleteTaskState = db.prepare('delete from task_state where task_id = ?')
  const deleteWatched = db.prepare('delete from watched where task = ?')

  interface TaskRunRow {
    id: number
    task_id: string
    at: number
    ms: number
    ok: number
    status: string
    changed: number
    observed_rooms: string
    result: string
    citations: string | null
    steps: string | null
    error: string | null
    input_tokens: number
    output_tokens: number
  }
  interface TaskStateRow {
    task_id: string
    updated_at: number
    note: string
    last_read_at: number
    last_alert_hash: string | null
    last_model_at: number | null
  }
  const toTaskRun = (row: TaskRunRow): StoredTaskRun => ({
    id: row.id,
    taskId: row.task_id,
    at: row.at,
    ms: row.ms,
    ok: row.ok === 1,
    status: row.status as TaskRunStatus,
    changed: row.changed === 1,
    observedRooms: JSON.parse(row.observed_rooms) as string[],
    result: row.result,
    ...(row.citations === null ? {} : { citations: JSON.parse(row.citations) as Citation[] }),
    ...(row.steps === null ? {} : { steps: JSON.parse(row.steps) as string[] }),
    ...(row.error === null ? {} : { error: row.error }),
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
  })
  const toTaskState = (row: TaskStateRow): TaskMemoryState => ({
    taskId: row.task_id,
    updatedAt: row.updated_at,
    note: row.note,
    lastReadAt: row.last_read_at,
    lastAlertHash: row.last_alert_hash,
    lastModelAt: row.last_model_at,
  })
  const unreadCountsOf = (): Record<string, number> => {
    const out: Record<string, number> = {}
    for (const row of readTaskUnread.all() as { task_id: string; n: number }[]) {
      if (row.n > 0) out[row.task_id] = row.n
    }
    return out
  }

  return {
    record(run) {
      const rows = run.rows ?? []
      // One transaction, so a run is in the file whole or not at all.
      db.exec('begin')
      try {
        const result = insertRun.run(
          run.source,
          run.args,
          run.argsHash,
          run.workspace,
          run.fetchedAt,
          rows.length,
          run.meta ? JSON.stringify(run.meta) : null,
          run.text,
          run.error,
        )
        const id = Number(result.lastInsertRowid)
        for (const [idx, row] of rows.entries()) insertRow.run(id, idx, JSON.stringify(row))
        // Only text worth searching goes in the index; an empty answer would be a row of nothing.
        if (run.text) insertDoc.run(id, run.text)
        // A fresh dataset run for the same call supersedes earlier dataset rows for that call; a
        // failed or prose-only run keeps the last dataset intact. Earlier failed runs for the same
        // call are replaced by a newer failure and cleared once the call succeeds, so consecutive
        // errors during an outage cannot pile up or crowd out valid runs.
        if (rows.length > 0 && !run.error) replaceDatasetRuns.run(run.source, run.argsHash, id)
        if (rows.length > 0 || Boolean(run.text) || Boolean(run.error)) {
          replaceFailedRuns.run(run.source, run.argsHash, id)
        }
        trimCallRuns.run(run.source, run.argsHash, run.source, run.argsHash)
        trimSourceRuns.run(run.source, run.source)
        db.exec('commit')
        if (tempScopeActive && run.text !== null) tempDocsDirty = true
        return id
      } catch (error) {
        db.exec('rollback')
        throw error
      }
    },

    saveThread(chat, thread) {
      writeThread.run(chat, thread.at, thread.model, thread.turns)
    },

    loadThread(chat) {
      const row = readThread.get(chat) as StoredThread | undefined
      return row ? { at: row.at, model: row.model, turns: row.turns } : null
    },

    allThreads() {
      const rows = readThreads.all() as unknown as (StoredThread & { chat: string })[]
      const out: Record<string, StoredThread> = {}
      for (const row of rows) out[row.chat] = { at: row.at, model: row.model, turns: row.turns }
      return out
    },

    clearThread(chat) {
      deleteThread.run(chat)
    },

    forgetChat(chat) {
      deleteThread.run(chat)
      deleteExchanges.run(chat)
    },

    fileExchange(chat, at, { question, answer, task, welcome, citations, steps, error }) {
      const result = insertExchange.run(
        chat,
        at,
        question,
        answer,
        task ?? null,
        welcome ? 1 : 0,
        citations?.length ? JSON.stringify(citations) : null,
        steps?.length ? JSON.stringify(steps) : null,
        error ?? null,
      )
      return Number(result.lastInsertRowid)
    },

    exchanges(chat, limit, before) {
      const take = Math.max(1, Math.min(limit, EXCHANGES_MAX))
      const rows = readExchanges.all(chat, before ?? Number.MAX_SAFE_INTEGER, take) as unknown as ExchangeRow[]
      // Read newest first, since the limit is of the end; handed back in the order they were said. A
      // mark an exchange does not have is left out, as it is on one read off a thread.
      return rows.reverse().map(toExchange)
    },

    centralExchanges() {
      const rows = readCentralExchanges.all() as unknown as ExchangeRow[]
      return rows.map(toExchange)
    },

    clearCentralExchanges() {
      deleteCentralExchanges.run()
      deleteLegacyCentralThreads.run()
    },

    notify(at, source, text) {
      insertNotification.run(at, source, text)
      return { unread: countUnread() }
    },

    notifications(limit) {
      // The column is 0 or 1; the shape a caller reads is a boolean.
      const rows = readNotifications.all(Math.max(1, Math.min(limit, 1000))) as unknown as {
        id: number
        at: number
        source: string
        text: string
        read: number
      }[]
      return rows.map((row) => ({ id: row.id, at: row.at, source: row.source, text: row.text, read: row.read === 1 }))
    },

    markRead(ids) {
      if (ids.length === 0) db.exec('update notifications set read = 1 where read = 0')
      else {
        const one = db.prepare('update notifications set read = 1 where id = ?')
        for (const id of ids) one.run(id)
      }
      return { unread: countUnread() }
    },

    unread: () => countUnread(),

    watch(seen) {
      const previous = (readWatched.get(seen.task) as (Observation & { hash: string }) | undefined) ?? null
      insertWatched.run(seen.task, seen.at, hashOf(seen.text), seen.text)
      // Two are enough to compare; the rest is history nobody reads, and a watch on a short
      // interval would fill the file with it.
      trimWatched.run(seen.task, seen.task)
      return { previous: previous ? { ...previous } : null }
    },

    readWatch(task) {
      const row = readWatched.get(task) as (Observation & { hash: string }) | undefined
      return row ? { task: row.task, at: row.at, text: row.text } : null
    },

    commitWatch(seen) {
      insertWatched.run(seen.task, seen.at, hashOf(seen.text), seen.text)
      trimWatched.run(seen.task, seen.task)
    },

    recordTaskRun(run) {
      const result = insertTaskRun.run(
        run.taskId,
        run.at,
        Math.max(0, Math.round(run.ms)),
        run.ok ? 1 : 0,
        run.status,
        run.changed ? 1 : 0,
        JSON.stringify(run.observedRooms ?? []),
        run.result,
        run.citations?.length ? JSON.stringify(run.citations) : null,
        run.steps?.length ? JSON.stringify(run.steps) : null,
        run.error ?? null,
        Math.max(0, Math.round(run.inputTokens)),
        Math.max(0, Math.round(run.outputTokens)),
      )
      trimTaskRuns.run(run.taskId, run.taskId)
      return Number(result.lastInsertRowid)
    },

    taskRuns(query = {}) {
      const taskId = query.taskId?.trim() || null
      const limit = Math.max(1, Math.min(Math.trunc(query.limit ?? 50), TASK_RUNS_READ_MAX))
      const before = query.before ?? Number.MAX_SAFE_INTEGER
      const includeUnchanged = query.includeUnchanged ? 1 : 0
      const onlyFailures = query.onlyFailures ? 1 : 0
      const rows = readTaskRuns.all(
        taskId,
        taskId,
        before,
        includeUnchanged,
        onlyFailures,
        limit,
      ) as unknown as TaskRunRow[]
      return rows.map(toTaskRun)
    },

    getTaskState(taskId) {
      if (archivedTasks.has(taskId)) return null
      const row = readTaskState.get(taskId) as TaskStateRow | undefined
      return row ? toTaskState(row) : null
    },

    saveTaskState(patch) {
      const existing = readTaskState.get(patch.taskId) as TaskStateRow | undefined
      const next: TaskMemoryState = {
        taskId: patch.taskId,
        updatedAt: patch.updatedAt,
        note: patch.note !== undefined ? normalizeTaskNote(patch.note) : (existing?.note ?? ''),
        lastReadAt: patch.lastReadAt !== undefined ? patch.lastReadAt : (existing?.last_read_at ?? 0),
        lastAlertHash: patch.lastAlertHash !== undefined ? patch.lastAlertHash : (existing?.last_alert_hash ?? null),
        lastModelAt: patch.lastModelAt !== undefined ? patch.lastModelAt : (existing?.last_model_at ?? null),
      }
      upsertTaskState.run(next.taskId, next.updatedAt, next.note, next.lastReadAt, next.lastAlertHash, next.lastModelAt)
      return next
    },

    clearTaskNote(taskId, updatedAt) {
      const existing = readTaskState.get(taskId) as TaskStateRow | undefined
      const next: TaskMemoryState = {
        taskId,
        updatedAt,
        note: '',
        lastReadAt: existing?.last_read_at ?? 0,
        lastAlertHash: existing?.last_alert_hash ?? null,
        lastModelAt: existing?.last_model_at ?? null,
      }
      upsertTaskState.run(next.taskId, next.updatedAt, next.note, next.lastReadAt, next.lastAlertHash, next.lastModelAt)
      return next
    },

    markTaskRead(taskId, readAt) {
      markTaskReadStmt.run(taskId, readAt, readAt)
      return unreadCountsOf()
    },

    taskUnreadCounts: () => unreadCountsOf(),

    forgetTask(taskId) {
      deleteTaskRuns.run(taskId)
      deleteTaskState.run(taskId)
      deleteWatched.run(taskId)
      deleteTaskNotificationsStmt.run(taskId, taskId)
    },

    forgetWorkspaceRuns(workspaceId) {
      db.exec('begin')
      try {
        const res = deleteWorkspaceRunsStmt.run(workspaceId)
        if (Number(res.changes) > 0) db.exec("insert into docs(docs) values('rebuild')")
        db.exec('commit')
        if (tempScopeActive && Number(res.changes) > 0) tempDocsDirty = true
      } catch (error) {
        db.exec('rollback')
        throw error
      }
    },

    setArchivedScope(scope) {
      const workspaces = Array.isArray(scope.workspaces) ? scope.workspaces : []
      const taskIds = Array.isArray(scope.taskIds) ? scope.taskIds : []
      const chats = Array.isArray(scope.chats) ? scope.chats : []

      archivedTasks.clear()
      for (const id of taskIds) archivedTasks.add(id)

      clearDbArchivedWorkspaces.run()
      for (const id of workspaces) insertDbArchivedWorkspace.run(id)
      clearDbArchivedTasks.run()
      for (const id of taskIds) insertDbArchivedTask.run(id)

      withoutAuthorizer(() => {
        clearReaderWorkspaces.run()
        for (const id of workspaces) insertReaderWorkspace.run(id)
        clearReaderTasks.run()
        for (const id of taskIds) insertReaderTask.run(id)
        clearReaderChats.run()
        for (const chat of chats) insertReaderChat.run(chat)
      })

      if (workspaces.length > 0 || taskIds.length > 0 || chats.length > 0) {
        enableReaderArchiveViews()
      } else {
        disableReaderArchiveViews()
      }
      return activeSourcesOf()
    },

    latestNonTaskExchangeId(chat) {
      const row = readLatestNonTaskExchange.get(chat) as { id: number | null } | undefined
      return row?.id ?? 0
    },

    recordUsage(usage) {
      insertUsage.run(
        usage.day,
        usage.at,
        usage.origin,
        usage.provider,
        usage.model,
        usage.input,
        usage.output,
        usage.rounds,
      )
    },

    usage(day) {
      // Spread: a row from node:sqlite has a null prototype, which surprises anything that reads it
      // as an ordinary object.
      return (readUsage.all(day) as { origin: string; input: number; output: number; runs: number }[]).map((row) => ({
        ...row,
      }))
    },

    query({ sql, limit }) {
      const refusal = checkQuery(sql)
      if (refusal) throw new Error(refusal)
      ensureTempDocs(sql)
      const take = Math.min(Math.max(1, Math.trunc(limit ?? QUERY_LIMIT_DEFAULT)), QUERY_LIMIT_MAX)
      const statement = reader.prepare(sql)
      statement.setReadBigInts(false)
      return read(statement, take)
    },

    stats() {
      const counts = db
        .prepare(
          'select (select count(*) from runs) runs, (select count(*) from run_rows) rows, (select count(*) from runs where text is not null) docs, (select min(fetched_at) from runs) oldest',
        )
        .get() as { runs: number; rows: number; docs: number; oldest: number | null }
      const sources = (
        db.prepare('select distinct source from runs order by source').all() as { source: string }[]
      ).map((row) => row.source)
      return { path: file, bytes: sizeOf(file), ...counts, sources, activeSources: activeSourcesOf() }
    },

    compact() {
      db.exec('vacuum')
    },

    close() {
      reader.close()
      db.close()
    },
  }
}

/**
 * The rows of one statement, as columns and tuples: as many as were asked for, each one whole. A row
 * is never cut short or left out for what it holds; a statement that matched more than were asked for
 * says so, and the rest are asked for with an offset.
 */
function read(statement: StatementSync, take: number): QueryResult {
  const found = statement.all() as Record<string, unknown>[]
  const columns = found.length > 0 ? Object.keys(found[0]!) : []
  const rows = found.slice(0, take).map((row) => columns.map((column) => row[column] ?? null))
  return { columns, rows, rowCount: rows.length, truncated: found.length > take }
}

/** Makes the file on the first open, and refuses one a newer app wrote. */
function migrate(db: DatabaseSync): void {
  const { user_version: found } = db.prepare('pragma user_version').get() as { user_version: number }
  if (found === VERSION) return
  if (found > VERSION) throw new StoreVersionError(`The store was written by a newer version of Jaspers (v${found}).`)
  if (found === 0) {
    // A new file is made whole; the steps below are for one that already exists.
    db.exec(SCHEMA)
  } else {
    // Each step is from the version before it, so an old file walks forward one at a time. Each is
    // written to survive being run twice, since a crash between the change and the stamp below would
    // otherwise leave a file that no version can open.
    if (found < 2) db.exec(USAGE)
    if (found < 3) db.exec(WATCHED)
    if (found < 4) db.exec(NOTIFICATIONS)
    if (found < 5) db.exec(THREADS)
    if (found < 6) db.exec(EXCHANGES)
    if (found < 7) addSession(db)
    if (found < 8) toEight(db)
    if (found < 9) {
      db.exec(TASK_RUNS)
      db.exec(TASK_STATE)
    }
  }
  db.exec(`pragma user_version = ${VERSION}`)
}

/**
 * Ensures an existing store has the `runs`/`run_rows` expression indexes, FTS5 delete trigger, and
 * bounded run history without changing `user_version`. When excess runs need trimming, drops the
 * secondary `run_rows` indexes and FTS delete trigger first, trims inside one transaction, and
 * rebuilds the `docs` index before ensuring the indexes exist on the surviving rows.
 */
function prepareRuns(db: DatabaseSync): void {
  const needsTrim = db
    .prepare(
      `
      select 1 from (
        select row_number() over (partition by source, args_hash order by fetched_at desc, id desc) as dataset_rn
        from runs
        where row_count > 0
      ) where dataset_rn > 1
      union all
      select 1 from (
        select error,
               row_count,
               row_number() over (partition by source, args_hash order by fetched_at desc, id desc) as call_rn,
               row_number() over (partition by source order by fetched_at desc, id desc) as source_rn
        from runs
      ) where (error is not null and call_rn > 1) or (row_count = 0 and call_rn > ${RUNS_PER_CALL_MAX}) or source_rn > ${RUNS_PER_SOURCE_MAX}
      limit 1
      `,
    )
    .get()
  if (needsTrim) {
    db.exec(`
      begin;
      drop trigger if exists runs_docs_delete;
      drop index if exists run_rows_symbol;
      drop index if exists run_rows_ticker;
      drop index if exists run_rows_coalesce_sym;
      drop index if exists run_rows_date;
      delete from runs
      where row_count > 0
        and id not in (
          select id from (
            select id, row_number() over (partition by source, args_hash order by fetched_at desc, id desc) as rn
            from runs
            where row_count > 0
          ) where rn = 1
        );
      delete from runs
      where error is not null
        and id in (
          select id from (
            select id, error, row_number() over (partition by source, args_hash order by fetched_at desc, id desc) as rn
            from runs
          ) where error is not null and rn > 1
        );
      delete from runs
      where row_count = 0
        and id in (
          select id from (
            select id, row_number() over (partition by source, args_hash order by fetched_at desc, id desc) as rn
            from runs
          ) where rn > ${RUNS_PER_CALL_MAX}
        );
      delete from runs
      where id in (
        select id from (
          select id, row_number() over (partition by source order by fetched_at desc, id desc) as rn
          from runs
        ) where rn > ${RUNS_PER_SOURCE_MAX}
      );
      insert into docs(docs) values('rebuild');
      commit;
    `)
  }
  db.exec(RUN_INDEXES)
}

/** What is written beside an observation, so two runs can be told apart without reading both. */
function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** The store and the two files WAL keeps beside it, readable and writable by their owner alone. */
function restrict(file: string): void {
  for (const name of [file, `${file}-wal`, `${file}-shm`]) {
    try {
      chmodSync(name, 0o600)
    } catch {
      // Not there yet, or a filesystem with no modes; the folder is 0700 either way.
    }
  }
}

/** The file and everything WAL keeps beside it, since that is what the folder costs. */
function sizeOf(file: string): number {
  return [file, `${file}-wal`, `${file}-shm`].reduce((total, name) => {
    try {
      return total + statSync(name).size
    } catch {
      return total
    }
  }, 0)
}
