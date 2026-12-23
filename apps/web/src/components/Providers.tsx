'use client';

import { SessionProvider } from 'next-auth/react';
import { WorkspaceModeProvider } from '@/lib/workspace-mode';
import { NetworkProvider } from '@/lib/network-context';

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <SessionProvider>
      <WorkspaceModeProvider>
        <NetworkProvider>{children}</NetworkProvider>
      </WorkspaceModeProvider>
    </SessionProvider>
  );
}
