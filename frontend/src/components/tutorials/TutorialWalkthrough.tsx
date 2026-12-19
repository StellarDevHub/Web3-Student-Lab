'use client';

import React, { useCallback } from 'react';
import { Joyride, STATUS, EVENTS, ACTIONS, type EventData, type Step } from 'react-joyride';
import { getTutorialStyles, type TutorialId } from './tutorialConfig';

type CallBackProps = EventData;

export interface TutorialWalkthroughProps {
  tutorialId: TutorialId;
  steps: Step[];
  run: boolean;
  stepIndex: number;
  onStepChange: (stepIndex: number) => void;
  onFinish: () => void;
  onSkip: () => void;
  continuous?: boolean;
  showProgress?: boolean;
  showSkipButton?: boolean;
  locale?: Record<string, string>;
}

export function TutorialWalkthrough({
  tutorialId,
  steps,
  run,
  stepIndex,
  onStepChange,
  onFinish,
  onSkip,
  continuous = true,
  showProgress = true,
  showSkipButton = true,
  locale = {
    last: 'FINISH',
    back: 'BACK',
    next: 'NEXT',
    skip: 'SKIP',
    close: 'CLOSE',
  },
}: TutorialWalkthroughProps) {
  const handleCallback = useCallback(
    (data: CallBackProps) => {
      const { action, index, status, type } = data;

      if (([STATUS.FINISHED, STATUS.SKIPPED] as string[]).includes(status)) {
        if (status === STATUS.FINISHED) {
          onFinish();
        } else {
          onSkip();
        }
        return;
      }

      if (
        ([EVENTS.STEP_AFTER, EVENTS.TARGET_NOT_FOUND, EVENTS.ERROR] as string[]).includes(type)
      ) {
        const nextIndex = index + (action === ACTIONS.PREV ? -1 : 1);
        if (nextIndex >= 0 && nextIndex < steps.length) {
          onStepChange(nextIndex);
        } else if (nextIndex >= steps.length) {
          onFinish();
        }
      }
    },
    [onFinish, onSkip, onStepChange, steps.length]
  );

  const styles = getTutorialStyles();

  return (
    <Joyride
      key={tutorialId}
      steps={steps}
      run={run}
      stepIndex={stepIndex}
      continuous={continuous}
      options={{
        primaryColor: '#dc2626',
        backgroundColor: '#09090b',
        textColor: '#ffffff',
        arrowColor: '#09090b',
        overlayColor: 'rgba(0, 0, 0, 0.75)',
        zIndex: 1000,
        showProgress,
        buttons: showSkipButton ? ['back', 'primary', 'skip'] : ['back', 'primary'],
        overlayClickAction: false,
      }}
      onEvent={handleCallback}
      locale={locale}
      styles={styles}
      data-testid="tutorial-walkthrough"
    />
  );
}
