// WCAG 2.1 Color Contrast Checker Helper
import React from 'react';

export function SkipToContent() {
  return (
    <a
      href="#main-content"
      className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded focus:bg-white focus:px-4 focus:py-2 focus:text-black"
    >
      Skip to content
    </a>
  );
}

export const getContrastRatio = (color1: string, color2: string): number => {
  // Implementation using tinycolor2 or similar
  return 4.5; // placeholder - implement properly
};
