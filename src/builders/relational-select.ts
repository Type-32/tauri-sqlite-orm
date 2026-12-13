// Internal engine behind `orm.query`: selects one table, LEFT JOINs its relations (`include`) and assembles nested
// results. Not exported from the package; the public select API is `db.select()` (./select.ts).
import { Expression, Kysely, QueryCreator, sql, SqlBool } from 'kysely'
import { and, Condition } from '../operators'
import { AnySQLiteColumn, AnyTable, InferSelectModel, RelationConfig } from '../types'
import { deserializeValue, displayParameters } from '../serialization'
import { runCompiled } from './query-base'

/** Map DB column names to TypeScript property names for a table */
function getDbNameToTsName(table: AnyTable): Record<string, string> {
    const map: Record<string, string> = {}
    for (const [tsName, col] of Object.entries(table._.columns)) {
        map[col._.name] = tsName
    }
    return map
}

/** Normalize result key - SQLite may return quoted aliases like "users.id" or """users.id""" */
function normalizeRowKey(key: string): string {
    let k = key
    while (k.length >= 2 && k[0] === '"' && k[k.length - 1] === '"') {
        k = k.slice(1, -1)
    }
    return k
}

/**
 * Column keys picked by a `columns` selection (Drizzle semantics): an array or `{ k: true }` keeps only those keys;
 * an object of only `false` values drops those keys; no selection keeps all.
 */
export function selectedColumnKeys(table: AnyTable, columns: string[] | Record<string, boolean | undefined> | undefined): string[] {
    const all = Object.keys(table._.columns)
    if (!columns) return all
    if (Array.isArray(columns)) return all.filter((k) => columns.includes(k))
    const included = Object.entries(columns).filter(([, v]) => v).map(([k]) => k)
    return included.length > 0
        ? all.filter((k) => included.includes(k))
        : all.filter((k) => columns[k] !== false)
}

/** Primary-key column keys; included in every relation selection for row deduplication. */
export function primaryKeyColumnKeys(table: AnyTable): string[] {
    const pkConstraint = table._.extra.find((e) => e.kind === 'primaryKey')
    return Object.entries(table._.columns)
        .filter(([, c]) => (pkConstraint ? pkConstraint.columns.includes(c) : c.options.primaryKey))
        .map(([k]) => k)
}

/** Resolve which columns to select for a relation. Always includes primary keys for deduplication. */
function resolveRelationColumns(table: AnyTable, include: NestedInclude): AnySQLiteColumn[] {
    const keys = new Set([
        ...selectedColumnKeys(table, typeof include === 'object' ? include.columns : undefined),
        ...primaryKeyColumnKeys(table),
    ])
    return Object.entries(table._.columns)
        .filter(([key]) => keys.has(key))
        .map(([, col]) => col)
}

type NestedInclude = boolean | {
    columns?: string[] | Record<string, boolean | undefined>
    with?: Record<string, NestedInclude>
    /** Predefined filter applied to the joined relation (receives the joined alias). */
    where?: (alias: string) => Condition
}

export type IncludeSpec = Record<string, NestedInclude>

export class RelationalSelect<TTable extends AnyTable> {
    private _builder: any
    private _table: TTable
    private _columns?: string[]
    private _includeRelations: IncludeSpec = {}
    private _hasLimit = false
    private _hasOffset = false
    /** SQL alias of each joined relation → its relation path from the root (`['posts', 'tags']`). */
    private _aliasPaths = new Map<string, string[]>()
    /** Joins/extras are added to `_builder` once; toSQL() and execute() may both trigger it. */
    private _applied = false
    private _extras?: (rootAlias: string) => Record<string, Expression<unknown>>
    /** Applied when the query is finalized (before the `_base` subquery wrap). */
    private _orderBy: { by: AnySQLiteColumn | Expression<unknown>; direction?: 'asc' | 'desc' }[] = []

    constructor(
        private readonly kysely: Kysely<any>,
        table: TTable,
        columns: string[] | undefined,
        /** Relations of a table, from the ORM instance's `relations`. */
        private readonly relationsOf: (table: AnyTable) => Record<string, RelationConfig>,
        private readonly creator: QueryCreator<any> = kysely
    ) {
        this._table = table
        this._columns = columns

        const selected = columns
            ? columns.map((c) => table._.columns[c as string])
            : Object.values(table._.columns)

        // sql.id quotes each part: a column name may contain a dot
        const colSelections = selected.map((col) => sql.id(table._.name, col._.name).as(`${table._.name}.${col._.name}`))
        this._builder = creator.selectFrom(table._.name).select(colSelections as any)
    }

    where(condition: Condition): this {
        this._builder = this._builder.where(condition)
        return this
    }

    /** `orderBy(column, 'desc')` or `orderBy(desc(column))`; an expression keeps its own direction unless one is passed. */
    orderBy(column: AnySQLiteColumn | Expression<any>, direction?: 'asc' | 'desc'): this {
        this._orderBy.push({ by: column, direction })
        return this
    }

    private applyOrderBy(): void {
        for (const { by, direction } of this._orderBy) {
            if ('toOperationNode' in by) {
                this._builder = direction ? this._builder.orderBy(by, direction) : this._builder.orderBy(by)
                continue
            }
            const table = by.__table?._.name ?? this._table._.name
            this._builder = this._builder.orderBy(sql.id(table, by._.name), direction ?? 'asc')
        }
    }

    limit(count: number): this {
        this._hasLimit = true
        this._builder = this._builder.limit(count)
        return this
    }

    offset(count: number): this {
        this._hasOffset = true
        this._builder = this._builder.offset(count)
        return this
    }

    include(relations: IncludeSpec): this {
        this._includeRelations = { ...this._includeRelations, ...relations }
        return this
    }

    /** Computed columns for orm.query `extras`; receives the alias the root table is selected as. */
    extras(build: (rootAlias: string) => Record<string, Expression<unknown>>): this {
        this._extras = build
        return this
    }

    private hasSelfReferenceInIncludes(
        table: AnyTable,
        relations: Record<string, NestedInclude>,
        depth: number = 0
    ): boolean {
        if (depth > 10) return false
        for (const [relName, include] of Object.entries(relations)) {
            if (!include) continue
            const rel = this.relationsOf(table)[relName]
            if (!rel) continue
            if (rel.foreignTable === table) return true
            if (typeof include === 'object' && include.with) {
                if (this.hasSelfReferenceInIncludes(rel.foreignTable, include.with, depth + 1))
                    return true
            }
        }
        return false
    }

    private applyIncludes(): void {
        if (this._applied) return
        this._applied = true
        this.applyOrderBy()
        const hasIncludes = Object.values(this._includeRelations).some((i) => i)
        const baseTableName = this._table._.name
        const needsSubquery =
            hasIncludes &&
            (this.hasSelfReferenceInIncludes(this._table, this._includeRelations as any) ||
                this._hasLimit ||
                this._hasOffset)

        // Wrap in a subquery when: a self-reference is included (avoids ambiguous column
        // names), or LIMIT/OFFSET is set alongside includes (so the limit applies to the
        // root entity rather than truncating the joined relation rows).
        // Re-select with simple aliases so _base.id works; then re-alias to "table.col" for processRelationResults.
        if (needsSubquery) {
            const selected = this._columns
                ? this._columns.map((c) => this._table._.columns[c as string])
                : Object.values(this._table._.columns)
            const baseAliases = selected.map(
                (col) => `${this._table._.name}.${col._.name}`
            )
            const subSelect = selected.map((c) =>
                sql.id(this._table._.name, c._.name).as(c._.name)
            )
            const subquery = this._builder.clearSelect().select(subSelect as any)
            this._builder = this.creator.selectFrom(subquery.as('_base'))
            for (let i = 0; i < selected.length; i++) {
                const col = selected[i]
                const outAlias = baseAliases[i]
                this._builder = this._builder.select(
                    sql.id('_base', col._.name).as(outAlias)
                )
            }
        }

        const processRelations = (
            parentTable: AnyTable,
            parentAlias: string,
            relations: Record<string, NestedInclude>,
            parentPath: string[],
            depth: number = 0
        ) => {
            if (depth > 10) {
                console.warn('[Tauri-ORM] Maximum relation depth (10) exceeded.')
                return
            }

            for (const [relationName, include] of Object.entries(relations)) {
                if (!include) continue

                const relation = this.relationsOf(parentTable)[relationName]
                if (!relation) {
                    console.warn(
                        `[Tauri-ORM] Relation "${relationName}" not found on table "${parentTable._.name}". Skipping.`
                    )
                    continue
                }

                const foreignTable = relation.foreignTable
                // Numbered, not `${parent}_${relation}`: relation names may contain underscores, and
                // `posts_tags` vs nested `posts` → `tags` would collide
                const foreignAlias = `__rel${this._aliasPaths.size}`
                const path = [...parentPath, relationName]
                this._aliasPaths.set(foreignAlias, path)
                const aliasedCols = resolveRelationColumns(foreignTable, include).map((col) =>
                    sql.id(foreignAlias, col._.name).as(`${foreignAlias}.${col._.name}`)
                )
                const ref = (alias: string, col: AnySQLiteColumn) => sql.id(alias, col._.name)
                const equalities = (pairs: [Expression<unknown>, Expression<unknown>][]) =>
                    sql<SqlBool>`${sql.join(pairs.map(([a, b]) => sql`${a} = ${b}`), sql` AND `)}`
                // Predefined relation filter and per-query `where` both go into the join to the foreign table
                const filters = [
                    relation.where?.(foreignAlias),
                    typeof include === 'object' ? include.where?.(foreignAlias) : undefined,
                ].filter((c): c is Condition => c !== undefined)

                if (relation.junctionTable && relation.fromJunction && relation.toJunction) {
                    // Many-to-many via through(): parent -> junction -> foreign
                    const junctionAlias = `${foreignAlias}_jn`
                    const { fromJunction: fromJ, toJunction: toJ } = relation
                    const toJunction = equalities([[ref(parentAlias, fromJ.column), ref(junctionAlias, fromJ.junctionColumn)]])
                    const toForeign = and(equalities([[ref(junctionAlias, toJ.junctionColumn), ref(foreignAlias, toJ.column)]]), ...filters)
                    this._builder = this._builder
                        .leftJoin(`${relation.junctionTable._.name} as ${junctionAlias}`, (join: any) => join.on(toJunction))
                        .leftJoin(`${foreignTable._.name} as ${foreignAlias}`, (join: any) => join.on(toForeign))
                        .select(aliasedCols as any)
                } else if (relation.fields && relation.references) {
                    const { fields, references } = relation
                    // one: parent.fields = foreign.references; many: foreign.fields = parent.references
                    const pairs = fields.map((field, i): [Expression<unknown>, Expression<unknown>] =>
                        relation.type === 'one'
                            ? [ref(parentAlias, field), ref(foreignAlias, references[i])]
                            : [ref(foreignAlias, field), ref(parentAlias, references[i])]
                    )
                    this._builder = this._builder
                        .leftJoin(`${foreignTable._.name} as ${foreignAlias}`, (join: any) => join.on(and(equalities(pairs), ...filters)))
                        .select(aliasedCols as any)
                }

                if (typeof include === 'object' && include.with) {
                    processRelations(foreignTable, foreignAlias, include.with, path, depth + 1)
                }
            }
        }

        const rootAlias = needsSubquery ? '_base' : baseTableName
        processRelations(this._table, rootAlias, this._includeRelations as any, [], 0)

        if (this._extras) {
            for (const [key, expr] of Object.entries(this._extras(rootAlias))) {
                this._builder = this._builder.select(sql`${expr}`.as(`${baseTableName}.${key}`))
            }
        }

    }

    private async run(builder: any): Promise<any[]> {
        return (await runCompiled(this.kysely, builder.compile())).rows
    }

    async execute(): Promise<InferSelectModel<TTable>[]> {
        this.applyIncludes()
        return this.processRows(await this.run(this._builder))
    }

    private processRows(rawResults: any[]): InferSelectModel<TTable>[] {
        const hasIncludes = Object.values(this._includeRelations).some((i) => i)
        if (hasIncludes) {
            return this.processRelationResults(rawResults) as InferSelectModel<TTable>[]
        }

        const prefix = `${this._table._.name}.`
        const dbNameToTs = getDbNameToTsName(this._table)
        return rawResults.map((row: any) => {
            const out: Record<string, any> = {}
            for (const key in row) {
                const normKey = normalizeRowKey(key)
                const dbColName = normKey.startsWith(prefix) ? normKey.slice(prefix.length) : normKey
                const tsName = dbNameToTs[dbColName] ?? dbColName
                const column = this._table._.columns[tsName]
                out[tsName] = column ? deserializeValue(row[key], column) : row[key]
            }
            return out
        }) as InferSelectModel<TTable>[]
    }

    private processRelationResults(rawResults: any[]): any[] {
        if (!rawResults.length) return []

        const mainTablePks = primaryKeyColumnKeys(this._table).map((key) => this._table._.columns[key]._.name)

        if (mainTablePks.length === 0) return rawResults

        const groupedResults = new Map<string, any>()

        const setNestedValue = (obj: any, path: string[], columnName: string, value: any) => {
            let cur = obj
            for (let i = 0; i < path.length; i++) {
                const key = path[i]
                if (i === path.length - 1) {
                    if (!cur[key]) cur[key] = {}
                    cur[key][columnName] = value
                } else {
                    if (!cur[key]) cur[key] = {}
                    cur = cur[key]
                }
            }
        }

        const getNestedRelation = (table: AnyTable, path: string[]): any => {
            let current = table
            let relation: any = null
            for (const name of path) {
                relation = this.relationsOf(current)[name]
                if (!relation) return null
                current = relation.foreignTable
            }
            return relation
        }

        for (const row of rawResults) {
            const getVal = (logicalKey: string) => {
                const quoted = `"${logicalKey}"`
                return row[quoted] ?? row[logicalKey]
            }
            const mainTableKey = mainTablePks
                .map((pk) => getVal(`${this._table._.name}.${pk}`) ?? getVal(pk))
                .join('_')

            if (!groupedResults.has(mainTableKey)) {
                groupedResults.set(mainTableKey, {})
            }

            const result = groupedResults.get(mainTableKey)!
            const relations: any = {}

            for (const [key, value] of Object.entries(row)) {
                const normKey = normalizeRowKey(key)
                if (!normKey.includes('.')) {
                    const mainDbToTs = getDbNameToTsName(this._table)
                    const tsName = mainDbToTs[normKey] ?? normKey
                    const column = this._table._.columns[tsName]
                    result[tsName] = column ? deserializeValue(value, column) : value
                    continue
                }

                // The root table's name may contain a dot; relation aliases (`__rel0`) never do
                const rootPrefix = `${this._table._.name}.`
                const dotIndex = normKey.startsWith(rootPrefix) ? rootPrefix.length - 1 : normKey.indexOf('.')
                const tableAlias = normKey.slice(0, dotIndex)
                const columnName = normKey.slice(dotIndex + 1)

                if (tableAlias === this._table._.name) {
                    const mainDbToTs = getDbNameToTsName(this._table)
                    const tsName = mainDbToTs[columnName] ?? columnName
                    const column = this._table._.columns[tsName]
                    result[tsName] = column ? deserializeValue(value, column) : value
                } else {
                    // Junction tables (through()) are joined but never selected, so every alias here is a relation's
                    const path = this._aliasPaths.get(tableAlias)
                    if (path) {
                        const relationConfig = getNestedRelation(this._table, path)
                        const foreignTable = relationConfig?.foreignTable
                        const foreignDbToTs = foreignTable ? getDbNameToTsName(foreignTable) : {}
                        const tsName = foreignDbToTs[columnName] ?? columnName
                        const col = foreignTable?._.columns?.[tsName]
                        setNestedValue(relations, path, tsName, col ? deserializeValue(value, col) : value)
                    } else {
                        if (!result[tableAlias]) result[tableAlias] = {}
                        result[tableAlias][columnName] = value
                    }
                }
            }

            const attachRelations = (target: any, relData: any, table: AnyTable) => {
                for (const [relName, data] of Object.entries(relData)) {
                    const relationConfig = this.relationsOf(table)[relName]
                    if (!relationConfig) continue

                    const directData: any = {}
                    const nestedData: any = {}

                    if (typeof data === 'object' && data !== null) {
                        for (const [k, v] of Object.entries(data as any)) {
                            if (typeof v === 'object' && v !== null) {
                                nestedData[k] = v
                            } else {
                                directData[k] = v
                            }
                        }
                    }

                    const hasData = Object.values(directData).some(
                        (v) => v !== null && v !== undefined && v !== ''
                    )

                    if (relationConfig.type === 'many') {
                        if (!target[relName]) target[relName] = []
                        if (hasData) {
                            // Property keys: relation rows are keyed by TS names, not DB column names
                            const relPks = primaryKeyColumnKeys(relationConfig.foreignTable)
                            const key = relPks.map((pk) => directData[pk]).join('_')
                            if (
                                relPks.length === 0 ||
                                !target[relName].some(
                                    (r: any) => relPks.map((pk) => r[pk]).join('_') === key
                                )
                            ) {
                                const newItem = { ...directData }
                                if (Object.keys(nestedData).length > 0) {
                                    attachRelations(newItem, nestedData, relationConfig.foreignTable)
                                }
                                target[relName].push(newItem)
                            }
                        }
                    } else {
                        if (hasData || Object.keys(nestedData).length > 0) {
                            target[relName] = { ...directData }
                            if (Object.keys(nestedData).length > 0) {
                                attachRelations(
                                    target[relName],
                                    nestedData,
                                    relationConfig.foreignTable
                                )
                            }
                        }
                    }
                }
            }

            attachRelations(result, relations, this._table)
        }

        return Array.from(groupedResults.values())
    }

    async all(): Promise<InferSelectModel<TTable>[]> {
        return this.execute()
    }

    async get(): Promise<InferSelectModel<TTable> | undefined> {
        this.limit(1)
        const result = await this.execute()
        return result[0]
    }

    toSQL(): { sql: string; params: any[] } {
        this.applyIncludes()
        const compiled = this._builder.compile()
        return { sql: compiled.sql, params: displayParameters(compiled.parameters) }
    }

}
