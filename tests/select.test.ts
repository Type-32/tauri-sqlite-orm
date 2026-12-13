import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import {
    sqliteTable, sqliteView, integer, text, sql, eq, gt, desc, asc, count, max, sum, alias, getColumns, union,
    TauriORM, TauriORMError, QueryBuilderError, TransactionNotSupportedError,
} from '../src/index'
import { MockDatabase, removeDb } from './helpers/mock-db'

/** Compile-time equality: `const _: Equal<A, B> = true` fails to typecheck when A and B differ. */
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

const owners = sqliteTable('owners', {
    id: integer().primaryKey({ autoIncrement: true }),
    name: text().notNull(),
    bossId: integer(),
    joinedAt: integer({ mode: 'timestamp' }).notNull(),
})
const pets = sqliteTable('pets', {
    id: integer().primaryKey({ autoIncrement: true }),
    ownerId: integer().references(() => owners.id),
    name: text().notNull(),
    legs: integer().notNull(),
})
const leggy = sqliteView('leggy').as((qb) => qb.select({ id: pets.id, name: pets.name }).from(pets).where(gt(pets.legs, 2)))

const schema = { owners, pets, leggy }
const DB_PATH = 'select-test.db'
let db: MockDatabase
let orm: TauriORM<typeof schema>
const t0 = new Date('2024-01-01T00:00:00Z')
const t1 = new Date('2024-06-01T00:00:00Z')

beforeAll(async () => {
    removeDb(DB_PATH)
    db = MockDatabase.open(DB_PATH)
    orm = new TauriORM(db, { schema })
    await orm.migrate()
    await orm.insert(owners).values([
        { name: 'Ann', joinedAt: t0 },
        { name: 'Bob', bossId: 1, joinedAt: t1 },
        { name: 'Cid', bossId: 1, joinedAt: t1 },
    ]).execute()
    await orm.insert(pets).values([
        { ownerId: 1, name: 'Rex', legs: 4 },
        { ownerId: 1, name: 'Tweety', legs: 2 },
        { ownerId: 2, name: 'Spot', legs: 4 },
        { ownerId: null, name: 'Stray', legs: 3 },
    ]).execute()
})
afterAll(() => {
    db.close()
    removeDb(DB_PATH)
})

describe('db.select()', () => {
    test('select().from(table) returns full rows, deserialized', async () => {
        const rows = await orm.select().from(owners).orderBy(owners.id)
            .execute()
        const _: Equal<(typeof rows)[number], typeof owners.$inferSelect> = true
        expect(rows.map((r) => r.name)).toEqual(['Ann', 'Bob', 'Cid'])
        expect(rows[0].joinedAt).toEqual(t0)
    })

    test('partial and nested selection with expressions', async () => {
        const rows = await orm
            .select({ id: owners.id, info: { name: owners.name, upper: sql<string>`upper(${owners.name})` } })
            .from(owners)
            .where(eq(owners.name, 'Bob'))
            .execute()
        const _: Equal<(typeof rows)[number], { id: number; info: { name: string; upper: string } }> = true
        expect(rows).toEqual([{ id: 2, info: { name: 'Bob', upper: 'BOB' } }])
    })

    test('select() after joins keys rows by table name; leftJoin makes the joined table nullable', async () => {
        const rows = await orm.select().from(pets).leftJoin(owners, eq(pets.ownerId, owners.id)).orderBy(pets.id).execute()
        const _: Equal<(typeof rows)[number], { pets: typeof pets.$inferSelect; owners: typeof owners.$inferSelect | null }> = true
        expect(rows[0].owners?.name).toBe('Ann')
        expect(rows[3]).toEqual({ pets: { id: 4, ownerId: null, name: 'Stray', legs: 3 }, owners: null })
    })

    test('nested object of outer-joined columns becomes null when the row is missing', async () => {
        const rows = await orm
            .select({ pet: pets.name, owner: { id: owners.id, name: owners.name } })
            .from(pets)
            .leftJoin(owners, eq(pets.ownerId, owners.id))
            .orderBy(pets.id)
            .execute()
        const _: Equal<(typeof rows)[number], { pet: string; owner: { id: number; name: string } | null }> = true
        expect(rows.map((r) => r.owner?.name ?? null)).toEqual(['Ann', 'Ann', 'Bob', null])
    })

    test('rightJoin makes earlier tables nullable; innerJoin keeps them', async () => {
        const right = await orm.select({ pet: pets.name, owner: owners.name }).from(pets).rightJoin(owners, eq(pets.ownerId, owners.id)).execute()
        const _r: Equal<(typeof right)[number], { pet: string | null; owner: string }> = true
        expect(right.filter((r) => r.pet === null).map((r) => r.owner)).toEqual(['Cid'])

        const inner = await orm.select({ pet: pets.name, owner: owners.name }).from(pets).innerJoin(owners, eq(pets.ownerId, owners.id)).execute()
        const _i: Equal<(typeof inner)[number], { pet: string; owner: string }> = true
        expect(inner).toHaveLength(3)
    })

    test('alias() supports self-joins', async () => {
        const boss = alias(owners, 'boss')
        const rows = await orm
            .select({ name: owners.name, boss: boss.name })
            .from(owners)
            .leftJoin(boss, eq(owners.bossId, boss.id))
            .orderBy(owners.id)
            .execute()
        const _: Equal<(typeof rows)[number], { name: string; boss: string | null }> = true
        expect(rows).toEqual([
            { name: 'Ann', boss: null },
            { name: 'Bob', boss: 'Ann' },
            { name: 'Cid', boss: 'Ann' },
        ])
    })

    test('groupBy / having (callback gets the selection) / aggregates qualified across joins', async () => {
        const rows = await orm
            .select({ owner: owners.name, pets: count(pets.id), legs: sum(pets.legs), latest: max(owners.joinedAt) })
            .from(owners)
            .innerJoin(pets, eq(pets.ownerId, owners.id))
            .groupBy(owners.id)
            .having(({ pets }) => gt(pets, 1))
            .execute()
        expect(rows).toEqual([{ owner: 'Ann', pets: 2, legs: 6, latest: t0 }])
    })

    test('orderBy forms, selectDistinct, limit/offset', async () => {
        expect((await orm.select({ n: pets.name }).from(pets).orderBy(pets.legs, 'desc').orderBy(pets.name).execute()).map((r) => r.n))
            .toEqual(['Rex', 'Spot', 'Stray', 'Tweety'])
        expect((await orm.select({ n: pets.name }).from(pets).orderBy(desc(pets.legs), asc(pets.name)).offset(1).execute()).map((r) => r.n))
            .toEqual(['Spot', 'Stray', 'Tweety'])
        expect(await orm.selectDistinct({ legs: pets.legs }).from(pets).orderBy(pets.legs).execute()).toEqual([{ legs: 2 }, { legs: 3 }, { legs: 4 }])
    })

    test('count / exists / pluck / first / paginate respect where and joins', async () => {
        const fourLegged = () => orm.select().from(pets).where(eq(pets.legs, 4))
        expect(await fourLegged().count()).toBe(2)
        expect(await orm.select().from(pets).where(eq(pets.legs, 9)).exists()).toBe(false)
        expect(await fourLegged().orderBy(pets.name).pluck(pets.name)).toEqual(['Rex', 'Spot'])
        expect((await fourLegged().orderBy(pets.name).first())?.name).toBe('Rex')
        const page = await orm.select().from(pets).orderBy(pets.id).paginate(2, 3)
        expect({ total: page.total, names: page.data.map((p) => p.name), next: page.hasNextPage }).toEqual({ total: 4, names: ['Stray'], next: false })
        expect(await orm.$count(pets, { legs: { gt: 2 } })).toBe(3)
    })

    test('union with orderBy on a selected column; prepare with placeholders', async () => {
        const names = await union(
            orm.select({ name: owners.name }).from(owners),
            orm.select({ name: pets.name }).from(pets).where(eq(pets.legs, 4))
        ).orderBy(owners.name, 'desc').execute()
        expect(names.map((r) => r.name)).toEqual(['Spot', 'Rex', 'Cid', 'Bob', 'Ann'])

        const byLegs = orm.select({ name: pets.name }).from(pets).where(eq(pets.legs, sql.placeholder('legs'))).orderBy(pets.name).prepare()
        expect((await byLegs.execute({ legs: 4 })).map((r) => r.name)).toEqual(['Rex', 'Spot'])
        expect(await byLegs.get({ legs: 2 })).toEqual({ name: 'Tweety' })
    })

    test('views, CTEs and INSERT … SELECT take the selection', async () => {
        const viewRows = await orm.select().from(leggy).orderBy(leggy.id).execute()
        expect(viewRows).toEqual([{ id: 1, name: 'Rex' }, { id: 3, name: 'Spot' }, { id: 4, name: 'Stray' }])

        const cte = orm.$with('named').as(orm.select({ name: pets.name, legs: pets.legs }).from(pets).where(eq(pets.legs, 4)))
        const fromCte = await cte.select({ n: owners.name }).from(owners).where(sql`${owners.name} IN (SELECT name FROM named) OR ${owners.id} = 1`).execute()
        expect(fromCte).toEqual([{ n: 'Ann' }])

        await orm.insert(pets).select(orm.select({ name: owners.name, legs: sql<number>`2` }).from(owners).where(eq(owners.id, 3))).execute()
        expect(await orm.select().from(pets).where(eq(pets.name, 'Cid')).count()).toBe(1)
        await orm.delete(pets).where(eq(pets.name, 'Cid')).execute()
    })

    test('getColumns spreads into a selection', async () => {
        const rows = await orm.select({ ...getColumns(pets), owner: owners.name }).from(pets).innerJoin(owners, eq(pets.ownerId, owners.id)).where(eq(pets.id, 3)).execute()
        expect(rows).toEqual([{ id: 3, ownerId: 2, name: 'Spot', legs: 4, owner: 'Bob' }])
    })
})

describe('join and nullability edge cases', () => {
    const ownerOf = eq(pets.ownerId, owners.id)

    test('fullJoin: either side may be missing', async () => {
        const rows = await orm.select({ pet: pets.name, owner: owners.name }).from(pets).fullJoin(owners, ownerOf).execute()
        const _: Equal<(typeof rows)[number], { pet: string | null; owner: string | null }> = true
        expect(rows).toHaveLength(5)
        expect(rows).toContainEqual({ pet: 'Stray', owner: null })
        expect(rows).toContainEqual({ pet: null, owner: 'Cid' })
    })

    test('crossJoin: every pair, nothing nullable', async () => {
        const rows = await orm.select({ o: owners.id, p: pets.id }).from(owners).crossJoin(pets).execute()
        const _: Equal<(typeof rows)[number], { o: number; p: number }> = true
        expect(rows).toHaveLength(12)
    })

    test('a table as a selection field is nested, and null when its outer-joined row is missing', async () => {
        const rows = await orm.select({ pet: pets, owner: owners }).from(pets).leftJoin(owners, ownerOf).orderBy(pets.id).execute()
        const _: Equal<(typeof rows)[number], { pet: typeof pets.$inferSelect; owner: typeof owners.$inferSelect | null }> = true
        expect(rows[0].owner).toEqual({ id: 1, name: 'Ann', bossId: null, joinedAt: t0 })
        expect(rows[3]).toEqual({ pet: { id: 4, ownerId: null, name: 'Stray', legs: 3 }, owner: null })
    })

    test('a joined row whose nullable columns are NULL stays an object', async () => {
        const [row] = await orm
            .select({ pet: pets.name, owner: { id: owners.id, bossId: owners.bossId } })
            .from(pets)
            .leftJoin(owners, ownerOf)
            .where(eq(pets.name, 'Rex'))
            .execute()
        expect(row).toEqual({ pet: 'Rex', owner: { id: 1, bossId: null } })
    })

    test('a group holding an expression is never nulled; its outer-joined columns are', async () => {
        const rows = await orm
            .select({ pet: pets.name, extra: { owner: owners.name, one: sql<number>`1` } })
            .from(pets)
            .leftJoin(owners, ownerOf)
            .where(eq(pets.name, 'Stray'))
            .execute()
        const _: Equal<(typeof rows)[number], { pet: string; extra: { owner: string | null; one: number } }> = true
        expect(rows).toEqual([{ pet: 'Stray', extra: { owner: null, one: 1 } }])
    })

    test('nested groups over two outer-joined tables: each may be missing on its own', async () => {
        const boss = alias(owners, 'boss')
        const rows = await orm
            .select({ pet: pets.name, owner: { name: owners.name, boss: { name: boss.name } } })
            .from(pets)
            .leftJoin(owners, ownerOf)
            .leftJoin(boss, eq(owners.bossId, boss.id))
            .orderBy(pets.id)
        const _: Equal<(typeof rows)[number], { pet: string; owner: { name: string | null; boss: { name: string } | null } | null }> = true
        expect(rows).toEqual([
            { pet: 'Rex', owner: { name: 'Ann', boss: null } },
            { pet: 'Tweety', owner: { name: 'Ann', boss: null } },
            { pet: 'Spot', owner: { name: 'Bob', boss: { name: 'Ann' } } },
            { pet: 'Stray', owner: null },
        ])
    })

    test('a deeper group of one outer-joined table: the outer group is the nullable one', async () => {
        const rows = await orm.select({ owner: { identity: { id: owners.id } } }).from(pets).leftJoin(owners, ownerOf).orderBy(pets.id)
        const _: Equal<(typeof rows)[number], { owner: { identity: { id: number } } | null }> = true
        expect(rows.map((r) => r.owner?.identity.id ?? null)).toEqual([1, 1, 2, null])
    })

    test('pluck of an outer-joined column is typed and returned nullable', async () => {
        const names = await orm.select().from(pets).leftJoin(owners, ownerOf).orderBy(pets.id).pluck(owners.name)
        const _: Equal<typeof names, (string | null)[]> = true
        expect(names).toEqual(['Ann', 'Ann', 'Bob', null])
    })

    test('selection keys like __proto__ become own properties and leave Object.prototype alone', async () => {
        const [row] = await orm.select({ ['__proto__']: { polluted: pets.id } } as unknown as { x: typeof pets.id }).from(pets).limit(1)
        expect(Object.getOwnPropertyNames(row)).toEqual(['__proto__'])
        expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    })

    test('type errors for misuse (compile-time only)', () => {
        // Never called: only the type errors matter
        const misuse = async () => {
            const [row] = await orm.select().from(pets).leftJoin(owners, ownerOf).execute()
            // @ts-expect-error owners may be null after a leftJoin
            row.owners.name
            // @ts-expect-error pets rows have no `owner` key
            row.pets.owner
        }
        // @ts-expect-error a selection field must be a column, table, expression or object
        const bad = () => orm.select({ n: 42 })
        expect([typeof misuse, typeof bad]).toEqual(['function', 'function'])
    })
})

describe('query helpers on edge inputs', () => {
    test('multiple where() calls are ANDed', async () => {
        const rows = await orm.select({ n: pets.name }).from(pets).where(gt(pets.legs, 2)).where(eq(pets.ownerId, 1)).execute()
        expect(rows).toEqual([{ n: 'Rex' }])
    })

    test('count() of a grouped query counts groups; exists() is true for a match', async () => {
        expect(await orm.select({ o: pets.ownerId, n: count() }).from(pets).groupBy(pets.ownerId).count()).toBe(3)
        expect(await orm.select().from(pets).where(eq(pets.name, 'Rex')).exists()).toBe(true)
    })

    test('aggregates over no rows give null, not a converted value', async () => {
        const rows = await orm.select({ latest: max(owners.joinedAt), total: sum(owners.id) }).from(owners).where(eq(owners.id, 999)).execute()
        expect(rows).toEqual([{ latest: null, total: null }])
    })

    test('paginate pages within the query\'s own limit / offset', async () => {
        const limited = await orm.select({ id: pets.id }).from(pets).orderBy(pets.id).limit(3).paginate(2, 2)
        expect({ total: limited.total, pages: limited.totalPages, ids: limited.data.map((p) => p.id) }).toEqual({ total: 3, pages: 2, ids: [3] })
        const offset = await orm.select({ id: pets.id }).from(pets).orderBy(pets.id).offset(1).paginate(1, 2)
        expect({ total: offset.total, ids: offset.data.map((p) => p.id) }).toEqual({ total: 3, ids: [2, 3] })
    })

    test('paginate clamps page < 1 and pageSize < 1', async () => {
        const page = await orm.select().from(pets).orderBy(pets.id).paginate(0, 0)
        expect({ page: page.page, pageSize: page.pageSize, n: page.data.length, prev: page.hasPrevPage }).toEqual({ page: 1, pageSize: 10, n: 4, prev: false })
    })
})

describe('invalid queries are rejected', () => {
    test('a view field must be a column', () => {
        expect(() => sqliteView('bad_view').as((qb) => qb.select({ n: sql<number>`1` }).from(pets))).toThrow('must be a column')
    })

    test('views, CTEs and INSERT … SELECT need a flat selection', async () => {
        expect(() => sqliteView('nested_view').as((qb) => qb.select({ p: { id: pets.id } }).from(pets))).toThrow(QueryBuilderError)
        expect(() => orm.$with('nested').as(orm.select().from(pets).leftJoin(owners, eq(pets.ownerId, owners.id)))).toThrow(QueryBuilderError)
        await expect(orm.insert(pets).select(orm.select({ x: { name: owners.name } }).from(owners)).execute()).rejects.toThrow(QueryBuilderError)
    })

    test('a CTE cannot select two columns with the same name', () => {
        const both = orm.select({ petId: pets.id, ownerId: owners.id }).from(pets).innerJoin(owners, eq(pets.ownerId, owners.id))
        expect(() => orm.$with('dupes').as(both)).toThrow('two columns named "id"')
    })

    test('a prepared query without a placeholder value rejects', async () => {
        const byName = orm.select().from(pets).where(eq(pets.name, sql.placeholder('name'))).prepare()
        await expect(byName.execute({})).rejects.toThrow('No value for placeholder "name"')
    })

    test('database errors propagate', async () => {
        await expect(orm.select({ x: sql`no_such_function()` }).from(pets).execute()).rejects.toThrow('no_such_function')
    })
})

describe('removed 1.0 APIs fail loudly', () => {
    test('select(table)', () => {
        // @ts-expect-error select(table) was removed
        expect(() => orm.select(pets)).toThrow(QueryBuilderError)
    })

    test('legacy constructor', () => {
        // @ts-expect-error new TauriORM(db, schema) was removed
        expect(() => new TauriORM(db, schema)).toThrow(TauriORMError)
    })

    test('rollback() outside a transaction', () => {
        expect(() => orm.rollback()).toThrow(TauriORMError)
        expect(() => orm.rollback()).not.toThrow(TransactionNotSupportedError)
    })

    test('compound orderBy needs a selected column', () => {
        expect(() => orm.select({ name: owners.name }).from(owners).union(orm.select({ name: pets.name }).from(pets)).orderBy(owners.id).toSQL())
            .toThrow(QueryBuilderError)
    })
})
