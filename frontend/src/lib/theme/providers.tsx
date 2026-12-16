'use client';

import { ThemeProvider } from 'next-themes';
import { ReactNode, useEffect, useState } from 'react';
import { useCSPNonce } from '@/contexts/CSPNonceContext';

export function Providers({ children }: { children: ReactNode }) {
  const nonce = useCSPNonce();

  return (
    <ThemeProvider
      nonce={nonce}
      attribute="data-theme"
      defaultTheme="dark"
      enableSystem
      disableTransitionOnChange={false}
      storageKey="web3-lab-theme"
      themes={['light', 'dark', 'oled']}
    >
      {children}
    </ThemeProvider>
  );
}
