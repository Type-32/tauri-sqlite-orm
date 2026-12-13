// Core Types
import type { Expression, RawBuilder } from 'kysely'
import type { Placeholder } from './placeholder'
import type { SQLiteColumn, Table } from './orm'
import type { Condition } from './operators'

export type ColumnDataType = 'TEXT' | 'INTEGER' | 'REAL' | 'BLOB' | 'BOOLEAN' | 'NUMERIC'
export type Mode = 'default' | 'timestamp' | 'timestamp_ms' | 'json' | 'boolean' | 'bigint'
// Column Value Types Mapping
export type ColumnValueTypes<TType extends ColumnDataType, TMode extends Mode> = TType extends 'TEXT'
    ? TMode extends 'json'
        ? unknown // Use unknown instead of any for JSON - requires $type<T>() for proper typing
        : string
    : TType extends 'INTEGER'
    ? TMode extends 'timestamp' | 'timestamp_ms'
        ? Date
        : TMode extends 'boolean'
        ? boolean
        : number
    : TType extends 'REAL'
    ? number
    : TType extends 'BOOLEAN'
    ? boolean
    : TType extends 'BLOB'
    ? TMode extends 'json'
        ? unknown // Use unknown instead of any for JSON - requires $type<T>() for proper typing
        : TMode extends 'bigint'
        ? bigint
        : Uint8Array
    : TType extends 'NUMERIC'
    ? TMode extends 'bigint'
        ? bigint
        : number
    : never

// Column Options
export interface ColumnOptions<TData, TEnum extends readonly string[] = readonly string[]> {
    notNull?: boolean
    /** A literal value, or a `sql` expression emitted verbatim in the DDL (e.g. sql`(CURRENT_TIMESTAMP)`). */
    default?: TData | RawBuilder<unknown>
    $defaultFn?: () => TData
    primaryKey?: boolean
    autoincrement?: boolean
    unique?: boolean
    /** Constraint name for a column-level UNIQUE. */
    uniqueName?: string
    generated?: { as: RawBuilder<unknown> | (() => RawBuilder<unknown>); mode: 'virtual' | 'stored' }
    references?:
        | {
              table: AnyTable
              column: AnySQLiteColumn
              onDelete?: 'cascade' | 'set null' | 'set default' | 'restrict' | 'no action'
              onUpdate?: 'cascade' | 'set null' | 'set default' | 'restrict' | 'no action'
          }
        | {
              getRef: () => { table: AnyTable; column: AnySQLiteColumn }
              onDelete?: 'cascade' | 'set null' | 'set default' | 'restrict' | 'no action'
              onUpdate?: 'cascade' | 'set null' | 'set default' | 'restrict' | 'no action'
          }
    mode?: Mode
    $onUpdateFn?: () => TData
    enum?: TEnum
}

/** Value type ignoring nullability: `$type<T>()` wins, then `enum`, then the data type + mode. */
type ColumnBaseType<T extends AnySQLiteColumn> = [T['_']['customType']] extends [never]
    ? [T['_']['enum']] extends [never]
        ? ColumnValueTypes<T['_']['dataType'], T['_']['mode']>
        : T['_']['enum'][number]
    : T['_']['customType']

/** Column value type; only `notNull` decides nullability (defaults don't make a stored value non-null). */
export type ExtractColumnType<T extends AnySQLiteColumn> = T['_']['notNull'] extends true
    ? ColumnBaseType<T>
    : ColumnBaseType<T> | null

// Table Types
export type AnySQLiteColumn = SQLiteColumn<any, any, any, any, any, any, any, any, any>
export type AnyTable = Table<Record<string, AnySQLiteColumn>, string>
// Infer Model Types
export type InferSelectModel<T extends AnyTable> = {
    [K in keyof T['_']['columns']]: ExtractColumnType<T['_']['columns'][K]>
}

type InsertableKeys<TColumns extends Record<string, AnySQLiteColumn>> = {
    [K in keyof TColumns]: TColumns[K]['_']['generated'] extends true ? never : K
}[keyof TColumns]

type IsOptionalOnInsert<C extends AnySQLiteColumn> = C['_']['notNull'] extends false
    ? true
    : C['_']['hasDefault'] extends true
      ? true
      : C['_']['autoincrement'] extends true
        ? true
        : false

/** Insert shape: generated columns excluded; nullable, defaulted and autoincrement columns optional. */
export type InferInsertModel<T extends AnyTable> = {
    [K in InsertableKeys<T['_']['columns']> as IsOptionalOnInsert<T['_']['columns'][K]> extends true ? never : K]: ExtractColumnType<T['_']['columns'][K]>
} & {
    [K in InsertableKeys<T['_']['columns']> as IsOptionalOnInsert<T['_']['columns'][K]> extends true ? K : never]?: ExtractColumnType<T['_']['columns'][K]>
}
/** A value in insert / update data: the column's type, a placeholder, another column, or a `sql` expression. */
export type SQLValue<V> = V | Placeholder | AnySQLiteColumn | Expression<unknown>

/** What `insert().values()` accepts: the insert model, with placeholders, columns and `sql` allowed as values. */
export type InsertData<T extends AnyTable> = { [K in keyof InferInsertModel<T>]: SQLValue<InferInsertModel<T>[K]> }

/** What `update().set()` and `onConflictDoUpdate({ set })` accept. */
export type UpdateData<T extends AnyTable> = Partial<InsertData<T>>

export type RelationType = 'one' | 'many'

/** A column chained with its junction-table column via `.through()` for many-to-many relations. */
export interface ThroughRef {
    /** The "real" column (parent PK or foreign PK). */
    column: AnySQLiteColumn
    /** The junction table's FK column pointing at `column`. */
    junctionColumn: AnySQLiteColumn
    /** The junction table, resolved from `junctionColumn`'s owning table. */
    junctionTable: AnyTable
}

export interface RelationConfig {
    type: RelationType
    foreignTable: AnyTable
    /** For one: local FK columns. For many (v2): foreign table's FK columns. */
    fields?: AnySQLiteColumn[]
    /** For one: foreign PK columns. For many (v2): parent table's PK columns. */
    references?: AnySQLiteColumn[]
    /** For many-to-many via through(): junction table between parent and foreign */
    junctionTable?: AnyTable
    /** Parent column -> junction column (parent PK = junction FK to parent) */
    fromJunction?: { column: AnySQLiteColumn; junctionColumn: AnySQLiteColumn }
    /** Junction column -> foreign column (junction FK to foreign = foreign PK) */
    toJunction?: { junctionColumn: AnySQLiteColumn; column: AnySQLiteColumn }
    /** When false, one relation is required (type-level: T not T | null) */
    optional?: boolean
    /** Alias for the relation (e.g. for self-referential disambiguation) */
    alias?: string
    /** Predefined filter on the related table: (alias) => Condition. Receives the joined table alias. */
    where?: (alias: string) => Condition
}
