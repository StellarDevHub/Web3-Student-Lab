'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useWallet } from '@/contexts/WalletContext';

export default function RegisterPage() {
  const router = useRouter();
  const { isConnected, publicKey } = useWallet();

  useEffect(() => {
    const hasLocalWallet =
      typeof window !== 'undefined' && !!localStorage.getItem('stellar_wallet');
    if (isConnected || publicKey || hasLocalWallet) {
      router.replace('/dashboard');
    } else {
      router.replace('/auth/login');
    }
  }, [isConnected, publicKey, router]);

  return (
    <div className="flex min-h-[calc(100vh-80px)] items-center justify-center bg-black px-4">
      <div className="text-center">
        <div className="mx-auto mb-4 h-10 w-10 animate-spin rounded-full border-4 border-red-600 border-t-transparent" />
        <p className="text-sm font-medium text-gray-400">Redirecting...</p>
      </div>
    </div>
  );
}
