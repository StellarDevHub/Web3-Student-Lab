jest.mock('@nestjs/common', () => {
  class ForbiddenException extends Error {
    constructor(message?: string) {
      super(message);
      this.name = 'ForbiddenException';
    }
  }
  class Logger {
    log() {}
    warn() {}
  }
  const Injectable = () => () => {};
  return { ForbiddenException, Logger, Injectable };
});

import { ForbiddenException } from '@nestjs/common';
import { RbacAbacEngineService } from '../src/authorization/rbac-abac-engine.service.js';

describe('RbacAbacEngineService (BE-112)', () => {
  let engine: RbacAbacEngineService;

  const futureIso = (msFromNow = 60 * 60 * 1000) =>
    new Date(Date.now() + msFromNow).toISOString();
  const pastIso = (msAgo = 60 * 60 * 1000) =>
    new Date(Date.now() - msAgo).toISOString();

  beforeEach(() => {
    engine = new RbacAbacEngineService();
  });

  describe('context.user attribute preservation', () => {
    it('preserves assignedCourses, ownedCourses, and extra attributes while enforcing id and role', () => {
      const context: Record<string, any> = {
        courseId: 'course-101',
        user: {
          id: 'spoofed-id',
          role: 'admin',
          assignedCourses: ['course-101', 'course-102'],
          ownedCourses: ['course-201'],
          department: 'web3',
        },
      };

      const allowed = engine.hasPermission('ta-1', 'ta', 'assignment.grade', context);

      expect(allowed).toBe(true);
      expect(context.user).toEqual({
        id: 'ta-1',
        role: 'ta',
        assignedCourses: ['course-101', 'course-102'],
        ownedCourses: ['course-201'],
        department: 'web3',
      });
    });
  });

  describe('TA course scoping (ta_assigned_course_policy)', () => {
    it('allows TAs to grade, view grades, and create feedback on assigned courses', () => {
      const ctx = {
        courseId: 'stellar-101',
        user: { assignedCourses: ['stellar-101', 'soroban-201'] },
      };

      expect(engine.hasPermission('ta-1', 'ta', 'assignment.grade', ctx)).toBe(true);
      expect(engine.hasPermission('ta-1', 'ta', 'grade.view_all', ctx)).toBe(true);
      expect(engine.hasPermission('ta-1', 'ta', 'feedback.create', ctx)).toBe(true);
    });

    it('denies TAs scoped actions on unassigned courses or when course context is missing', () => {
      const unassignedCtx = {
        courseId: 'defi-301',
        user: { assignedCourses: ['stellar-101'] },
      };

      expect(engine.hasPermission('ta-1', 'ta', 'assignment.grade', unassignedCtx)).toBe(false);
      expect(engine.hasPermission('ta-1', 'ta', 'grade.view_all', unassignedCtx)).toBe(false);
      expect(engine.hasPermission('ta-1', 'ta', 'feedback.create', unassignedCtx)).toBe(false);
      expect(engine.hasPermission('ta-1', 'ta', 'assignment.grade')).toBe(false);
    });

    it('continues allowing unscoped TA base permissions while blocking instructor-only actions', () => {
      expect(engine.hasPermission('ta-1', 'ta', 'course.view')).toBe(true);
      expect(engine.hasPermission('ta-1', 'ta', 'forum.moderate')).toBe(true);
      expect(
        engine.hasPermission('ta-1', 'ta', 'course.edit', {
          courseId: 'stellar-101',
          user: { assignedCourses: ['stellar-101'], ownedCourses: ['stellar-101'] },
        }),
      ).toBe(false);
    });
  });

  describe('Instructor course scoping (instructor_own_course_policy)', () => {
    it('allows instructors to edit, create/grade assignments, and issue certificates on owned courses', () => {
      const ctx = {
        courseId: 'soroban-201',
        user: { ownedCourses: ['soroban-201'] },
      };

      expect(engine.hasPermission('inst-1', 'instructor', 'course.edit', ctx)).toBe(true);
      expect(engine.hasPermission('inst-1', 'instructor', 'assignment.create', ctx)).toBe(true);
      expect(engine.hasPermission('inst-1', 'instructor', 'assignment.grade', ctx)).toBe(true);
      expect(engine.hasPermission('inst-1', 'instructor', 'certificate.issue', ctx)).toBe(true);
    });

    it('denies instructors scoped actions on courses they do not own', () => {
      const otherCourseCtx = {
        courseId: 'soroban-999',
        user: { ownedCourses: ['soroban-201'] },
      };

      expect(engine.hasPermission('inst-1', 'instructor', 'course.edit', otherCourseCtx)).toBe(false);
      expect(engine.hasPermission('inst-1', 'instructor', 'assignment.create', otherCourseCtx)).toBe(false);
      expect(engine.hasPermission('inst-1', 'instructor', 'assignment.grade', otherCourseCtx)).toBe(false);
      expect(engine.hasPermission('inst-1', 'instructor', 'certificate.issue', otherCourseCtx)).toBe(false);
      expect(engine.hasPermission('inst-1', 'instructor', 'course.edit')).toBe(false);
    });

    it('supports top-level scenario attributes via evaluateComplexScenario', () => {
      expect(
        engine.evaluateComplexScenario({
          userId: 'inst-1',
          userRole: 'instructor',
          action: 'certificate.issue',
          courseId: 'soroban-201',
          ownedCourses: ['soroban-201'],
        }),
      ).toBe(true);

      expect(
        engine.evaluateComplexScenario({
          userId: 'ta-1',
          userRole: 'ta',
          action: 'assignment.grade',
          courseId: 'soroban-999',
          assignedCourses: ['soroban-201'],
        }),
      ).toBe(false);
    });
  });

  describe('Assignment deadlines and deadline extensions (time_based_submission_policy)', () => {
    it('allows student submissions before the base deadline and blocks past-deadline submissions without extension', () => {
      expect(
        engine.hasPermission('student-1', 'student', 'assignment.submit', {
          assignment: { deadline: futureIso() },
        }),
      ).toBe(true);

      expect(
        engine.hasPermission('student-1', 'student', 'assignment.submit', {
          assignment: { deadline: pastIso() },
        }),
      ).toBe(false);
    });

    it('allows student submissions past the base deadline when an active deadlineExtension exists', () => {
      expect(
        engine.hasPermission('student-1', 'student', 'assignment.submit', {
          assignment: {
            deadline: pastIso(),
            deadlineExtension: { userIds: ['student-1'], expiresAt: futureIso() },
          },
        }),
      ).toBe(true);

      expect(
        engine.hasPermission('student-1', 'student', 'assignment.submit', {
          assignment: {
            deadline: pastIso(),
            deadlineExtension: futureIso(),
          },
        }),
      ).toBe(true);

      expect(
        engine.hasPermission('student-1', 'student', 'assignment.submit', {
          assignment: {
            deadline: pastIso(),
            deadlineExtension: [{ userId: 'student-1', expiresAt: futureIso() }],
          },
        }),
      ).toBe(true);

      expect(
        engine.hasPermission('student-1', 'student', 'assignment.submit', {
          assignment: {
            deadline: pastIso(),
            deadlineExtension: ['student-1'],
            extensionDeadline: futureIso(),
          },
        }),
      ).toBe(true);
    });

    it('denies past-deadline submissions when deadlineExtension is expired or granted to another user', () => {
      expect(
        engine.hasPermission('student-1', 'student', 'assignment.submit', {
          assignment: {
            deadline: pastIso(2 * 60 * 60 * 1000),
            deadlineExtension: { userIds: ['student-1'], expiresAt: pastIso(5 * 60 * 1000) },
          },
        }),
      ).toBe(false);

      expect(
        engine.hasPermission('student-1', 'student', 'assignment.submit', {
          assignment: {
            deadline: pastIso(2 * 60 * 60 * 1000),
            deadlineExtension: pastIso(5 * 60 * 1000),
          },
        }),
      ).toBe(false);

      expect(
        engine.hasPermission('student-1', 'student', 'assignment.submit', {
          assignment: {
            deadline: pastIso(),
            deadlineExtension: { userIds: ['student-2'], expiresAt: futureIso() },
          },
        }),
      ).toBe(false);
    });

    it('does not grant assignment.submit to roles lacking RBAC permission and enforces ForbiddenException', () => {
      expect(
        engine.hasPermission('auditor-1', 'auditor', 'assignment.submit', {
          assignment: { deadline: futureIso() },
        }),
      ).toBe(false);

      expect(
        engine.hasPermission('admin-1', 'admin', 'assignment.submit', {
          assignment: { deadline: pastIso() },
        }),
      ).toBe(true);

      expect(() =>
        engine.enforcePermission('student-1', 'student', 'assignment.submit', {
          assignment: { deadline: pastIso() },
        }),
      ).toThrow(ForbiddenException);
    });
  });

  describe('Student grade scoping, custom roles, bulk checks, and audit trail', () => {
    it('enforces student_own_grade_policy and auditor_readonly_policy', () => {
      expect(
        engine.hasPermission('student-1', 'student', 'grade.view_own', {
          targetUserId: 'student-1',
        }),
      ).toBe(true);
      expect(
        engine.hasPermission('student-1', 'student', 'grade.view_own', {
          targetUserId: 'student-2',
        }),
      ).toBe(false);
      expect(engine.hasPermission('aud-1', 'auditor', 'grade.view_all', {})).toBe(true);
    });

    it('supports per-user map deadline extensions, getUserPermissions, custom roles, and audit reasons', () => {
      expect(
        engine.hasPermission('student-1', 'student', 'assignment.submit', {
          assignment: {
            deadline: pastIso(),
            deadlineExtension: { 'student-1': futureIso() },
          },
        }),
      ).toBe(true);

      const taPerms = engine.getUserPermissions('ta', {
        userId: 'ta-1',
        courseId: 'other-course',
        assignedCourses: ['course-101'],
      });
      expect(taPerms).toContain('course.view');
      expect(taPerms).not.toContain('assignment.grade');

      engine.createCustomRole('restricted_student', 'student', [], ['assignment.submit']);
      expect(
        engine.hasPermission('student-1', 'restricted_student', 'assignment.submit', {
          assignment: { deadline: futureIso() },
        }),
      ).toBe(false);

      const bulk = engine.checkBulkPermissions(
        'ta-1',
        'ta',
        ['course.view', 'assignment.grade'],
        { courseId: 'course-101', user: { assignedCourses: ['course-101'] } },
      );
      expect(bulk).toEqual({ 'course.view': true, 'assignment.grade': true });

      const deniedAudit = engine.getPermissionAuditTrail(
        'student-1',
        'student',
        'assignment.submit',
        false,
        { assignment: { deadline: pastIso() } },
      );
      expect(deniedAudit.reason).toContain('Denied by ABAC policy: time_based_submission_policy');
    });
  });
});
