import { Kysely, QueryCreator } from 'kysely'
import { SelectQueryBuilder } from './select'
import { InsertQueryBuilder } from './insert'
import { UpdateQueryBuilder } from './update'
import { DeleteQueryBuilder } from './delete'
import { AnyTable, RelationConfig } from '../types'

/** Queries prefixed with `WITH <alias> AS (…)`; reference a CTE by name in `sql` (e.g. sql`x IN (SELECT id FROM recent)`). */
export class WithQueryBuilder {
    private _ctes: Array<{ alias: string; query: any }> = []

    constructor(
        private readonly kysely: Kysely<any>,
        private readonly relationsOf?: (table: AnyTable) => Record<string, RelationConfig>
    ) {}

    /** The CTE's columns are named like the table's DB columns (`SELECT id FROM recent`). */
    with(alias: string, query: SelectQueryBuilder<any, any>): this {
        this._ctes.push({ alias, query: query.plainSelect() })
        return this
    }

    /** A query creator with every CTE attached; the builders still execute through `kysely`. */
    private creator(): QueryCreator<any> {
        let creator: QueryCreator<any> = this.kysely
        for (const { alias, query } of this._ctes) creator = creator.with(alias, () => query)
        return creator
    }

    select<T extends AnyTable, C extends (keyof T['_']['columns'])[] | undefined = undefined>(
        table: T,
        columns?: C
    ): SelectQueryBuilder<T, C> {
        return new SelectQueryBuilder(this.kysely, table, columns, this.relationsOf, this.creator())
    }

    insert<T extends AnyTable>(table: T): InsertQueryBuilder<T> {
        return new InsertQueryBuilder(this.kysely, table, this.creator())
    }

    update<T extends AnyTable>(table: T): UpdateQueryBuilder<T> {
        return new UpdateQueryBuilder(this.kysely, table, this.creator())
    }

    delete<T extends AnyTable>(table: T): DeleteQueryBuilder<T> {
        return new DeleteQueryBuilder(this.kysely, table, this.creator())
    }
}
