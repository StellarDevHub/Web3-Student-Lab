'use client';

import { EnrollmentWizard } from '@/components/enrollment/EnrollmentWizard';
import { useAuth } from '@/contexts/AuthContext';
import { useNotifications } from '@/contexts/NotificationContext';
import { useWallet } from '@/contexts/WalletContext';
import { enrollmentsAPI } from '@/lib/api';
import { EnrollPageSkeleton, ErrorBoundary, ErrorFallback } from '@/components/ui';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';

function EnrollmentContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { user } = useAuth();
  const { publicKey } = useWallet();
  const { push } = useNotifications();

  const courseId = searchParams?.get('courseId') || undefined;
  const rawTitle = searchParams?.get('courseTitle');
  const courseTitle = rawTitle ? decodeURIComponent(rawTitle) : undefined;
  const rawCredits = searchParams?.get('credits');
  const courseCredits = rawCredits ? parseInt(rawCredits, 10) : undefined;
  const [completedCourses, setCompletedCourses] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    async function loadUserData() {
      if (user?.id) {
        try {
          const enrollments = await enrollmentsAPI.getByStudentId(user.id);
          const completed = enrollments
            .filter((e) => e.status === 'completed')
            .map((e) => e.courseId);
          setCompletedCourses(completed);
        } catch (err) {
          setLoadError(err instanceof Error ? err.message : 'Failed to load enrollments');
          push({
            type: 'error',
            title: 'Could not load enrollments',
            message: 'We could not fetch your existing course history. You can still continue.',
          });
        }
      }
      setIsLoading(false);
    }

    loadUserData();
  }, [searchParams, user, push]);

  const handleComplete = () => {
    router.push('/dashboard');
  };

  const handleCancel = () => {
    router.push('/courses');
  };

  if (isLoading) {
    return <EnrollPageSkeleton />;
  }

  if (loadError) {
    return (
      <div className="flex min-h-[calc(100vh-80px)] items-center justify-center bg-black p-8">
        <div className="w-full max-w-md">
          <ErrorFallback message={loadError} variant="card" />
        </div>
      </div>
    );
  }

  if (!publicKey) {
    return (
      <div className="flex min-h-[calc(100vh-80px)] items-center justify-center bg-black">
        <div className="mx-4 max-w-md rounded-2xl border border-red-500/50 bg-zinc-950 p-12 text-center">
          <div className="mx-auto mb-6 flex h-16 w-16 items-center justify-center rounded-full bg-red-500/10">
            <svg
              className="h-8 w-8 text-red-500"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"
              />
            </svg>
          </div>
          <h2 className="mb-4 text-2xl font-black tracking-widest text-white uppercase">
            Wallet Connection Required
          </h2>
          <p className="mb-8 text-zinc-400">
            Connect your wallet before starting enrollment. We can collect or match learner details
            after that step.
          </p>
          <Link
            href="/auth/login"
            className="inline-flex items-center justify-center rounded-lg bg-red-600 px-8 py-4 font-bold tracking-wider text-white uppercase transition-colors hover:bg-red-700"
          >
            Connect Wallet
          </Link>
        </div>
      </div>
    );
  }

  return (
    <ErrorBoundary>
      <div
        className="min-h-[calc(100vh-80px)] bg-black px-4 py-12 text-white"
        aria-busy={isLoading}
      >
        <div className="mx-auto max-w-6xl">
          <div className="mb-8">
            <Link
              href="/courses"
              className="inline-flex items-center gap-2 text-sm font-medium text-zinc-400 transition-colors hover:text-red-500"
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M15 19l-7-7 7-7"
                />
              </svg>
              Back to Courses
            </Link>
          </div>

          <div className="mb-12 text-center">
            <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-red-500/30 bg-red-500/10 px-4 py-2 text-sm font-medium text-red-500">
              <span className="h-2 w-2 animate-pulse rounded-full bg-red-500" />
              Multi-Step Enrollment
            </div>
            <h1 className="mb-4 text-4xl font-black tracking-tight text-white uppercase md:text-5xl">
              Course Enrollment
            </h1>
            <p className="mx-auto max-w-2xl text-zinc-400">
              Complete the 5-step wizard to customize your learning experience. Your progress is
              automatically saved every 30 seconds.
            </p>
          </div>

          <EnrollmentWizard
            studentId={user?.id ?? publicKey}
            initialCourseId={courseId}
            initialCourseTitle={courseTitle}
            initialCourseCredits={courseCredits}
            coursePrerequisites={[]}
            completedCourseIds={completedCourses}
            onComplete={handleComplete}
            onCancel={handleCancel}
          />
        </div>
      </div>
    </ErrorBoundary>
  );
}

export default function EnrollmentPageImpl() {
  return (
    <Suspense fallback={<EnrollPageSkeleton />}>
      <EnrollmentContent />
    </Suspense>
  );
}
