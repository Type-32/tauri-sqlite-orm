/**
 * Relations v2 API - Drizzle-style defineRelations with from/to and many-without-one.
 * Use defineRelations() for a single place to define all relations, or defineRelationsPart() to split into parts,
 * then pass the result to the ORM: `new TauriORM(db, { schema, relations })`.
 */

import { AnySQLiteColumn, AnyTable, RelationConfig, ThroughRef } from './types'
import { Table } from './orm'
import type { Condition } from './operators'
import { compileFilter, type SQLFilter } from './filters'
import { RelationError } from './errors'

/** Predefined filter on the related table: an object filter (`{ published: true }`) or, deprecated, `(alias) => Condition`. */
export type RelationWhere<T extends AnyTable = AnyTable> = SQLFilter<T> | ((alias: string) => Condition)

/** Set on every relation by defineRelations(). */
interface Resolution {
    /** The table that owns the relation. */
    source?: AnyTable
    /** The relation's key, e.g. `posts` in `users: { posts: r.many.posts() }`. */
    name?: string
    /** Join config with from/to inferred where they were left out. */
    resolved?: RelationConfig
}

/** One relation: the current table belongs to one record of the foreign table (many-to-one / one-to-one). */
export class OneRelation<
    T extends AnyTable = AnyTable,
    TOptional extends boolean | undefined = boolean | undefined
> implements Resolution {
    /** Discriminant: keeps one() and many() apart for type inference (their configs are otherwise compatible). */
    readonly kind = 'one' as const
    source?: AnyTable
    name?: string
    resolved?: RelationConfig

    constructor(
        public foreignTable: T,
        public config?: {
            fields?: AnySQLiteColumn[]
            references?: AnySQLiteColumn[]
            optional?: TOptional
            alias?: string
            where?: RelationWhere
        }
    ) {}
}

/** Many relation: the current table has many records of the foreign table (one-to-many / many-to-many). */
export class ManyRelation<T extends AnyTable = AnyTable> implements Resolution {
    readonly kind = 'many' as const
    source?: AnyTable
    name?: string
    resolved?: RelationConfig

    constructor(
        public foreignTable: T,
        public config?: {
            from?: AnySQLiteColumn[]
            to?: AnySQLiteColumn[]
            through?: {
                junctionTable: AnyTable
                fromRef: { column: AnySQLiteColumn; junctionColumn: AnySQLiteColumn }
                toRef: { column: AnySQLiteColumn; junctionColumn: AnySQLiteColumn }
            }
            optional?: boolean
            alias?: string
            where?: RelationWhere
        }
    ) {}
}

/** The value returned by defineRelations(): table key → relation name → relation. */
export type RelationsValue = Record<string, Record<string, OneRelation | ManyRelation>>

/** Extract tables from a schema object (filters to Table instances). */
function extractTables(schema: Record<string, unknown>): Record<string, AnyTable> {
    const tables: Record<string, AnyTable> = {}
    for (const [key, value] of Object.entries(schema)) {
        if (value instanceof Table) tables[key] = value
    }
    return tables
}

/**
 * Options for one(). `from` (this table's FK columns) and `to` (the foreign columns) may be left out when exactly
 * one foreign key links the two tables. `optional` is captured literally so `optional: false` is non-null at the type level.
 */
export interface OneRelationOptions<TOptional extends boolean | undefined = boolean | undefined, TForeign extends AnyTable = AnyTable> {
    from?: AnySQLiteColumn | AnySQLiteColumn[]
    to?: AnySQLiteColumn | AnySQLiteColumn[]
    optional?: TOptional
    alias?: string
    where?: RelationWhere<TForeign>
}

/**
 * Options for many(). Without from/to, the join is inferred from the matching one() relation on the other table
 * (paired by `alias` when given), else from the single foreign key between the tables. `through()` for many-to-many.
 */
export interface ManyRelationOptions<TForeign extends AnyTable = AnyTable> {
    from?: AnySQLiteColumn | AnySQLiteColumn[] | ThroughRef
    to?: AnySQLiteColumn | AnySQLiteColumn[] | ThroughRef
    optional?: boolean
    alias?: string
    /** Predefined filter on the related table, e.g. `{ published: true }`. */
    where?: RelationWhere<TForeign>
}

/** Normalize column(s) to array */
function toArray(col: AnySQLiteColumn | AnySQLiteColumn[]): AnySQLiteColumn[] {
    return Array.isArray(col) ? col : [col]
}

/** Check if value is a ThroughRef (column chained with a junction column). */
function isThroughRef(v: unknown): v is ThroughRef {
    return (
        typeof v === 'object' &&
        v !== null &&
        'column' in v &&
        'junctionColumn' in v &&
        'junctionTable' in v
    )
}

/** Extract table keys from schema (values that extend AnyTable) */
type ExtractTableKeys<T> = { [K in keyof T]: T[K] extends AnyTable ? K : never }[keyof T]
type ExtractTables<T extends Record<string, unknown>> = Pick<
    T,
    Extract<ExtractTableKeys<T>, keyof T>
> extends infer R
    ? R extends Record<string, AnyTable>
        ? R
        : Record<string, AnyTable>
    : Record<string, AnyTable>

/** Build the r object passed to defineRelations callback - all properties required to avoid TS2722 */
export type BuildR<Tables extends Record<string, AnyTable>> = {
    [K in keyof Tables]: Tables[K]['_']['columns']
} & {
    one: {
        [K in keyof Tables]: <const TOptional extends boolean | undefined = undefined>(
            opts?: OneRelationOptions<TOptional, Tables[K]>
        ) => OneRelation<Tables[K], TOptional>
    }
    many: {
        [K in keyof Tables]: (opts?: ManyRelationOptions<Tables[K]>) => ManyRelation<Tables[K]>
    }
}

function buildR<Tables extends Record<string, AnyTable>>(tables: Tables): BuildR<Tables> {
    const tableRefs: Record<string, Record<string, AnySQLiteColumn>> = {}
    const oneFns: Record<string, (opts?: OneRelationOptions) => OneRelation<AnyTable>> = {}
    const manyFns: Record<string, (opts?: ManyRelationOptions) => ManyRelation<AnyTable>> = {}

    for (const [tableKey, foreignTable] of Object.entries(tables)) {
        tableRefs[tableKey] = { ...foreignTable._.columns }
        oneFns[tableKey] = (opts) =>
            new OneRelation(foreignTable, {
                fields: opts?.from && toArray(opts.from),
                references: opts?.to && toArray(opts.to),
                optional: opts?.optional,
                alias: opts?.alias,
                where: opts?.where,
            })
        manyFns[tableKey] = (opts) => {
            const common = { optional: opts?.optional, alias: opts?.alias, where: opts?.where }
            if (isThroughRef(opts?.from) && isThroughRef(opts?.to)) {
                return new ManyRelation(foreignTable, {
                    ...common,
                    through: {
                        junctionTable: opts.from.junctionTable,
                        fromRef: { column: opts.from.column, junctionColumn: opts.from.junctionColumn },
                        toRef: { column: opts.to.column, junctionColumn: opts.to.junctionColumn },
                    },
                })
            }
            return new ManyRelation(foreignTable, {
                ...common,
                from: opts?.from && toArray(opts.from as AnySQLiteColumn | AnySQLiteColumn[]),
                to: opts?.to && toArray(opts.to as AnySQLiteColumn | AnySQLiteColumn[]),
            })
        }
    }

    return { ...tableRefs, one: oneFns, many: manyFns } as unknown as BuildR<Tables>
}

/** Foreign keys from `child` to `parent` (column-level references and table-level foreignKey()). */
function foreignKeyLinks(child: AnyTable, parent: AnyTable): { from: AnySQLiteColumn[]; to: AnySQLiteColumn[] }[] {
    const links: { from: AnySQLiteColumn[]; to: AnySQLiteColumn[] }[] = []
    for (const col of Object.values(child._.columns)) {
        const refs = col.options.references
        if (!refs) continue
        const target = 'getRef' in refs ? refs.getRef() : refs
        if (target.table._.name === parent._.name) links.push({ from: [col], to: [target.column] })
    }
    for (const extra of child._.extra) {
        if (extra.kind === 'foreignKey' && extra.foreignColumns[0].__table?._.name === parent._.name) {
            links.push({ from: extra.columns, to: extra.foreignColumns })
        }
    }
    return links
}

function toWhere(foreign: AnyTable, where: RelationWhere | undefined): RelationConfig['where'] {
    if (!where || typeof where === 'function') return where
    // Only the related table's columns: relation keys inside a relation's own filter aren't resolvable here
    return (alias) => compileFilter(where, foreign, alias, () => ({}))
}

function resolveOne(rel: OneRelation): RelationConfig {
    const source = rel.source!
    const label = `${source._.name}.${rel.name}`
    let { fields, references } = rel.config ?? {}
    if (!fields?.length || !references?.length) {
        const links = foreignKeyLinks(source, rel.foreignTable)
        if (links.length !== 1) {
            throw new RelationError(
                `Cannot infer relation ${label}: ${links.length === 0 ? 'no' : links.length} foreign key(s) from "${source._.name}" to "${rel.foreignTable._.name}". Pass { from, to }.`
            )
        }
        ;({ from: fields, to: references } = links[0])
    }
    const config = rel.config
    return { type: 'one', foreignTable: rel.foreignTable, fields, references, optional: config?.optional, alias: config?.alias, where: toWhere(rel.foreignTable, config?.where) }
}

function resolveMany(rel: ManyRelation, all: (OneRelation | ManyRelation)[]): RelationConfig {
    const source = rel.source!
    const foreign = rel.foreignTable
    const config = rel.config
    const base: RelationConfig = { type: 'many', foreignTable: foreign, optional: config?.optional, alias: config?.alias, where: toWhere(foreign, config?.where) }
    if (config?.through) {
        const { junctionTable, fromRef, toRef } = config.through
        return { ...base, junctionTable, fromJunction: fromRef, toJunction: { junctionColumn: toRef.junctionColumn, column: toRef.column } }
    }
    // JOIN is `foreign.<fields> = source.<references>`
    if (config?.from?.length && config?.to?.length) return { ...base, fields: config.to, references: config.from }

    const reverse = all.filter(
        (r): r is OneRelation =>
            r instanceof OneRelation && r.source === foreign && r.foreignTable._.name === source._.name && r.config?.alias === config?.alias
    )
    if (reverse.length === 1) return { ...base, fields: reverse[0].resolved!.fields, references: reverse[0].resolved!.references }

    const links = foreignKeyLinks(foreign, source)
    if (links.length === 1) return { ...base, fields: links[0].from, references: links[0].to }
    throw new RelationError(
        `Cannot infer relation ${source._.name}.${rel.name}: ${reverse.length > 1 ? `${reverse.length} matching one() relations` : `${links.length === 0 ? 'no' : links.length} foreign key(s)`} between "${foreign._.name}" and "${source._.name}". Pass { from, to }, or pair with a one() relation via the same alias.`
    )
}

/**
 * Define all relations for your schema in one place (v2 API) and pass the result to the ORM:
 * `new TauriORM(db, { schema, relations })`. Join columns are resolved here: omitted from/to are inferred
 * from foreign keys or the matching reverse relation, and ambiguity throws a `RelationError`.
 *
 * Relations are also attached to the tables themselves; that's only used by the deprecated
 * `new TauriORM(db, schema)` form and will be removed in the next major.
 *
 * @example
 * ```ts
 * export const relations = defineRelations(schema, (r) => ({
 *   users: { posts: r.many.posts() },
 *   posts: { author: r.one.users({ from: r.posts.userId, to: r.users.id }) },
 * }))
 * ```
 */
export function defineRelations<
    TSchema extends Record<string, unknown>,
    TRelations extends Record<string, Record<string, OneRelation | ManyRelation>>
>(
    schema: TSchema,
    callback: (r: BuildR<ExtractTables<TSchema>>) => TRelations
): TRelations {
    const tables = extractTables(schema) as ExtractTables<TSchema>
    const result = callback(buildR(tables))
    const all: (OneRelation | ManyRelation)[] = []
    for (const [tableKey, rels] of Object.entries(result)) {
        const table = (tables as Record<string, AnyTable>)[tableKey]
        if (!table) continue
        for (const [name, rel] of Object.entries(rels)) {
            rel.source = table
            rel.name = name
            all.push(rel)
        }
    }
    // one() first: many() may be inferred from its reverse one()
    for (const rel of all) if (rel instanceof OneRelation) rel.resolved = resolveOne(rel)
    for (const rel of all) if (rel instanceof ManyRelation) rel.resolved = resolveMany(rel, all)
    for (const rel of all) rel.source!._.relations[rel.name!] = rel.resolved!
    return result
}

/**
 * Define a part of relations; merge parts with spread: `relations: { ...relations, ...part }`.
 * A many() without from/to can only pair with a one() defined in the same part (foreign-key inference works across parts).
 */
export const defineRelationsPart = defineRelations

/** Table name → relation name → resolved config, for an ORM instance. */
export function relationsByTableName(relations: RelationsValue): Map<string, Record<string, RelationConfig>> {
    const map = new Map<string, Record<string, RelationConfig>>()
    for (const rels of Object.values(relations)) {
        for (const rel of Object.values(rels)) {
            if (!rel.source || !rel.resolved) throw new RelationError('`relations` must come from defineRelations() / defineRelationsPart()')
            const tableName = rel.source._.name
            map.set(tableName, { ...map.get(tableName), [rel.name!]: rel.resolved })
        }
    }
    return map
}
