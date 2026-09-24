import { useCallback, useEffect, useRef, useState } from 'react';

export function usePinDigits({
  busy,
  error,
}: {
  busy?: boolean;
  error?: string;
}) {
  const [pin, setPin] = useState('');
  const handledFailure = useRef(false);

  useEffect(() => {
    if (busy) handledFailure.current = false;
  }, [busy]);

  useEffect(() => {
    if (busy || !error || handledFailure.current) return;
    handledFailure.current = true;
    setPin('');
  }, [busy, error]);

  const reset = useCallback(() => {
    setPin('');
    handledFailure.current = false;
  }, []);

  return { pin, setPin, reset };
}
