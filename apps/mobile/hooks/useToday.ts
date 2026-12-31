import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

const dayOf = (date: Date) => date.toDateString();

/** The device's date, read again when the app comes back and at midnight. */
export function useToday(): string {
  const [today, setToday] = useState(() => dayOf(new Date()));
  useEffect(() => {
    const read = () => setToday(dayOf(new Date()));
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') read();
    });
    const now = new Date();
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const timer = setTimeout(read, midnight.getTime() - now.getTime() + 1_000);
    return () => {
      sub.remove();
      clearTimeout(timer);
    };
  }, [today]);
  return today;
}
