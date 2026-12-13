import {
    createQueryId,
    Expression,
    isExpression,
    Kysely,
    OperationNodeTransformer,
    RawBuilder,
    SelectQueryNode,
    sql,
    SqlBool,
    ValueNode,
} from 'kysely'
import { DatabaseLike, PinnedConnection, TauriDialect } from './dialect'
import { MigrationError, TauriORMError, TransactionNotSupportedError, TransactionRollbackError } from './errors'
import type { Index, TableExtra } from './constraints'
import { relationsByTableName, type RelationsValue } from './relations-v2'
import { createRelationalQuery, type RelationalQuery } from './relational-query'
import { RelationalSelect } from './builders/relational-select'
import { compileFilter, type SQLFilter } from './filters'
import {
    SelectBuilder,
    SelectQuery,
    type SelectionRecord,
    InsertQueryBuilder,
    UpdateQueryBuilder,
    DeleteQueryBuilder,
    WithQueryBuilder,
} from './builders'
import {
    AnySQLiteColumn,
    AnyTable,
    ColumnDataType,
    ColumnOptions,
    ColumnValueTypes,
    InferInsertModel,
    InferSelectModel,
    Mode,
    RelationConfig,
    ThroughRef,
} from './types'

type FkAction = 'cascade' | 'set null' | 'set default' | 'restrict' | 'no action'

/** Quote an identifier for DDL. */
const q = (name: string) => `"${name.replace(/"/g, '""')}"`
const columnList = (columns: AnySQLiteColumn[]) => columns.map((c) => q(c._.name)).join(', ')
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i])
/** Comparable foreign key identity; SQLite reports unspecified actions as NO ACTION. */
const fkKey = (from: string[], table: string, to: string[], onUpdate?: string, onDelete?: string) =>
    `(${from.join(',')})>${table}(${to.join(',')}) U:${(onUpdate ?? 'no action').toUpperCase()} D:${(onDelete ?? 'no action').toUpperCase()}`

const referencedColumn = (col: AnySQLiteColumn): { table: AnyTable; column: AnySQLiteColumn } | undefined => {
    const refs = col.options.references
    if (!refs) return undefined
    return 'getRef' in refs ? refs.getRef() : refs
}

interface DbColumn {
    name: string
    type: string
    notnull: number
    dflt_value: unknown
    pk: number
    hidden: number
}

interface DbTableState {
    columns: DbColumn[]
    /** Sorted, comma-joined column lists of UNIQUE constraints. */
    uniques: string[]
    foreignKeys: string[]
    tableSql: string
    /** Explicit index name → its CREATE INDEX text. */
    indexes: Map<string, string>
}

interface TableDiff {
    columnsToAdd: AnySQLiteColumn[]
    removedColumns: string[]
    /** A change ALTER TABLE can't make: the table must be rebuilt. */
    rebuild: boolean
    indexesToCreate: Index[]
    indexesToDrop: string[]
    unknownIndexes: string[]
}

/** Inlines bound values for DDL (which can't bind parameters): columns become quoted names, other values escaped literals. */
class InlineValues extends OperationNodeTransformer {
    protected override transformValue(node: ValueNode): ValueNode {
        if (node.value instanceof SQLiteColumn) {
            // The compiler dispatches on node kind, so a reference node may stand where a value was
            return sql.ref(node.value._.name).toOperationNode() as unknown as ValueNode
        }
        return ValueNode.createImmediate(node.value)
    }
}

/** A `sql` template value (vs. a literal default such as a JSON object). */
const isSqlFragment = (value: unknown): value is RawBuilder<unknown> => isExpression(value)

// Column class
export class SQLiteColumn<
    TName extends string = string,
    TType extends ColumnDataType = ColumnDataType,
    TMode extends Mode = 'default',
    TNotNull extends boolean = false,
    THasDefault extends boolean = false,
    TAutoincrement extends boolean = false,
    TEnum extends readonly string[] = never,
    TCustomType = never,
    TGenerated extends boolean = false
> {
    _: {
        name: TName
        dataType: TType
        mode: TMode
        notNull: TNotNull
        hasDefault: THasDefault
        autoincrement: TAutoincrement
        enum: TEnum
        customType: TCustomType
        generated: TGenerated
    }

    /** Owning table, set by sqliteTable(). Enables references() and .through() to resolve tables. */
    __table?: Table<any, any>

    constructor(
        name: TName,
        public type: TType,
        public options: ColumnOptions<ColumnValueTypes<TType, TMode>, TEnum> = {}
    ) {
        this._ = {
            name,
            dataType: type,
            mode: (options.mode || 'default') as TMode,
            notNull: (options.notNull ?? false) as TNotNull,
            hasDefault: (options.default !== undefined || options.$defaultFn !== undefined) as THasDefault,
            autoincrement: (options.autoincrement ?? false) as TAutoincrement,
            enum: options.enum as TEnum,
            customType: undefined as TCustomType,
            generated: (options.generated !== undefined) as TGenerated,
        }
    }

    /** Copy with extra options; `AnySQLiteColumn` is assignable to each modifier's precise return type. */
    private with(patch: ColumnOptions<ColumnValueTypes<TType, TMode>, TEnum>): AnySQLiteColumn {
        return new SQLiteColumn(this._.name, this.type, { ...this.options, ...patch })
    }

    notNull(): SQLiteColumn<TName, TType, TMode, true, THasDefault, TAutoincrement, TEnum, TCustomType, TGenerated> {
        return this.with({ notNull: true })
    }

    /** Literal default, or a `sql` expression emitted verbatim in the DDL: `.default(sql\`(CURRENT_TIMESTAMP)\`)`. */
    default(
        value: ColumnValueTypes<TType, TMode> | RawBuilder<unknown>
    ): SQLiteColumn<TName, TType, TMode, TNotNull, true, TAutoincrement, TEnum, TCustomType, TGenerated> {
        return this.with({ default: value })
    }

    /** Runtime default computed on insert when the value is omitted. */
    $defaultFn(
        fn: () => ColumnValueTypes<TType, TMode>
    ): SQLiteColumn<TName, TType, TMode, TNotNull, true, TAutoincrement, TEnum, TCustomType, TGenerated> {
        return this.with({ $defaultFn: fn })
    }

    /** Alias of `$defaultFn` (Drizzle naming). */
    $default(
        fn: () => ColumnValueTypes<TType, TMode>
    ): SQLiteColumn<TName, TType, TMode, TNotNull, true, TAutoincrement, TEnum, TCustomType, TGenerated> {
        return this.$defaultFn(fn)
    }

    primaryKey<const TConfig extends { autoIncrement?: boolean } = {}>(
        config?: TConfig
    ): SQLiteColumn<
        TName, TType, TMode, true, THasDefault,
        TConfig['autoIncrement'] extends true ? true : TAutoincrement,
        TEnum, TCustomType, TGenerated
    > {
        return this.with({ primaryKey: true, notNull: true, autoincrement: config?.autoIncrement ?? this._.autoincrement })
    }

    unique(name?: string): SQLiteColumn<TName, TType, TMode, TNotNull, THasDefault, TAutoincrement, TEnum, TCustomType, TGenerated> {
        return this.with({ unique: true, uniqueName: name })
    }

    /**
     * Lazy reference (Drizzle-style) - use getter to allow self-refs and forward refs:
     * `references(() => users.id)`. Accepts () => any to avoid TS7022/TS7024 on self-references.
     */
    references(
        getRef: () => any,
        options?: { onDelete?: FkAction; onUpdate?: FkAction }
    ): SQLiteColumn<TName, TType, TMode, TNotNull, THasDefault, TAutoincrement, TEnum, TCustomType, TGenerated> {
        return this.with({
            references: {
                getRef: () => {
                    const column = getRef()
                    const table = column.__table
                    if (!table) throw new Error(`Column ${column._.name} has no __table - ensure it belongs to a table created with sqliteTable()`)
                    return { table, column }
                },
                onDelete: options?.onDelete,
                onUpdate: options?.onUpdate,
            },
        })
    }

    /** Runtime value set on every update when the column is not in `.set()`. */
    $onUpdateFn(
        fn: () => ColumnValueTypes<TType, TMode>
    ): SQLiteColumn<TName, TType, TMode, TNotNull, THasDefault, TAutoincrement, TEnum, TCustomType, TGenerated> {
        return this.with({ $onUpdateFn: fn })
    }

    /** Alias of `$onUpdateFn` (Drizzle naming). */
    $onUpdate(
        fn: () => ColumnValueTypes<TType, TMode>
    ): SQLiteColumn<TName, TType, TMode, TNotNull, THasDefault, TAutoincrement, TEnum, TCustomType, TGenerated> {
        return this.$onUpdateFn(fn)
    }

    /**
     * `GENERATED ALWAYS AS (expr)`; excluded from inserts and updates. Reference sibling columns with
     * `sql.ref('db_name')`. SQLite can only `ALTER TABLE ADD` virtual generated columns; stored ones recreate the table.
     */
    generatedAlwaysAs(
        expr: RawBuilder<unknown> | (() => RawBuilder<unknown>),
        config?: { mode?: 'virtual' | 'stored' }
    ): SQLiteColumn<TName, TType, TMode, TNotNull, THasDefault, TAutoincrement, TEnum, TCustomType, true> {
        return this.with({ generated: { as: expr, mode: config?.mode ?? 'virtual' } })
    }

    $type<T>(): SQLiteColumn<TName, TType, TMode, TNotNull, THasDefault, TAutoincrement, TEnum, T, TGenerated> {
        return this as AnySQLiteColumn
    }

    /**
     * Chain a junction column for many-to-many relations (Drizzle v2 style):
     * `r.users.id.through(r.usersToGroups.userId)`.
     */
    through(junctionColumn: AnySQLiteColumn): ThroughRef {
        const junctionTable = junctionColumn.__table
        if (!junctionTable) {
            throw new Error(
                `Column "${junctionColumn._.name}" is not attached to a table - ensure it belongs to a table created with sqliteTable()`
            )
        }
        return { column: this, junctionColumn, junctionTable }
    }
}

export class Table<TColumns extends Record<string, AnySQLiteColumn>, TTableName extends string> {
    _: {
        name: TTableName
        columns: TColumns
        /** Set by alias(): the real table this alias selects from (`FROM <alias> AS <name>`). */
        alias?: string
        /** Indexes and table-level constraints from sqliteTable()'s third argument. */
        extra: TableExtra[]
        /** Set by sqliteView(): the view's SELECT (managed by migrate()), or `existing` for an unmanaged view. */
        view?: { definition?: () => Expression<unknown>; existing?: boolean }
    }
    /** Type-only: `typeof users.$inferSelect`. */
    declare readonly $inferSelect: InferSelectModel<Table<TColumns, TTableName>>
    /** Type-only: `typeof users.$inferInsert`. */
    declare readonly $inferInsert: InferInsertModel<Table<TColumns, TTableName>>

    constructor(name: TTableName, columns: TColumns) {
        this._ = { name, columns, extra: [] }
    }
}

/** A table whose columns are also direct properties: `users.id === users._.columns.id`. */
/**
 * Columns as table properties, each branded (type-only) with its table's name so `db.select()` can tell which
 * outer-joined table a selected column comes from.
 */
export type TableColumns<TColumns extends Record<string, AnySQLiteColumn>, TTableName extends string> = {
    [K in keyof TColumns]: TColumns[K] & { readonly '~table'?: TTableName }
}

/** A table whose columns are also direct properties: `users.id === users._.columns.id`. */
export type SQLiteTable<TColumns extends Record<string, AnySQLiteColumn>, TTableName extends string> = Table<TColumns, TTableName> &
    TableColumns<TColumns, TTableName>

/** Third argument of sqliteTable(): returns the table's indexes and table-level constraints. */
export type TableExtraConfig<TColumns extends Record<string, AnySQLiteColumn>, TTableName extends string> = (
    table: SQLiteTable<TColumns, TTableName>
) => TableExtra[]

/** @internal Shared by sqliteTable(), snakeCase/camelCase.table() and sqliteView(). */
export function createTable<TTableName extends string, TColumns extends Record<string, AnySQLiteColumn>>(
    tableName: TTableName,
    columns: TColumns,
    nameFromKey: (key: string) => string,
    extraConfig: TableExtraConfig<TColumns, TTableName> | undefined
): SQLiteTable<TColumns, TTableName> {
    const owned: Record<string, AnySQLiteColumn> = {}
    for (const [key, column] of Object.entries(columns)) {
        if (key === '_') throw new TauriORMError(`Table "${tableName}": "_" is reserved and cannot be used as a column key`)
        // Clone: a column object shared between tables (e.g. a spread `timestamps` bundle) needs its own name and owner.
        owned[key] = new SQLiteColumn(column._.name || nameFromKey(key), column.type, column.options)
    }
    // The `~table` brand is type-only, so the plain columns satisfy TableColumns
    const table = Object.assign(new Table(tableName, owned as TColumns), owned) as SQLiteTable<TColumns, TTableName>
    for (const column of Object.values(owned)) column.__table = table
    if (extraConfig) {
        table._.extra = extraConfig(table)
        for (const extra of table._.extra) {
            if ('columns' in extra && extra.columns.some((c) => c.__table !== table)) {
                throw new TauriORMError(`Table "${tableName}": ${extra.kind} lists a column of another table; use this table's columns (the callback argument)`)
            }
            if (extra.kind === 'foreignKey' && new Set(extra.foreignColumns.map((c) => c.__table)).size !== 1) {
                throw new TauriORMError(`Table "${tableName}": foreignKey foreignColumns must all belong to one table created with sqliteTable()`)
            }
        }
    }
    return table
}

/**
 * Define a table. Columns without an explicit name use their object key as the DB column name.
 * Optional third argument: `(t) => [index('…').on(t.a), primaryKey({ columns: [t.a, t.b] }), …]`.
 */
export const sqliteTable = <TTableName extends string, TColumns extends Record<string, AnySQLiteColumn>>(
    tableName: TTableName,
    columns: TColumns,
    extraConfig?: TableExtraConfig<TColumns, TTableName>
): SQLiteTable<TColumns, TTableName> => createTable(tableName, columns, (key) => key, extraConfig)

const words = (key: string) => key.match(/[A-Z]?[a-z]+|[0-9]+|[A-Z]+(?![a-z])/g) ?? [key]

/** Tables whose unnamed columns get snake_case DB names: `fullName: text()` → `full_name`. */
export const snakeCase = {
    table: <TTableName extends string, TColumns extends Record<string, AnySQLiteColumn>>(
        tableName: TTableName,
        columns: TColumns,
        extraConfig?: TableExtraConfig<TColumns, TTableName>
    ): SQLiteTable<TColumns, TTableName> =>
        createTable(tableName, columns, (key) => words(key).map((w) => w.toLowerCase()).join('_'), extraConfig),
}

/** Tables whose unnamed columns get camelCase DB names: `full_name: text()` → `fullName`. */
export const camelCase = {
    table: <TTableName extends string, TColumns extends Record<string, AnySQLiteColumn>>(
        tableName: TTableName,
        columns: TColumns,
        extraConfig?: TableExtraConfig<TColumns, TTableName>
    ): SQLiteTable<TColumns, TTableName> =>
        createTable(
            tableName,
            columns,
            (key) =>
                words(key)
                    .map((w, i) => (i === 0 ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1).toLowerCase()))
                    .join(''),
            extraConfig
        ),
}

// Kysely-based type aliases — kept for API surface compatibility
export type SQLCondition = Expression<SqlBool>
export type SQLAggregate<T = number> = Expression<T>
export type SQLSubquery = Expression<any>

export interface TauriORMConfig<TSchema extends Record<string, AnyTable>, TRelations extends RelationsValue> {
    schema: TSchema
    /** From defineRelations() (merge parts with spread). Needed for `orm.query` `with` and relation filters. */
    relations?: TRelations
}

// Main ORM Class
export class TauriORM<
    TSchema extends Record<string, AnyTable> = Record<string, AnyTable>,
    TRelations extends RelationsValue = {}
> {
    private tables: Map<string, AnyTable> = new Map()
    private kysely: Kysely<any>
    /** 0 on the root instance; n inside the n-th nested transaction callback. */
    private txDepth = 0
    private readonly config: TauriORMConfig<TSchema, TRelations>
    private readonly relationsOf: (table: AnyTable) => Record<string, RelationConfig>

    /** Relational queries: `orm.query.users.findMany({ where, with: { posts: true } })`. */
    readonly query: RelationalQuery<TSchema, TRelations>

    constructor(
        private db: DatabaseLike,
        config: TauriORMConfig<TSchema, TRelations> = { schema: {} as TSchema }
    ) {
        this.kysely = new Kysely({ dialect: new TauriDialect(db) })
        // A schema may contain a table keyed `schema`; a config's `schema` is a record of tables, not a table
        if (!('schema' in config) || config.schema instanceof Table) {
            throw new TauriORMError('new TauriORM(db, schema) was removed in 1.0: pass new TauriORM(db, { schema, relations })')
        }
        this.config = config
        for (const value of Object.values(config.schema)) {
            if (value instanceof Table) this.tables.set(value._.name, value)
        }
        const byName = config.relations ? relationsByTableName(config.relations) : new Map<string, Record<string, RelationConfig>>()
        this.relationsOf = (table) => byName.get(table._.name) ?? {}
        this.query = createRelationalQuery(
            (table, columns) => new RelationalSelect(this.kysely, table, columns, this.relationsOf),
            config.schema,
            this.relationsOf
        )
    }

    /** Row count, optionally filtered by a condition (`eq(users.age, 30)`) or an object filter (`{ age: { gt: 18 } }`). */
    async $count<T extends AnyTable>(table: T, where?: Expression<SqlBool> | SQLFilter<T>): Promise<number> {
        const query = this.select().from(table)
        if (where) query.where(isExpression(where) ? where : compileFilter(where, table, table._.name, this.relationsOf))
        return query.count()
    }

    /**
     * Compile a schema `sql` fragment. DDL can't bind parameters, so interpolated values are inlined as
     * escaped literals and interpolated columns as unqualified quoted names: sql`${t.age} >= ${18}` → "age" >= 18.
     */
    private ddlExpression(expr: Expression<unknown>): string {
        const node = new InlineValues().transformNode(expr.toOperationNode())
        try {
            // A SELECT (view definition) compiles as a root query; anything else would get wrapped in parentheses
            return SelectQueryNode.is(node)
                ? this.kysely.getExecutor().compileQuery(node, createQueryId()).sql
                : sql`${{ toOperationNode: () => node }}`.compile(this.kysely).sql
        } catch (e) {
            throw new MigrationError(`Cannot inline a value into schema SQL: ${(e as Error).message}`)
        }
    }

    /** Views migrate() creates and replaces (not `.existing()` ones). */
    private managedViews(): AnyTable[] {
        return [...this.tables.values()].filter((t) => t._.view?.definition)
    }

    private viewSql(view: AnyTable): string {
        return `CREATE VIEW ${q(view._.name)} AS ${this.ddlExpression(view._.view!.definition!())}`
    }

    private async existingViews(): Promise<Map<string, string>> {
        const rows = await this.db.select<{ name: string; sql: string }[]>(`SELECT name, sql FROM sqlite_master WHERE type = 'view'`)
        return new Map(rows.map((r) => [r.name, r.sql]))
    }

    private generatedExpression(col: AnySQLiteColumn): string | undefined {
        const generated = col.options.generated
        if (!generated) return undefined
        return this.ddlExpression(typeof generated.as === 'function' ? generated.as() : generated.as)
    }

    private buildColumnDefinition(col: AnySQLiteColumn, forAlterTable: boolean = false): string {
        let def = `${q(col._.name)} ${col.type}`
        const generated = this.generatedExpression(col)
        if (generated) def += ` GENERATED ALWAYS AS (${generated}) ${col.options.generated!.mode.toUpperCase()}`
        if (col.options.primaryKey && !forAlterTable) {
            def += ' PRIMARY KEY'
            if (col._.autoincrement) {
                def += ' AUTOINCREMENT'
            }
        }
        if (col._.notNull) def += ' NOT NULL'
        if (col.options.unique) def += col.options.uniqueName ? ` CONSTRAINT ${q(col.options.uniqueName)} UNIQUE` : ' UNIQUE'
        if (col.options.default !== undefined) {
            const value = col.options.default
            def += ` DEFAULT ${
                isSqlFragment(value)
                    ? `(${this.ddlExpression(value)})`
                    : typeof value === 'string'
                      ? `'${value.replace(/'/g, "''")}'`
                      : value
            }`
        }
        const ref = referencedColumn(col)
        if (ref) {
            def += ` REFERENCES ${q(ref.table._.name)}(${q(ref.column._.name)})`
            const opts = col.options.references!
            if (opts.onDelete) def += ` ON DELETE ${opts.onDelete.toUpperCase()}`
            if (opts.onUpdate) def += ` ON UPDATE ${opts.onUpdate.toUpperCase()}`
        }
        return def
    }

    private constraintSql(extra: Exclude<TableExtra, Index>): string {
        const named = extra.name ? `CONSTRAINT ${q(extra.name)} ` : ''
        switch (extra.kind) {
            case 'unique':
                return `${named}UNIQUE (${columnList(extra.columns)})`
            case 'primaryKey':
                return `${named}PRIMARY KEY (${columnList(extra.columns)})`
            case 'foreignKey': {
                let def = `${named}FOREIGN KEY (${columnList(extra.columns)}) REFERENCES ${q(extra.foreignColumns[0].__table!._.name)} (${columnList(extra.foreignColumns)})`
                if (extra.deleteAction) def += ` ON DELETE ${extra.deleteAction.toUpperCase()}`
                if (extra.updateAction) def += ` ON UPDATE ${extra.updateAction.toUpperCase()}`
                return def
            }
            case 'check':
                return `${named}CHECK (${this.ddlExpression(extra.condition)})`
        }
    }

    private createTableSql(table: AnyTable, name: string = table._.name): string {
        const parts = Object.values(table._.columns).map((col) => this.buildColumnDefinition(col))
        for (const extra of table._.extra) if (extra.kind !== 'index') parts.push(this.constraintSql(extra))
        return `CREATE TABLE ${q(name)} (${parts.join(', ')})`
    }

    private indexSql(table: AnyTable, idx: Index): string {
        const where = idx.condition ? ` WHERE ${this.ddlExpression(idx.condition)}` : ''
        return `CREATE ${idx.unique ? 'UNIQUE ' : ''}INDEX ${q(idx.name)} ON ${q(table._.name)} (${columnList(idx.columns)})${where}`
    }

    private async existingTableNames(): Promise<Set<string>> {
        const rows = await this.db.select<{ name: string }[]>(
            `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`
        )
        return new Set(rows.map((t) => t.name))
    }

    private async readTableState(name: string): Promise<DbTableState> {
        const columns = await this.db.select<DbColumn[]>(`SELECT * FROM pragma_table_xinfo(?)`, [name])
        const indexList = await this.db.select<{ name: string; origin: string }[]>(
            `SELECT name, origin FROM pragma_index_list(?)`,
            [name]
        )
        const uniques: string[] = []
        for (const idx of indexList.filter((i) => i.origin === 'u')) {
            const info = await this.db.select<{ name: string }[]>(`SELECT name FROM pragma_index_info(?) ORDER BY seqno`, [idx.name])
            uniques.push(info.map((c) => c.name).sort().join(','))
        }
        const fkRows = await this.db.select<
            { id: number; table: string; from: string; to: string; on_update: string; on_delete: string }[]
        >(`SELECT * FROM pragma_foreign_key_list(?) ORDER BY id, seq`, [name])
        const fkGroups = new Map<number, typeof fkRows>()
        for (const row of fkRows) fkGroups.set(row.id, [...(fkGroups.get(row.id) ?? []), row])
        const foreignKeys = [...fkGroups.values()].map((rows) =>
            fkKey(rows.map((r) => r.from), rows[0].table, rows.map((r) => r.to), rows[0].on_update, rows[0].on_delete)
        )
        const objects = await this.db.select<{ type: string; name: string; sql: string | null }[]>(
            `SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ?`,
            [name]
        )
        return {
            columns,
            uniques: uniques.sort(),
            foreignKeys: foreignKeys.sort(),
            tableSql: objects.find((o) => o.type === 'table')?.sql ?? '',
            // Auto-indexes (UNIQUE / PK) have no SQL; only explicit CREATE INDEX statements are listed
            indexes: new Map(objects.filter((o) => o.type === 'index' && o.sql).map((o) => [o.name, o.sql!])),
        }
    }

    /** What it takes to bring an existing table in line with the schema (shared by checkMigration and migrate). */
    private diffTable(table: AnyTable, db: DbTableState): TableDiff {
        const columns = Object.values(table._.columns)
        const dbColumns = new Map(db.columns.map((c) => [c.name, c]))
        const columnsToAdd: AnySQLiteColumn[] = []
        let rebuild = false
        for (const column of columns) {
            const existing = dbColumns.get(column._.name)
            if (!existing) {
                if (this.canAddColumnWithAlter(column)) columnsToAdd.push(column)
                else rebuild = true
            } else if (this.hasColumnDefinitionChanged(column, existing)) {
                rebuild = true
            }
        }
        const schemaColumnNames = new Set(columns.map((c) => c._.name))
        const removedColumns = db.columns.map((c) => c.name).filter((name) => !schemaColumnNames.has(name))

        // Constraints SQLite can't ALTER: primary key, UNIQUE, foreign keys, CHECK
        const extras = table._.extra
        const pkConstraint = extras.find((e) => e.kind === 'primaryKey')
        const pk = (pkConstraint ? pkConstraint.columns : columns.filter((c) => c.options.primaryKey)).map((c) => c._.name)
        const dbPk = db.columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name)
        const uniques = [
            ...columns.filter((c) => c.options.unique).map((c) => c._.name),
            ...extras.flatMap((e) => (e.kind === 'unique' ? [e.columns.map((c) => c._.name).sort().join(',')] : [])),
        ].sort()
        const added = new Set(columnsToAdd)
        const foreignKeys = [
            // A column added with ALTER TABLE brings its own REFERENCES clause
            ...columns.filter((c) => !added.has(c)).flatMap((c) => {
                const ref = referencedColumn(c)
                const opts = c.options.references
                return ref ? [fkKey([c._.name], ref.table._.name, [ref.column._.name], opts?.onUpdate, opts?.onDelete)] : []
            }),
            ...extras.flatMap((e) =>
                e.kind === 'foreignKey'
                    ? [fkKey(e.columns.map((c) => c._.name), e.foreignColumns[0].__table!._.name, e.foreignColumns.map((c) => c._.name), e.updateAction, e.deleteAction)]
                    : []
            ),
        ].sort()
        // No PRAGMA lists CHECK constraints: match our exact clauses against the stored CREATE TABLE text
        const checks = extras.flatMap((e) => (e.kind === 'check' ? [this.constraintSql(e)] : []))
        const checksMatch =
            checks.every((c) => db.tableSql.includes(c)) && (db.tableSql.match(/\bCHECK\s*\(/gi)?.length ?? 0) === checks.length
        if (!sameList(pk, dbPk) || !sameList(uniques, db.uniques) || !sameList(foreignKeys, db.foreignKeys) || !checksMatch) {
            rebuild = true
        }

        // SQLite stores CREATE INDEX text verbatim, so equal text means an unchanged index
        const indexesToCreate: Index[] = []
        const indexesToDrop: string[] = []
        for (const idx of this.indexes(table)) {
            const existing = db.indexes.get(idx.name)
            if (existing === this.indexSql(table, idx)) continue
            if (existing !== undefined) indexesToDrop.push(idx.name)
            indexesToCreate.push(idx)
        }
        const schemaIndexes = new Set(this.indexes(table).map((i) => i.name))
        const unknownIndexes = [...db.indexes.keys()].filter((name) => !schemaIndexes.has(name))

        return { columnsToAdd, removedColumns, rebuild, indexesToCreate, indexesToDrop, unknownIndexes }
    }

    private indexes(table: AnyTable): Index[] {
        return table._.extra.filter((e): e is Index => e.kind === 'index')
    }

    async checkMigration(): Promise<{
        safe: boolean
        changes: {
            tablesToCreate: string[]
            tablesToRecreate: string[]
            tablesToDrop: string[]
            columnsToAdd: Array<{ table: string; column: string }>
            /** Missing or changed indexes on existing tables (changed ones are also in indexesToDrop). */
            indexesToCreate: Array<{ table: string; index: string }>
            /** Changed indexes, plus indexes not in the schema (those are only dropped with performDestructiveActions). */
            indexesToDrop: Array<{ table: string; index: string }>
            /** Missing or changed views (changed ones are also in viewsToDrop). */
            viewsToCreate: string[]
            /** Changed views, plus views not in the schema (those are only dropped with performDestructiveActions). */
            viewsToDrop: string[]
        }
    }> {
        const dbTableNames = await this.existingTableNames()
        const dbViews = await this.existingViews()
        const changedViews = this.managedViews()
            .filter((v) => dbViews.get(v._.name) !== this.viewSql(v))
            .map((v) => v._.name)
        const changes = {
            tablesToCreate: [] as string[],
            tablesToRecreate: [] as string[],
            tablesToDrop: [...dbTableNames].filter((name) => !this.tables.has(name)),
            columnsToAdd: [] as Array<{ table: string; column: string }>,
            indexesToCreate: [] as Array<{ table: string; index: string }>,
            indexesToDrop: [] as Array<{ table: string; index: string }>,
            viewsToCreate: changedViews,
            viewsToDrop: [
                ...changedViews.filter((name) => dbViews.has(name)),
                ...[...dbViews.keys()].filter((name) => !this.tables.has(name)),
            ],
        }

        for (const table of this.tables.values()) {
            if (table._.view) continue
            const tableName = table._.name
            if (!dbTableNames.has(tableName)) {
                changes.tablesToCreate.push(tableName)
                continue
            }
            const diff = this.diffTable(table, await this.readTableState(tableName))
            if (diff.rebuild || diff.removedColumns.length > 0) {
                changes.tablesToRecreate.push(tableName)
                continue
            }
            changes.columnsToAdd.push(...diff.columnsToAdd.map((c) => ({ table: tableName, column: c._.name })))
            changes.indexesToCreate.push(...diff.indexesToCreate.map((i) => ({ table: tableName, index: i.name })))
            changes.indexesToDrop.push(
                ...[...diff.indexesToDrop, ...diff.unknownIndexes].map((index) => ({ table: tableName, index }))
            )
        }

        const safe = changes.tablesToRecreate.length === 0 && changes.tablesToDrop.length === 0
        return { safe, changes }
    }

    async migrate(options?: {
        performDestructiveActions?: boolean
        dryRun?: boolean
    }): Promise<void> {
        if (options?.dryRun) {
            const check = await this.checkMigration()
            console.log('[Tauri-ORM] Migration Preview (Dry Run):')
            console.log('  Tables to create:', check.changes.tablesToCreate)
            console.log('  Tables to recreate (DESTRUCTIVE):', check.changes.tablesToRecreate)
            console.log('  Tables to drop:', check.changes.tablesToDrop)
            console.log('  Columns to add:', check.changes.columnsToAdd)
            console.log('  Indexes to create:', check.changes.indexesToCreate)
            console.log('  Indexes to drop:', check.changes.indexesToDrop)
            console.log('  Views to create:', check.changes.viewsToCreate)
            console.log('  Views to drop:', check.changes.viewsToDrop)
            console.log('  Safe migration:', check.safe)
            return
        }
        const destructive = options?.performDestructiveActions ?? false
        const dbTableNames = await this.existingTableNames()
        const dbViews = await this.existingViews()
        // Views hold no data, and a view over a table being rebuilt fails the rebuild's rename step:
        // drop ours up front and recreate them once the tables are done
        for (const view of this.managedViews()) {
            if (dbViews.has(view._.name)) await this.db.execute(`DROP VIEW ${q(view._.name)}`)
        }

        for (const table of this.tables.values()) {
            if (table._.view) continue
            const tableName = table._.name
            if (!dbTableNames.has(tableName)) {
                await this.db.execute(this.createTableSql(table))
                for (const idx of this.indexes(table)) await this.db.execute(this.indexSql(table, idx))
                continue
            }
            const diff = this.diffTable(table, await this.readTableState(tableName))
            if (diff.rebuild || (destructive && diff.removedColumns.length > 0)) {
                await this.rebuildTable(table)
                continue
            }
            for (const column of diff.columnsToAdd) {
                await this.db.execute(`ALTER TABLE ${q(tableName)} ADD COLUMN ${this.buildColumnDefinition(column, true)}`)
            }
            for (const index of destructive ? [...diff.indexesToDrop, ...diff.unknownIndexes] : diff.indexesToDrop) {
                await this.db.execute(`DROP INDEX ${q(index)}`)
            }
            for (const idx of diff.indexesToCreate) await this.db.execute(this.indexSql(table, idx))
        }

        for (const view of this.managedViews()) await this.db.execute(this.viewSql(view))

        if (destructive) {
            for (const viewName of dbViews.keys()) {
                if (!this.tables.has(viewName)) await this.db.execute(`DROP VIEW IF EXISTS ${q(viewName)}`)
            }
            for (const tableName of dbTableNames) {
                if (!this.tables.has(tableName)) await this.dropTable(tableName)
            }
        }
    }

    private canAddColumnWithAlter(column: AnySQLiteColumn): boolean {
        // SQLite ALTER TABLE ADD COLUMN has limitations:
        // - Cannot add PRIMARY KEY
        // - Cannot add UNIQUE (without using a workaround)
        // - Can add NOT NULL only if column has a DEFAULT value
        // - Cannot add a STORED generated column, or a non-constant DEFAULT (we don't evaluate sql defaults)
        if (column.options.primaryKey) return false
        if (column.options.unique) return false
        if (column._.notNull && column.options.default === undefined && !column.options.$defaultFn) return false
        if (column.options.generated?.mode === 'stored') return false
        if (isSqlFragment(column.options.default)) return false
        return true
    }

    private hasColumnDefinitionChanged(column: AnySQLiteColumn, existing: DbColumn): boolean {
        // table_xinfo: hidden 2 = virtual generated, 3 = stored generated
        if (!!column.options.generated !== (existing.hidden === 2 || existing.hidden === 3)) return true
        if (column.type.toUpperCase() !== existing.type.toUpperCase()) return true
        if (column._.notNull !== (existing.notnull === 1)) return true
        // Primary keys are compared per table in diffTable (composite keys span columns)
        const hasDefault = column.options.default !== undefined
        const existingHasDefault = existing.dflt_value !== null
        return hasDefault !== existingHasDefault
    }

    /**
     * Rebuild a table SQLite can't ALTER: create `__new_<name>`, copy rows, drop the old table, rename, recreate indexes.
     * With foreign keys on, DROP TABLE runs an implicit DELETE that fires ON DELETE actions in referencing tables,
     * so when other tables reference this one the swap runs on a pinned connection with foreign keys off.
     */
    private async rebuildTable(table: AnyTable): Promise<void> {
        const name = table._.name
        const tmp = `__new_${name}`
        const oldColumns = await this.db.select<{ name: string }[]>(`SELECT name FROM pragma_table_info(?)`, [name])
        const writable = new Set(Object.values(table._.columns).filter((c) => !c.options.generated).map((c) => c._.name))
        const common = oldColumns.filter((c) => writable.has(c.name)).map((c) => q(c.name)).join(', ')
        const prepare = [
            `DROP TABLE IF EXISTS ${q(tmp)}`,
            this.createTableSql(table, tmp),
            ...(common ? [`INSERT INTO ${q(tmp)} (${common}) SELECT ${common} FROM ${q(name)}`] : []),
        ]
        const swap = [
            `DROP TABLE ${q(name)}`,
            `ALTER TABLE ${q(tmp)} RENAME TO ${q(name)}`,
            ...this.indexes(table).map((idx) => this.indexSql(table, idx)),
        ]
        const referencing = await this.db.select<{ name: string }[]>(
            `SELECT DISTINCT m.name FROM sqlite_master m, pragma_foreign_key_list(m.name) f
             WHERE m.type = 'table' AND m.name != ? AND f."table" = ?`,
            [name, name]
        )

        const referencingNames = referencing.map((r) => r.name)
        // A self-reference makes the temporary copy a child of the old table too (its REFERENCES "<name>" clause)
        const selfReferencing =
            Object.values(table._.columns).some((c) => referencedColumn(c)?.table._.name === name) ||
            table._.extra.some((e) => e.kind === 'foreignKey' && e.foreignColumns[0].__table!._.name === name)
        if (selfReferencing) referencingNames.push(`${name} (self-reference)`)

        if (referencingNames.length === 0) {
            try {
                for (const step of prepare) await this.db.execute(step)
            } catch (e) {
                await this.db.execute(`DROP TABLE IF EXISTS ${q(tmp)}`).catch(() => {})
                throw e
            }
            for (const step of swap) await this.db.execute(step)
            return
        }

        if (!this.db.acquire) {
            throw new MigrationError(
                `Table "${name}" must be rebuilt, but ${referencingNames.join(', ')} reference it. Dropping it with foreign keys on ` +
                    `would cascade-delete or orphan their rows, and foreign keys can only be switched off on a pinned connection ` +
                    `(@tauri-apps/plugin-sql pools connections). Provide acquire() on the database (see docs: Transactions) or ` +
                    `migrate this table by hand. "${name}" was not changed.`
            )
        }
        const conn = await this.db.acquire()
        try {
            const [{ foreign_keys }] = await conn.select<{ foreign_keys: number }[]>('PRAGMA foreign_keys')
            await conn.execute('PRAGMA foreign_keys = OFF') // no effect inside a transaction, so before BEGIN
            try {
                await conn.execute('BEGIN')
                try {
                    for (const step of [...prepare, ...swap]) await conn.execute(step)
                    for (const checked of [name, ...referencing.map((r) => r.name)]) {
                        const violations = await conn.select<unknown[]>(`SELECT * FROM pragma_foreign_key_check(?)`, [checked])
                        if (violations.length > 0) {
                            throw new MigrationError(`Rebuilding "${name}" would leave ${violations.length} broken foreign key reference(s) in "${checked}"; rolled back`)
                        }
                    }
                    await conn.execute('COMMIT')
                } catch (e) {
                    await conn.execute('ROLLBACK').catch(() => {})
                    throw e
                }
            } finally {
                if (foreign_keys) await conn.execute('PRAGMA foreign_keys = ON')
            }
        } finally {
            await conn.release()
        }
    }

    /**
     * `db.select().from(users)` (all columns), or `db.select({ id: users.id, n: count() }).from(users)`.
     * After joins, `select()` returns `{ [tableName]: row }`; outer-joined tables are nullable.
     */
    select(): SelectBuilder<undefined>
    select<S extends SelectionRecord>(selection: S): SelectBuilder<S>
    select(selection?: SelectionRecord): SelectBuilder<SelectionRecord | undefined> {
        return new SelectBuilder(this.kysely, this.kysely, selection, false)
    }

    /** SELECT DISTINCT; same forms as select(). */
    selectDistinct(): SelectBuilder<undefined>
    selectDistinct<S extends SelectionRecord>(selection: S): SelectBuilder<S>
    selectDistinct(selection?: SelectionRecord): SelectBuilder<SelectionRecord | undefined> {
        return new SelectBuilder(this.kysely, this.kysely, selection, true)
    }

    insert<T extends AnyTable>(table: T): InsertQueryBuilder<T> {
        return new InsertQueryBuilder(this.kysely, table)
    }

    update<T extends AnyTable>(table: T): UpdateQueryBuilder<T> {
        return new UpdateQueryBuilder(this.kysely, table)
    }

    delete<T extends AnyTable>(table: T): DeleteQueryBuilder<T> {
        return new DeleteQueryBuilder(this.kysely, table)
    }

    async upsert<T extends AnyTable>(
        table: T,
        data: InferInsertModel<T>,
        conflictTarget: (keyof T['_']['columns'])[]
    ): Promise<T extends AnyTable ? { lastInsertId: number; rowsAffected: number }[] : never> {
        const columns = conflictTarget.map(col => table._.columns[col as string])
        
        return this.insert(table)
            .values(data)
            .onConflictDoUpdate({
                target: columns.length === 1 ? columns[0] : columns,
                set: data
            })
            .execute() as any
    }

    $with(alias: string): {
        as: (query: SelectQuery<any, any, any, any, any>) => WithQueryBuilder
    } {
        const withBuilder = new WithQueryBuilder(this.kysely)
        return {
            as: (query: SelectQuery<any, any, any, any, any>) => {
                withBuilder.with(alias, query)
                return withBuilder
            },
        }
    }

    /**
     * Run `callback` in a transaction on one pinned connection; use only `tx` inside it.
     * Commits on success, rolls back and rethrows on error. Nested `tx.transaction()` uses savepoints.
     * Requires `db.acquire()`; throws `TransactionNotSupportedError` on a stock plugin-sql Database.
     */
    async transaction<T>(
        callback: (tx: TauriORM<TSchema, TRelations>) => Promise<T>,
        options?: { behavior?: 'deferred' | 'immediate' | 'exclusive' }
    ): Promise<T> {
        if (this.txDepth > 0) {
            const savepoint = `sp_${this.txDepth}`
            return this.runInTx(this.db, `SAVEPOINT ${savepoint}`, `RELEASE ${savepoint}`, [`ROLLBACK TO ${savepoint}`, `RELEASE ${savepoint}`], callback)
        }
        if (!this.db.acquire) throw new TransactionNotSupportedError('transaction')
        const conn = await this.db.acquire()
        try {
            const begin = options?.behavior ? `BEGIN ${options.behavior.toUpperCase()}` : 'BEGIN'
            return await this.runInTx(conn, begin, 'COMMIT', ['ROLLBACK'], callback)
        } finally {
            await conn.release()
        }
    }

    private async runInTx<T>(
        conn: PinnedConnection | DatabaseLike,
        begin: string,
        commit: string,
        rollback: string[],
        callback: (tx: TauriORM<TSchema, TRelations>) => Promise<T>
    ): Promise<T> {
        await conn.execute(begin)
        const tx = new TauriORM<TSchema, TRelations>(conn, this.config)
        tx.txDepth = this.txDepth + 1
        try {
            const result = await callback(tx)
            await conn.execute(commit)
            return result
        } catch (e) {
            // Keep the original error; SQLite may already have rolled back (e.g. SQLITE_FULL), making ROLLBACK fail.
            for (const stmt of rollback) await conn.execute(stmt).catch(() => {})
            throw e
        }
    }

    /** Abort the current transaction: call on `tx`. Throws `TransactionRollbackError`, which `transaction()` rolls back and rethrows. */
    rollback(): never {
        if (this.txDepth === 0) throw new TauriORMError('rollback() aborts a transaction: call it on the `tx` passed to transaction()')
        throw new TransactionRollbackError()
    }

    /**
     * Run write queries atomically in one call (all or nothing). Requires a `db.batch()` hook,
     * e.g. a Rust command wrapping the statements in `pool.begin()`; see docs: Transactions.
     * Returns `{ rowsAffected, lastInsertId }` per query; RETURNING rows are not returned.
     */
    async batch(
        queries: Array<InsertQueryBuilder<any> | UpdateQueryBuilder<any> | DeleteQueryBuilder<any>>
    ): Promise<{ rowsAffected: number; lastInsertId?: number }[]> {
        if (!this.db.batch) throw new TransactionNotSupportedError('batch')
        const statements = queries.map((q) => {
            if (!(q instanceof InsertQueryBuilder)) q.assertWhereClause()
            const { sql, params } = q.toSQL()
            return { query: sql, bindValues: params }
        })
        return this.db.batch(statements)
    }

    // --- Schema detection / signature ---
    private async ensureSchemaMeta(): Promise<void> {
        await this.db.execute(
            `CREATE TABLE IF NOT EXISTS _schema_meta
             (
                 key
                 TEXT
                 PRIMARY
                 KEY,
                 value
                 TEXT
                 NOT
                 NULL
             )`
        )
    }

    private async getSchemaMeta(key: string): Promise<string | null> {
        await this.ensureSchemaMeta()
        const rows = await this.db.select<any[]>(
            `SELECT value
             FROM _schema_meta
             WHERE key = ?`,
            [key]
        )
        return rows?.[0]?.value ?? null
    }

    private async setSchemaMeta(key: string, value: string): Promise<void> {
        await this.ensureSchemaMeta()
        await this.db.execute(
            `INSERT INTO _schema_meta(key, value)
             VALUES (?, ?) ON CONFLICT(key) DO
             UPDATE
             SET value = excluded.value`,
            [key, value]
        )
    }

    private normalizeColumn(col: AnySQLiteColumn): any {
        return {
            name: col._.name,
            type: col.type,
            pk: !!col.options.primaryKey,
            ai: !!col._.autoincrement,
            nn: !!col._.notNull,
            unique: !!col.options.unique,
            dv: isSqlFragment(col.options.default)
                ? { sql: this.ddlExpression(col.options.default) }
                : col.options.default ?? null,
            hasDefaultFn: col.options.$defaultFn !== undefined,
            hasOnUpdateFn: col.options.$onUpdateFn !== undefined,
            onDelete: col.options.references?.onDelete ?? null,
            onUpdate: col.options.references?.onUpdate ?? null,
            // Only present when used, so signatures of existing schemas don't change
            ...(col.options.generated && { gen: { sql: this.generatedExpression(col), mode: col.options.generated.mode } }),
            ...(col.options.uniqueName && { uq: col.options.uniqueName }),
        }
    }

    private computeModelSignature(): string {
        const entries = Array.from(this.tables.values()).map((tbl) => {
            const cols = Object.values(tbl._.columns)
                .map((c) => this.normalizeColumn(c))
                .sort((a, b) => a.name.localeCompare(b.name))
            // `extra` only when present, so signatures of existing schemas don't change
            const extra = tbl._.extra.map((e) => (e.kind === 'index' ? this.indexSql(tbl, e) : this.constraintSql(e)))
            return {
                table: tbl._.name,
                columns: cols,
                ...(extra.length > 0 && { extra }),
                ...(tbl._.view?.definition && { view: this.viewSql(tbl) }),
            }
        })
        entries.sort((a, b) => a.table.localeCompare(b.table))
        return JSON.stringify(entries)
    }

    getSchemaSignature(): string {
        return this.computeModelSignature()
    }

    async isSchemaDirty(): Promise<{
        dirty: boolean
        current: string
        stored: string | null
    }> {
        const sig = this.computeModelSignature()
        const stored = await this.getSchemaMeta('schema_signature')
        return { dirty: sig !== stored, current: sig, stored }
    }

    async migrateIfDirty(): Promise<boolean> {
        const status = await this.isSchemaDirty()
        if (status.dirty) {
            await this.migrate()
            await this.setSchemaMeta('schema_signature', this.computeModelSignature())
            return true
        }
        return false
    }

    async doesTableExist(tableName: string): Promise<boolean> {
        const result = await this.db.select<{ name: string }[]>(
            `SELECT name FROM sqlite_master WHERE type='table' AND name=?`,
            [tableName]
        )
        return result.length > 0
    }

    async dropTable(tableName: string): Promise<void> {
        await this.db.execute(`DROP TABLE IF EXISTS ${q(tableName)}`)
    }

    async doesColumnExist(tableName: string, columnName: string): Promise<boolean> {
        const result = await this.db.select<{ name: string }[]>(`SELECT name FROM pragma_table_xinfo(?)`, [tableName])
        return result.some((col) => col.name === columnName)
    }

    async renameTable(from: string, to: string): Promise<void> {
        await this.db.execute(`ALTER TABLE ${q(from)} RENAME TO ${q(to)}`)
    }

    async dropColumn(tableName: string, columnName: string): Promise<void> {
        await this.db.execute(`ALTER TABLE ${q(tableName)} DROP COLUMN ${q(columnName)}`)
    }

    async renameColumn(tableName: string, from: string, to: string): Promise<void> {
        await this.db.execute(`ALTER TABLE ${q(tableName)} RENAME COLUMN ${q(from)} TO ${q(to)}`)
    }
}

// Helper functions
/** All columns of a table, e.g. to spread into a selection: `db.select({ ...getColumns(users), n: count() })`. */
export const getColumns = <T extends AnyTable>(table: T) =>
    // The `~table` brand is type-only
    table._.columns as TableColumns<T['_']['columns'], T['_']['name']>

/** The same table under another name, for self-joins: `const parent = alias(users, 'parent')`. */
export const alias = <T extends AnyTable, TAlias extends string>(table: T, name: TAlias): SQLiteTable<T['_']['columns'], TAlias> => {
    const aliased = createTable(name, table._.columns, (key) => key, undefined)
    aliased._.alias = table._.alias ?? table._.name
    return aliased
}
