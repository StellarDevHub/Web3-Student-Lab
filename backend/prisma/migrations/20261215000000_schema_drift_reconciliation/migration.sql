-- AlterTable
ALTER TABLE "payment_records" ADD COLUMN     "alertTriggered" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "currency" TEXT NOT NULL DEFAULT 'XLM',
ADD COLUMN     "expectedAmount" DOUBLE PRECISION,
ADD COLUMN     "ledgerSequence" BIGINT,
ADD COLUMN     "reconciledAt" TIMESTAMP(3),
ADD COLUMN     "reconciliationStatus" TEXT NOT NULL DEFAULT 'pending',
ADD COLUMN     "reviewNotes" TEXT,
ADD COLUMN     "settledAmount" DOUBLE PRECISION,
ADD COLUMN     "slippageBps" INTEGER;
-- CreateTable
CREATE TABLE "peer_review_assignments" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT 'default',
    "courseId" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "reviewerId" TEXT NOT NULL,
    "revieweeId" TEXT NOT NULL,
    "reviewerAlias" TEXT NOT NULL,
    "revieweeAlias" TEXT NOT NULL,
    "reviewerSubnet" TEXT,
    "revieweeSubnet" TEXT,
    "teamId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'assigned',
    "grade" DOUBLE PRECISION,
    "submittedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "peer_review_assignments_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "peer_review_grades" (
    "id" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "reviewerId" TEXT NOT NULL,
    "revieweeId" TEXT NOT NULL,
    "score" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "peer_review_grades_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "peer_review_disputes" (
    "id" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "varianceBps" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "arbiterId" TEXT,
    "resolution" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    CONSTRAINT "peer_review_disputes_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "reconciliation_alerts" (
    "id" TEXT NOT NULL,
    "paymentRecordId" TEXT NOT NULL,
    "txHash" TEXT,
    "currency" TEXT NOT NULL,
    "alertType" TEXT NOT NULL,
    "severity" TEXT NOT NULL DEFAULT 'high',
    "expectedAmount" DOUBLE PRECISION NOT NULL,
    "settledAmount" DOUBLE PRECISION,
    "slippageBps" INTEGER,
    "message" TEXT NOT NULL,
    "resolved" BOOLEAN NOT NULL DEFAULT false,
    "resolvedAt" TIMESTAMP(3),
    "resolvedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "reconciliation_alerts_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "reconciliation_reports" (
    "id" TEXT NOT NULL,
    "reportDate" TIMESTAMP(3) NOT NULL,
    "totalPayments" INTEGER NOT NULL,
    "reconciledCount" INTEGER NOT NULL,
    "flaggedCount" INTEGER NOT NULL,
    "discrepancyCount" INTEGER NOT NULL,
    "totalExpectedByCurrency" JSONB NOT NULL,
    "totalSettledByCurrency" JSONB NOT NULL,
    "averageSlippageBps" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "maxSlippageBps" INTEGER NOT NULL DEFAULT 0,
    "summary" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "reconciliation_reports_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "exercise_submissions" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT 'default',
    "studentId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "exerciseId" TEXT NOT NULL,
    "sourceCode" TEXT NOT NULL,
    "normalizedAst" JSONB,
    "tokenFingerprint" TEXT,
    "astNodeCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "exercise_submissions_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "exercise_similarity_flags" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL DEFAULT 'default',
    "exerciseId" TEXT NOT NULL,
    "sourceSubmissionId" TEXT NOT NULL,
    "matchSubmissionId" TEXT NOT NULL,
    "subjectStudentId" TEXT,
    "astSimilarity" REAL NOT NULL,
    "levenshteinSimilarity" REAL NOT NULL,
    "combinedScore" REAL NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending_review',
    "reviewedBy" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "exercise_similarity_flags_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE INDEX "peer_review_assignments_courseId_assignmentId_idx" ON "peer_review_assignments"("courseId", "assignmentId");
-- CreateIndex
CREATE INDEX "peer_review_assignments_reviewerId_idx" ON "peer_review_assignments"("reviewerId");
-- CreateIndex
CREATE INDEX "peer_review_assignments_revieweeId_idx" ON "peer_review_assignments"("revieweeId");
-- CreateIndex
CREATE INDEX "peer_review_assignments_status_idx" ON "peer_review_assignments"("status");
-- CreateIndex
CREATE UNIQUE INDEX "peer_review_assignments_assignmentId_reviewerId_revieweeId_key" ON "peer_review_assignments"("assignmentId", "reviewerId", "revieweeId");
-- CreateIndex
CREATE INDEX "peer_review_grades_assignmentId_idx" ON "peer_review_grades"("assignmentId");
-- CreateIndex
CREATE INDEX "peer_review_grades_revieweeId_idx" ON "peer_review_grades"("revieweeId");
-- CreateIndex
CREATE INDEX "peer_review_disputes_assignmentId_idx" ON "peer_review_disputes"("assignmentId");
-- CreateIndex
CREATE INDEX "peer_review_disputes_status_idx" ON "peer_review_disputes"("status");
-- CreateIndex
CREATE INDEX "reconciliation_alerts_paymentRecordId_idx" ON "reconciliation_alerts"("paymentRecordId");
-- CreateIndex
CREATE INDEX "reconciliation_alerts_resolved_createdAt_idx" ON "reconciliation_alerts"("resolved", "createdAt");
-- CreateIndex
CREATE INDEX "reconciliation_reports_reportDate_idx" ON "reconciliation_reports"("reportDate");
-- CreateIndex
CREATE INDEX "exercise_submissions_workspaceId_exerciseId_idx" ON "exercise_submissions"("workspaceId", "exerciseId");
-- CreateIndex
CREATE INDEX "exercise_submissions_studentId_idx" ON "exercise_submissions"("studentId");
-- CreateIndex
CREATE INDEX "exercise_submissions_courseId_exerciseId_idx" ON "exercise_submissions"("courseId", "exerciseId");
-- CreateIndex
CREATE INDEX "exercise_submissions_tokenFingerprint_idx" ON "exercise_submissions"("tokenFingerprint");
-- CreateIndex
CREATE INDEX "exercise_similarity_flags_workspaceId_exerciseId_status_idx" ON "exercise_similarity_flags"("workspaceId", "exerciseId", "status");
-- CreateIndex
CREATE INDEX "exercise_similarity_flags_combinedScore_idx" ON "exercise_similarity_flags"("combinedScore");
-- CreateIndex
CREATE UNIQUE INDEX "exercise_similarity_flags_sourceSubmissionId_matchSubmissio_key" ON "exercise_similarity_flags"("sourceSubmissionId", "matchSubmissionId");
-- CreateIndex
CREATE INDEX "payment_records_reconciliationStatus_idx" ON "payment_records"("reconciliationStatus");
-- CreateIndex
CREATE INDEX "payment_records_txHash_idx" ON "payment_records"("txHash");
-- AddForeignKey
ALTER TABLE "peer_review_grades" ADD CONSTRAINT "peer_review_grades_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "peer_review_assignments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "reconciliation_alerts" ADD CONSTRAINT "reconciliation_alerts_paymentRecordId_fkey" FOREIGN KEY ("paymentRecordId") REFERENCES "payment_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "exercise_submissions" ADD CONSTRAINT "exercise_submissions_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "exercise_similarity_flags" ADD CONSTRAINT "exercise_similarity_flags_sourceSubmissionId_fkey" FOREIGN KEY ("sourceSubmissionId") REFERENCES "exercise_submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "exercise_similarity_flags" ADD CONSTRAINT "exercise_similarity_flags_matchSubmissionId_fkey" FOREIGN KEY ("matchSubmissionId") REFERENCES "exercise_submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "exercise_similarity_flags" ADD CONSTRAINT "exercise_similarity_flags_subjectStudentId_fkey" FOREIGN KEY ("subjectStudentId") REFERENCES "students"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- Ensure the audit hash field exists after audit_logs has been created.
ALTER TABLE "audit_logs" ADD COLUMN IF NOT EXISTS "hash" TEXT;
CREATE INDEX IF NOT EXISTS "audit_logs_hash_idx" ON "audit_logs"("hash");
