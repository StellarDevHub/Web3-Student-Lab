import { act, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { Web3OnboardingProvider, useWeb3Onboarding } from '../Web3OnboardingContext';

vi.mock('react-joyride', () => ({
  Joyride: ({ run }: { run: boolean }) => <output data-testid="tour-running">{String(run)}</output>,
  STATUS: { FINISHED: 'finished', SKIPPED: 'skipped' },
  ACTIONS: { NEXT: 'next', PREV: 'prev' },
  EVENTS: { STEP_AFTER: 'step:after', TARGET_NOT_FOUND: 'target:not-found' },
}));

vi.mock('../WalletContext', () => ({
  useWallet: () => ({ isConnected: true }),
}));

vi.mock('@/lib/api', () => ({
  api: {
    get: vi.fn().mockResolvedValue({ data: {} }),
    put: vi.fn().mockResolvedValue({}),
  },
}));

function StartTour() {
  const { startOnboarding } = useWeb3Onboarding();
  useEffect(() => startOnboarding(), [startOnboarding]);
  return null;
}

describe('Web3OnboardingProvider visibility handling', () => {
  it('pauses the tour in the background and resumes it when the tab is visible', async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });

    render(
      <Web3OnboardingProvider>
        <StartTour />
      </Web3OnboardingProvider>
    );

    await waitFor(() => expect(screen.getByTestId('tour-running')).toHaveTextContent('true'));

    act(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(screen.getByTestId('tour-running')).toHaveTextContent('false');

    act(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(screen.getByTestId('tour-running')).toHaveTextContent('true');
  });
});
