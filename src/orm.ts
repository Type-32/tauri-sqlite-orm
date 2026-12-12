import { Expression, isExpression, Kysely, RawBuilder, SqlBool } from 'kysely'
import { DatabaseLike, PinnedConnection, TauriDialect } from './dialect'
import { MigrationError, TauriORMError, TransactionNotSupportedError, TransactionRollbackError } from './errors'
import {
    SelectQueryBuilder,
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

    /** @deprecated Use `.primaryKey({ autoIncrement: true })`. */
    autoincrement(): SQLiteColumn<TName, TType, TMode, TNotNull, THasDefault, true, TEnum, TCustomType, TGenerated> {
        return this.with({ autoincrement: true })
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
        relations: Record<string, RelationConfig>
    }
    /** Type-only: `typeof users.$inferSelect`. */
    declare readonly $inferSelect: InferSelectModel<Table<TColumns, TTableName>>
    /** Type-only: `typeof users.$inferInsert`. */
    declare readonly $inferInsert: InferInsertModel<Table<TColumns, TTableName>>

    constructor(name: TTableName, columns: TColumns) {
        this._ = { name, columns, relations: {} }
    }
}

/** A table whose columns are also direct properties: `users.id === users._.columns.id`. */
export type SQLiteTable<TColumns extends Record<string, AnySQLiteColumn>, TTableName extends string> = Table<TColumns, TTableName> & TColumns

function createTable<TTableName extends string, TColumns extends Record<string, AnySQLiteColumn>>(
    tableName: TTableName,
    columns: TColumns,
    nameFromKey: (key: string) => string
): SQLiteTable<TColumns, TTableName> {
    const owned: Record<string, AnySQLiteColumn> = {}
    for (const [key, column] of Object.entries(columns)) {
        if (key === '_') throw new TauriORMError(`Table "${tableName}": "_" is reserved and cannot be used as a column key`)
        // Clone: a column object shared between tables (e.g. a spread `timestamps` bundle) needs its own name and owner.
        owned[key] = new SQLiteColumn(column._.name || nameFromKey(key), column.type, column.options)
    }
    const table = new Table(tableName, owned as TColumns)
    for (const column of Object.values(owned)) column.__table = table
    return Object.assign(table, owned as TColumns)
}

/** Define a table. Columns without an explicit name use their object key as the DB column name. */
export const sqliteTable = <TTableName extends string, TColumns extends Record<string, AnySQLiteColumn>>(
    tableName: TTableName,
    columns: TColumns
): SQLiteTable<TColumns, TTableName> => createTable(tableName, columns, (key) => key)

const words = (key: string) => key.match(/[A-Z]?[a-z]+|[0-9]+|[A-Z]+(?![a-z])/g) ?? [key]

/** Tables whose unnamed columns get snake_case DB names: `fullName: text()` → `full_name`. */
export const snakeCase = {
    table: <TTableName extends string, TColumns extends Record<string, AnySQLiteColumn>>(
        tableName: TTableName,
        columns: TColumns
    ): SQLiteTable<TColumns, TTableName> =>
        createTable(tableName, columns, (key) => words(key).map((w) => w.toLowerCase()).join('_')),
}

/** Tables whose unnamed columns get camelCase DB names: `full_name: text()` → `fullName`. */
export const camelCase = {
    table: <TTableName extends string, TColumns extends Record<string, AnySQLiteColumn>>(
        tableName: TTableName,
        columns: TColumns
    ): SQLiteTable<TColumns, TTableName> =>
        createTable(tableName, columns, (key) =>
            words(key)
                .map((w, i) => (i === 0 ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1).toLowerCase()))
                .join('')
        ),
}

// Kysely-based type aliases — kept for API surface compatibility
export type SQLCondition = Expression<SqlBool>
export type SQLAggregate<T = number> = Expression<T>
export type SQLSubquery = Expression<any>

// Main ORM Class
export class TauriORM {
    private tables: Map<string, AnyTable> = new Map()
    private kysely: Kysely<any>
    /** 0 on the root instance; n inside the n-th nested transaction callback. */
    private txDepth = 0

    constructor(
        private db: DatabaseLike,
        schema: Record<string, AnyTable> | undefined = undefined
    ) {
        this.kysely = new Kysely({ dialect: new TauriDialect(db) })

        if (schema) {
            for (const [, value] of Object.entries(schema)) {
                if (value instanceof Table) {
                    this.tables.set(value._.name, value)
                }
            }
        }
    }

    /** Compile a `sql` fragment for DDL, where bound parameters are impossible. */
    private ddlExpression(expr: RawBuilder<unknown>): string {
        const { sql, parameters } = expr.compile(this.kysely)
        if (parameters.length > 0) {
            throw new MigrationError(
                `Schema SQL cannot contain bound values (got ${parameters.length}): ${sql}. Use sql.raw(), sql.lit() or sql.ref() instead of \${value}.`
            )
        }
        return sql
    }

    private generatedExpression(col: AnySQLiteColumn): string | undefined {
        const generated = col.options.generated
        if (!generated) return undefined
        return this.ddlExpression(typeof generated.as === 'function' ? generated.as() : generated.as)
    }

    private buildColumnDefinition(col: AnySQLiteColumn, forAlterTable: boolean = false): string {
        let sql = `${col._.name} ${col.type}`
        const generated = this.generatedExpression(col)
        if (generated) sql += ` GENERATED ALWAYS AS (${generated}) ${col.options.generated!.mode.toUpperCase()}`
        if (col.options.primaryKey && !forAlterTable) {
            sql += ' PRIMARY KEY'
            if (col._.autoincrement) {
                sql += ' AUTOINCREMENT'
            }
        }
        if (col._.notNull) sql += ' NOT NULL'
        if (col.options.unique) sql += col.options.uniqueName ? ` CONSTRAINT ${col.options.uniqueName} UNIQUE` : ' UNIQUE'
        if (col.options.default !== undefined) {
            const value = col.options.default
            sql += ` DEFAULT ${
                isSqlFragment(value)
                    ? `(${this.ddlExpression(value)})`
                    : typeof value === 'string'
                      ? `'${value.replace(/'/g, "''")}'`
                      : value
            }`
        }
        if (col.options.references) {
            const ref = 'getRef' in col.options.references ? col.options.references.getRef() : col.options.references
            sql += ` REFERENCES ${ref.table._.name}(${ref.column._.name})`
            const opts = col.options.references
            if (opts.onDelete) sql += ` ON DELETE ${opts.onDelete.toUpperCase()}`
            if (opts.onUpdate) sql += ` ON UPDATE ${opts.onUpdate.toUpperCase()}`
        }
        return sql
    }

    async checkMigration(): Promise<{
        safe: boolean
        changes: {
            tablesToCreate: string[]
            tablesToRecreate: string[]
            tablesToDrop: string[]
            columnsToAdd: Array<{ table: string; column: string }>
        }
    }> {
        const dbTables = await this.db.select<{ name: string }[]>(
            `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`
        )
        const dbTableNames = new Set(dbTables.map((t) => t.name))
        const schemaTableNames = new Set(Array.from(this.tables.keys()))

        const changes = {
            tablesToCreate: [] as string[],
            tablesToRecreate: [] as string[],
            tablesToDrop: [] as string[],
            columnsToAdd: [] as Array<{ table: string; column: string }>,
        }

        // Check tables to create
        for (const tableName of schemaTableNames) {
            if (!dbTableNames.has(tableName)) {
                changes.tablesToCreate.push(tableName)
            }
        }

        // Check tables to drop
        for (const tableName of dbTableNames) {
            if (!schemaTableNames.has(tableName)) {
                changes.tablesToDrop.push(tableName)
            }
        }

        // Check for table recreation and column additions
        for (const table of this.tables.values()) {
            const tableName = table._.name
            if (!dbTableNames.has(tableName)) continue

            const existingTableInfo = await this.db.select<Array<{
                name: string
                type: string
                notnull: number
                dflt_value: any
                pk: number
                hidden: number
            }>>(`PRAGMA table_xinfo('${tableName}')`)

            const existingIndexes = await this.db.select<Array<{
                name: string
                unique: number
                origin: string
            }>>(`PRAGMA index_list('${tableName}')`)

            const uniqueColumns = new Set<string>()
            for (const index of existingIndexes) {
                if (index.unique === 1 && index.origin === 'u') {
                    const indexInfo = await this.db.select<Array<{ name: string }>>(`PRAGMA index_info('${index.name}')`)
                    if (indexInfo.length === 1) {
                        uniqueColumns.add(indexInfo[0].name)
                    }
                }
            }

            const existingColumns = new Map(existingTableInfo.map(c => [c.name, c]))
            const schemaColumns = table._.columns

            let needsRecreate = false

            for (const [colName, column] of Object.entries(schemaColumns)) {
                const dbColName = column._.name
                const existing = existingColumns.get(dbColName)

                if (!existing) {
                    if (!this.canAddColumnWithAlter(column)) {
                        needsRecreate = true
                        break
                    }
                    changes.columnsToAdd.push({ table: tableName, column: dbColName })
                } else {
                    const hasUniqueInDB = uniqueColumns.has(dbColName)
                    const wantsUnique = !!column.options.unique

                    if (hasUniqueInDB !== wantsUnique || this.hasColumnDefinitionChanged(column, existing)) {
                        needsRecreate = true
                        break
                    }
                }
            }

            // Check for removed columns (existingCol is DB name)
            for (const existingCol of existingColumns.keys()) {
                const schemaHasCol = Object.values(schemaColumns).some((c) => c._.name === existingCol)
                if (!schemaHasCol) {
                    needsRecreate = true
                    break
                }
            }

            if (needsRecreate) {
                changes.tablesToRecreate.push(tableName)
            }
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
            console.log('  Safe migration:', check.safe)
            return
        }
        const dbTables = await this.db.select<{ name: string }[]>(
            `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`
        )
        const dbTableNames = new Set(dbTables.map((t) => t.name))
        const schemaTableNames = new Set(Array.from(this.tables.keys()))

        // Create/update tables
        for (const table of this.tables.values()) {
            const tableName = table._.name
            const tableExists = dbTableNames.has(tableName)

            if (!tableExists) {
                // Table does not exist, create it
                const columnsSql = Object.values(table._.columns)
                    .map((col) => this.buildColumnDefinition(col))
                    .join(', ')
                const createSql = `CREATE TABLE ${tableName} (${columnsSql})`
                await this.db.execute(createSql)
            } else {
                // Table exists, check for schema changes
                const existingTableInfo = await this.db.select<Array<{
                    name: string
                    type: string
                    notnull: number
                    dflt_value: any
                    pk: number
                    hidden: number
                }>>(`PRAGMA table_xinfo('${tableName}')`)
                
                // Get existing UNIQUE constraints from indexes
                const existingIndexes = await this.db.select<Array<{
                    name: string
                    unique: number
                    origin: string
                }>>(`PRAGMA index_list('${tableName}')`)
                
                const uniqueColumns = new Set<string>()
                for (const index of existingIndexes) {
                    if (index.unique === 1 && index.origin === 'u') {
                        const indexInfo = await this.db.select<Array<{ name: string }>>(`PRAGMA index_info('${index.name}')`)
                        if (indexInfo.length === 1) {
                            uniqueColumns.add(indexInfo[0].name)
                        }
                    }
                }
                
                const existingColumns = new Map(existingTableInfo.map(c => [c.name, c]))
                const schemaColumns = table._.columns
                
                // Check if we need to recreate the table (column definition changes)
                let needsRecreate = false
                const columnsToAdd: AnySQLiteColumn[] = []
                
                for (const [colName, column] of Object.entries(schemaColumns)) {
                    const dbColName = column._.name
                    const existing = existingColumns.get(dbColName)
                    
                    if (!existing) {
                        // New column - check if it can be added with ALTER TABLE
                        if (this.canAddColumnWithAlter(column)) {
                            columnsToAdd.push(column)
                        } else {
                            needsRecreate = true
                            break
                        }
                    } else {
                        // Existing column - check if definition changed
                        const hasUniqueInDB = uniqueColumns.has(dbColName)
                        const wantsUnique = !!column.options.unique
                        
                        if (hasUniqueInDB !== wantsUnique) {
                            needsRecreate = true
                            break
                        }
                        
                        if (this.hasColumnDefinitionChanged(column, existing)) {
                            needsRecreate = true
                            break
                        }
                    }
                }
                
                // Check for removed columns (existingCol is DB name)
                if (options?.performDestructiveActions) {
                    for (const existingCol of existingColumns.keys()) {
                        const schemaHasCol = Object.values(schemaColumns).some((c) => c._.name === existingCol)
                        if (!schemaHasCol) {
                            needsRecreate = true
                            break
                        }
                    }
                }
                
                if (needsRecreate) {
                    // Recreate table with new schema
                    await this.recreateTable(tableName, table)
                } else if (columnsToAdd.length > 0) {
                    // Just add new columns with ALTER TABLE
                    for (const column of columnsToAdd) {
                        const columnSql = this.buildColumnDefinition(column, true)
                        await this.db.execute(`ALTER TABLE ${tableName} ADD COLUMN ${columnSql}`)
                    }
                }
            }
        }

        // Drop extra tables if destructive actions are enabled
        if (options?.performDestructiveActions) {
            for (const tableName of dbTableNames) {
                if (!schemaTableNames.has(tableName)) {
                    await this.dropTable(tableName)
                }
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
    
    private hasColumnDefinitionChanged(column: AnySQLiteColumn, existing: {
        name: string
        type: string
        notnull: number
        dflt_value: any
        pk: number
        hidden: number
    }): boolean {
        // table_xinfo: hidden 2 = virtual generated, 3 = stored generated
        if (!!column.options.generated !== (existing.hidden === 2 || existing.hidden === 3)) return true

        // Check if column type changed (normalize to uppercase)
        if (column.type.toUpperCase() !== existing.type.toUpperCase()) return true
        
        // Check if NOT NULL changed
        if (column._.notNull !== (existing.notnull === 1)) return true
        
        // Check if PRIMARY KEY changed
        if (!!column.options.primaryKey !== (existing.pk === 1)) return true
        
        // Check if default value changed
        const hasDefault = column.options.default !== undefined
        const existingHasDefault = existing.dflt_value !== null
        if (hasDefault !== existingHasDefault) return true
        
        // Check UNIQUE constraint (requires checking indexes)
        // For now, we'll check UNIQUE separately if needed
        
        return false
    }
    
    private async recreateTable(tableName: string, table: AnyTable): Promise<void> {
        const tempTableName = `${tableName}_new_${Date.now()}`
        
        // Create new table with updated schema
        const columnsSql = Object.values(table._.columns)
            .map((col) => this.buildColumnDefinition(col))
            .join(', ')
        await this.db.execute(`CREATE TABLE ${tempTableName} (${columnsSql})`)
        
        // Copy data from old table (only plain columns that exist in both; generated ones can't be written)
        const oldColumns = await this.db.select<Array<{ name: string }>>(`PRAGMA table_info('${tableName}')`)
        const oldColumnNames = oldColumns.map(c => c.name)
        const newColumnNames = Object.values(table._.columns).filter((c) => !c.options.generated).map((c) => c._.name)
        const commonColumns = oldColumnNames.filter(name => newColumnNames.includes(name))
        
        if (commonColumns.length > 0) {
            const columnsList = commonColumns.join(', ')
            await this.db.execute(
                `INSERT INTO ${tempTableName} (${columnsList}) SELECT ${columnsList} FROM ${tableName}`
            )
        }
        
        // Drop old table and rename new table
        await this.db.execute(`DROP TABLE ${tableName}`)
        await this.db.execute(`ALTER TABLE ${tempTableName} RENAME TO ${tableName}`)
    }

    select<T extends AnyTable, C extends (keyof T['_']['columns'])[] | undefined = undefined>(
        table: T,
        columns?: C
    ): SelectQueryBuilder<T, C> {
        const internalTable = this.tables.get(table._.name)
        if (!internalTable) {
            console.warn(
                `[Tauri-ORM] Table "${table._.name}" was not passed in the schema to the ORM constructor. Relations will not be available.`
            )
            return new SelectQueryBuilder(this.kysely, table, columns)
        }
        return new SelectQueryBuilder(this.kysely, internalTable as T, columns)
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
        as: (query: SelectQueryBuilder<any, any>) => WithQueryBuilder
    } {
        const withBuilder = new WithQueryBuilder(this.kysely)
        return {
            as: (query: SelectQueryBuilder<any, any>) => {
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
        callback: (tx: TauriORM) => Promise<T>,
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
        callback: (tx: TauriORM) => Promise<T>
    ): Promise<T> {
        await conn.execute(begin)
        const tx = new TauriORM(conn, Object.fromEntries(this.tables))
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

    /** Abort the current transaction: throws `TransactionRollbackError`, which `transaction()` rolls back and rethrows. */
    rollback(): never {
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
            return { table: tbl._.name, columns: cols }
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
        await this.db.execute(`DROP TABLE IF EXISTS ${tableName}`)
    }

    async doesColumnExist(tableName: string, columnName: string): Promise<boolean> {
        const result = await this.db.select<{ name: string }[]>(`PRAGMA table_xinfo('${tableName}')`)
        return result.some((col) => col.name === columnName)
    }

    async renameTable(from: string, to: string): Promise<void> {
        await this.db.execute(`ALTER TABLE ${from} RENAME TO ${to}`)
    }

    async dropColumn(tableName: string, columnName: string): Promise<void> {
        await this.db.execute(`ALTER TABLE ${tableName} DROP COLUMN ${columnName}`)
    }

    async renameColumn(tableName: string, from: string, to: string): Promise<void> {
        await this.db.execute(`ALTER TABLE ${tableName} RENAME COLUMN ${from} TO ${to}`)
    }
}

// Helper functions
export const getColumns = <T extends AnyTable>(table: T): T['_']['columns'] => table._.columns

/** @deprecated Use `getColumns` (Drizzle v1 name). */
export const getTableColumns = getColumns
