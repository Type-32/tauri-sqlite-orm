// Table-level indexes and constraints, returned from sqliteTable()'s third argument:
// sqliteTable('t', { ... }, (t) => [index('t_a_idx').on(t.a), primaryKey({ columns: [t.a, t.b] })])
import type { Expression } from 'kysely'
import type { AnySQLiteColumn } from './types'

type FkAction = 'cascade' | 'set null' | 'set default' | 'restrict' | 'no action'
type Columns = [AnySQLiteColumn, ...AnySQLiteColumn[]]

export class IndexBuilder {
    constructor(
        private readonly name: string,
        private readonly unique: boolean
    ) {}

    on(...columns: Columns): Index {
        return new Index(this.name, this.unique, columns)
    }
}

export class Index {
    readonly kind = 'index'
    condition?: Expression<unknown>

    constructor(
        readonly name: string,
        readonly unique: boolean,
        readonly columns: AnySQLiteColumn[]
    ) {}

    /** Partial index: `.where(sql\`${t.deletedAt} IS NULL\`)`. */
    where(condition: Expression<unknown>): this {
        this.condition = condition
        return this
    }
}

export const index = (name: string) => new IndexBuilder(name, false)
export const uniqueIndex = (name: string) => new IndexBuilder(name, true)

export class UniqueConstraint {
    readonly kind = 'unique'
    columns: AnySQLiteColumn[] = []

    constructor(readonly name?: string) {}

    on(...columns: Columns): this {
        this.columns = columns
        return this
    }
}

/** Table-level (usually multi-column) UNIQUE constraint. */
export const unique = (name?: string) => new UniqueConstraint(name)

export class PrimaryKeyConstraint {
    readonly kind = 'primaryKey'

    constructor(
        readonly columns: AnySQLiteColumn[],
        readonly name?: string
    ) {}
}

/** Composite primary key: `primaryKey({ columns: [t.postId, t.tagId] })`. */
export const primaryKey = (config: { columns: Columns; name?: string }) =>
    new PrimaryKeyConstraint(config.columns, config.name)

export class ForeignKeyConstraint {
    readonly kind = 'foreignKey'
    deleteAction?: FkAction
    updateAction?: FkAction

    constructor(
        readonly columns: AnySQLiteColumn[],
        readonly foreignColumns: AnySQLiteColumn[],
        readonly name?: string
    ) {}

    onDelete(action: FkAction): this {
        this.deleteAction = action
        return this
    }

    onUpdate(action: FkAction): this {
        this.updateAction = action
        return this
    }
}

/** Table-level (e.g. composite) foreign key. `foreignColumns` must all belong to one table. */
export const foreignKey = (config: { columns: Columns; foreignColumns: Columns; name?: string }) =>
    new ForeignKeyConstraint(config.columns, config.foreignColumns, config.name)

export class CheckConstraint {
    readonly kind = 'check'

    constructor(
        readonly name: string,
        readonly condition: Expression<unknown>
    ) {}
}

/** `check('adult', sql\`${t.age} >= ${18}\`)`; columns and values are inlined into the DDL. */
export const check = (name: string, condition: Expression<unknown>) => new CheckConstraint(name, condition)

export type TableExtra = Index | UniqueConstraint | PrimaryKeyConstraint | ForeignKeyConstraint | CheckConstraint
