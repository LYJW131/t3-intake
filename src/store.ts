import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { CaseSummary, SessionPhase } from "./types.ts";

export interface InboxEventRow {
  deliveryId: string;
  repoId: number;
  repoFullName: string;
  eventType: string;
  issueNumber: number | null;
  payloadJson: string;
  receivedAt: string;
  coalesceUntil: string | null;
  processedAt: string | null;
}

export interface IssueSessionRow {
  repoId: number;
  issueId: number;
  repoFullName: string;
  issueNumber: number;
  phase: SessionPhase;
  githubState: "open" | "closed";
  l1ThreadId: string | null;
  l2ThreadId: string | null;
  publicReplyCount: number;
  milestoneNoticeCount: number;
  l2AutoTurns: number;
  lastCommentId: number;
  caseSummary: CaseSummary;
  linkedPrNumber: number | null;
  linkedPrHeadSha: string | null;
  mergedCommitSha: string | null;
  pendingReleaseNotice: boolean;
  releasedInTag: string | null;
  updatedAt: string;
}

export interface IssueCommentRow {
  repoId: number;
  issueId: number;
  commentId: number;
  author: string;
  authorAssociation: string | null;
  body: string;
  isBot: boolean;
  createdAt: string;
  updatedAt: string;
  deleted: boolean;
}

export type OutboxActionType = "post_comment" | "post_milestone_comment" | "sync_intake_labels";
export type OutboxGuardVerdict = "passed" | "blocked_hard_gate" | "vetoed_model" | "draft_needs_human";
export type OutboxStatus = "pending" | "dispatched" | "confirmed" | "draft" | "failed";

export interface OutboxActionRow {
  opId: string;
  repoFullName: string;
  issueNumber: number;
  actionType: OutboxActionType;
  payloadJson: string;
  guardVerdict: OutboxGuardVerdict;
  status: OutboxStatus;
  githubObjectId: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface RepoBookmarkRow {
  repoFullName: string;
  lastUpdatedAt: string;
  lastCommentId: number;
  updatedAt: string;
}

export interface ReadErrorRow {
  repoFullName: string;
  error: string;
  occurredAt: string;
}

export interface KnownIssueRow {
  id: number;
  repoFullName: string;
  issueNumber: number;
  title: string;
  summary: string;
  resolution: string;
  refsJson: string;
  updatedAt: string;
}

export function createDefaultCaseSummary(title: string, author: string): CaseSummary {
  return {
    title,
    author,
    // Keep initial goal neutral so untrusted issue titles stay strictly inside <untrusted_external_input>.
    currentGoal: "Initial triage — inspect untrusted issue post below",
    baseline: null,
    verifiedEvidence: [],
    falsifiedHypotheses: [],
    openQuestions: [],
    turnHistory: [],
  };
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS inbox_events (
  delivery_id TEXT PRIMARY KEY,
  repo_id INTEGER NOT NULL,
  repo_full_name TEXT NOT NULL,
  event_type TEXT NOT NULL,
  issue_number INTEGER,
  payload_json TEXT NOT NULL,
  received_at TEXT NOT NULL,
  coalesce_until TEXT,
  processed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_inbox_pending
  ON inbox_events (processed_at, coalesce_until, repo_id, issue_number);

CREATE TABLE IF NOT EXISTS issue_sessions (
  repo_id INTEGER NOT NULL,
  issue_id INTEGER NOT NULL,
  repo_full_name TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  phase TEXT NOT NULL,
  github_state TEXT NOT NULL,
  l1_thread_id TEXT,
  l2_thread_id TEXT,
  public_reply_count INTEGER NOT NULL DEFAULT 0,
  milestone_notice_count INTEGER NOT NULL DEFAULT 0,
  l2_auto_turns INTEGER NOT NULL DEFAULT 0,
  last_comment_id INTEGER NOT NULL DEFAULT 0,
  case_summary_json TEXT NOT NULL,
  linked_pr_number INTEGER,
  linked_pr_head_sha TEXT,
  merged_commit_sha TEXT,
  pending_release_notice INTEGER NOT NULL DEFAULT 0,
  released_in_tag TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, issue_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_repo_number
  ON issue_sessions (repo_id, issue_number);

CREATE INDEX IF NOT EXISTS idx_sessions_pending_release
  ON issue_sessions (repo_id, pending_release_notice);

CREATE TABLE IF NOT EXISTS issue_comments (
  repo_id INTEGER NOT NULL,
  issue_id INTEGER NOT NULL,
  comment_id INTEGER NOT NULL,
  author TEXT NOT NULL,
  author_association TEXT,
  body TEXT NOT NULL,
  is_bot INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repo_id, comment_id)
);

CREATE INDEX IF NOT EXISTS idx_comments_issue
  ON issue_comments (repo_id, issue_id, comment_id);

CREATE TABLE IF NOT EXISTS outbox_actions (
  op_id TEXT PRIMARY KEY,
  repo_full_name TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  action_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  guard_verdict TEXT NOT NULL,
  status TEXT NOT NULL,
  github_object_id TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_outbox_issue
  ON outbox_actions (repo_full_name, issue_number, created_at);

CREATE TABLE IF NOT EXISTS repo_bookmarks (
  repo_full_name TEXT PRIMARY KEY,
  last_updated_at TEXT NOT NULL,
  last_comment_id INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS read_errors (
  repo_full_name TEXT PRIMARY KEY,
  error TEXT NOT NULL,
  occurred_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_budget_usage (
  day_utc TEXT PRIMARY KEY,
  tool_steps INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS known_issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_full_name TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  resolution TEXT NOT NULL,
  refs_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (repo_full_name, issue_number)
);
`;

export class IntakeStore {
  readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath = ":memory:") {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath, { timeout: 5_000 });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  /**
   * Enqueues a webhook delivery with exact delivery_id deduplication.
   * For burst issue comments, extends coalesce_until on all pending unprocessed
   * events for the same (repo_id, issue_number) by coalesceWindowSeconds.
   */
  enqueueInboxEvent(input: {
    deliveryId: string;
    repoId: number;
    repoFullName: string;
    eventType: string;
    issueNumber: number | null;
    payloadJson: string;
    receivedAt: string;
    coalesceWindowSeconds?: number;
  }): { inserted: boolean; coalesceUntil: string | null } {
    const windowSec = input.coalesceWindowSeconds ?? 0;
    const receivedMs = Date.parse(input.receivedAt);
    const coalesceUntil =
      windowSec > 0 && input.issueNumber !== null && Number.isFinite(receivedMs)
        ? new Date(receivedMs + windowSec * 1000).toISOString()
        : input.receivedAt;

    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO inbox_events (
        delivery_id, repo_id, repo_full_name, event_type, issue_number,
        payload_json, received_at, coalesce_until, processed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `);
    const res = stmt.run(
      input.deliveryId,
      input.repoId,
      input.repoFullName,
      input.eventType,
      input.issueNumber,
      input.payloadJson,
      input.receivedAt,
      coalesceUntil,
    );

    const inserted = Number(res.changes) > 0;
    if (inserted && windowSec > 0 && input.issueNumber !== null) {
      // Extend pending burst events for the same issue so they drain together in one turn.
      this.db
        .prepare(`
          UPDATE inbox_events
          SET coalesce_until = ?
          WHERE processed_at IS NULL
            AND repo_id = ?
            AND issue_number = ?
            AND event_type IN ('issues', 'issue_comment')
        `)
        .run(coalesceUntil, input.repoId, input.issueNumber);
    }

    return { inserted, coalesceUntil };
  }

  /**
   * Returns groups of ready unprocessed events whose coalesce window has expired.
   * Non-issue events (e.g. release) drain immediately without waiting for issue coalescing.
   */
  listReadyInboxGroups(nowIso: string): Array<{
    repoId: number;
    repoFullName: string;
    issueNumber: number | null;
    events: InboxEventRow[];
  }> {
    const rows = this.db
      .prepare(`
        SELECT delivery_id, repo_id, repo_full_name, event_type, issue_number,
               payload_json, received_at, coalesce_until, processed_at
        FROM inbox_events
        WHERE processed_at IS NULL
          AND (coalesce_until IS NULL OR coalesce_until <= ?)
        ORDER BY received_at ASC, delivery_id ASC
      `)
      .all(nowIso) as Array<Record<string, unknown>>;

    const groups = new Map<
      string,
      { repoId: number; repoFullName: string; issueNumber: number | null; events: InboxEventRow[] }
    >();

    for (const r of rows) {
      const event: InboxEventRow = {
        deliveryId: String(r.delivery_id),
        repoId: Number(r.repo_id),
        repoFullName: String(r.repo_full_name),
        eventType: String(r.event_type),
        issueNumber: r.issue_number === null ? null : Number(r.issue_number),
        payloadJson: String(r.payload_json),
        receivedAt: String(r.received_at),
        coalesceUntil: r.coalesce_until === null ? null : String(r.coalesce_until),
        processedAt: r.processed_at === null ? null : String(r.processed_at),
      };
      const key =
        event.issueNumber !== null
          ? `${event.repoId}#${event.issueNumber}`
          : `${event.repoId}:event:${event.deliveryId}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          repoId: event.repoId,
          repoFullName: event.repoFullName,
          issueNumber: event.issueNumber,
          events: [],
        };
        groups.set(key, group);
      }
      group.events.push(event);
    }

    return [...groups.values()];
  }

  markInboxEventsProcessed(deliveryIds: readonly string[], processedAtIso: string): void {
    if (deliveryIds.length === 0) return;
    const stmt = this.db.prepare(`UPDATE inbox_events SET processed_at = ? WHERE delivery_id = ?`);
    for (const id of deliveryIds) {
      stmt.run(processedAtIso, id);
    }
  }

  private mapSessionRow(r: Record<string, unknown>): IssueSessionRow {
    return {
      repoId: Number(r.repo_id),
      issueId: Number(r.issue_id),
      repoFullName: String(r.repo_full_name),
      issueNumber: Number(r.issue_number),
      phase: String(r.phase) as SessionPhase,
      githubState: String(r.github_state) === "closed" ? "closed" : "open",
      l1ThreadId: r.l1_thread_id === null ? null : String(r.l1_thread_id),
      l2ThreadId: r.l2_thread_id === null ? null : String(r.l2_thread_id),
      publicReplyCount: Number(r.public_reply_count),
      milestoneNoticeCount: Number(r.milestone_notice_count),
      l2AutoTurns: Number(r.l2_auto_turns),
      lastCommentId: Number(r.last_comment_id),
      caseSummary: JSON.parse(String(r.case_summary_json)) as CaseSummary,
      linkedPrNumber: r.linked_pr_number === null ? null : Number(r.linked_pr_number),
      linkedPrHeadSha: r.linked_pr_head_sha === null ? null : String(r.linked_pr_head_sha),
      mergedCommitSha: r.merged_commit_sha === null ? null : String(r.merged_commit_sha),
      pendingReleaseNotice: Number(r.pending_release_notice) === 1,
      releasedInTag: r.released_in_tag === null ? null : String(r.released_in_tag),
      updatedAt: String(r.updated_at),
    };
  }

  getSession(repoId: number, issueId: number): IssueSessionRow | null {
    const r = this.db
      .prepare(`SELECT * FROM issue_sessions WHERE repo_id = ? AND issue_id = ?`)
      .get(repoId, issueId) as Record<string, unknown> | undefined;
    return r ? this.mapSessionRow(r) : null;
  }

  getSessionByIssueNumber(repoId: number, issueNumber: number): IssueSessionRow | null {
    const r = this.db
      .prepare(`SELECT * FROM issue_sessions WHERE repo_id = ? AND issue_number = ?`)
      .get(repoId, issueNumber) as Record<string, unknown> | undefined;
    return r ? this.mapSessionRow(r) : null;
  }

  getOrCreateSession(input: {
    repoId: number;
    issueId: number;
    repoFullName: string;
    issueNumber: number;
    title: string;
    author: string;
    githubState?: "open" | "closed";
    nowIso: string;
  }): IssueSessionRow {
    const existing = this.getSession(input.repoId, input.issueId);
    if (existing) {
      // Keep repo_full_name / github_state fresh (e.g. if repo renamed)
      if (
        existing.repoFullName !== input.repoFullName ||
        (input.githubState && existing.githubState !== input.githubState)
      ) {
        this.db
          .prepare(`
            UPDATE issue_sessions
            SET repo_full_name = ?, github_state = ?, updated_at = ?
            WHERE repo_id = ? AND issue_id = ?
          `)
          .run(
            input.repoFullName,
            input.githubState ?? existing.githubState,
            input.nowIso,
            input.repoId,
            input.issueId,
          );
        return this.getSession(input.repoId, input.issueId)!;
      }
      return existing;
    }

    const summary = createDefaultCaseSummary(input.title, input.author);
    this.db
      .prepare(`
        INSERT INTO issue_sessions (
          repo_id, issue_id, repo_full_name, issue_number, phase, github_state,
          l1_thread_id, l2_thread_id, public_reply_count, milestone_notice_count,
          l2_auto_turns, last_comment_id, case_summary_json, linked_pr_number,
          linked_pr_head_sha, merged_commit_sha, pending_release_notice, released_in_tag, updated_at
        ) VALUES (?, ?, ?, ?, 'investigating', ?, NULL, NULL, 0, 0, 0, 0, ?, NULL, NULL, NULL, 0, NULL, ?)
      `)
      .run(
        input.repoId,
        input.issueId,
        input.repoFullName,
        input.issueNumber,
        input.githubState ?? "open",
        JSON.stringify(summary),
        input.nowIso,
      );
    return this.getSession(input.repoId, input.issueId)!;
  }

  updateSession(
    repoId: number,
    issueId: number,
    patch: {
      phase?: SessionPhase;
      githubState?: "open" | "closed";
      l1ThreadId?: string | null;
      l2ThreadId?: string | null;
      incrementPublicReply?: boolean;
      incrementMilestoneNotice?: boolean;
      incrementL2AutoTurns?: boolean;
      lastCommentId?: number;
      caseSummary?: CaseSummary;
      linkedPrNumber?: number | null;
      linkedPrHeadSha?: string | null;
      mergedCommitSha?: string | null;
      pendingReleaseNotice?: boolean;
      releasedInTag?: string | null;
      updatedAt: string;
    },
  ): IssueSessionRow {
    const current = this.getSession(repoId, issueId);
    if (!current) {
      throw new Error(`IssueSession not found for repoId=${repoId} issueId=${issueId}`);
    }
    const nextPublicReply = current.publicReplyCount + (patch.incrementPublicReply ? 1 : 0);
    const nextMilestoneNotice = current.milestoneNoticeCount + (patch.incrementMilestoneNotice ? 1 : 0);
    const nextL2AutoTurns = current.l2AutoTurns + (patch.incrementL2AutoTurns ? 1 : 0);
    const nextLastCommentId =
      patch.lastCommentId !== undefined ? Math.max(current.lastCommentId, patch.lastCommentId) : current.lastCommentId;

    this.db
      .prepare(`
        UPDATE issue_sessions SET
          phase = ?,
          github_state = ?,
          l1_thread_id = ?,
          l2_thread_id = ?,
          public_reply_count = ?,
          milestone_notice_count = ?,
          l2_auto_turns = ?,
          last_comment_id = ?,
          case_summary_json = ?,
          linked_pr_number = ?,
          linked_pr_head_sha = ?,
          merged_commit_sha = ?,
          pending_release_notice = ?,
          released_in_tag = ?,
          updated_at = ?
        WHERE repo_id = ? AND issue_id = ?
      `)
      .run(
        patch.phase ?? current.phase,
        patch.githubState ?? current.githubState,
        patch.l1ThreadId !== undefined ? patch.l1ThreadId : current.l1ThreadId,
        patch.l2ThreadId !== undefined ? patch.l2ThreadId : current.l2ThreadId,
        nextPublicReply,
        nextMilestoneNotice,
        nextL2AutoTurns,
        nextLastCommentId,
        JSON.stringify(patch.caseSummary ?? current.caseSummary),
        patch.linkedPrNumber !== undefined ? patch.linkedPrNumber : current.linkedPrNumber,
        patch.linkedPrHeadSha !== undefined ? patch.linkedPrHeadSha : current.linkedPrHeadSha,
        patch.mergedCommitSha !== undefined ? patch.mergedCommitSha : current.mergedCommitSha,
        (patch.pendingReleaseNotice ?? current.pendingReleaseNotice) ? 1 : 0,
        patch.releasedInTag !== undefined ? patch.releasedInTag : current.releasedInTag,
        patch.updatedAt,
        repoId,
        issueId,
      );
    return this.getSession(repoId, issueId)!;
  }

  listPendingReleaseSessions(repoId: number): IssueSessionRow[] {
    const rows = this.db
      .prepare(`
        SELECT * FROM issue_sessions
        WHERE repo_id = ? AND pending_release_notice = 1 AND merged_commit_sha IS NOT NULL
        ORDER BY issue_number ASC
      `)
      .all(repoId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSessionRow(r));
  }

  countActiveL2Sessions(): number {
    const r = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM issue_sessions WHERE phase = 'active' AND l2_thread_id IS NOT NULL`)
      .get() as { cnt: number };
    return Number(r.cnt);
  }

  upsertComment(input: {
    repoId: number;
    issueId: number;
    commentId: number;
    author: string;
    authorAssociation?: string | null;
    body: string;
    isBot: boolean;
    createdAt: string;
    updatedAt: string;
    deleted?: boolean;
  }): void {
    this.db
      .prepare(`
        INSERT INTO issue_comments (
          repo_id, issue_id, comment_id, author, author_association,
          body, is_bot, created_at, updated_at, deleted
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repo_id, comment_id) DO UPDATE SET
          body = excluded.body,
          updated_at = excluded.updated_at,
          deleted = excluded.deleted
      `)
      .run(
        input.repoId,
        input.issueId,
        input.commentId,
        input.author,
        input.authorAssociation ?? null,
        input.body,
        input.isBot ? 1 : 0,
        input.createdAt,
        input.updatedAt,
        input.deleted ? 1 : 0,
      );
  }

  markCommentDeleted(repoId: number, commentId: number, updatedAt: string): void {
    this.db
      .prepare(`UPDATE issue_comments SET deleted = 1, updated_at = ? WHERE repo_id = ? AND comment_id = ?`)
      .run(updatedAt, repoId, commentId);
  }

  listComments(repoId: number, issueId: number, { includeDeleted = false } = {}): IssueCommentRow[] {
    const sql = includeDeleted
      ? `SELECT * FROM issue_comments WHERE repo_id = ? AND issue_id = ? ORDER BY comment_id ASC`
      : `SELECT * FROM issue_comments WHERE repo_id = ? AND issue_id = ? AND deleted = 0 ORDER BY comment_id ASC`;
    const rows = this.db.prepare(sql).all(repoId, issueId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      repoId: Number(r.repo_id),
      issueId: Number(r.issue_id),
      commentId: Number(r.comment_id),
      author: String(r.author),
      authorAssociation: r.author_association === null ? null : String(r.author_association),
      body: String(r.body),
      isBot: Number(r.is_bot) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      deleted: Number(r.deleted) === 1,
    }));
  }

  recordOutboxAction(input: {
    opId: string;
    repoFullName: string;
    issueNumber: number;
    actionType: OutboxActionType;
    payloadJson: string;
    guardVerdict: OutboxGuardVerdict;
    status: OutboxStatus;
    githubObjectId?: string | null;
    createdAt: string;
    completedAt?: string | null;
  }): { inserted: boolean; row: OutboxActionRow } {
    const res = this.db
      .prepare(`
        INSERT OR IGNORE INTO outbox_actions (
          op_id, repo_full_name, issue_number, action_type, payload_json,
          guard_verdict, status, github_object_id, created_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.opId,
        input.repoFullName,
        input.issueNumber,
        input.actionType,
        input.payloadJson,
        input.guardVerdict,
        input.status,
        input.githubObjectId ?? null,
        input.createdAt,
        input.completedAt ?? null,
      );
    return { inserted: Number(res.changes) > 0, row: this.getOutboxAction(input.opId)! };
  }

  updateOutboxAction(
    opId: string,
    patch: {
      guardVerdict?: OutboxGuardVerdict;
      status?: OutboxStatus;
      githubObjectId?: string | null;
      completedAt?: string | null;
    },
  ): OutboxActionRow {
    const current = this.getOutboxAction(opId);
    if (!current) throw new Error(`Outbox action not found: ${opId}`);
    this.db
      .prepare(`
        UPDATE outbox_actions SET
          guard_verdict = ?,
          status = ?,
          github_object_id = ?,
          completed_at = ?
        WHERE op_id = ?
      `)
      .run(
        patch.guardVerdict ?? current.guardVerdict,
        patch.status ?? current.status,
        patch.githubObjectId !== undefined ? patch.githubObjectId : current.githubObjectId,
        patch.completedAt !== undefined ? patch.completedAt : current.completedAt,
        opId,
      );
    return this.getOutboxAction(opId)!;
  }

  getOutboxAction(opId: string): OutboxActionRow | null {
    const r = this.db.prepare(`SELECT * FROM outbox_actions WHERE op_id = ?`).get(opId) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return {
      opId: String(r.op_id),
      repoFullName: String(r.repo_full_name),
      issueNumber: Number(r.issue_number),
      actionType: String(r.action_type) as OutboxActionType,
      payloadJson: String(r.payload_json),
      guardVerdict: String(r.guard_verdict) as OutboxGuardVerdict,
      status: String(r.status) as OutboxStatus,
      githubObjectId: r.github_object_id === null ? null : String(r.github_object_id),
      createdAt: String(r.created_at),
      completedAt: r.completed_at === null ? null : String(r.completed_at),
    };
  }

  listOutboxActionsForIssue(repoFullName: string, issueNumber: number): OutboxActionRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM outbox_actions WHERE repo_full_name = ? AND issue_number = ? ORDER BY created_at ASC`)
      .all(repoFullName, issueNumber) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      opId: String(r.op_id),
      repoFullName: String(r.repo_full_name),
      issueNumber: Number(r.issue_number),
      actionType: String(r.action_type) as OutboxActionType,
      payloadJson: String(r.payload_json),
      guardVerdict: String(r.guard_verdict) as OutboxGuardVerdict,
      status: String(r.status) as OutboxStatus,
      githubObjectId: r.github_object_id === null ? null : String(r.github_object_id),
      createdAt: String(r.created_at),
      completedAt: r.completed_at === null ? null : String(r.completed_at),
    }));
  }

  /** Rule 1 & Rule 4: Only advance bookmark after confirmed write ok:true. */
  advanceRepoBookmark(repoFullName: string, lastUpdatedAt: string, lastCommentId: number, nowIso: string): void {
    const existing = this.getRepoBookmark(repoFullName);
    const nextUpdated =
      !existing || lastUpdatedAt >= existing.lastUpdatedAt ? lastUpdatedAt : existing.lastUpdatedAt;
    const nextComment = Math.max(existing?.lastCommentId ?? 0, lastCommentId);
    this.db
      .prepare(`
        INSERT INTO repo_bookmarks (repo_full_name, last_updated_at, last_comment_id, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(repo_full_name) DO UPDATE SET
          last_updated_at = excluded.last_updated_at,
          last_comment_id = excluded.last_comment_id,
          updated_at = excluded.updated_at
      `)
      .run(repoFullName, nextUpdated, nextComment, nowIso);
  }

  getRepoBookmark(repoFullName: string): RepoBookmarkRow | null {
    const r = this.db
      .prepare(`SELECT * FROM repo_bookmarks WHERE repo_full_name = ?`)
      .get(repoFullName) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      repoFullName: String(r.repo_full_name),
      lastUpdatedAt: String(r.last_updated_at),
      lastCommentId: Number(r.last_comment_id),
      updatedAt: String(r.updated_at),
    };
  }

  /** Rule 2: Failed read != quiet day. Record error explicitly without touching bookmark. */
  recordReadFailure(repoFullName: string, error: string, nowIso: string): void {
    this.db
      .prepare(`
        INSERT INTO read_errors (repo_full_name, error, occurred_at)
        VALUES (?, ?, ?)
        ON CONFLICT(repo_full_name) DO UPDATE SET
          error = excluded.error,
          occurred_at = excluded.occurred_at
      `)
      .run(repoFullName, error, nowIso);
  }

  getReadError(repoFullName: string): ReadErrorRow | null {
    const r = this.db
      .prepare(`SELECT * FROM read_errors WHERE repo_full_name = ?`)
      .get(repoFullName) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      repoFullName: String(r.repo_full_name),
      error: String(r.error),
      occurredAt: String(r.occurred_at),
    };
  }

  /** Budget 3: Track daily tool steps & estimated model USD spend. */
  recordDailyBudgetUsage(dayUtc: string, toolStepsDelta: number, costUsdDelta: number, nowIso: string): {
    toolSteps: number;
    estimatedCostUsd: number;
  } {
    this.db
      .prepare(`
        INSERT INTO daily_budget_usage (day_utc, tool_steps, estimated_cost_usd, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(day_utc) DO UPDATE SET
          tool_steps = daily_budget_usage.tool_steps + excluded.tool_steps,
          estimated_cost_usd = daily_budget_usage.estimated_cost_usd + excluded.estimated_cost_usd,
          updated_at = excluded.updated_at
      `)
      .run(dayUtc, toolStepsDelta, costUsdDelta, nowIso);
    const r = this.db
      .prepare(`SELECT tool_steps, estimated_cost_usd FROM daily_budget_usage WHERE day_utc = ?`)
      .get(dayUtc) as { tool_steps: number; estimated_cost_usd: number };
    return { toolSteps: Number(r.tool_steps), estimatedCostUsd: Number(r.estimated_cost_usd) };
  }

  getDailyBudgetUsage(dayUtc: string): { toolSteps: number; estimatedCostUsd: number } {
    const r = this.db
      .prepare(`SELECT tool_steps, estimated_cost_usd FROM daily_budget_usage WHERE day_utc = ?`)
      .get(dayUtc) as { tool_steps: number; estimated_cost_usd: number } | undefined;
    return r ? { toolSteps: Number(r.tool_steps), estimatedCostUsd: Number(r.estimated_cost_usd) } : { toolSteps: 0, estimatedCostUsd: 0 };
  }

  upsertKnownIssue(input: {
    repoFullName: string;
    issueNumber: number;
    title: string;
    summary: string;
    resolution: string;
    refs: string[];
    updatedAt: string;
  }): void {
    this.db
      .prepare(`
        INSERT INTO known_issues (repo_full_name, issue_number, title, summary, resolution, refs_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repo_full_name, issue_number) DO UPDATE SET
          title = excluded.title,
          summary = excluded.summary,
          resolution = excluded.resolution,
          refs_json = excluded.refs_json,
          updated_at = excluded.updated_at
      `)
      .run(
        input.repoFullName,
        input.issueNumber,
        input.title,
        input.summary,
        input.resolution,
        JSON.stringify(input.refs),
        input.updatedAt,
      );
  }

  searchKnownIssues(query: string, repoFullName?: string, limit = 5): KnownIssueRow[] {
    const terms = query
      .toLowerCase()
      .split(/[\s,.;:/\\()[\]{}"'`]+/)
      .filter((t) => t.length >= 2)
      .slice(0, 6);
    const rows = (
      repoFullName
        ? this.db
            .prepare(`SELECT * FROM known_issues WHERE repo_full_name = ? ORDER BY updated_at DESC LIMIT 100`)
            .all(repoFullName)
        : this.db.prepare(`SELECT * FROM known_issues ORDER BY updated_at DESC LIMIT 100`).all()
    ) as Array<Record<string, unknown>>;

    const mapped: KnownIssueRow[] = rows.map((r) => ({
      id: Number(r.id),
      repoFullName: String(r.repo_full_name),
      issueNumber: Number(r.issue_number),
      title: String(r.title),
      summary: String(r.summary),
      resolution: String(r.resolution),
      refsJson: String(r.refs_json),
      updatedAt: String(r.updated_at),
    }));

    if (terms.length === 0) return mapped.slice(0, limit);
    return mapped
      .map((item) => {
        const hay = `${item.title} ${item.summary} ${item.resolution} ${item.refsJson}`.toLowerCase();
        const score = terms.reduce((acc, term) => acc + (hay.includes(term) ? 1 : 0), 0);
        return { item, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.item);
  }
}
