import { Injectable, Logger, ForbiddenException } from '@nestjs/common';

export type DeadlineExtensionEntry = {
  userId?: string;
  userIds?: string[];
  expiresAt?: string | Date;
  extendedDeadline?: string | Date;
  until?: string | Date;
};

export type DeadlineExtensionInput =
  | string
  | Date
  | DeadlineExtensionEntry
  | Array<string | DeadlineExtensionEntry>
  | Record<string, string | Date>;

/**
 * BE-035: Granular Role-Based Access Control (RBAC) with ABAC Policy Engine.
 * Supports complex multi-role workflows with attribute-based conditions.
 */
export class RbacAbacEngineService {
  private readonly logger = new Logger(RbacAbacEngineService.name);

  // Role hierarchy - higher index = more permissions
  private readonly roleHierarchy: Record<string, number> = {
    student: 1,
    ta: 2,
    instructor: 3,
    auditor: 2,
    admin: 4,
  };

  // Permission mappings per role
  private readonly rolePermissions: Record<string, Set<string>> = {
    student: new Set([
      'course.view',
      'assignment.submit',
      'grade.view_own',
      'profile.edit_own',
      'forum.post',
    ]),
    ta: new Set([
      'course.view',
      'assignment.view_all',
      'assignment.grade',
      'grade.view_all',
      'student.view_list',
      'forum.moderate',
      'feedback.create',
    ]),
    instructor: new Set([
      'course.view',
      'course.edit',
      'assignment.create',
      'assignment.view_all',
      'assignment.grade',
      'grade.view_all',
      'student.view_list',
      'forum.manage',
      'feedback.view_all',
      'certificate.issue',
    ]),
    auditor: new Set([
      'course.view',
      'assignment.view_all',
      'grade.view_all',
      'student.view_list',
      'forum.view',
    ]),
    admin: new Set([
      // Admin has all permissions
      '*',
    ]),
  };

  // ABAC policies
  private readonly abacPolicies: Array<{
    name: string;
    roles?: string[];
    condition: (context: any) => boolean;
    allowedActions: string[];
  }> = [
    {
      name: 'student_own_grade_policy',
      roles: ['student'],
      condition: (ctx) =>
        ctx.user?.role === 'student' && ctx.targetUserId === ctx.user.id,
      allowedActions: ['grade.view_own'],
    },
    {
      name: 'ta_assigned_course_policy',
      roles: ['ta'],
      condition: (ctx) =>
        ctx.user?.role === 'ta' &&
        Boolean(ctx.courseId) &&
        Boolean(ctx.user.assignedCourses?.includes(ctx.courseId)),
      allowedActions: ['assignment.grade', 'grade.view_all', 'feedback.create'],
    },
    {
      name: 'instructor_own_course_policy',
      roles: ['instructor'],
      condition: (ctx) =>
        ctx.user?.role === 'instructor' &&
        Boolean(ctx.courseId) &&
        Boolean(ctx.user.ownedCourses?.includes(ctx.courseId)),
      allowedActions: [
        'course.edit',
        'assignment.create',
        'assignment.grade',
        'certificate.issue',
      ],
    },
    {
      name: 'time_based_submission_policy',
      condition: (ctx) => this.isSubmissionWindowOpen(ctx),
      allowedActions: ['assignment.submit'],
    },
    {
      name: 'auditor_readonly_policy',
      roles: ['auditor'],
      condition: (ctx) => ctx.user?.role === 'auditor',
      allowedActions: ['course.view', 'assignment.view_all', 'grade.view_all'],
    },
  ];

  private buildEvaluationContext(userId: string, userRole: string, context?: any): any {
    const mergedUser = {
      ...(context?.assignedCourses !== undefined ? { assignedCourses: context.assignedCourses } : {}),
      ...(context?.ownedCourses !== undefined ? { ownedCourses: context.ownedCourses } : {}),
      ...context?.user,
      id: userId,
      role: userRole,
    };
    if (context && typeof context === 'object') {
      context.user = mergedUser;
      return context;
    }
    return { user: mergedUser };
  }

  private getApplicablePolicies(userRole: string, action: string) {
    return this.abacPolicies.filter(
      (policy) =>
        policy.allowedActions.includes(action) &&
        (!policy.roles || policy.roles.includes(userRole)),
    );
  }

  private isFutureDate(value: unknown, now: Date): boolean {
    if (!(value instanceof Date) && typeof value !== 'string' && typeof value !== 'number') {
      return false;
    }
    const parsed = new Date(value);
    return !Number.isNaN(parsed.getTime()) && now < parsed;
  }

  private isSubmissionWindowOpen(ctx: any): boolean {
    if (!ctx?.assignment?.deadline) {
      return false;
    }
    const now = new Date();
    const deadline = new Date(ctx.assignment.deadline);
    if (Number.isNaN(deadline.getTime())) {
      return false;
    }
    if (now < deadline) {
      return true;
    }
    return this.hasActiveDeadlineExtension(ctx.assignment, ctx.user?.id, now);
  }

  private hasActiveDeadlineExtension(assignment: any, userId: string | undefined, now: Date): boolean {
    const ext = assignment?.deadlineExtension;
    if (!ext) {
      return false;
    }
    if (ext instanceof Date || typeof ext === 'string' || typeof ext === 'number') {
      return this.isFutureDate(ext, now);
    }
    if (Array.isArray(ext)) {
      const matchedEntry = ext.find(
        (item) => typeof item === 'object' && item !== null && (!item.userId || item.userId === userId),
      );
      if (matchedEntry) {
        return this.isFutureDate(
          matchedEntry.expiresAt ?? matchedEntry.extendedDeadline ?? matchedEntry.until ?? matchedEntry.deadline,
          now,
        );
      }
      if (userId && ext.includes(userId)) {
        return this.isFutureDate(
          assignment.deadlineExtensionExpiresAt ?? assignment.extensionDeadline ?? assignment.extendedDeadline,
          now,
        );
      }
      return false;
    }
    if (typeof ext === 'object') {
      const expiryCandidate = ext.expiresAt ?? ext.extendedDeadline ?? ext.until ?? ext.deadline;
      if (expiryCandidate !== undefined) {
        const userAllowed =
          (Array.isArray(ext.userIds) ? Boolean(userId && ext.userIds.includes(userId)) : true) &&
          (Array.isArray(ext.users) ? Boolean(userId && ext.users.includes(userId)) : true) &&
          (typeof ext.userId === 'string' ? ext.userId === userId : true);
        return userAllowed && this.isFutureDate(expiryCandidate, now);
      }
      if (userId && Object.prototype.hasOwnProperty.call(ext, userId)) {
        return this.isFutureDate(ext[userId], now);
      }
    }
    return false;
  }

  /**
   * Check if user has permission to perform action
   */
  hasPermission(
    userId: string,
    userRole: string,
    action: string,
    context?: any,
  ): boolean {
    if (userRole === 'admin') {
      return true;
    }

    const permissions = this.rolePermissions[userRole] || new Set();
    if (permissions.has('*')) {
      return true;
    }

    const hasRolePermission = permissions.has(action);
    const applicablePolicies = this.getApplicablePolicies(userRole, action);

    if (!hasRolePermission) {
      const roleGrantPolicies = applicablePolicies.filter(
        (policy) => Array.isArray(policy.roles) && policy.roles.includes(userRole),
      );
      if (!context || roleGrantPolicies.length === 0) {
        return false;
      }
      const evalContext = this.buildEvaluationContext(userId, userRole, context);
      return roleGrantPolicies.some((policy) => policy.condition(evalContext));
    }

    if (applicablePolicies.length === 0) {
      return true;
    }

    const evalContext = this.buildEvaluationContext(userId, userRole, context);
    return applicablePolicies.every((policy) => policy.condition(evalContext));
  }

  /**
   * Enforce permission - throw if denied
   */
  enforcePermission(
    userId: string,
    userRole: string,
    action: string,
    context?: any,
  ): void {
    if (!this.hasPermission(userId, userRole, action, context)) {
      this.logger.warn(
        `Permission denied: User ${userId} (${userRole}) attempted action ${action}`,
      );
      throw new ForbiddenException(`Permission denied for action: ${action}`);
    }
  }

  /**
   * Get all permissions for a user
   */
  getUserPermissions(userRole: string, context?: any): string[] {
    const rolePermissions: string[] = Array.from(this.rolePermissions[userRole] || new Set<string>());

    if (!context || userRole === 'admin' || rolePermissions.includes('*')) {
      return rolePermissions;
    }

    const userId = context.user?.id ?? context.userId ?? '';
    const evalContext = this.buildEvaluationContext(userId, userRole, context);

    return rolePermissions.filter((action) => {
      const applicablePolicies = this.getApplicablePolicies(userRole, action);
      return (
        applicablePolicies.length === 0 ||
        applicablePolicies.every((policy) => policy.condition(evalContext))
      );
    });
  }

  /**
   * Create custom role with specific permissions
   */
  createCustomRole(
    roleName: string,
    baseRole: string,
    additionalPermissions: string[] = [],
    deniedPermissions: string[] = [],
  ): void {
    const basePermissions: Set<string> = new Set<string>(
      this.rolePermissions[baseRole] || new Set<string>(),
    );

    // Add additional permissions
    for (const perm of additionalPermissions) {
      basePermissions.add(perm);
    }

    // Remove denied permissions
    for (const perm of deniedPermissions) {
      basePermissions.delete(perm);
    }

    this.rolePermissions[roleName] = basePermissions;
    this.logger.log(`Custom role created: ${roleName}`);
  }

  /**
   * Check resource ownership
   */
  isResourceOwner(userId: string, resourceOwnerId: string): boolean {
    return userId === resourceOwnerId;
  }

  /**
   * Check if user is in organization
   */
  isInOrganization(userId: string, organizationId: string, userOrganizations: string[]): boolean {
    return userOrganizations?.includes(organizationId) || false;
  }

  /**
   * Check bulk permissions
   */
  checkBulkPermissions(
    userId: string,
    userRole: string,
    actions: string[],
    context?: any,
  ): Record<string, boolean> {
    const results: Record<string, boolean> = {};

    for (const action of actions) {
      results[action] = this.hasPermission(userId, userRole, action, context);
    }

    return results;
  }

  /**
   * Get audit trail of permission decisions
   */
  getPermissionAuditTrail(
    userId: string,
    userRole: string,
    action: string,
    allowed: boolean,
    context?: any,
  ): {
    userId: string;
    userRole: string;
    action: string;
    allowed: boolean;
    reason: string;
    timestamp: Date;
  } {
    let reason = '';

    if (userRole === 'admin') {
      reason = 'Admin bypass';
    } else {
      const applicablePolicies = this.getApplicablePolicies(userRole, action);
      const evalContext = this.buildEvaluationContext(userId, userRole, context);
      const failedPolicy = applicablePolicies.find((p) => !p.condition(evalContext));
      const matchedPolicy = applicablePolicies.find((p) => p.condition(evalContext));

      if (allowed && matchedPolicy) {
        reason = `Granted by ABAC policy: ${matchedPolicy.name}`;
      } else if (allowed && this.rolePermissions[userRole]?.has(action)) {
        reason = `Granted by role: ${userRole}`;
      } else if (!allowed && this.rolePermissions[userRole]?.has(action) && failedPolicy) {
        reason = `Denied by ABAC policy: ${failedPolicy.name}`;
      } else if (context) {
        reason = 'No matching policies';
      } else {
        reason = 'Permission not granted';
      }
    }

    return {
      userId,
      userRole,
      action,
      allowed,
      reason,
      timestamp: new Date(),
    };
  }

  /**
   * Evaluate complex permission scenario
   */
  evaluateComplexScenario(scenario: {
    userId: string;
    userRole: string;
    action: string;
    courseId?: string;
    assignedCourses?: string[];
    ownedCourses?: string[];
    targetUserId?: string;
    assignment?: {
      deadline: string;
      deadlineExtension?: DeadlineExtensionInput;
      extensionDeadline?: string | Date;
      extendedDeadline?: string | Date;
      deadlineExtensionExpiresAt?: string | Date;
    };
  }): boolean {
    return this.hasPermission(
      scenario.userId,
      scenario.userRole,
      scenario.action,
      scenario,
    );
  }
}

Injectable()(RbacAbacEngineService);
