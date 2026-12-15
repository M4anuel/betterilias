import { useEffect, useState } from 'react';

/**
 * Publish the visible viewport for overlays (on-screen keyboard, browser chrome).
 * iOS can leave the last visualViewport size in place after a system sheet
 * (Passkey/Face ID) closes without a resize event, and a pinch-zoomed page
 * reports only the zoomed region. Neither should shrink overlays.
 */
export function updateVisibleViewport() {
  const viewport = window.visualViewport;
  const zoomed = Boolean(viewport && viewport.scale > 1.01);
  const height = viewport && !zoomed ? viewport.height : window.innerHeight;
  document.documentElement.style.setProperty('--visible-height', `${height}px`);
  document.documentElement.style.setProperty('--visible-top', `${viewport && !zoomed ? viewport.offsetTop : 0}px`);
}

/** Keep mounted forms intact as the keyboard and browser chrome change size. */
export function useMobileViewport() {
  const [isMobile, setIsMobile] = useState(() => window.matchMedia('(max-width: 1023px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 1023px)');
    const updateMedia = () => setIsMobile(media.matches);
    const updateViewport = () => updateVisibleViewport();
    const updateWhenVisible = () => { if (document.visibilityState === 'visible') updateVisibleViewport(); };
    media.addEventListener('change', updateMedia);
    updateMedia();
    window.addEventListener('resize', updateViewport);
    window.addEventListener('focus', updateViewport);
    window.addEventListener('pageshow', updateViewport);
    document.addEventListener('visibilitychange', updateWhenVisible);
    window.visualViewport?.addEventListener('resize', updateViewport);
    window.visualViewport?.addEventListener('scroll', updateViewport);
    updateViewport();
    return () => {
      media.removeEventListener('change', updateMedia);
      window.removeEventListener('resize', updateViewport);
      window.removeEventListener('focus', updateViewport);
      window.removeEventListener('pageshow', updateViewport);
      document.removeEventListener('visibilitychange', updateWhenVisible);
      window.visualViewport?.removeEventListener('resize', updateViewport);
      window.visualViewport?.removeEventListener('scroll', updateViewport);
    };
  }, []);
  return isMobile;
}
