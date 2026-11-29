import { useEffect, useRef, useState } from 'react';
import { Star } from 'lucide-react';

export interface AnimatedStarProps {
  active: boolean;
  size?: number;
  className?: string;
}

/**
 * Reusable star icon that animates with a clockwise shrink-and-pop when activated.
 */
export function AnimatedStar({ active, size = 19, className = '' }: AnimatedStarProps) {
  const prevActive = useRef(active);
  const [animating, setAnimating] = useState(false);

  useEffect(() => {
    if (!prevActive.current && active) {
      setAnimating(true);
    } else if (!active) {
      setAnimating(false);
    }
    prevActive.current = active;
  }, [active]);

  return (
    <Star
      size={size}
      fill={active ? 'currentColor' : 'none'}
      aria-hidden="true"
      onAnimationEnd={() => setAnimating(false)}
      className={`motion-safe:transition-transform active:scale-90 ${animating ? 'favourite-star-animating' : ''} ${className}`.trim()}
    />
  );
}
