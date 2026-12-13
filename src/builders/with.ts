import { Kysely, QueryCreator } from 'kysely'
import { SelectBuilder, type SelectionRecord, type SelectQuery } from './select'
import { InsertQueryBuilder } from './insert'
import { UpdateQueryBuilder } from './update'
import { DeleteQueryBuilder } from './delete'
import { AnyTable } from '../types'

/** Queries prefixed with `WITH <alias> AS (…)`; reference a CTE by name in `sql` (e.g. sql`x IN (SELECT id FROM recent)`). */
export class WithQueryBuilder {
    private _ctes: Array<{ alias: string; query: any }> = []

    constructor(private readonly kysely: Kysely<any>) {}

    /** The CTE's columns are named by their DB names (`SELECT id FROM recent`), expressions by their keys. */
    with(alias: string, query: SelectQuery<any, any, any, any, any>): this {
        this._ctes.push({ alias, query: query.plainSelect() })
        return this
    }

    /** A query creator with every CTE attached; the builders still execute through `kysely`. */
    private creator(): QueryCreator<any> {
        let creator: QueryCreator<any> = this.kysely
        for (const { alias, query } of this._ctes) creator = creator.with(alias, () => query)
        return creator
    }

    select(): SelectBuilder<undefined>
    select<S extends SelectionRecord>(selection: S): SelectBuilder<S>
    select(selection?: SelectionRecord): SelectBuilder<SelectionRecord | undefined> {
        return new SelectBuilder(this.kysely, this.creator(), selection, false)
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
