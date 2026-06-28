// CRITICAL FIX: Update PinGate submit function (around line 306-341)
// This handles the response from /api/pin/verify correctly

async function submit(pin: string) {
  setLoading(true);
  setError("");
  try {
    // Call PIN verification endpoint
    const res = await apiRequest("POST", "/api/pin/verify", { pin });
    const data = await res.json();

    // BUG FIX #2: Handle all response scenarios safely
    // The endpoint ALWAYS returns 200 with structured JSON
    
    if (data.noPinSet) {
      // No PIN has been set up yet — allow access
      onUnlocked();
      return;
    }
    
    if (data.locked) {
      // Account is locked due to too many failed attempts
      setLocked(true);
      setError(
        `Too many wrong attempts. Your card access is locked for 24 hours. Locked until: ${
          data.lockedUntil 
            ? new Date(data.lockedUntil).toLocaleString() 
            : "contact support"
        }.`
      );
      setLoading(false);
      return;
    }
    
    if (data.valid) {
      // PIN is correct — unlock card access
      onUnlocked();
      return;
    }
    
    if (data.error) {
      // Generic error message from backend
      setError(data.error);
      setDigits([]);
      setLoading(false);
      return;
    }
    
    // PIN was incorrect but account not locked
    setError(
      data.attemptsLeft != null
        ? `Incorrect PIN. ${data.attemptsLeft} attempt${
            data.attemptsLeft !== 1 ? "s" : ""
          } remaining.`
        : "Incorrect PIN. Please try again."
    );
    setDigits([]);
  } catch (e: any) {
    // apiRequest threw — extract message if available
    // This should rarely happen now with the endpoint fix
    console.error("[PinGate] PIN verification failed:", e);
    setError(
      e?.message || 
      "Could not verify PIN. Please check your connection and try again."
    );
    setDigits([]);
  }
  setLoading(false);
}