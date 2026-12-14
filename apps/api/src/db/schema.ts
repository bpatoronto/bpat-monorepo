import {
  boolean,
  doublePrecision,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core'

// Column names are camelCase here and snake_case in Postgres (casing: 'snake_case').
// Enum-like columns are plain text: the OpenAPI spec already validates their values.

const created = () => timestamp({ withTimezone: true, mode: 'date' }).notNull().defaultNow()
const time = () => timestamp({ withTimezone: true, mode: 'date' })
const id = () => uuid().primaryKey().defaultRandom()

export const users = pgTable('users', {
  id: id(),
  email: text().notNull().unique(),
  name: text().notNull().default(''),
  role: text().notNull(), // writer | editor | admin
  createdAt: created(),
  lastSignInAt: time(),
  // Removed users keep their row so their posts still have an author.
  deletedAt: time(),
})

export const sessions = pgTable('sessions', {
  tokenHash: text().primaryKey(),
  userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: time().notNull(),
  createdAt: created(),
})

export const media = pgTable('media', {
  id: id(),
  key: text().notNull().unique(),
  url: text().notNull(),
  alt: text().notNull(),
  width: integer(),
  height: integer(),
  contentType: text().notNull(),
  sizeBytes: integer().notNull(),
  createdById: uuid().references(() => users.id),
  createdAt: created(),
})

export const tags = pgTable('tags', {
  id: id(),
  slug: text().notNull().unique(),
  name: text().notNull(),
})

export const posts = pgTable('posts', {
  id: id(),
  slug: text().notNull().unique(),
  title: text().notNull(),
  summary: text().notNull().default(''),
  status: text().notNull().default('draft'), // draft | scheduled | published
  body: jsonb().notNull(),
  bodyHtml: text().notNull().default(''),
  seoTitle: text(),
  seoDescription: text(),
  authorId: uuid().notNull().references(() => users.id),
  coverImageId: uuid().references(() => media.id),
  revision: integer().notNull().default(1),
  publishAt: time(),
  publishedAt: time(),
  createdAt: created(),
  updatedAt: created(),
})

export const postTags = pgTable(
  'post_tags',
  {
    postId: uuid().notNull().references(() => posts.id, { onDelete: 'cascade' }),
    tagId: uuid().notNull().references(() => tags.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.postId, t.tagId] })],
)

export const postRevisions = pgTable('post_revisions', {
  id: id(),
  postId: uuid().notNull().references(() => posts.id, { onDelete: 'cascade' }),
  title: text().notNull(),
  summary: text().notNull(),
  body: jsonb().notNull(),
  authorId: uuid().notNull().references(() => users.id),
  createdAt: created(),
})

export const previewLinks = pgTable('preview_links', {
  tokenHash: text().primaryKey(),
  postId: uuid().notNull().references(() => posts.id, { onDelete: 'cascade' }),
  expiresAt: time().notNull(),
  createdAt: created(),
})

export const teamMembers = pgTable('team_members', {
  id: id(),
  name: text().notNull(),
  title: text().notNull(),
  bio: text().notNull().default(''),
  headshotId: uuid().references(() => media.id),
  links: jsonb().notNull().default({}),
  order: integer().notNull(),
  createdAt: created(),
})

export const faqs = pgTable('faqs', {
  id: id(),
  question: text().notNull(),
  answer: text().notNull(),
  order: integer().notNull(),
  updatedAt: created(),
})

export const guides = pgTable('guides', {
  id: id(),
  slug: text().notNull().unique(),
  audience: text().notNull().default(''),
  title: text().notNull(),
  points: jsonb().notNull().default([]),
  cta: text().notNull().default(''),
  fileId: uuid().references(() => media.id),
  published: boolean().notNull().default(false),
  updatedAt: created(),
})

export const properties = pgTable('properties', {
  id: id(),
  address: text().notNull(),
  addressKey: text().notNull().unique(),
  lat: doublePrecision(),
  lng: doublePrecision(),
  ward: integer(),
  type: text().notNull().default('other'),
  status: text().notNull().default('prospect'),
  contact: jsonb().notNull().default({}),
  notes: text().notNull().default(''),
  lastActivityAt: created(),
  createdAt: created(),
})

export const guideRequests = pgTable('guide_requests', {
  id: id(),
  // Kept when the guide is deleted, so the lead isn't lost.
  guideId: uuid().references(() => guides.id, { onDelete: 'set null' }),
  guideTitle: text().notNull(),
  name: text().notNull().default(''),
  email: text().notNull(),
  role: text().notNull(),
  address: text().notNull().default(''),
  message: text().notNull().default(''),
  propertyId: uuid().references(() => properties.id, { onDelete: 'set null' }),
  followedUp: boolean().notNull().default(false),
  createdAt: created(),
})

export const redirects = pgTable('redirects', {
  id: id(),
  from: text().notNull().unique(),
  to: text().notNull(),
  permanent: boolean().notNull().default(true),
  createdById: uuid().references(() => users.id),
  createdAt: created(),
})

export const rackRequests = pgTable('rack_requests', {
  id: id(),
  status: text().notNull().default('new'),
  lat: doublePrecision().notNull(),
  lng: doublePrecision().notNull(),
  address: text().notNull().default(''),
  ward: integer(),
  requesterType: text().notNull(),
  name: text().notNull().default(''),
  email: text().notNull(),
  spacesWanted: integer(),
  details: text().notNull().default(''),
  assigneeId: uuid().references(() => users.id),
  propertyId: uuid().references(() => properties.id, { onDelete: 'set null' }),
  createdAt: created(),
  updatedAt: created(),
})

export const rackRequestEvents = pgTable('rack_request_events', {
  id: id(),
  requestId: uuid().notNull().references(() => rackRequests.id, { onDelete: 'cascade' }),
  type: text().notNull(), // note | status_change | assignment
  body: text().notNull().default(''),
  fromStatus: text(),
  toStatus: text(),
  authorId: uuid().references(() => users.id),
  createdAt: created(),
})

export const signups = pgTable('signups', {
  id: id(),
  name: text().notNull().default(''),
  email: text().notNull().unique(),
  interests: jsonb().notNull().default([]),
  ward: integer(),
  message: text().notNull().default(''),
  confirmTokenHash: text(),
  unsubscribeTokenHash: text().notNull(),
  confirmedAt: time(),
  createdAt: created(),
  updatedAt: created(),
})

export const reports = pgTable('reports', {
  id: integer().primaryKey(), // BikeSpace's id
  lat: doublePrecision().notNull(),
  lng: doublePrecision().notNull(),
  ward: integer(),
  issues: jsonb().notNull().default([]),
  parkingDuration: text().notNull(),
  parkingTime: time().notNull(),
  comments: text().notNull().default(''),
  syncedAt: created(),
})

export const syncStatus = pgTable('sync_status', {
  name: text().primaryKey(), // 'bikespace'
  status: text().notNull().default('idle'),
  lastStartedAt: time(),
  lastFinishedAt: time(),
  reportsAdded: integer().notNull().default(0),
  reportsUpdated: integer().notNull().default(0),
  error: text(),
})

export const racks = pgTable('racks', {
  id: text().primaryKey(), // e.g. city-BP-12883
  lat: doublePrecision().notNull(),
  lng: doublePrecision().notNull(),
  ward: integer(),
  type: text().notNull(),
  capacity: integer().notNull(),
  source: text().notNull(), // city_of_toronto | bpat
  installedAt: text(), // YYYY-MM-DD
})

export const wards = pgTable('wards', {
  id: integer().primaryKey(),
  name: text().notNull(),
  councillorName: text(),
  councillorEmail: text(),
  councillorUrl: text(),
  boundary: jsonb().notNull(), // GeoJSON MultiPolygon
})

export const auditEvents = pgTable('audit_events', {
  id: id(),
  actorId: uuid().notNull().references(() => users.id),
  action: text().notNull(),
  targetType: text().notNull(),
  targetId: text().notNull(),
  summary: text().notNull(),
  createdAt: created(),
})

export const builds = pgTable('builds', {
  id: text().primaryKey(),
  status: text().notNull(),
  trigger: text().notNull(),
  startedAt: created(),
  finishedAt: time(),
  commit: text(),
})
