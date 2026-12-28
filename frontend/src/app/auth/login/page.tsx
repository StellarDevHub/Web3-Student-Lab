'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useAuth } from '@/contexts/AuthContext';
import { useWallet } from '@/contexts/WalletContext';
import { WalletConnectCard } from '@/components/wallet/WalletConnectCard';

export default function LoginPage() {
  const router = useRouter();
  const { isAuthenticated } = useAuth();
  const { publicKey } = useWallet();

  useEffect(() => {
    if (isAuthenticated) {
      router.replace('/dashboard');
    }
  }, [router, isAuthenticated]);

  return (
    <div className="relative flex min-h-[calc(100vh-80px)] justify-center bg-black px-4 py-12">
      <div className="pointer-events-none absolute top-1/2 left-1/2 h-[500px] w-[500px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-red-600/10 blur-[100px]" />

      <div className="relative z-10 w-full max-w-3xl">
        <WalletConnectCard
          title="Connect Your Wallet"
          description="Connect your Stellar wallet to unlock the dashboard and all platform features."
          connectedDescription="Your wallet is connected. You can now access the dashboard and all platform features."
        />

        {publicKey && (
          <div className="mt-6 flex flex-col items-center justify-between gap-4 rounded-2xl border border-white/10 bg-zinc-950/80 px-6 py-5 text-center sm:flex-row sm:text-left">
            <div>
              <p className="text-sm font-semibold text-white">
                Wallet connected. You are ready to go.
              </p>
              <p className="mt-1 text-sm text-gray-400">
                Open your dashboard to access courses, tools, and labs.
              </p>
            </div>
            <Link
              href="/dashboard"
              className="inline-flex items-center justify-center rounded-xl bg-red-600 px-5 py-3 text-sm font-bold uppercase tracking-[0.18em] text-white transition hover:bg-red-700"
            >
              Open dashboard
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}
