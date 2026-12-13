# Plan: bug fixes, refactors and Drizzle v1 RC alignment

Reference: Drizzle docs repo `main` (`1.0.0-rc.5`), `src/content/docs/sqlite/*`.
Current version: `0.5.0`.

## Compatibility policy

- Phases 0–4 are **additive**: old forms keep working, marked `@deprecated` in JSDoc, removed in the next major.
- Phase 5 is the only breaking redesign and needs an explicit go/no-go decision.
- Every phase ships as its own release; `bun test` and `bun run build` must be green, plus `tsc --noEmit`.

---

## Phase 0 — Bug fixes (patch)

Status: **done** (0.2 → option A).

### 0.1 Broken package entry points — done
`package.json` points `main`, `types`, `exports.require` at `dist/index.js` / `dist/index.d.ts`; tsdown emits `index.cjs`, `index.mjs`, `index.d.cts`, `index.d.mts`.

- Set `main: ./dist/index.cjs`, `module: ./dist/index.mjs`, `types: ./dist/index.d.cts`.
- `exports["."]`: `import: { types: ./dist/index.d.mts, default: ./dist/index.mjs }`, `require: { types: ./dist/index.d.cts, default: ./dist/index.cjs }`.
- Acceptance: `bun pm pack` then, in a scratch dir, `require()` and `import` both resolve and `tsc` resolves types under `moduleResolution: node16` and `bundler`.

### 0.2 Transactions are not connection-bound
`TauriORM.transaction` issues `BEGIN` / queries / `COMMIT` as independent `db.execute` calls. plugin-sql uses an sqlx pool, so statements may run on different connections.

#### Spike findings (plugin-sql 2.7.0, sqlx 0.9.1)

Source (`plugins/sql/src/wrapper.rs`): SQLite opens `Pool::connect(db_url)` with default `PoolOptions` (**max 10 connections**). Every JS `execute`/`select` call does its own `pool.execute(query)` / `pool.fetch_all(query)`, i.e. acquires any idle connection. No JS API, `LoadOptions` field, or SQLite URL parameter sets the pool size or pins a connection. Upstream issue [#886](https://github.com/tauri-apps/plugins-workspace/issues/886) ("rollback doesn't take place") is still open.

A Rust repro that calls sqlx exactly like the plugin does (file DB, one `pool.execute` per call):

| Scenario | Result |
|---|---|
| `BEGIN` / `INSERT` / `INSERT` / `ROLLBACK` as 4 calls, fully sequential, pool size 1 before start | `ROLLBACK` → `cannot rollback - no transaction is active`; both rows persist; next write → `database is locked` (a connection is left holding an open transaction) |
| Same after earlier concurrent queries (pool size 4) | Identical |
| `BEGIN; INSERT ?; INSERT ?; COMMIT` as **one** call with binds | Commits atomically (binds spread across statements correctly) |
| Same one-call batch failing mid-way (UNIQUE violation) | Error returned, but the connection is left **inside the open transaction**; a later write that lands on it "succeeds" and is then silently lost when that transaction is rolled back |
| One-call batch using `INSERT OR ROLLBACK` | Atomic, no dangling transaction, but only covers UNIQUE / NOT NULL / CHECK / PK conflicts (not FK violations, triggers, `SQLITE_BUSY`) |

Conclusions:
1. The current `transaction()` is **actively harmful** on real plugin-sql: rollback doesn't happen, and it can leave a pooled connection holding the write lock (`database is locked` for later writes). The test suite misses this because `MockDatabase` is a single `bun:sqlite` connection.
2. A JS-side queue/mutex does **not** help: the repro is fully sequential and still fails.
3. A one-call `BEGIN…COMMIT` batch is only safe if no statement can fail; otherwise it poisons a pooled connection. It is not a safe general `batch()`.
4. A correct fix needs Rust-side code: either a sqlx `pool.begin()` per batch (atomic `batch([...])`, Drizzle-style), or a connection held per transaction id across IPC calls (interactive `transaction(async tx => …)`).

#### Options — **chose A**, with `transaction()` throwing on stock plugin-sql now
- **A. Fail fast + pluggable executor.** `transaction()` throws a clear error on a stock plugin-sql `Database`; works when the `DatabaseLike` passed to `TauriORM` provides connection-bound `transaction`/`batch` hooks. Docs ship a reference Rust command using `tauri_plugin_sql::DbInstances` + `pool.begin()`.
- **B. Companion Tauri plugin** (`tauri-plugin-sqlite-orm`) in this repo: commands `batch`, `tx_begin`/`tx_execute`/`tx_select`/`tx_commit`/`tx_rollback` holding a `Transaction` per id (with timeout cleanup); ORM uses it when installed and fails fast otherwise.
- **C. Upstream PR** to plugin-sql adding transactions (#886); ORM fails fast until a release lands.

#### Implemented
- `DatabaseLike` gains optional `acquire(): Promise<PinnedConnection>` and `batch(statements)` (`src/dialect.ts`).
- `orm.transaction(cb, { behavior? })` throws `TransactionNotSupportedError` without `acquire()`, before sending SQL. With it: `BEGIN [behavior]` on the pinned connection, `tx` is a separate `TauriORM` bound to that connection, nested `tx.transaction()` uses `SAVEPOINT sp_n`, rollback failures don't mask the original error, `release()` always runs.
- `tx.rollback()` throws `TransactionRollbackError`; `transaction()` rolls back and rethrows it (Drizzle behavior).
- `orm.batch([insert/update/delete builders])` → `db.batch()`; keeps the missing-WHERE guard (`assertWhereClause()` shared with `execute()`).
- `docs/6.advanced-topics/3.transactions.md`: the plugin-sql limitation, the reference `sql_batch` Rust command (`DbInstances` + `pool.begin()`, same bind rules as the plugin), the JS wiring, and the `acquire()` contract.
- Verified: the Rust command compiles against tauri 2 + tauri-plugin-sql 2.7.0 + sqlx 0.9.1; its batch logic was tested on a real file DB through an sqlx pool (success commits; mid-batch failure leaves nothing behind; later writes persist). JS tests: commit, rollback, `tx.rollback()`, savepoint rollback, stock DB throws without sending SQL, batch success, batch all-or-nothing, batch WHERE guard.
- Not provided: a reference `acquire()` implementation for plugin-sql (needs connection-holding Rust commands, i.e. option B).

### 0.3 No-op `alias()` and `SQLiteColumn.as()` — done (deleted)
Both return their input unchanged ("placeholder"). Deleted both: self-joins already work through `leftJoin/innerJoin(table, on, alias)` plus the operators' `alias` argument (0.4). A real `alias()` belongs with Phase 5's selection objects.

### 0.4 Unqualified column refs in operators — done
Also fixed: `orderBy(desc(col))` emitted `ORDER BY "col" DESC asc` (syntax error); `orderBy` now only appends a direction to an expression when one is passed, and qualifies plain columns. Tests in `tests/relations.test.ts` ("Column qualification", "operator alias argument").

Found, not fixed (pre-existing; Phase 5 territory): manual-join rows come back with literal-quoted keys (`"\"p.title\""`) and undeserialized values (booleans as `0/1`); `docs/5.querying-data/1.selecting-data.md` shows `orderBy(col, 'DESC')`, but the type is `'asc' | 'desc'`.

`asc`, `desc`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike`, `startsWith`, `endsWith`, `contains`, `isNull`, `isNotNull`, `inArray`, `notIn`, `between`, `*Subquery` emit bare column names; only `eq`/`ne` accept `tableAlias`.

- Add one shared `colRef(column, alias?)` in `operators.ts` that qualifies with `alias ?? column.__table._.name`; use it in every operator and in `asc`/`desc`.
- Test: `where(gt(posts.id, 1))` on a query that also includes `users` no longer errors with "ambiguous column".

### 0.5 TypeScript 6 `types` default — done
`src/errors.ts` fails `tsc` because TS 6 defaults `types` to `[]`.

- Add `"types": ["node"]` to `tsconfig.json`.
- Acceptance: `tsc --noEmit` clean.

---

## Phase 1 — Schema DX (minor, `0.6.0`)

Status: **done**. Tests: `tests/schema-dx.test.ts` (runtime + type assertions checked by `tsc -p tests`).

Notes from implementation:
- `sqliteTable` **clones** every column. Without that, a column object shared between tables (a spread `...timestamps` bundle) got its `__table` overwritten by the last table, so Phase 0's table-qualified refs pointed at the wrong table. Side effect: a column held in a variable outside its table (`const c = integer(); sqliteTable('t', { c }); references(() => c)`) isn't the table's column; reference `t.c` instead.
- Migration diffing now uses `PRAGMA table_xinfo`: `table_info` omits generated columns, so they'd be re-added on every run. Generated-ness changes recreate the table; virtual generated columns are added with `ALTER TABLE`, stored ones (and `sql` defaults, which may be non-constant) recreate.
- Schema SQL can't hold bound parameters. (Superseded in Phase 2: values and columns interpolated into schema SQL are now inlined.) Making columns interpolatable in *query* `sql` (Drizzle's `sql\`${users.name}\``) needs columns to implement Kysely's `Expression`, which collides with the builders' `isExpression` checks: deferred to Phase 5.
- Schema signatures only gain fields (`gen`, `uq`) for columns that use them, so existing apps aren't flagged dirty.
- Also fixed: inserting a single row of only defaults (`values({})`) emitted `() VALUES ()`; it now emits `DEFAULT VALUES`.
- `ExtractColumnType` reads `T['_']` fields instead of positional `infer`; the duplicate `ExtractInsertColumnType` is gone and `InferInsertModel` lives in `types.ts`.
- Added `@types/bun`, `tests/tsconfig.json` and a `typecheck` script (`tsc --noEmit && tsc -p tests`); tests had never been type-checked.

### 1.1 Columns as table properties (`users.id`)
- `sqliteTable` returns `Table<TColumns, TName> & TColumns`; assign each column onto the table instance.
- Move `relations` under `_` (`table._.relations`) so only `_` is reserved; throw in `sqliteTable` if a column key is `_`.
- `references(() => users.id)` and every operator then work without `._.columns`.
- Update README, `docs/`, test helpers to the new form; keep `._.columns` working.

### 1.2 Optional column names
- Builders accept `integer()`, `text({ mode: 'json' })` etc. (name arg optional, options may be first arg).
- `sqliteTable` fills empty `_.name` from the object key.
- Add `snakeCase.table(name, cols)` / `camelCase.table(...)` that derive DB names from keys.
- Type test: `typeof users.$inferSelect` keys unchanged.

### 1.3 Drizzle-style modifiers
- `primaryKey({ autoIncrement: true })`; keep `.autoincrement()` deprecated.
- `.default(sql\`(CURRENT_TIMESTAMP)\`)`: accept Kysely `Expression`; `buildColumnDefinition` emits it raw; `normalizeColumn` signature includes the compiled SQL.
- `.generatedAlwaysAs(sql\`...\`, { mode: 'virtual' | 'stored' })`; generated columns excluded from `InferInsertModel` and from INSERT/UPDATE.
- `.unique(name?)`; `$default` / `$onUpdate` aliases for `$defaultFn` / `$onUpdateFn`.

### 1.4 Type helpers
- `table.$inferSelect` / `table.$inferInsert` (type-only properties, `declare readonly`).
- Export `getColumns`; mark `getTableColumns` deprecated.
- Export `InferInsertModel` from `types.ts` next to `InferSelectModel` (it currently lives in `orm.ts`).

---

## Phase 2 — Indexes and constraints (minor, `0.7.0`)

Status: **done** (including 2.x). Tests: `tests/constraints.test.ts`.

Notes from implementation:
- **Fixed a data-loss bug in table rebuilds.** With foreign keys on (sqlx turns them on for every plugin-sql connection), `DROP TABLE` runs an implicit `DELETE` that fires `ON DELETE` actions: rebuilding a parent table silently emptied `ON DELETE CASCADE` children (reproduced), and `NO ACTION` children made the rebuild fail halfway. The temporary copy of a self-referencing table is itself such a child. Now: tables nobody references rebuild as before; otherwise the rebuild runs on a pinned connection (`acquire()`) with `foreign_keys = OFF`, inside a transaction, with `foreign_key_check` on the affected tables before `COMMIT`. Without `acquire()` it throws `MigrationError` before touching that table. Tests fail when the guard is removed (checked by mutation).
- Diff rules: primary key (ordered, composite-aware), UNIQUE sets, foreign keys (column-level ones were never diffed before) via PRAGMAs; CHECK by exact clause text in `sqlite_master.sql` plus a CHECK count; indexes by exact `CREATE INDEX` text (SQLite stores it verbatim). Tables created by earlier versions (unquoted DDL) compare equal (tested).
- Indexes missing from the schema are only dropped with `performDestructiveActions`: before this phase the only way to get an index was by hand, so existing apps may rely on them.
- `checkMigration().changes` gains `indexesToCreate` / `indexesToDrop`.
- Schema SQL now inlines interpolated values (escaped literals) and columns (unqualified quoted names): `check('adult', sql\`${t.age} >= ${18}\`)` works as in Drizzle. Operators (`isNull(t.x)`) still emit table-qualified names, which break inside the `__new_<table>` copy; use `sql` in schema SQL.
- PRAGMAs use table-valued functions with bound names (`pragma_table_xinfo(?)`), and all generated DDL quotes identifiers.
- Not done: `checkMigration()` doesn't flag that a rebuild will need `acquire()`; it only shows up as an error from `migrate()`. `_schema_meta` (used by `migrateIfDirty`) is listed in `tablesToDrop` and dropped by `performDestructiveActions` (pre-existing).

- Third `sqliteTable` argument: `(t) => [ ... ]` returning an array of:
  `index(name).on(...cols).where(sql)`, `uniqueIndex(name).on(...)`, `unique(name?).on(...)`, `primaryKey({ columns, name? })`, `foreignKey({ columns, foreignColumns, name? }).onDelete(...)`, `check(name, sql)`.
- Stored on `table._.extra`.
- `migrate()` / `checkMigration()`:
  - CREATE TABLE emits table-level PK / UNIQUE / FK / CHECK.
  - Indexes: diff `PRAGMA index_list` (origin `c`) by name; `CREATE INDEX` / `DROP INDEX` without table recreation.
  - Constraint changes → table recreation (same as column changes today).
- Schema signature includes `extra`.
- Fix test schema: `postTags` gets `primaryKey({ columns: [t.postId, t.tagId] })`.
- Tests: composite PK enforced; index created and dropped across two `migrate()` runs without data loss; CHECK violation throws.

### 2.x Refactor riding along
- Extract `diffTable(table): TableDiff` used by both `checkMigration` and `migrate` (removes ~80 duplicated lines).
- Quote identifiers in all generated DDL/PRAGMA (`"name"`, escape `"`); `dropTable`, `renameTable`, `dropColumn`, `renameColumn` take user strings today.

---

## Phase 3 — Relations and relational queries (minor, `0.8.0`)

Status: **done**. Tests: `tests/relational-query.test.ts` (was `queries-v2.test.ts`; runtime + type assertions), `tests/relations-v2-unit.test.ts`.

Notes from implementation:
- **Deviation from 3.1:** `defineRelations` still attaches relations to the tables, because the deprecated `new TauriORM(db, schema)` form depends on it (compatibility policy). An ORM given `{ relations }` only uses those, so relations are per instance; the table attachment goes with the next major.
- Relations are resolved once, inside `defineRelations`: one() first (from/to or the single FK), then many() (from/to, else the reverse one() matched by `alias`, else the single FK). Ambiguity throws `RelationError` at definition time. The query-time reverse lookups in the select builder and the filter compiler are gone. Pairing across `defineRelationsPart` parts only works through FK inference.
- `OneRelation` / `ManyRelation` got a literal `kind`: with all-optional configs they became structurally identical, and many relations were typed as one.
- `src/queries-v2.ts` → `src/relational-query.ts` (`orm.query`, types) + `src/filters.ts` (object filter compiler, `EmptyFilter`, shared with relation `where`). `relationalQuery()` is gone (it was unexported).
- Behavior changes for experimental users: `RAW` gets column refs (`(t) => sql\`lower(${t.name})\``) instead of column objects; relation filters apply the relation's predefined `where`; nested/self relation filters get unique aliases (they shadowed the outer table before).
- Also fixed: tables with a composite `primaryKey()` (e.g. `post_tags` since Phase 2) came back as raw rows from `.include()`, because grouping looked only at column-level PKs; relation-row dedupe compared DB column names with TS-keyed rows, collapsing rows whenever a PK's key differs from its column name; `applyIncludes` ran once per terminal call, so `paginate()` (count + all) duplicated the joins.
- Not done: ordering by relations (`{ posts: 'desc(count)' }`), `extras` on relations, typed `with` results for the deprecated constructor form. With `with` + `limit`, `orderBy` sits inside the `_base` subquery; SQLite keeps that order in practice, but SQL doesn't guarantee it (pre-existing).

### 3.1 Relations as a value, not a side effect
- `defineRelations` returns a relations object without mutating tables.
- `new TauriORM(db, { schema, relations })`; keep `new TauriORM(db, schema)` + side-effect behavior deprecated for one major.
- `defineRelationsPart` results merged via spread: `{ ...relations, ...part }`.
- Builders read relations from the ORM instance, not `table.relations`.

### 3.2 Relation definition parity
- `r.many.posts()` / `r.one.users()` without `from`/`to`: infer from the single FK between the tables, or from the reverse relation; throw a clear error when ambiguous (suggest `alias`).
- Relation `where` accepts an object filter (`{ published: true }`) compiled with the RQB filter compiler; keep the `(alias) => Condition` callback deprecated.

### 3.3 Promote `queries-v2.ts` to `orm.query`
- `orm.query.<table>.findMany / findFirst`, typed from `relations`.
- Rename filter operators to Drizzle's: `in`, `notIn`, `notLike` (keep `inArray`, `notInArray` as aliases for now).
- Explicit `undefined` in `where` throws; export `EmptyFilter` to skip a key. `posts: true | false` = has some / has none.
- `orderBy` accepts object form and `(t, { asc, desc }) => [...]`; relation ordering `{ posts: 'desc(count)' }` is optional stretch.
- `extras: { lowerName: (t, { sql }) => sql\`lower(...)\` }`.
- `orm.$count(table, where?)`.
- Export from `src/index.ts`; replace `docs/6.advanced-topics/11.relational-queries-experimental.md` with a stable page.

### 3.4 Collapse the two relation engines
- `.select().include()` becomes a thin wrapper over the same join/assembly code that `orm.query` uses; dedupe the three `parentRef` closures in `builders/select.ts`.
- Deprecate `.include()` in favor of `orm.query`.
- Existing `relations*.test.ts` and `queries-v2.test.ts` must pass unchanged (except deprecation warnings).

---

## Phase 4 — Core builder parity (minor, `0.9.0`, all additive)

Status: **done**. Tests: `tests/builder-parity.test.ts`.

Notes from implementation:
- **`UPDATE/DELETE … LIMIT` is not native.** Bun's SQLite accepts it, but the SQLite bundled with plugin-sql (libsqlite3-sys 0.40, SQLite 3.54.1) is built without `SQLITE_ENABLE_UPDATE_DELETE_LIMIT`, so native `LIMIT` would pass the tests and fail in Tauri. Both builders emit `WHERE rowid IN (SELECT rowid … ORDER BY … LIMIT n)`; a test asserts the generated SQL. Without a limit, `orderBy` is dropped (it can't change which rows are affected).
- **Prepared queries:** `sql.placeholder(name)` (our `sql` = Kysely's tag plus `placeholder`). A placeholder compared with or assigned to a column becomes a `DeferredParam` that serializes its value like that column at `execute()`. `$defaultFn` / `$onUpdateFn` became deferred too, so prepared inserts/updates get fresh values on every run. Every builder now builds one Kysely query (`buildQuery()`) shared by `execute`, `toSQL` and `prepare`, which removed insert's duplicated conflict logic.
- **Fixed: CTEs never worked.** `WithQueryBuilder.applyWith` was never called, so `$with()` queries ran without the `WITH` clause. Builders now take a query creator (with CTEs attached) separate from the executor. CTE columns get plain names: with the `"table.col"` projection aliases, `SELECT id FROM cte` silently bound to the outer query's column.
- **Fixed: `count()` / `paginate()` with includes.** `count()` applied the relation joins and counted joined rows; `paginate()` decided the `_base` wrapping before its `limit`. `count`/`exists`/`pluck` now read the root table only.
- Operators accept a column as the value (`eq(posts.userId, users.id)`); `set()` / `values()` accept columns and `sql` (typed via `InsertData` / `UpdateData`, so `InferInsertModel` stays the plain row type).
- Views: `sqliteView` returns a `Table` with `_.view`; `migrate()` drops managed views before table changes and recreates them after (a view over a rebuilt table fails the rebuild's rename otherwise; tested). DDL value inlining now walks the whole node tree (`OperationNodeTransformer`), so view queries can have `WHERE` values.
- Not done: selecting *from* a CTE as a table; `count()` on a compound select; views/CTEs over joins or relations. The projection aliases keep their literal quote characters (`"users.name"` is the column name), which a compound `ORDER BY` has to match; cleaning that up belongs with Phase 5's selection objects.

- `.prepare()` with `sql.placeholder('name')` → `execute({ name })`; compiles once.
- `$dynamic()` (mostly typing; builders are already mutable).
- Set operations: `union`, `unionAll`, `intersect`, `except` (standalone and chained). No `intersectAll`/`exceptAll` (unsupported by SQLite).
- `UPDATE ... FROM`; `limit` / `orderBy` on update/delete.
- `insert(...).select(qb)`.
- `onConflictDoUpdate({ targetWhere, setWhere })`.
- `sqliteView(name).as(qb)` / `sqliteView(name, cols).as(sql)` / `.existing()`; `migrate()` creates/drops views.
- `rightJoin`, `fullJoin`, `crossJoin` (SQLite ≥ 3.39).

---

## Phase 5 — `select({...}).from()` (major, `1.0.0`)

Status: **done** (go). Tests: `tests/select.test.ts` (runtime + type assertions); all other tests and docs migrated; migration guide `docs/8.migrating-to-1.0.md`.

- `src/builders/select.ts`: `SelectBuilder` (`orm.select()` / `select(selection)` / `selectDistinct`) → `.from(t)` → `SelectQuery`. Selection fields: column, table, expression, nested object; leaves projected as positional `c0, c1, …` and reassembled (deserialized per column; `max/min` carry `mapWith`). Join nullability tracked at type level (columns branded `'~table'` by `sqliteTable`) and at runtime (nested group → `null` when all its columns come from missing outer-joined tables). `alias(table, name)` for self-joins.
- The old builder survives only as internal `src/builders/relational-select.ts` behind `orm.query`.
- Columns interpolated into query `sql` templates compile to qualified refs (`TauriQueryCompiler.visitValue`), without making columns Kysely `Expression`s.
- Removed: `select(table, cols)` (throws), `.include()`, `new TauriORM(db, schema)` (throws), `table._.relations`, relation `where` callbacks, filter `inArray`/`notInArray`, `getTableColumns`, `.autoincrement()`, `orm.rollback()` outside a transaction (throws).
- Hardening after review (tests: `tests/footguns.test.ts`): builders are thenable; `first()`/`paginate()` don't mutate the query; empty `or()` matches nothing and empty `and()` is `undefined` (where-guard applies); `eq/ne(col, null)` → `IS [NOT] NULL`; comparing to `undefined` throws; limit/offset validated (placeholders at bind time, relation-level too); ISO strings for timestamp columns; column refs via `sql.id` and `TauriQueryCompiler.visitSchemableIdentifier` (dots allowed in column and table names; tables have no schema); result assembly prototype-safe; nested-group nullability types recurse. Pre-existing `orm.query` bugs fixed: relation names with `_` were dropped (alias parsing → alias map), relation `columns` leaked primary keys, `findFirst({ columns, with })` lost the root's join column inside the `_base` subquery.
- Not done: a view's columns selected from a table keep that table's type brand, so a view outer-joined in `select()` isn't typed nullable (runtime is correct). `pluck` takes a column, not a key. A nested group of one outer-joined table whose selected columns are all NULL in an existing row is returned as `null` (same heuristic as Drizzle).

Original scope:

Drizzle: `db.select({ id: users.id, n: count() }).from(users).leftJoin(...)`; result types derived from the selection object, joined tables nullable.
This repo: `orm.select(users, ['id'])`, joins return flat `"alias.col"` keys.

- New `SelectBuilder` with typed selection shapes, nested objects, `getColumns` spreading, `having(({ n }) => ...)`.
- Remove deprecated APIs from Phases 0–4 (`._.columns` access stays internal, `.autoincrement()`, `getTableColumns`, `.include()`, side-effect relations, `inArray` aliases).
- Ship a migration guide in `docs/`.
- Go/no-go criteria: Phases 1–3 adopted; downstream users accept a breaking release.

---

## Housekeeping (any phase)

- Untrack `debug.db`, `debug.db-shm`, `debug.db-wal`, `type-test-visual.ts`; add `debug.db*` to `.gitignore`; move type tests into `tests/` (e.g. run with `tsc --noEmit -p tests`).
- Decide on `.idea/`: untrack fully or track fully.
- Add `"typecheck": "tsc --noEmit"` script; CI runs `typecheck`, `test`, `build`.
- Update docs install snippets to show `bun add` alongside `pnpm add`.

## Open questions

1. Transactions (0.2): what the spike finds decides whether the queue-based workaround is enough or whether a plugin-sql feature request is needed.
2. ~~Phase 5: go or no-go.~~ Go; done.
3. Minimum SQLite version shipped by plugin-sql on all targets (affects RIGHT/FULL JOIN, `RETURNING`, generated columns).
