import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import {
    sqliteTable, sqliteView, integer, text, boolean, sql, eq, gt, desc, defineRelations, uniqueIndex, union,
    TauriORM, QueryBuilderError,
} from '../src/index'
import { MockDatabase, removeDb } from './helpers/mock-db'

/** Compile-time equality: `const _: Equal<A, B> = true` fails to typecheck when A and B differ. */
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

let defaultCalls = 0
const people = sqliteTable('people', {
    id: integer().primaryKey({ autoIncrement: true }),
    name: text().notNull(),
    score: integer().notNull().default(0),
    vip: boolean().notNull().default(false),
    token: text().notNull().$defaultFn(() => `t${++defaultCalls}`),
})
const customers = sqliteTable('customers', {
    id: integer().primaryKey({ autoIncrement: true }),
    name: text().notNull(),
    score: integer().notNull().default(0),
})
const notes = sqliteTable('notes', {
    id: integer().primaryKey({ autoIncrement: true }),
    personId: integer().notNull().references(() => people.id),
    body: text().notNull(),
})
const slots = sqliteTable('slots', { id: integer().primaryKey(), name: text().notNull(), active: integer().notNull(), hits: integer().notNull() }, (t) => [
    uniqueIndex('slots_active_name').on(t.name).where(sql`${t.active} = ${1}`),
])
const highScorers = sqliteView('high_scorers').as((qb) => qb.select({ id: people.id, name: people.name, score: people.score }).from(people).where(gt(people.score, 50)))
const customerNames = sqliteView('customer_names', { name: text() }).as(sql`SELECT name FROM customers`)

const schema = { people, customers, notes, slots, highScorers, customerNames }
const relations = defineRelations(schema, (r) => ({ people: { notes: r.many.notes() }, notes: { person: r.one.people() } }))

const DB_PATH = 'builder-parity-test.db'
let db: MockDatabase
let orm: TauriORM<typeof schema, typeof relations>

async function reset() {
    await orm.delete(notes).allowGlobalOperation().execute()
    await orm.delete(people).allowGlobalOperation().execute()
    await orm.delete(customers).allowGlobalOperation().execute()
    await orm.insert(people).values([
        { name: 'Ann', score: 90 },
        { name: 'Bob', score: 40 },
        { name: 'Cid', score: 70 },
    ]).execute()
    await orm.insert(customers).values([{ name: 'Bob', score: 5 }, { name: 'Dee', score: 99 }]).execute()
}
const idOf = async (name: string) => (await orm.select().from(people).where(eq(people.name, name)).first())!.id

beforeAll(async () => {
    removeDb(DB_PATH)
    db = MockDatabase.open(DB_PATH)
    orm = new TauriORM(db, { schema, relations })
    await orm.migrate()
})
afterAll(() => {
    db.close()
    removeDb(DB_PATH)
})

describe('prepare() and placeholders', () => {
    test('select: compiled once, executed with different values', async () => {
        await reset()
        const byScore = orm.select().from(people).where(gt(people.score, sql.placeholder('min'))).orderBy(people.score, 'desc').limit(sql.placeholder('n')).prepare()
        expect((await byScore.execute({ min: 50, n: 1 })).map((p) => p.name)).toEqual(['Ann'])
        expect((await byScore.all({ min: 0, n: 5 })).map((p) => p.name)).toEqual(['Ann', 'Cid', 'Bob'])
        expect((await byScore.get({ min: 80, n: 5 }))?.name).toBe('Ann')
        await expect(byScore.execute({ min: 1 })).rejects.toThrow(QueryBuilderError)
    })

    test('insert: placeholders are serialized per column and $defaultFn runs on every execution', async () => {
        await reset()
        const add = orm.insert(people).values({ name: sql.placeholder('name'), vip: sql.placeholder('vip') }).returning('name', 'vip', 'token').prepare()
        const [a] = await add.execute({ name: 'Eve', vip: true })
        const [b] = await add.execute({ name: 'Fay', vip: false })
        expect([a.name, a.vip, b.name, b.vip]).toEqual(['Eve', true, 'Fay', false])
        expect(a.token).not.toBe(b.token)
    })

    test('update and delete', async () => {
        await reset()
        const setScore = orm.update(people).set({ score: sql.placeholder('score') }).where(eq(people.name, sql.placeholder('name'))).prepare()
        await setScore.execute({ score: 1, name: 'Ann' })
        expect((await orm.select().from(people).where(eq(people.name, 'Ann')).first())!.score).toBe(1)
        const remove = orm.delete(people).where(eq(people.name, sql.placeholder('name'))).prepare()
        expect((await remove.execute({ name: 'Bob' }))[0].rowsAffected).toBe(1)
    })

    test('$dynamic() keeps chaining on the same builder; where() calls are ANDed', async () => {
        await reset()
        const q = orm.select().from(people).$dynamic()
        q.where(gt(people.score, 30))
        q.where(sql`${sql.ref('people.name')} != 'Ann'`)
        expect((await q.orderBy(people.name).all()).map((p) => p.name)).toEqual(['Bob', 'Cid'])
    })
})

describe('set operations', () => {
    test('union / unionAll / intersect / except, with orderBy and limit on the compound', async () => {
        await reset()
        const names = (rows: { name: string }[]) => rows.map((r) => r.name)
        const p = () => orm.select({ name: people.name }).from(people)
        const c = () => orm.select({ name: customers.name }).from(customers)
        expect(names(await p().union(c()).orderBy(people.name).all())).toEqual(['Ann', 'Bob', 'Cid', 'Dee'])
        expect(names(await p().unionAll(c()).orderBy(people.name, 'desc').limit(2).all())).toEqual(['Dee', 'Cid'])
        expect(names(await p().intersect(c()).all())).toEqual(['Bob'])
        expect(names(await p().except(c()).orderBy(people.name).all())).toEqual(['Ann', 'Cid'])
        expect(names(await union(p(), c(), orm.select({ name: people.name }).from(people)).orderBy(people.name).all())).toEqual(['Ann', 'Bob', 'Cid', 'Dee'])
    })
})

describe('update / delete / insert parity', () => {
    test('orderBy + limit compile to a rowid subquery (plugin-sql SQLite has no UPDATE … LIMIT)', async () => {
        await reset()
        const top = orm.update(people).set({ vip: true }).where(gt(people.score, 0)).orderBy(desc(people.score)).limit(2)
        expect(top.toSQL().sql).toContain('"rowid" in (select')
        await top.execute()
        expect((await orm.select().from(people).where(eq(people.vip, true)).orderBy(people.name).all()).map((p) => p.name)).toEqual(['Ann', 'Cid'])

        await orm.delete(people).where(gt(people.score, 0)).orderBy(people.score).limit(1).execute()
        expect((await orm.select().from(people).orderBy(people.name).all()).map((p) => p.name)).toEqual(['Ann', 'Cid'])
    })

    test('UPDATE … FROM and column operands', async () => {
        await reset()
        await orm.update(people).set({ score: customers.score }).from(customers).where(eq(people.name, customers.name)).execute()
        expect((await orm.select().from(people).where(eq(people.name, 'Bob')).first())!.score).toBe(5)
    })

    test('INSERT … SELECT', async () => {
        await reset()
        await orm.insert(customers).select(orm.select({ name: people.name, score: people.score }).from(people).where(gt(people.score, 60))).execute()
        expect((await orm.select().from(customers).orderBy(customers.name).all()).map((c) => c.name)).toEqual(['Ann', 'Bob', 'Cid', 'Dee'])
        expect(() => orm.insert(customers).select(orm.select({ vip: people.vip }).from(people)).toSQL()).toThrow(/no column/)
    })

    test('onConflictDoUpdate with targetWhere (partial unique index) and setWhere', async () => {
        await orm.insert(slots).values({ id: 1, name: 'a', active: 1, hits: 5 }).execute()
        const upsert = (id: number, hits: number) =>
            orm.insert(slots).values({ id, name: 'a', active: 1, hits }).onConflictDoUpdate({
                target: slots.name,
                targetWhere: sql`${sql.ref('active')} = 1`,
                set: { hits: sql`excluded.hits` },
                setWhere: sql`excluded.hits > ${sql.ref('slots.hits')}`,
            }).execute()
        await upsert(2, 3) // lower: not applied
        expect((await orm.select().from(slots).first())!.hits).toBe(5)
        await upsert(3, 9)
        expect((await orm.select().from(slots).first())!.hits).toBe(9)
        expect(await orm.select().from(slots).count()).toBe(1)
    })
})

describe('joins and CTEs', () => {
    test('right, full and cross joins', async () => {
        await reset()
        await orm.insert(notes).values({ personId: await idOf('Ann'), body: 'hi' }).execute()
        const right = await orm.select().from(notes).rightJoin(people, eq(notes.personId, people.id)).orderBy(people.name).all()
        const _right: Equal<(typeof right)[number], { notes: typeof notes.$inferSelect | null; people: typeof people.$inferSelect }> = true
        // Joined rows are deserialized per column (vip is a boolean, not 0/1)
        expect(right.map((r) => ({ person: r.people.name, vip: r.people.vip, note: r.notes?.body ?? null }))).toEqual([
            { person: 'Ann', vip: false, note: 'hi' },
            { person: 'Bob', vip: false, note: null },
            { person: 'Cid', vip: false, note: null },
        ])
        expect(right[0].notes).toEqual({ id: expect.any(Number), personId: right[0].people.id, body: 'hi' })

        const full = await orm.select({ body: notes.body, name: people.name }).from(notes).fullJoin(people, eq(notes.personId, people.id)).orderBy(people.name).all()
        const _full: Equal<(typeof full)[number], { body: string | null; name: string | null }> = true
        expect(full).toEqual([
            { body: 'hi', name: 'Ann' },
            { body: null, name: 'Bob' },
            { body: null, name: 'Cid' },
        ])

        const cross = await orm.select().from(people).crossJoin(customers).orderBy(people.name).orderBy(customers.name).all()
        const _cross: Equal<(typeof cross)[number], { people: typeof people.$inferSelect; customers: typeof customers.$inferSelect }> = true
        expect(cross.map((r) => `${r.people.name}/${r.customers.name}`)).toEqual(['Ann/Bob', 'Ann/Dee', 'Bob/Bob', 'Bob/Dee', 'Cid/Bob', 'Cid/Dee'])
    })

    test('$with() attaches the CTE to select and delete', async () => {
        await reset()
        const rich = orm.select({ id: people.id }).from(people).where(gt(people.score, 60))
        const rows = await orm.$with('rich').as(rich).select().from(people).where(sql`${sql.ref('people.id')} IN (SELECT id FROM rich)`).orderBy(people.name).all()
        expect(rows.map((p) => p.name)).toEqual(['Ann', 'Cid'])
        await orm.$with('rich').as(orm.select({ id: people.id }).from(people).where(gt(people.score, 60))).delete(people).where(sql`${sql.ref('people.id')} IN (SELECT id FROM rich)`).execute()
        expect((await orm.select().from(people).all()).map((p) => p.name)).toEqual(['Bob'])
    })

    test('count() and paginate() count root rows; relations load via orm.query', async () => {
        await reset()
        const annId = await idOf('Ann')
        await orm.insert(notes).values([{ personId: annId, body: 'a' }, { personId: annId, body: 'b' }]).execute()
        expect(await orm.select().from(people).count()).toBe(3)
        const page = await orm.select().from(people).orderBy(people.name).paginate(1, 1)
        expect(page.total).toBe(3)
        expect(page.data[0].name).toBe('Ann')
        const ann = await orm.query.people.findFirst({ where: { id: annId }, with: { notes: true } })
        expect(ann!.notes).toHaveLength(2)
    })
})

describe('views', () => {
    test('are created by migrate() and queryable like tables', async () => {
        await reset()
        expect((await orm.select().from(highScorers).orderBy(highScorers.name).all()).map((p) => p.name)).toEqual(['Ann', 'Cid'])
        expect((await orm.select().from(customerNames).all()).map((c) => c.name).sort()).toEqual(['Bob', 'Dee'])
        const [row] = await db.select<{ sql: string }[]>(`SELECT sql FROM sqlite_master WHERE name = 'high_scorers'`)
        expect(row.sql).toContain('> 50')
        expect((await orm.checkMigration()).changes.viewsToCreate).toEqual([])
    })

    test('a changed definition is replaced; a view over a rebuilt table survives', async () => {
        await reset()
        const highScorers2 = sqliteView('high_scorers').as((qb) => qb.select({ id: people.id, name: people.name }).from(people).where(gt(people.score, 80)))
        // UNIQUE can't be ALTER-added: rebuilds `people`, which the views depend on
        const people2 = sqliteTable('people', { ...people._.columns, nickname: text().unique() })
        const orm2 = new TauriORM(db, { schema: { ...schema, people: people2, highScorers: highScorers2 } })
        const { changes } = await orm2.checkMigration()
        expect(changes.viewsToCreate).toEqual(['high_scorers'])
        expect(changes.tablesToRecreate).toEqual(['people'])
        await orm2.migrate()
        expect((await orm2.select().from(highScorers2).all()).map((p) => p.name)).toEqual(['Ann'])
        expect(await orm2.select().from(people2).count()).toBe(3)
    })

    test('existing() views are not managed', async () => {
        await db.execute('CREATE VIEW legacy_view AS SELECT 1 AS one')
        const legacy = sqliteView('legacy_view', { one: integer() }).existing()
        const orm3 = new TauriORM(db, { schema: { ...schema, legacy } })
        expect((await orm3.checkMigration()).changes.viewsToDrop).not.toContain('legacy_view')
        expect((await orm3.select().from(legacy).all())[0].one).toBe(1)
    })
})
