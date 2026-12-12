// Drizzle-v2-style object filters (`where: { age: { gt: 18 }, posts: { published: true } }`) compiled to Kysely conditions.
// Shared by orm.query and by relation definitions (`r.many.posts({ where: { published: true } })`).
import { RawBuilder, sql, type Expression, type SqlBool } from 'kysely'
import type { AnySQLiteColumn, AnyTable, ExtractColumnType, RelationConfig } from './types'
import { and, or, not, type Condition } from './operators'
import { serializeValue } from './serialization'
import { QueryBuilderError, RelationError } from './errors'

/** Skip a filter key on purpose: `where: { id: userId ?? EmptyFilter }`. An explicit `undefined` throws instead. */
export const EmptyFilter: unique symbol = Symbol('EmptyFilter')

/** Per-column operator object. A bare value means `eq`, `null` means `isNull`. Multiple keys are ANDed. */
export type ColumnOperators<V> = {
    eq?: V
    ne?: V
    gt?: V
    gte?: V
    lt?: V
    lte?: V
    in?: readonly V[]
    notIn?: readonly V[]
    like?: string
    notLike?: string
    ilike?: string
    notIlike?: string
    between?: readonly [V, V]
    isNull?: true
    isNotNull?: true
    contains?: string
    startsWith?: string
    endsWith?: string
    /** @deprecated Use `in`. */
    inArray?: readonly V[]
    /** @deprecated Use `notIn`. */
    notInArray?: readonly V[]
    OR?: ColumnFilter<V>[]
    AND?: ColumnFilter<V>[]
    NOT?: ColumnFilter<V>
}

export type ColumnFilter<V> = V | null | typeof EmptyFilter | ColumnOperators<V>

/** `t` in `RAW`, `extras` and `orderBy` callbacks: each column as a qualified `sql` reference. */
export type ColumnRefs<T extends AnyTable> = {
    [K in keyof T['_']['columns']]: RawBuilder<ExtractColumnType<T['_']['columns'][K]>>
}

type RelationsLookup = (table: AnyTable) => Record<string, RelationConfig>

/** Object filter for a table. Relation keys (`posts: { … }`, `posts: true | false`) compile to EXISTS subqueries. */
export type SQLFilter<T extends AnyTable = AnyTable> = {
    [K in keyof T['_']['columns']]?: ColumnFilter<NonNullable<ExtractColumnType<T['_']['columns'][K]>>>
} & {
    AND?: SQLFilter<T>[]
    OR?: SQLFilter<T>[]
    NOT?: SQLFilter<T>
    RAW?: (t: ColumnRefs<T>, ops: { sql: typeof sql }) => Expression<unknown>
    [relation: string]: unknown
}

const OPERATOR_KEYS = new Set([
    'eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'notIn', 'like', 'notLike', 'ilike', 'notIlike', 'between',
    'isNull', 'isNotNull', 'contains', 'startsWith', 'endsWith', 'inArray', 'notInArray', 'OR', 'AND', 'NOT',
])

/** Columns of `table` as `sql` refs qualified by `alias`. */
export function columnRefs<T extends AnyTable>(table: T, alias: string): ColumnRefs<T> {
    const refs: Record<string, RawBuilder<unknown>> = {}
    for (const [key, col] of Object.entries(table._.columns)) refs[key] = sql`${sql.ref(`${alias}.${col._.name}`)}`
    // Built from the same keys the mapped type ranges over; value types are only known statically.
    return refs as ColumnRefs<T>
}

function isOperatorObject(v: unknown): v is ColumnOperators<unknown> {
    if (typeof v !== 'object' || v === null || Array.isArray(v) || v instanceof Date) return false
    const keys = Object.keys(v)
    return keys.length > 0 && keys.every((k) => OPERATOR_KEYS.has(k))
}

function compileColumn(col: AnySQLiteColumn, value: unknown, alias: string): Condition {
    const r = sql.ref(`${alias}.${col._.name}`)
    const v = (x: unknown) => sql.val(serializeValue(x, col))
    if (value === null) return sql<SqlBool>`${r} IS NULL`
    if (!isOperatorObject(value)) return sql<SqlBool>`${r} = ${v(value)}`

    const list = (values: readonly unknown[], negate: boolean) =>
        values.length === 0
            ? sql<SqlBool>`${sql.raw(negate ? '1 = 1' : '1 = 0')}`
            : sql<SqlBool>`${r} ${sql.raw(negate ? 'NOT IN' : 'IN')} (${sql.join(values.map(v))})`
    const parts: Condition[] = []
    for (const [op, operand] of Object.entries(value)) {
        if (operand === undefined) {
            throw new QueryBuilderError(`Filter operator "${op}" on column "${col._.name}" is undefined; omit it or use EmptyFilter`)
        }
        if (operand === EmptyFilter) continue
        switch (op) {
            case 'eq': parts.push(sql<SqlBool>`${r} = ${v(operand)}`); break
            case 'ne': parts.push(sql<SqlBool>`${r} != ${v(operand)}`); break
            case 'gt': parts.push(sql<SqlBool>`${r} > ${v(operand)}`); break
            case 'gte': parts.push(sql<SqlBool>`${r} >= ${v(operand)}`); break
            case 'lt': parts.push(sql<SqlBool>`${r} < ${v(operand)}`); break
            case 'lte': parts.push(sql<SqlBool>`${r} <= ${v(operand)}`); break
            case 'in': case 'inArray': parts.push(list(operand as unknown[], false)); break
            case 'notIn': case 'notInArray': parts.push(list(operand as unknown[], true)); break
            case 'like': parts.push(sql<SqlBool>`${r} LIKE ${sql.val(operand)}`); break
            case 'notLike': parts.push(sql<SqlBool>`${r} NOT LIKE ${sql.val(operand)}`); break
            case 'ilike': parts.push(sql<SqlBool>`${r} LIKE ${sql.val(operand)} COLLATE NOCASE`); break
            case 'notIlike': parts.push(sql<SqlBool>`${r} NOT LIKE ${sql.val(operand)} COLLATE NOCASE`); break
            case 'between': {
                const [min, max] = operand as [unknown, unknown]
                parts.push(sql<SqlBool>`${r} BETWEEN ${v(min)} AND ${v(max)}`)
                break
            }
            case 'isNull': if (operand) parts.push(sql<SqlBool>`${r} IS NULL`); break
            case 'isNotNull': if (operand) parts.push(sql<SqlBool>`${r} IS NOT NULL`); break
            case 'contains': parts.push(sql<SqlBool>`${r} LIKE ${sql.val(`%${operand}%`)}`); break
            case 'startsWith': parts.push(sql<SqlBool>`${r} LIKE ${sql.val(`${operand}%`)}`); break
            case 'endsWith': parts.push(sql<SqlBool>`${r} LIKE ${sql.val(`%${operand}`)}`); break
            case 'OR': parts.push(or(...(operand as unknown[]).map((f) => compileColumn(col, f, alias)))); break
            case 'AND': parts.push(and(...(operand as unknown[]).map((f) => compileColumn(col, f, alias)))); break
            case 'NOT': parts.push(not(compileColumn(col, operand, alias))); break
        }
    }
    return and(...parts)
}

/** Correlated EXISTS subquery for a relation key; `subFilter === true` means "has any", `false` "has none". */
function compileRelationFilter(
    relation: RelationConfig,
    parentAlias: string,
    alias: string,
    subFilter: SQLFilter | boolean,
    relationsOf: RelationsLookup
): Condition {
    const foreign = relation.foreignTable
    const ref = (a: string, col: AnySQLiteColumn) => sql.ref(`${a}.${col._.name}`)
    const conditions: Condition[] = []
    if (typeof subFilter === 'object') conditions.push(compileFilter(subFilter, foreign, alias, relationsOf))
    if (relation.where) conditions.push(relation.where(alias))

    let exists: Condition
    if (relation.junctionTable && relation.fromJunction && relation.toJunction) {
        const jAlias = `${alias}_jn`
        const { fromJunction: fromJ, toJunction: toJ } = relation
        const inner = and(sql<SqlBool>`${ref(alias, toJ.column)} = ${ref(jAlias, toJ.junctionColumn)}`, ...conditions)
        exists = sql<SqlBool>`EXISTS (SELECT 1 FROM ${sql.table(relation.junctionTable._.name)} AS ${sql.table(jAlias)} WHERE ${ref(jAlias, fromJ.junctionColumn)} = ${ref(parentAlias, fromJ.column)} AND EXISTS (SELECT 1 FROM ${sql.table(foreign._.name)} AS ${sql.table(alias)} WHERE ${inner}))`
    } else {
        const { fields, references } = relation
        if (!fields || !references) throw new RelationError(`Relation to "${foreign._.name}" has no join columns`)
        // one: parent.fields = foreign.references; many: foreign.fields = parent.references
        const join = fields.map((field, i) =>
            relation.type === 'one'
                ? sql<SqlBool>`${ref(alias, references[i])} = ${ref(parentAlias, field)}`
                : sql<SqlBool>`${ref(alias, field)} = ${ref(parentAlias, references[i])}`
        )
        exists = sql<SqlBool>`EXISTS (SELECT 1 FROM ${sql.table(foreign._.name)} AS ${sql.table(alias)} WHERE ${and(...join, ...conditions)})`
    }
    return subFilter === false ? not(exists) : exists
}

/** Compile an object filter on `table` (referenced as `alias`). */
export function compileFilter<T extends AnyTable>(filter: SQLFilter<T>, table: T, alias: string, relationsOf: RelationsLookup): Condition {
    const parts: Condition[] = []
    for (const [key, value] of Object.entries(filter)) {
        if (value === undefined) {
            throw new QueryBuilderError(`Filter key "${key}" on table "${table._.name}" is undefined; omit it or use EmptyFilter`)
        }
        if (value === EmptyFilter) continue
        if (key === 'AND') parts.push(and(...(value as SQLFilter<T>[]).map((f) => compileFilter(f, table, alias, relationsOf))))
        else if (key === 'OR') parts.push(or(...(value as SQLFilter<T>[]).map((f) => compileFilter(f, table, alias, relationsOf))))
        else if (key === 'NOT') parts.push(not(compileFilter(value as SQLFilter<T>, table, alias, relationsOf)))
        // A raw expression is used as a boolean condition
        else if (key === 'RAW') parts.push((value as NonNullable<SQLFilter<T>['RAW']>)(columnRefs(table, alias), { sql }) as Condition)
        else if (table._.columns[key]) parts.push(compileColumn(table._.columns[key], value, alias))
        else {
            const relation = relationsOf(table)[key]
            if (!relation) throw new QueryBuilderError(`Unknown column or relation "${key}" in filter for table "${table._.name}"`)
            // `posts: {}` filters nothing (Drizzle semantics)
            if (typeof value === 'object' && value !== null && Object.keys(value).length === 0) continue
            parts.push(compileRelationFilter(relation, alias, `${alias}__${key}`, value as SQLFilter | boolean, relationsOf))
        }
    }
    return and(...parts)
}
