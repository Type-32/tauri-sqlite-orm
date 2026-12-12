// Column helpers. Every builder accepts `(name?, config?)` or `(config)`; an omitted name is filled
// from the object key by sqliteTable() (or converted by snakeCase/camelCase.table()).
import { SQLiteColumn } from './orm'
import { AnySQLiteColumn, ColumnDataType, Mode } from './types'

type Column<
    TName extends string,
    TType extends ColumnDataType,
    TMode extends Mode = 'default',
    TEnum extends readonly string[] = never,
> = SQLiteColumn<TName, TType, TMode, false, false, false, TEnum, never, false>

function nameAndConfig<C>(a: string | C | undefined, b: C | undefined): [string, C | undefined] {
    return typeof a === 'string' ? [a, b] : ['', a]
}

type TextConfig = { mode?: 'default' | 'json'; enum?: readonly string[] }
type TextColumn<TName extends string, C extends TextConfig> = Column<
    TName,
    'TEXT',
    C['mode'] extends 'json' ? 'json' : 'default',
    C['enum'] extends readonly string[] ? C['enum'] : never
>

export function text(): Column<string, 'TEXT'>
export function text<const C extends TextConfig>(config: C): TextColumn<string, C>
export function text<TName extends string>(name: TName): Column<TName, 'TEXT'>
export function text<TName extends string, const C extends TextConfig>(name: TName, config: C): TextColumn<TName, C>
export function text(a?: string | TextConfig, b?: TextConfig): AnySQLiteColumn {
    const [name, config] = nameAndConfig(a, b)
    return new SQLiteColumn(name, 'TEXT', config)
}

type IntegerConfig = { mode: Mode }

export function integer(): Column<string, 'INTEGER'>
export function integer<const C extends IntegerConfig>(config: C): Column<string, 'INTEGER', C['mode']>
export function integer<TName extends string>(name: TName): Column<TName, 'INTEGER'>
export function integer<TName extends string, const C extends IntegerConfig>(name: TName, config: C): Column<TName, 'INTEGER', C['mode']>
export function integer(a?: string | IntegerConfig, b?: IntegerConfig): AnySQLiteColumn {
    const [name, config] = nameAndConfig(a, b)
    return new SQLiteColumn(name, 'INTEGER', config)
}

export function real(): Column<string, 'REAL'>
export function real<TName extends string>(name: TName): Column<TName, 'REAL'>
export function real(name = ''): AnySQLiteColumn {
    return new SQLiteColumn(name, 'REAL')
}

type BlobConfig = { mode: 'json' | 'bigint' | 'default' }

export function blob(): Column<string, 'BLOB'>
export function blob<const C extends BlobConfig>(config: C): Column<string, 'BLOB', C['mode']>
export function blob<TName extends string>(name: TName): Column<TName, 'BLOB'>
export function blob<TName extends string, const C extends BlobConfig>(name: TName, config: C): Column<TName, 'BLOB', C['mode']>
export function blob(a?: string | BlobConfig, b?: BlobConfig): AnySQLiteColumn {
    const [name, config] = nameAndConfig(a, b)
    return new SQLiteColumn(name, 'BLOB', config)
}

export function boolean(): Column<string, 'BOOLEAN'>
export function boolean<TName extends string>(name: TName): Column<TName, 'BOOLEAN'>
export function boolean(name = ''): AnySQLiteColumn {
    return new SQLiteColumn(name, 'BOOLEAN')
}

type NumericConfig = { mode: 'bigint' | 'default' }

export function numeric(): Column<string, 'NUMERIC'>
export function numeric<const C extends NumericConfig>(config: C): Column<string, 'NUMERIC', C['mode']>
export function numeric<TName extends string>(name: TName): Column<TName, 'NUMERIC'>
export function numeric<TName extends string, const C extends NumericConfig>(name: TName, config: C): Column<TName, 'NUMERIC', C['mode']>
export function numeric(a?: string | NumericConfig, b?: NumericConfig): AnySQLiteColumn {
    const [name, config] = nameAndConfig(a, b)
    return new SQLiteColumn(name, 'NUMERIC', config)
}

export const enumType = <TName extends string, TValues extends readonly [string, ...string[]]>(
    name: TName,
    values: TValues
) => text(name, { enum: values })
