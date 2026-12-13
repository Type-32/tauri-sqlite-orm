import { Expression } from 'kysely'
import type { SelectQuery } from './builders/select'
import { AnyTable } from './types'

export const subquery = (query: SelectQuery<any, any, any, any, any>): Expression<any> => {
    return query.toKyselyExpression()
}

export const scalarSubquery = (query: SelectQuery<any, any, any, any, any>): Expression<any> => {
    return query.toKyselyExpression()
}
