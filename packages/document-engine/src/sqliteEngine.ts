import { importMarkdown, type MarkdownImportInput } from './markdown'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import type { KernelObjectId, KernelObjectRef } from '@infos/shared'
import { cloneValue, contentHash } from './canonical'
import { DocumentEngineError, failDocument } from './errors'
import { InMemoryDocumentEngine } from './inMemoryEngine'
import {
  compileOfficeEdit,
  officeContent,
  validateOfficeContent,
  type OfficeContent,
} from './office'
import {
  DOCUMENT_AUTHORITY_SCHEMA,
  DOCUMENT_AUTHORITY_SCHEMA_VERSION,
  type DocumentOutboxEvent,
  type PendingDocumentOutboxEvent,
} from './sqliteSchema'
import type {
  ChangeSetId,
  CollaborationBatch,
  CommentId,
  CommitChangeSetInput,
  CreateCommentInput,
  CreateDocumentInput,
  DocumentChangeSet,
  DocumentCommitReceipt,
  DocumentEngine,
  DocumentEngineCheckpoint,
  DocumentId,
  DocumentJournalEntry,
  DocumentProjection,
  DocumentRevision,
  DocumentSnapshot,
  DocumentTransactionRequest,
  HumanTextEditInput,
  OutlineNode,
  ProposeChangeSetInput,
  ReviewChangeSetInput,
} from './types'

interface StoredStateRow {
  protocol_version: number
  checkpoint_json: string
}

interface OutboxRow {
  event_sequence: number
  event_id: string
  event_type: string
  object_ref_json: string
  authority_epoch: number
  occurred_at: string
  payload_json: string
  status: 'pending' | 'published'
  published_at: string | null
}

export interface SqliteDocumentEngineOptions {
  readonly?: boolean
  busyTimeoutMs?: number
}

export class SqliteDocumentEngine implements DocumentEngine {
  private readonly sqlite: Database.Database
  private readonly engine = new InMemoryDocumentEngine()
  private closed = false
  private storeVersion = 0

  constructor(databasePath: string, options: SqliteDocumentEngineOptions = {}) {
    this.sqlite = new Database(databasePath, { readonly: options.readonly ?? false })
    try {
      this.sqlite.pragma(`busy_timeout = ${options.busyTimeoutMs ?? 5_000}`)
      this.sqlite.pragma('foreign_keys = ON')
      if (!(options.readonly ?? false)) {
        this.sqlite.pragma('journal_mode = WAL')
        this.sqlite.pragma('synchronous = FULL')
        this.migrate()
      }
      this.restore()
    } catch (error) {
      this.sqlite.close()
      this.closed = true
      throw error
    }
  }

  createDocument(input: CreateDocumentInput): DocumentSnapshot {
    return this.mutate(
      () => this.engine.createDocument(input),
      (snapshot) => [
        this.outbox('document.created', snapshot, snapshot.document.createdAt, {
          documentId: snapshot.documentId,
          revisionId: snapshot.revisionId,
          rootHash: snapshot.rootHash,
        }),
      ],
    )
  }

  importMarkdown(input: MarkdownImportInput): DocumentSnapshot {
    return this.mutate(
      () => importMarkdown(this.engine, input),
      (snapshot) => [
        this.outbox(
          'document.imported',
          snapshot,
          snapshot.document.updatedAt,
          {
            documentId: snapshot.documentId,
            revisionId: snapshot.revisionId,
            rootHash: snapshot.rootHash,
            format: 'markdown',
          },
          `markdown-import:${snapshot.documentId}:${snapshot.revisionId}`,
        ),
      ],
    )
  }

  inspect(documentId: DocumentId): DocumentSnapshot {
    this.assertOpen()
    return this.engine.inspect(documentId)
  }
  snapshotAt(documentId: DocumentId, revisionId: import('./types').RevisionId): DocumentSnapshot {
    this.assertOpen()
    return this.engine.snapshotAt(documentId, revisionId)
  }

  listDocuments() {
    this.assertOpen()
    return this.engine.listDocuments()
  }

  editText(input: HumanTextEditInput): DocumentCommitReceipt {
    return this.mutate(
      () => this.engine.editText(input),
      (receipt) => [this.outboxFromReceipt('document.revision.committed', receipt)],
    )
  }
  duplicateDocument(input: {
    documentId: DocumentId
    baseRevisionId: DocumentSnapshot['revisionId']
    title: string
    principalId: string
    transactionId: string
    content?: OfficeContent
  }): DocumentSnapshot {
    const documentId = `copy:${input.transactionId}` as DocumentId
    const fingerprint = contentHash(input)
    const previous = this.listDocuments().find((document) => document.documentId === documentId)
    if (previous) {
      if (previous.metadata.copyFingerprint !== fingerprint)
        failDocument('DOCUMENT_REVISION_CONFLICT', '副本请求标识与原请求不一致')
      return this.inspect(documentId)
    }
    return this.mutate(
      () => {
        const source = this.engine.snapshotAt(input.documentId, input.baseRevisionId)
        const content = cloneValue(input.content ?? officeContent(source))
        validateOfficeContent(content, source.document.rootNodeId)
        const created = this.engine.createDocument({
          documentId,
          rootNodeId: `root:${input.transactionId}` as import('./types').DocumentNodeId,
          title: input.title,
          language: source.document.language,
          ownerPrincipalId: input.principalId,
          authorityNodeId: source.document.authorityNodeId,
          metadata: {
            sourceDocumentId: source.documentId,
            sourceRevisionId: source.revisionId,
            copyFingerprint: fingerprint,
          },
        })
        const ids = new Map(
          content.nodes.map((node) => [
            node.nodeId,
            node.nodeId === source.document.rootNodeId
              ? created.document.rootNodeId
              : (`${input.transactionId}:${node.nodeId}` as import('./types').DocumentNodeId),
          ]),
        )
        content.title = input.title
        for (const node of content.nodes) {
          node.nodeId = ids.get(node.nodeId)!
          if (node.parentId) node.parentId = ids.get(node.parentId)!
        }
        const transaction = compileOfficeEdit(
          created,
          {
            documentId,
            baseRevisionId: created.revisionId,
            transactionId: input.transactionId,
            timestamp: created.document.createdAt,
            intent: '复制办公文稿',
            content,
          },
          input.principalId,
        )
        if (transaction.operations.length) this.engine.transact(transaction)
        return this.engine.inspect(documentId)
      },
      (snapshot) => [
        this.outbox('document.created', snapshot, snapshot.document.createdAt, {
          documentId,
          sourceDocumentId: input.documentId,
          revisionId: snapshot.revisionId,
        }),
      ],
    )
  }

  transact(request: DocumentTransactionRequest): DocumentCommitReceipt {
    return this.mutate(
      () => this.engine.transact(request),
      (receipt) => [this.outboxFromReceipt('document.revision.committed', receipt)],
    )
  }

  propose(input: ProposeChangeSetInput): DocumentChangeSet {
    return this.mutate(
      () => this.engine.propose(input),
      (changeSet) => [
        this.outboxForDocument(
          'document.changeset.proposed',
          changeSet.documentId,
          changeSet.updatedAt,
          {
            changeSetId: changeSet.changeSetId,
            documentId: changeSet.documentId,
            baseRevisionId: changeSet.baseRevisionId,
            actorKind: changeSet.actorKind,
            risk: changeSet.risk,
          },
        ),
      ],
    )
  }

  getChangeSet(changeSetId: ChangeSetId) {
    this.assertOpen()
    return this.engine.getChangeSet(changeSetId)
  }

  findChangeSetDocumentId(changeSetId: ChangeSetId) {
    this.assertOpen()
    return this.engine.findChangeSetDocumentId(changeSetId)
  }

  listChangeSets(documentId: DocumentId) {
    this.assertOpen()
    return this.engine.listChangeSets(documentId)
  }

  diffChangeSet(changeSetId: ChangeSetId) {
    this.assertOpen()
    return this.engine.diffChangeSet(changeSetId)
  }

  projectAgentScene(
    documentId: DocumentId,
    currentNodeId?: Parameters<DocumentEngine['projectAgentScene']>[1],
  ) {
    this.assertOpen()
    return this.engine.projectAgentScene(documentId, currentNodeId)
  }

  createComment(input: CreateCommentInput) {
    return this.mutate(
      () => this.engine.createComment(input),
      (comment) => [
        this.outboxForDocument('document.comment.created', comment.documentId, comment.createdAt, {
          commentId: comment.commentId,
          nodeId: comment.nodeId,
          revisionId: comment.revisionId,
        }),
      ],
    )
  }

  listComments(documentId: DocumentId, nodeId?: Parameters<DocumentEngine['listComments']>[1]) {
    this.assertOpen()
    return this.engine.listComments(documentId, nodeId)
  }

  resolveComment(commentId: CommentId, resolverPrincipalId: string) {
    return this.mutate(
      () => this.engine.resolveComment(commentId, resolverPrincipalId),
      (comment) => [
        this.outboxForDocument('document.comment.resolved', comment.documentId, comment.updatedAt, {
          commentId: comment.commentId,
          resolvedBy: comment.resolvedBy ?? '',
        }),
      ],
    )
  }

  projectPresentation(documentId: DocumentId) {
    this.assertOpen()
    return this.engine.projectPresentation(documentId)
  }

  mergeCollaborationBatch(batch: CollaborationBatch) {
    return this.write(
      () => this.engine.mergeCollaborationBatch(batch),
      (result) =>
        result.receipt
          ? [this.outboxFromReceipt('document.collaboration.committed', result.receipt)]
          : [],
      () => batch.documentId,
    )
  }

  mergeCollaborationBatches(batches: CollaborationBatch[]) {
    return [...batches]
      .sort(
        (left, right) =>
          left.lamport - right.lamport ||
          left.actorId.localeCompare(right.actorId) ||
          String(left.batchId).localeCompare(String(right.batchId)),
      )
      .map((batch) => this.mergeCollaborationBatch(batch))
  }

  validate(changeSetId: ChangeSetId): DocumentChangeSet {
    return this.mutate(
      () => this.engine.validate(changeSetId),
      (changeSet) => [
        this.outboxForDocument(
          'document.changeset.validated',
          changeSet.documentId,
          changeSet.updatedAt,
          {
            changeSetId: changeSet.changeSetId,
            status: changeSet.status,
          },
        ),
      ],
    )
  }

  review(input: ReviewChangeSetInput) {
    return this.write(
      () => this.engine.review(input),
      (review) => {
        const changeSet = this.engine.getChangeSet(review.changeSetId)
        return [
          this.outboxForDocument(
            'document.changeset.reviewed',
            changeSet.documentId,
            review.reviewedAt,
            {
              changeSetId: review.changeSetId,
              reviewId: review.reviewId,
              decision: review.decision,
              automatic: review.automatic,
            },
          ),
        ]
      },
      review => this.engine.getChangeSet(review.changeSetId).documentId,
    )
  }

  commitChangeSet(changeSetId: ChangeSetId, input: CommitChangeSetInput): DocumentCommitReceipt {
    return this.mutate(
      () => this.engine.commitChangeSet(changeSetId, input),
      (receipt) => [this.outboxFromReceipt('document.changeset.committed', receipt)],
    )
  }

  getRevision(revisionId: Parameters<DocumentEngine['getRevision']>[0]): DocumentRevision {
    this.assertOpen()
    return this.engine.getRevision(revisionId)
  }

  listJournal(documentId: DocumentId): DocumentJournalEntry[] {
    this.assertOpen()
    return this.engine.listJournal(documentId)
  }

  projectOutline(documentId: DocumentId): DocumentProjection<OutlineNode[]> {
    this.assertOpen()
    return this.engine.projectOutline(documentId)
  }

  projectPlainText(documentId: DocumentId): DocumentProjection<string> {
    this.assertOpen()
    return this.engine.projectPlainText(documentId)
  }

  exportCheckpoint(): DocumentEngineCheckpoint {
    this.assertOpen()
    return this.engine.exportCheckpoint()
  }

  restoreCheckpoint(checkpoint: DocumentEngineCheckpoint): void {
    this.write(
      () => {
        this.engine.restoreCheckpoint(checkpoint)
      },
      () => [],
    )
  }

  listPendingOutbox(limit = 100): DocumentOutboxEvent[] {
    this.assertOpen()
    const rows = this.sqlite
      .prepare(
        `SELECT event_sequence, event_id, event_type, object_ref_json, authority_epoch,
                occurred_at, payload_json, status, published_at
           FROM document_application_outbox
          WHERE status = 'pending'
          ORDER BY event_sequence ASC
          LIMIT ?`,
      )
      .all(Math.max(1, limit)) as OutboxRow[]
    return rows.map((row) => this.fromOutboxRow(row))
  }

  markOutboxPublished(eventId: string, publishedAt = new Date().toISOString()): boolean {
    this.assertOpen()
    const result = this.sqlite
      .prepare(
        `UPDATE document_application_outbox
            SET status = 'published', published_at = ?
          WHERE event_id = ? AND status = 'pending'`,
      )
      .run(publishedAt, eventId)
    return result.changes === 1
  }

  replayOutbox(eventId: string): boolean {
    this.assertOpen()
    const result = this.sqlite
      .prepare(
        `UPDATE document_application_outbox
            SET status = 'pending', published_at = NULL
          WHERE event_id = ? AND status = 'published'`,
      )
      .run(eventId)
    return result.changes === 1
  }

  cleanupPublishedOutbox(retainSince: Date): number {
    this.assertOpen()
    const result = this.sqlite
      .prepare(
        `DELETE FROM document_application_outbox
          WHERE status = 'published' AND published_at < ?`,
      )
      .run(retainSince.toISOString())
    return result.changes
  }

  close(): void {
    if (this.closed) return
    this.sqlite.close()
    this.closed = true
  }

  private mutate<T extends { documentId: DocumentId }>(
    action: () => T,
    events: (result: T) => PendingDocumentOutboxEvent[],
  ): T {
    return this.write(action, events, result => result.documentId)
  }

  private write<T>(
    action: () => T,
    events: (result: T) => PendingDocumentOutboxEvent[],
    documentId?: (result: T) => DocumentId,
  ): T {
    this.assertOpen()
    try {
      const committed = this.sqlite.transaction(() => {
        const version = this.readStoreVersion()
        if (version !== this.storeVersion) this.restore()
        const result = action()
        if (documentId) {
          this.persistDocument(this.engine.exportCheckpoint(documentId(result)))
        } else {
          this.replaceDocuments()
        }
        this.writeHeader()
        const versionAfter = version + 1
        this.sqlite
          .prepare("INSERT OR REPLACE INTO document_store_metadata(key, value) VALUES ('write_version', ?)")
          .run(String(versionAfter))
        for (const event of events(result)) this.insertOutbox(event)
        return { result: cloneValue(result), versionAfter }
      }).immediate()
      this.storeVersion = committed.versionAfter
      return committed.result
    } catch (error) {
      // SQLite 已回滚；只有失败路径才需要重建内存状态。
      this.restore()
      if (error instanceof DocumentEngineError) throw error
      failDocument(
        'DOCUMENT_STORE_WRITE_FAILED',
        'Document Authority 持久化失败',
        { cause: error instanceof Error ? error.message : String(error) },
        true,
      )
    }
  }

  private persistDocument(checkpoint: DocumentEngineCheckpoint): void {
    const authority = checkpoint.authorities[0]!
    this.persistAuthority(authority)
    this.persistChanges(checkpoint)
    this.sqlite
      .prepare(`INSERT INTO document_checkpoints(document_id, checkpoint_json) VALUES (?, ?)
                ON CONFLICT(document_id) DO UPDATE SET checkpoint_json = excluded.checkpoint_json`)
      .run(authority.document.documentId, JSON.stringify(checkpoint))
  }

  private persistAuthority(authority: DocumentEngineCheckpoint['authorities'][number]): void {
    const upsertDocument = this.sqlite.prepare(
      `INSERT INTO documents
        (document_id, authority_node_id, authority_epoch, head_revision_id,
         generation, status, document_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(document_id) DO UPDATE SET
         authority_node_id = excluded.authority_node_id,
         authority_epoch = excluded.authority_epoch,
         head_revision_id = excluded.head_revision_id,
         generation = excluded.generation,
         status = excluded.status,
         document_json = excluded.document_json`,
    )
    const upsertNode = this.sqlite.prepare(
      `INSERT INTO document_nodes
        (document_id, node_id, parent_id, node_type, order_key, generation, node_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(document_id, node_id) DO UPDATE SET
         parent_id = excluded.parent_id,
         node_type = excluded.node_type,
         order_key = excluded.order_key,
         generation = excluded.generation,
         node_json = excluded.node_json`,
    )
    const deleteNodes = this.sqlite.prepare(
      `DELETE FROM document_nodes
        WHERE document_id = ? AND node_id NOT IN (SELECT value FROM json_each(?))`,
    )
    const insertRevision = this.sqlite.prepare(
      `INSERT OR IGNORE INTO document_revisions
        (revision_id, document_id, sequence, root_hash, committed_at, revision_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    const insertOperation = this.sqlite.prepare(
      `INSERT OR IGNORE INTO document_operations
        (operation_id, document_id, revision_id, operation_index, operation_type, operation_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    const insertReceipt = this.sqlite.prepare(
      `INSERT OR IGNORE INTO document_receipts
        (receipt_id, transaction_id, document_id, revision_id, status, receipt_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    const insertIdempotency = this.sqlite.prepare(
      `INSERT OR IGNORE INTO document_idempotency_records
        (document_id, idempotency_key, fingerprint, receipt_id)
       VALUES (?, ?, ?, ?)`,
    )

    const document = authority.document
    const previous = this.sqlite.prepare('SELECT MAX(sequence) AS sequence FROM document_revisions WHERE document_id = ?')
      .get(document.documentId) as { sequence: number | null }
    const lastSequence = previous.sequence ?? -1
    const journal = authority.journal.filter(entry => entry.sequence > lastSequence)
    const changedNodes = new Set<string>()
    for (const entry of journal) {
      for (const effect of entry.receipt.observedEffects) {
        if ('nodeId' in effect) changedNodes.add(effect.nodeId)
        if ('parentId' in effect && effect.parentId) changedNodes.add(effect.parentId)
        if ('previousParentId' in effect && effect.previousParentId) changedNodes.add(effect.previousParentId)
      }
    }
    upsertDocument.run(
      document.documentId,
      document.authorityNodeId,
      document.authorityEpoch,
      document.headRevisionId,
      document.generation,
      document.status,
      JSON.stringify(document),
    )
    for (const node of authority.nodes) {
      if (lastSequence >= 0 && !changedNodes.has(node.nodeId)) continue
      upsertNode.run(
        node.documentId,
        node.nodeId,
        node.parentId,
        node.type,
        node.orderKey,
        node.generation,
        JSON.stringify(node),
      )
    }
    if (journal.some(entry => entry.receipt.observedEffects.some(effect => effect.type === 'node-deleted'))) {
      deleteNodes.run(document.documentId, JSON.stringify(authority.nodes.map(node => node.nodeId)))
    }
    for (const revision of authority.revisions) {
      if (revision.sequence <= lastSequence) continue
      insertRevision.run(
        revision.revisionId,
        revision.documentId,
        revision.sequence,
        revision.rootHash,
        revision.committedAt,
        JSON.stringify(revision),
      )
    }
    for (const entry of journal) {
      entry.operations.forEach((operation, index) =>
        insertOperation.run(
          operation.operationId,
          operation.documentId,
          entry.revision.revisionId,
          index,
          operation.type,
          JSON.stringify(operation),
        ),
      )
      insertReceipt.run(
        entry.receipt.receiptId,
        entry.receipt.transactionId,
        entry.receipt.documentId,
        entry.receipt.revisionId,
        entry.receipt.status,
        JSON.stringify(entry.receipt),
      )
    }
    const receipts = new Set(journal.map(entry => entry.receipt.receiptId))
    for (const record of authority.idempotency) {
      if (lastSequence >= 0 && !receipts.has(record.receipt.receiptId)) continue
      insertIdempotency.run(
        document.documentId,
        record.key,
        record.fingerprint,
        record.receipt.receiptId,
      )
    }
  }

  private persistChanges(checkpoint: DocumentEngineCheckpoint): void {
    const upsertChangeSet = this.sqlite.prepare(
      `INSERT INTO document_changesets
        (change_set_id, document_id, base_revision_id, status, updated_at, change_set_json)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(change_set_id) DO UPDATE SET
         status = excluded.status,
         updated_at = excluded.updated_at,
         change_set_json = excluded.change_set_json
       WHERE document_changesets.change_set_json != excluded.change_set_json`,
    )
    for (const changeSet of checkpoint.changeSets) {
      upsertChangeSet.run(
        changeSet.changeSetId,
        changeSet.documentId,
        changeSet.baseRevisionId,
        changeSet.status,
        changeSet.updatedAt,
        JSON.stringify(changeSet),
      )
    }
    const insertReview = this.sqlite.prepare(
      `INSERT OR IGNORE INTO document_reviews
        (review_id, change_set_id, decision, reviewed_at, review_json)
       VALUES (?, ?, ?, ?, ?)`,
    )
    for (const item of checkpoint.reviews) {
      insertReview.run(
        item.review.reviewId,
        item.changeSetId,
        item.review.decision,
        item.review.reviewedAt,
        JSON.stringify(item.review),
      )
    }
  }

  private replaceDocuments(): void {
    // 整库还原允许替换同一文稿的历史。先按外键顺序清理派生表，保留独立投递队列。
    this.sqlite.exec(`
      DELETE FROM document_reviews;
      DELETE FROM document_changesets;
      DELETE FROM document_idempotency_records;
      DELETE FROM document_receipts;
      DELETE FROM document_operations;
      DELETE FROM document_revisions;
      DELETE FROM documents;
    `)
    for (const { documentId } of this.engine.listDocuments()) {
      this.persistDocument(this.engine.exportCheckpoint(documentId))
    }
  }

  private writeHeader(): void {
    this.sqlite.prepare(`
      INSERT INTO document_authority_state(singleton, protocol_version, checkpoint_json, updated_at)
      VALUES (1, 1, ?, ?) ON CONFLICT(singleton) DO UPDATE SET
      checkpoint_json = excluded.checkpoint_json, updated_at = excluded.updated_at
    `).run(JSON.stringify({ layout: 'per-document', clock: this.engine.checkpointClock }), new Date().toISOString())
  }

  private readStoreVersion(): number {
    const row = this.sqlite.prepare("SELECT value FROM document_store_metadata WHERE key = 'write_version'").get() as { value: string } | undefined
    return Number(row?.value ?? 0)
  }

  private readCheckpoint(): DocumentEngineCheckpoint {
    const checkpoint: Required<DocumentEngineCheckpoint> = {
      protocolVersion: 1, clock: 0, authorities: [], changeSets: [], reviews: [],
      semanticDiffs: [], comments: [], collaborationBatches: [],
    }
    const row = this.sqlite
      .prepare(
        `SELECT protocol_version, checkpoint_json
           FROM document_authority_state WHERE singleton = 1`,
      )
      .get() as StoredStateRow | undefined
    if (!row) {
      if (this.sqlite.prepare('SELECT 1 FROM documents LIMIT 1').get())
        failDocument('DOCUMENT_CHECKPOINT_CORRUPT', '文稿数据库缺少检查点索引')
      return checkpoint
    }
    if (row.protocol_version !== 1) {
      failDocument('DOCUMENT_CHECKPOINT_VERSION_UNSUPPORTED', '数据库 Checkpoint 版本不受支持')
    }
    try {
      const header = JSON.parse(row.checkpoint_json) as DocumentEngineCheckpoint | { layout: string; clock: number }
      if (!('layout' in header)) return header
      if (header.layout !== 'per-document' || !Number.isSafeInteger(header.clock) || header.clock < 0)
        failDocument('DOCUMENT_CHECKPOINT_CORRUPT', '文稿检查点索引无效')
      checkpoint.clock = header.clock
      const parts = this.sqlite.prepare(`
        SELECT d.document_id, c.checkpoint_json FROM documents d
        LEFT JOIN document_checkpoints c ON c.document_id = d.document_id ORDER BY d.rowid
      `).iterate() as Iterable<{ document_id: string; checkpoint_json: string | null }>
      for (const row of parts) {
        const part = row.checkpoint_json ? JSON.parse(row.checkpoint_json) as DocumentEngineCheckpoint : null
        if (!part || part.protocolVersion !== 1 || part.authorities.length !== 1 ||
            part.authorities[0]!.document.documentId !== row.document_id) {
          failDocument('DOCUMENT_CHECKPOINT_CORRUPT', '文稿检查点与索引不匹配')
        }
        checkpoint.authorities.push(part.authorities[0]!)
        for (const changeSet of part.changeSets) checkpoint.changeSets.push(changeSet)
        for (const review of part.reviews) checkpoint.reviews.push(review)
        for (const diff of part.semanticDiffs ?? []) checkpoint.semanticDiffs.push(diff)
        for (const comment of part.comments ?? []) checkpoint.comments.push(comment)
        for (const batch of part.collaborationBatches ?? []) checkpoint.collaborationBatches.push(batch)
      }
      return checkpoint
    } catch (error) {
      failDocument('DOCUMENT_CHECKPOINT_CORRUPT', '数据库 Authority State 无法恢复', {
        cause: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private restore(): void {
    this.assertOpen()
    this.sqlite.transaction(() => {
      if (!this.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'document_authority_state'").get()) return
      this.restoreFromStorage(this.readCheckpoint())
      this.storeVersion = this.readStoreVersion()
    })()
  }

  private restoreFromStorage(checkpoint: DocumentEngineCheckpoint): void {
    try {
      this.engine.restoreCheckpoint(checkpoint)
    } catch (error) {
      failDocument('DOCUMENT_CHECKPOINT_CORRUPT', '数据库 Authority State 无法恢复', {
        cause: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private migrate(): void {
    this.sqlite.transaction(() => {
      this.sqlite.exec(DOCUMENT_AUTHORITY_SCHEMA)
      const row = this.sqlite
        .prepare(`SELECT value FROM document_store_metadata WHERE key = 'schema_version'`)
        .get() as { value: string } | undefined
      if (row && Number(row.value) > DOCUMENT_AUTHORITY_SCHEMA_VERSION) {
        failDocument('DOCUMENT_SCHEMA_VERSION_UNSUPPORTED', '数据库 Schema 版本高于当前引擎')
      }
      if (!row || Number(row.value) < DOCUMENT_AUTHORITY_SCHEMA_VERSION) {
        const checkpoint = this.readCheckpoint()
        if (row && this.sqlite.name !== ':memory:')
          writeFileSync(
            `${this.sqlite.name}.schema-${row.value}.${randomUUID()}.backup.json`,
            JSON.stringify({
              schemaVersion: Number(row.value),
              checkpoint,
            }),
            { encoding: 'utf8', flag: 'wx', flush: true },
          )
        this.restoreFromStorage(checkpoint)
        this.replaceDocuments()
        this.writeHeader()
      }
      this.sqlite
        .prepare(
          `INSERT INTO document_store_metadata(key, value) VALUES ('schema_version', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(String(DOCUMENT_AUTHORITY_SCHEMA_VERSION))
    })()
  }

  private insertOutbox(event: PendingDocumentOutboxEvent): void {
    this.sqlite
      .prepare(
        `INSERT OR IGNORE INTO document_application_outbox
          (event_id, event_type, object_ref_json, authority_epoch,
           occurred_at, payload_json, status)
         VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
      )
      .run(
        event.eventId,
        event.type,
        JSON.stringify(event.objectRef),
        event.authorityEpoch,
        event.occurredAt,
        JSON.stringify(event.payload),
      )
  }

  private outboxFromReceipt(
    type: string,
    receipt: DocumentCommitReceipt,
  ): PendingDocumentOutboxEvent {
    return this.outboxForDocument(
      type,
      receipt.documentId,
      receipt.committedAt ?? new Date().toISOString(),
      {
        documentId: receipt.documentId,
        previousRevisionId: receipt.previousRevisionId,
        revisionId: receipt.revisionId,
        receiptId: receipt.receiptId,
        rootHash: receipt.rootHash ?? '',
      },
      `receipt:${receipt.receiptId}`,
    )
  }

  private outboxForDocument(
    type: string,
    documentId: DocumentId,
    occurredAt: string,
    payload: PendingDocumentOutboxEvent['payload'],
    identity?: string,
  ): PendingDocumentOutboxEvent {
    return this.outbox(type, this.engine.inspect(documentId), occurredAt, payload, identity)
  }

  private outbox(
    type: string,
    snapshot: DocumentSnapshot,
    occurredAt: string,
    payload: PendingDocumentOutboxEvent['payload'],
    identity: string = randomUUID(),
  ): PendingDocumentOutboxEvent {
    return {
      eventSequence: 0,
      eventId: `document-event-${contentHash({ type, identity }).slice(0, 32)}`,
      type,
      objectRef: this.objectRef(snapshot),
      authorityEpoch: snapshot.document.authorityEpoch,
      occurredAt,
      payload,
    }
  }

  private objectRef(snapshot: DocumentSnapshot): KernelObjectRef {
    return {
      objectType: 'document.semantic',
      objectId: snapshot.documentId as unknown as KernelObjectId,
      generation: snapshot.document.generation,
      ownerPrincipalId: snapshot.document.ownerPrincipalId,
      authorityNodeId: snapshot.document.authorityNodeId,
      authorityEpoch: snapshot.document.authorityEpoch,
    }
  }

  private fromOutboxRow(row: OutboxRow): DocumentOutboxEvent {
    return {
      eventSequence: row.event_sequence,
      eventId: row.event_id,
      type: row.event_type,
      objectRef: JSON.parse(row.object_ref_json) as KernelObjectRef,
      authorityEpoch: row.authority_epoch,
      occurredAt: row.occurred_at,
      payload: JSON.parse(row.payload_json) as DocumentOutboxEvent['payload'],
      status: row.status,
      ...(row.published_at ? { publishedAt: row.published_at } : {}),
    }
  }

  private assertOpen(): void {
    if (this.closed) failDocument('DOCUMENT_STORE_CLOSED', 'Document Store 已关闭')
  }
}
