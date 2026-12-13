/**
 * Tests for production schema (Drizzle-adapted).
 * Validates migration, CRUD, relations, and column reference patterns.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { eq } from '../src/index'
import { createProductionOrm, user, session, account, article, userToArticle, volume, issue, paper, userToPaper } from './helpers/production-schema'
import { removeDb } from './helpers/mock-db'

const DB_PATH = 'production-schema-test.db'

let orm: ReturnType<typeof createProductionOrm>['orm']
let db: ReturnType<typeof createProductionOrm>['db']

beforeAll(async () => {
    removeDb(DB_PATH)
    ;({ orm, db } = createProductionOrm(DB_PATH))
    await orm.migrate()
})

afterAll(() => {
    db.close()
    removeDb(DB_PATH)
})

// ─── Migration & schema ─────────────────────────────────────────────────────

describe('Production schema — migration', () => {
    test('creates all tables', async () => {
        expect(await orm.doesTableExist('user')).toBe(true)
        expect(await orm.doesTableExist('session')).toBe(true)
        expect(await orm.doesTableExist('account')).toBe(true)
        expect(await orm.doesTableExist('article')).toBe(true)
        expect(await orm.doesTableExist('user_to_article')).toBe(true)
        expect(await orm.doesTableExist('volume')).toBe(true)
        expect(await orm.doesTableExist('issue')).toBe(true)
        expect(await orm.doesTableExist('paper')).toBe(true)
        expect(await orm.doesTableExist('user_to_paper')).toBe(true)
    })

    test('checkMigration reports no changes after migrate', async () => {
        const { safe, changes } = await orm.checkMigration()
        expect(safe).toBe(true)
        expect(changes.tablesToCreate).toHaveLength(0)
    })
})

// ─── User & session (one-to-many) ────────────────────────────────────────────

describe('Production schema — user & session', () => {
    test('insert user with text id and defaults', async () => {
        const u = await orm.insert(user)
            .values({
                id: 'usr_001',
                name: 'Alice',
                email: 'alice@example.com',
            })
            .returningFirst()
        expect(u).toBeDefined()
        expect(u!.id).toBe('usr_001')
        expect(u!.name).toBe('Alice')
        expect(u!.role).toBe('user')
        expect(u!.emailVerified).toBe(false)
        expect(u!.createdAt).toBeInstanceOf(Date)
        expect(u!.updatedAt).toBeInstanceOf(Date)
    })

    test('insert session referencing user', async () => {
        const s = await orm.insert(session)
            .values({
                id: 'sess_001',
                expiresAt: new Date(Date.now() + 86400000),
                token: 'tok_abc123',
                userId: 'usr_001',
            })
            .returningFirst()
        expect(s).toBeDefined()
        expect(s!.userId).toBe('usr_001')
    })

    test('session with user loads user', async () => {
        const rows = await orm.query.session.findMany({ where: { id: 'sess_001' }, with: { user: true } })
        expect(rows).toHaveLength(1)
        expect(rows[0].user!.name).toBe('Alice')
    })

    test('user with sessions loads sessions', async () => {
        const rows = await orm.query.user.findMany({ where: { id: 'usr_001' }, with: { sessions: true } })
        expect(rows).toHaveLength(1)
        expect(rows[0].sessions).toHaveLength(1)
        expect(rows[0].sessions[0].token).toBe('tok_abc123')
    })
})

// ─── Article & userToArticle (many-to-many via junction) ──────────────────────

describe('Production schema — article & userToArticle', () => {
    test('insert article with json tags and uuid id', async () => {
        const a = await orm.insert(article)
            .values({
                title: 'Test Article',
                slug: 'test-article',
                tags: ['tech', 'drizzle'],
            })
            .returningFirst()
        expect(a).toBeDefined()
        expect(a!.id).toBeDefined()
        expect(a!.tags).toEqual(['tech', 'drizzle'])
        expect(a!.published).toBe(false)
    })

    test('insert userToArticle junction', async () => {
        const [alice] = await orm.select().from(user).where(eq(user.email, 'alice@example.com')).all()
        const [art] = await orm.select().from(article).where(eq(article.slug, 'test-article')).all()
        await orm.insert(userToArticle).values({
            userId: alice.id,
            articleId: art.id,
            isCreator: true,
        }).execute()
        const rows = await orm.select().from(userToArticle).all()
        expect(rows.length).toBeGreaterThan(0)
    })
})

// ─── Volume, issue, paper (hierarchical) ──────────────────────────────────────

describe('Production schema — volume, issue, paper', () => {
    test('insert volume and issue', async () => {
        const v = await orm.insert(volume)
            .values({
                volumeNumber: 1,
                academicYearStart: 2024,
                academicYearEnd: 2025,
            })
            .returningFirst()
        expect(v).toBeDefined()
        expect(v!.id).toBeGreaterThan(0)

        const i = await orm.insert(issue)
            .values({
                title: 'Issue 1',
                status: 'open',
                deadlineDate: new Date(),
                volumeId: v!.id,
                issueNumber: 1,
            })
            .returningFirst()
        expect(i).toBeDefined()
    })

    test('insert paper with issue reference', async () => {
        const [issueRow] = await orm.select().from(issue).where(eq(issue.title, 'Issue 1')).all()
        const p = await orm.insert(paper)
            .values({
                title: 'My Paper',
                abstract: 'An abstract',
                keywords: ['orm', 'sqlite'],
                status: 'draft',
                submissionDate: new Date(),
                issueId: issueRow.id,
            })
            .returningFirst()
        expect(p).toBeDefined()
        expect(p!.issueId).toBe(issueRow.id)
    })

    test('paper with issue loads issue', async () => {
        const p = await orm.query.paper.findFirst({ where: { title: 'My Paper' }, with: { issue: true } })
        expect(p).toBeDefined()
        expect(p!.issue!.title).toBe('Issue 1')
    })

    test('issue with volume loads volume', async () => {
        const rows = await orm.query.issue.findMany({ with: { volume: true } })
        expect(rows.length).toBeGreaterThan(0)
        expect(rows[0].volume!.volumeNumber).toBe(1)
    })
})

// ─── Column selection in relations ───────────────────────────────────────────

describe('Column selection in relations', () => {
    test('with columns selects only specified columns', async () => {
        const p = await orm.query.paper.findFirst({
            where: { title: 'My Paper' },
            with: { issue: { columns: { id: true, title: true, issueNumber: true } } },
        }) as any
        expect(p).toBeDefined()
        expect(p.issue.id).toBeDefined()
        expect(p.issue.title).toBe('Issue 1')
        expect(p.issue.issueNumber).toBe(1)
        expect(p.issue.volumeId).toBeUndefined()
        expect(p.issue.status).toBeUndefined()
    })

    test('nested with columns: paper → issue → volume', async () => {
        const p = await orm.query.paper.findFirst({
            where: { title: 'My Paper' },
            with: {
                issue: {
                    columns: { id: true, title: true, issueNumber: true },
                    with: { volume: { columns: { id: true, volumeNumber: true, academicYearStart: true, academicYearEnd: true } } },
                },
            },
        }) as any
        expect(p.issue.title).toBe('Issue 1')
        expect(p.issue.issueNumber).toBe(1)
        expect(p.issue.volume.id).toBeDefined()
        expect(p.issue.volume.volumeNumber).toBe(1)
        expect(p.issue.volume.academicYearStart).toBe(2024)
        expect(p.issue.volume.academicYearEnd).toBe(2025)
        expect(p.issue.volume.publishedDate).toBeUndefined()
        expect(p.issue.volume.createdAt).toBeUndefined()
    })

    test('many relation with columns', async () => {
        const rows = await orm.query.user.findMany({ where: { id: 'usr_001' }, with: { sessions: { columns: { id: true, token: true } } } }) as any[]
        expect(rows).toHaveLength(1)
        expect(rows[0].sessions).toHaveLength(1)
        expect(rows[0].sessions[0].id).toBe('sess_001')
        expect(rows[0].sessions[0].token).toBe('tok_abc123')
        expect(rows[0].sessions[0].expiresAt).toBeUndefined()
    })
})
