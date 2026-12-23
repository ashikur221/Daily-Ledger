import React, { useState, useEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';
import { resetAppScroll } from './ScrollToTop';

const ROUTE_ORDER = {
  '/': 0,
  '/ledger': 1,
  '/transactions': 2,
  '/deposits': 3,
  '/accounts': 4,
  '/tools': 5,
  '/tasks': 6,
  '/vault': 7,
  '/reports': 8,
  '/ai': 9,
  '/notifications': 10,
  '/settings': 11,
  '/developer': 12,
  '/admin': 13,
  '/login': 20,
  '/register': 21,
};

const EXIT_DURATION_MS = 90;
const ENTER_SETTLE_MS = 230;

function getRouteIndex(pathname) {
  if (Object.prototype.hasOwnProperty.call(ROUTE_ORDER, pathname)) {
    return ROUTE_ORDER[pathname];
  }
  return 99;
}

function prefersReducedMotion() {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Global GPU-composited route transition wrapper.
 * Wraps <Routes location={displayLocation}> so exits and entries play cleanly
 * without flickering, remounting on query-string changes, or breaking fixed descendants
 * (transform is cleared to none in idle state).
 */
export default function PageTransition({ children }) {
  const location = useLocation();
  const navigationType = useNavigationType();

  const [displayLocation, setDisplayLocation] = useState(location);
  const [stage, setStage] = useState('idle'); // 'idle' | 'exiting' | 'entering'
  const [direction, setDirection] = useState('forward'); // 'forward' | 'backward'

  const latestLocationRef = useRef(location);
  const displayPathRef = useRef(displayLocation.pathname);
  const stageRef = useRef(stage);
  const prevHistoryIdxRef = useRef(
    typeof window !== 'undefined' && window.history?.state?.idx != null
      ? window.history.state.idx
      : 0
  );
  const exitTimerRef = useRef(null);
  const enterTimerRef = useRef(null);

  useEffect(() => {
    latestLocationRef.current = location;
  }, [location]);

  useEffect(() => {
    displayPathRef.current = displayLocation.pathname;
  }, [displayLocation.pathname]);

  useEffect(() => {
    stageRef.current = stage;
  }, [stage]);

  useEffect(() => {
    const currentHistoryIdx =
      typeof window !== 'undefined' && window.history?.state?.idx != null
        ? window.history.state.idx
        : prevHistoryIdxRef.current;

    // Same pathname (only query/hash changed, e.g., ?id=..., ?highlight=..., ?search=...):
    // update immediately without re-running page transition or remounting state.
    if (location.pathname === displayPathRef.current) {
      if (stageRef.current === 'idle') {
        setDisplayLocation(location);
      }
      prevHistoryIdxRef.current = currentHistoryIdx;
      return;
    }

    // Compute subtle directional glide (honoring browser Back/Forward POP stack index)
    let nextDirection = 'forward';
    if (navigationType === 'POP' && currentHistoryIdx !== prevHistoryIdxRef.current) {
      nextDirection = currentHistoryIdx < prevHistoryIdxRef.current ? 'backward' : 'forward';
    } else {
      const fromIdx = getRouteIndex(displayPathRef.current);
      const toIdx = getRouteIndex(location.pathname);
      nextDirection = toIdx < fromIdx ? 'backward' : 'forward';
    }
    prevHistoryIdxRef.current = currentHistoryIdx;
    setDirection(nextDirection);

    // Reduced-motion users get instant swap with zero artificial delay
    if (prefersReducedMotion()) {
      if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
      if (enterTimerRef.current) clearTimeout(enterTimerRef.current);
      setDisplayLocation(location);
      resetAppScroll();
      setStage('idle');
      return;
    }

    // Cancel any settling enter timer if user navigates again mid-animation
    if (enterTimerRef.current) {
      clearTimeout(enterTimerRef.current);
      enterTimerRef.current = null;
    }

    // If already mid-exit from a rapid click, keep the short pending swap timer
    // so latestLocationRef.current lands cleanly without queuing multiple delays.
    if (stageRef.current === 'exiting' && exitTimerRef.current) {
      return;
    }

    setStage('exiting');
    exitTimerRef.current = setTimeout(() => {
      exitTimerRef.current = null;
      const target = latestLocationRef.current;
      setDisplayLocation(target);
      resetAppScroll();
      setStage('entering');

      enterTimerRef.current = setTimeout(() => {
        enterTimerRef.current = null;
        setStage('idle');
      }, ENTER_SETTLE_MS);
    }, EXIT_DURATION_MS);
  }, [location, navigationType]);

  useEffect(() => {
    return () => {
      if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
      if (enterTimerRef.current) clearTimeout(enterTimerRef.current);
    };
  }, []);

  const handleAnimationEnd = (e) => {
    if (e.target !== e.currentTarget) return;
    if (stageRef.current === 'entering') {
      if (enterTimerRef.current) {
        clearTimeout(enterTimerRef.current);
        enterTimerRef.current = null;
      }
      setStage('idle');
    }
  };

  const stageClass =
    stage === 'exiting'
      ? `page-transition-stage is-exiting dir-${direction}`
      : stage === 'entering'
      ? `page-transition-stage is-entering dir-${direction}`
      : 'page-transition-stage is-idle';

  return (
    <div className={stageClass} onAnimationEnd={handleAnimationEnd}>
      {typeof children === 'function' ? children(displayLocation) : children}
    </div>
  );
}
