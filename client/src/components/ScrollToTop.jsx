import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';

/**
 * Resets window and app container scroll positions immediately.
 */
export function resetAppScroll() {
  try {
    window.scrollTo({
      top: 0,
      left: 0,
      behavior: 'instant',
    });
  } catch {
    window.scrollTo(0, 0);
  }

  if (document.documentElement) {
    document.documentElement.scrollTop = 0;
  }
  if (document.body) {
    document.body.scrollTop = 0;
  }

  const containers = document.querySelectorAll('.app-shell, .main-content, .pitch-dashboard, main');
  containers.forEach((el) => {
    if (el && el.scrollTop > 0) {
      el.scrollTop = 0;
    }
  });
}

/**
 * Automatically resets scroll on auth routes or standalone usage.
 * Main routed views trigger resetAppScroll during PageTransition swap
 * so outgoing views never jump before exiting.
 */
export default function ScrollToTop({ disabled = false }) {
  const { pathname } = useLocation();

  useEffect(() => {
    if (disabled) return;
    resetAppScroll();
  }, [pathname, disabled]);

  return null;
}
