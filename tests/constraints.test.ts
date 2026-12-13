import { describe, test, expect, afterAll } from 'bun:test'
import {
    sqliteTable, integer, text, sql, eq,
    index, uniqueIndex, unique, primaryKey, foreignKey, check,
    TauriORM, MigrationError, TauriORMError,
    type AnyTable, type DatabaseLike,
} from '../src/index'
import { MockDatabase, removeDb } from './helpers/mock-db'

const opened: [MockDatabase, string][] = []
function freshDb(): MockDatabase {
    const path = `constraints-test-${opened.length}.db`
    removeDb(path)
    const db = MockDatabase.open(path)
    opened.push([db, path])
    return db
}
afterAll(() => {
    for (const [db, path] of opened) {
        db.close()
        removeDb(path)
    }
})

const noChanges = {
    tablesToCreate: [], tablesToRecreate: [], tablesToDrop: [], columnsToAdd: [], indexesToCreate: [], indexesToDrop: [],
    viewsToCreate: [], viewsToDrop: [],
}
const sqlOf = async (db: MockDatabase, name: string) =>
    (await db.select<{ sql: string }[]>(`SELECT sql FROM sqlite_master WHERE name = ?`, [name]))[0]?.sql

const members = sqliteTable(
    'members',
    {
        orgId: integer().notNull(),
        userId: integer().notNull(),
        email: text().notNull(),
        age: integer().notNull(),
        deletedAt: integer(),
    },
    (t) => [
        primaryKey({ columns: [t.orgId, t.userId] }),
        unique('members_org_email').on(t.orgId, t.email),
        check('members_adult', sql`${t.age} >= ${18}`),
        index('members_email_idx').on(t.email),
        uniqueIndex('members_active_email').on(t.email).where(sql`${t.deletedAt} IS NULL`),
    ]
)

describe('table-level constraints', () => {
    test('are created and enforced', async () => {
        const db = freshDb()
        const orm = new TauriORM(db, { schema: { members } })
        await orm.migrate()
        await orm.insert(members).values({ orgId: 1, userId: 1, email: 'a@x', age: 30 }).execute()

        // composite primary key
        await expect(orm.insert(members).values({ orgId: 1, userId: 1, email: 'b@x', age: 30 }).execute()).rejects.toThrow(/UNIQUE|PRIMARY/)
        // multi-column unique
        await expect(orm.insert(members).values({ orgId: 1, userId: 2, email: 'a@x', age: 30 }).execute()).rejects.toThrow(/UNIQUE/)
        // check, with inlined column and value
        await expect(orm.insert(members).values({ orgId: 2, userId: 1, email: 'c@x', age: 12 }).execute()).rejects.toThrow(/CHECK/)
        expect(await sqlOf(db, 'members')).toContain('CONSTRAINT "members_adult" CHECK ("age" >= 18)')
        // partial unique index: the same email is allowed again once the first row is soft-deleted
        await expect(orm.insert(members).values({ orgId: 2, userId: 2, email: 'a@x', age: 30 }).execute()).rejects.toThrow(/UNIQUE/)
        await orm.update(members).set({ deletedAt: 1 }).where(eq(members.userId, 1)).execute()
        await orm.insert(members).values({ orgId: 2, userId: 2, email: 'a@x', age: 30 }).execute()

        expect((await orm.checkMigration()).changes).toEqual(noChanges)
    })

    test('table-level foreign key with ON DELETE', async () => {
        const db = freshDb()
        const orgs = sqliteTable('orgs', { id: integer().notNull(), region: text().notNull() }, (t) => [
            primaryKey({ columns: [t.id, t.region] }),
        ])
        const seats = sqliteTable('seats', { orgId: integer(), region: text() }, (t) => [
            foreignKey({ columns: [t.orgId, t.region], foreignColumns: [orgs.id, orgs.region] }).onDelete('cascade'),
        ])
        const orm = new TauriORM(db, { schema: { orgs, seats } })
        await orm.migrate()
        await orm.insert(orgs).values({ id: 1, region: 'eu' }).execute()
        await orm.insert(seats).values({ orgId: 1, region: 'eu' }).execute()
        await expect(orm.insert(seats).values({ orgId: 1, region: 'us' }).execute()).rejects.toThrow(/FOREIGN KEY/)

        await orm.delete(orgs).where(eq(orgs.id, 1)).execute()
        expect(await orm.select().from(seats).count()).toBe(0)
        expect((await orm.checkMigration()).changes).toEqual(noChanges)
    })

    test('reject columns of another table', () => {
        expect(() => sqliteTable('bad', { a: integer() }, () => [index('bad_idx').on(members.email)])).toThrow(TauriORMError)
    })
})

describe('index migrations', () => {
    const v1 = sqliteTable('notes', { id: integer().primaryKey(), title: text(), body: text() }, (t) => [
        index('notes_title_idx').on(t.title),
    ])

    test('indexes are added, changed and dropped without rebuilding the table', async () => {
        const db = freshDb()
        await new TauriORM(db, { schema: { notes: v1 } }).migrate()
        await new TauriORM(db, { schema: { notes: v1 } }).insert(v1).values({ id: 1, title: 'keep me' }).execute()

        const v2 = sqliteTable('notes', { id: integer().primaryKey(), title: text(), body: text() }, (t) => [
            index('notes_title_idx').on(t.title, t.body), // changed
            index('notes_body_idx').on(t.body), // new
        ])
        const orm2 = new TauriORM(db, { schema: { notes: v2 } })
        const { changes } = await orm2.checkMigration()
        expect(changes.tablesToRecreate).toEqual([])
        expect(changes.indexesToCreate).toEqual([
            { table: 'notes', index: 'notes_title_idx' },
            { table: 'notes', index: 'notes_body_idx' },
        ])
        expect(changes.indexesToDrop).toEqual([{ table: 'notes', index: 'notes_title_idx' }])
        await orm2.migrate()
        expect(await sqlOf(db, 'notes_title_idx')).toContain('("title", "body")')
        expect(await sqlOf(db, 'notes_body_idx')).toBeDefined()
        expect((await orm2.checkMigration()).changes).toEqual(noChanges)

        // An index missing from the schema is only dropped with performDestructiveActions
        const v3 = sqliteTable('notes', { id: integer().primaryKey(), title: text(), body: text() })
        const orm3 = new TauriORM(db, { schema: { notes: v3 } })
        await orm3.migrate()
        expect(await sqlOf(db, 'notes_body_idx')).toBeDefined()
        await orm3.migrate({ performDestructiveActions: true })
        expect(await sqlOf(db, 'notes_body_idx')).toBeUndefined()

        expect((await orm3.select().from(v3).first())!.title).toBe('keep me')
    })
})

describe('rebuilds', () => {
    const parentsV1 = sqliteTable('parents', { id: integer().primaryKey(), name: text() })
    const parentsV2 = sqliteTable('parents', { id: integer().primaryKey(), name: text().notNull().default('x') })
    const kids = sqliteTable('kids', {
        id: integer().primaryKey(),
        parentId: integer().references(() => parentsV1.id, { onDelete: 'cascade' }),
    })

    async function seeded(db: DatabaseLike) {
        const orm = new TauriORM(db, { schema: { parents: parentsV1, kids } })
        await orm.migrate()
        await orm.insert(parentsV1).values({ id: 1, name: 'p' }).execute()
        await orm.insert(kids).values({ id: 1, parentId: 1 }).execute()
    }

    test('a constraint change rebuilds the table and keeps its rows', async () => {
        const db = freshDb()
        const v1 = sqliteTable('items', { id: integer().primaryKey(), qty: integer().notNull() })
        await new TauriORM(db, { schema: { v1 } }).migrate()
        await new TauriORM(db, { schema: { v1 } }).insert(v1).values({ id: 1, qty: 5 }).execute()

        const v2 = sqliteTable('items', { id: integer().primaryKey(), qty: integer().notNull() }, (t) => [
            check('items_qty_positive', sql`${t.qty} > 0`),
        ])
        const orm2 = new TauriORM(db, { schema: { v2 } })
        expect((await orm2.checkMigration()).changes.tablesToRecreate).toEqual(['items'])
        await orm2.migrate()
        expect(await orm2.select().from(v2).all()).toEqual([{ id: 1, qty: 5 }])
        await expect(orm2.insert(v2).values({ id: 2, qty: 0 }).execute()).rejects.toThrow(/CHECK/)
        expect((await orm2.checkMigration()).changes).toEqual(noChanges)
    })

    test('rebuilding a referenced table keeps rows in tables that reference it', async () => {
        const db = freshDb()
        await seeded(db)
        const orm2 = new TauriORM(db, { schema: { parents: parentsV2, kids } })
        await orm2.migrate()

        expect(await orm2.select().from(kids).count()).toBe(1)
        expect((await db.select<{ foreign_keys: number }[]>('PRAGMA foreign_keys'))[0].foreign_keys).toBe(1)
        expect((await orm2.checkMigration()).changes).toEqual(noChanges)
    })

    test('without acquire(), rebuilding a referenced table throws before changing anything', async () => {
        const db = freshDb()
        await seeded(db)
        const pooled: DatabaseLike = { select: (q, p) => db.select(q, p), execute: (q, p) => db.execute(q, p) }
        const before = await sqlOf(db, 'parents')

        await expect(new TauriORM(pooled, { schema: { parents: parentsV2, kids } }).migrate()).rejects.toThrow(MigrationError)
        expect(await sqlOf(db, 'parents')).toBe(before)
        expect(await sqlOf(db, '__new_parents')).toBeUndefined()
        expect(await new TauriORM(db, { schema: { kids } }).select().from(kids).count()).toBe(1)
    })

    test('rebuilding a self-referencing table keeps its rows', async () => {
        const db = freshDb()
        const nodes = (withLabel: boolean): AnyTable =>
            sqliteTable('nodes', {
                id: integer().primaryKey(),
                parentId: integer().references(() => tree._.columns.id, { onDelete: 'cascade' }),
                ...(withLabel && { label: text().unique() }), // UNIQUE can't be ALTER-added: forces a rebuild
            })
        let tree = nodes(false)
        await new TauriORM(db, { schema: { tree } }).migrate()
        await db.execute('INSERT INTO nodes (id, parentId) VALUES (1, NULL), (2, 1), (3, 2)')

        tree = nodes(true)
        const orm2 = new TauriORM(db, { schema: { tree } })
        expect((await orm2.checkMigration()).changes.tablesToRecreate).toEqual(['nodes'])
        await orm2.migrate()
        expect((await db.select<unknown[]>('SELECT * FROM nodes')).length).toBe(3)
    })

    test('tables created by earlier versions (unquoted DDL) are not rebuilt', async () => {
        const db = freshDb()
        await db.execute('CREATE TABLE teams (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, name TEXT NOT NULL UNIQUE)')
        await db.execute('CREATE TABLE people (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, team_id INTEGER REFERENCES teams(id) ON DELETE CASCADE)')
        const teams = sqliteTable('teams', { id: integer('id').primaryKey({ autoIncrement: true }), name: text('name').notNull().unique() })
        const people = sqliteTable('people', {
            id: integer('id').primaryKey({ autoIncrement: true }),
            teamId: integer('team_id').references(() => teams.id, { onDelete: 'cascade' }),
        })
        expect((await new TauriORM(db, { schema: { teams, people } }).checkMigration()).changes).toEqual(noChanges)
    })
})
