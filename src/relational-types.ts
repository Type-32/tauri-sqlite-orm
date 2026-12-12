import type { AnyTable, InferSelectModel } from './types'
import type { OneRelation, ManyRelation } from './relations-v2'

/** Maps relations() return type to typed relation configs with foreign table preserved */
export type InferRelationsMap<R extends Record<string, OneRelation | ManyRelation>> = {
    [K in keyof R]: R[K] extends OneRelation<infer T>
        ? R[K] extends { config?: { optional?: infer O } }
            ? { type: 'one'; foreignTable: T; optional: O }
            : { type: 'one'; foreignTable: T; optional?: true }
        : R[K] extends ManyRelation<infer T>
        ? { type: 'many'; foreignTable: T }
        : never
}

/** With/include object shape - matches NestedInclude from select builder */
export type WithShape = boolean | {
    columns?: string[] | Record<string, boolean | undefined>
    with?: Record<string, WithShape>
    // Listed so configs with only these keys still match (TS weak-type detection)
    where?: unknown
    orderBy?: unknown
    limit?: number
    offset?: number
}

/**
 * Apply a `columns` selection to a model (Drizzle semantics): `{ a: true }` keeps only `a`;
 * only-`false` entries drop those keys; anything else keeps the model as is.
 */
export type ApplyColumns<M, S> = S extends Record<string, boolean | undefined>
    ? true extends S[keyof S]
        ? Pick<M, { [K in keyof S]: S[K] extends true ? K : never }[keyof S] & keyof M>
        : Omit<M, { [K in keyof S]: S[K] extends false ? K : never }[keyof S]>
    : M

type ColumnsOf<W> = W extends { columns?: infer S } ? S : undefined

/** Map of table name -> relations() return type, for nested with support */
export type RelationsByTable = Record<string, Record<string, OneRelation | ManyRelation>>

/** Get relations for a table from the all-relations map */
export type GetRelationsForTable<
    TTable extends AnyTable,
    TAllRelations extends RelationsByTable
> = TAllRelations[TTable['_']['name']] extends Record<string, OneRelation | ManyRelation>
    ? InferRelationsMap<TAllRelations[TTable['_']['name']]>
    : Record<string, never>

/** Infer nested relation fields when TWith has a nested `with` */
type InferNestedFields<
    TForeignTable extends AnyTable,
    TWith extends WithShape,
    TAllRelations extends RelationsByTable
> = TWith extends { with?: infer TW }
    ? TW extends Record<string, WithShape>
        ? InferRelationFields<TForeignTable, GetRelationsForTable<TForeignTable, TAllRelations>, TAllRelations, TW>
        : unknown
    : unknown

/** Recursively build relation fields from a with object; relations set to `false` are left out. */
export type InferRelationFields<
    TTable extends AnyTable,
    TRelationsMap extends Record<string, { type: 'one' | 'many'; foreignTable: AnyTable }>,
    TAllRelations extends RelationsByTable,
    TWith extends Record<string, WithShape>
> = {
    [K in keyof TWith & keyof TRelationsMap as TWith[K] extends false | undefined ? never : K]:
        TRelationsMap[K] extends { type: 'one'; foreignTable: infer T; optional?: infer O }
        ? T extends AnyTable
            ? ([O] extends [false]
                ? ApplyColumns<InferSelectModel<T>, ColumnsOf<TWith[K]>> & InferNestedFields<T, TWith[K], TAllRelations>
                : (ApplyColumns<InferSelectModel<T>, ColumnsOf<TWith[K]>> & InferNestedFields<T, TWith[K], TAllRelations>) | null)
            : never
        : TRelationsMap[K] extends { type: 'many'; foreignTable: infer T }
        ? T extends AnyTable
            ? (ApplyColumns<InferSelectModel<T>, ColumnsOf<TWith[K]>> & InferNestedFields<T, TWith[K], TAllRelations>)[]
            : never
        : never
}

/**
 * Infer the result type of a select query that includes relations via `.include(with)`.
 *
 * Use this to type variables that hold results from relational queries, e.g.:
 *
 * @example
 * ```ts
 * export type User = InferSelectModel<typeof schema.user>
 *
 * const withRelationalObject = { sessions: true, accounts: true } as const
 * export type UserWithRelations = InferRelationalSelectModel<
 *   typeof schema.user,
 *   typeof schema.userRelations,
 *   typeof withRelationalObject
 * >
 * ```
 *
 * For nested includes, pass a map of table name -> relations as the fourth parameter:
 *
 * @example
 * ```ts
 * const withNested = { sessions: { with: { user: true } } } as const
 * type UserWithSessionsAndUser = InferRelationalSelectModel<
 *   typeof schema.user,
 *   typeof schema.userRelations,
 *   typeof withNested,
 *   { user: typeof userRelations; session: typeof sessionRelations }
 * >
 * ```
 *
 * @param TTable - The table type (e.g. typeof schema.user)
 * @param TRelations - The relations for this table (e.g. typeof schema.userRelations)
 * @param TWith - The with/include object shape (use `as const` for literal inference)
 * @param TAllRelations - Optional map of table name -> relations for nested `with` support
 */
export type InferRelationalSelectModel<
    TTable extends AnyTable,
    TRelations extends Record<string, OneRelation | ManyRelation>,
    TWith extends Record<string, WithShape>,
    TAllRelations extends RelationsByTable = { [K in TTable['_']['name']]: TRelations }
> = InferSelectModel<TTable> &
    InferRelationFields<TTable, InferRelationsMap<TRelations>, TAllRelations, TWith>
