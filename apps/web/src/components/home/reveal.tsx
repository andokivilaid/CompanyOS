'use client';

import { cn } from '@kortix/ui';
import { useEffect, useRef, useState } from 'react';

export function Reveal({
  children,
  className = '',
  delay = 0,
}: {
  children: React.ReactNode;
  className?: string;
  delay?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      ([e]) => {
        if (e.isIntersecting) {
          setVisible(true);
          obs.disconnect();
        }
      },
      { threshold: 0.15, rootMargin: '0px 0px -50px 0px' },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  return (
    <div
      ref={ref}
      style={{ transitionDelay: `${delay}s` }}
      className={cn(
        'transition-[opacity,translate,filter] duration-slower ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none',
        !visible && 'translate-y-[30px] opacity-0 blur-sm',
        className,
      )}
    >
      {children}
    </div>
  );
}
