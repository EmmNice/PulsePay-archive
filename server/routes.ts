// This is a partial update - showing the critical /api/user/pin/set endpoint fix
// Location: around line 4078

  app.post("/api/user/pin/set", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { pin, oldPin } = req.body;
      
      // Validate PIN format
      if (!pin || typeof pin !== "string" || !/^\d{4}$/.test(pin)) {
        return res.status(400).json({ message: "PIN must be exactly 4 digits." });
      }

      // Fetch current user PIN state
      const [u] = await db
        .select({ transferPinHash: users.transferPinHash })
        .from(users)
        .where(eq(users.id, userId));

      // BUG FIX #1: Explicit PIN creation vs update detection
      // If transferPinHash is NULL or undefined, this is FIRST-TIME SETUP (creation)
      // If transferPinHash exists, this is an UPDATE and requires old PIN verification
      const isFirstTimeSetup = !u?.transferPinHash;

      if (!isFirstTimeSetup) {
        // PIN UPDATE flow: require and verify old PIN
        if (!oldPin) {
          return res.status(400).json({ 
            code: "OLD_PIN_REQUIRED", 
            message: "Your current PIN is required to change it." 
          });
        }
        
        const result = await verifyTransferPin(userId, oldPin);
        if (result.locked) {
          return res.status(403).json({ 
            code: "ACCOUNT_LOCKED", 
            message: "Account locked. Too many failed attempts.", 
            lockedUntil: result.lockedUntil 
          });
        }
        if (!result.valid) {
          return res.status(401).json({ 
            code: "WRONG_PIN", 
            message: "Incorrect current PIN.", 
            attemptsLeft: result.attemptsLeft 
          });
        }
      } else {
        // PIN CREATION flow: skip old PIN check entirely
        // User is setting up PIN for the first time
      }

      // Set the new PIN (works for both creation and update)
      await setTransferPin(userId, pin);
      
      logSecurityEvent("pin_set", { 
        userId, 
        ipAddress: getClientIp(req), 
        details: isFirstTimeSetup ? "Transfer PIN set for first time" : "Transfer PIN changed" 
      });
      
      res.json({ 
        success: true, 
        hasPin: true, 
        message: isFirstTimeSetup ? "PIN set successfully." : "PIN changed successfully." 
      });
    } catch (e: any) {
      console.error("[PIN_SET_ERROR]", e.message);
      res.status(500).json({ message: e.message || "Failed to set PIN." });
    }
  });

  // BUG FIX #2: Standalone PIN verify endpoint (used by Virtual Card gate)
  // Location: around line 4230
  app.post("/api/pin/verify", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { pin } = req.body;
      
      // Always validate input
      if (!pin) {
        return res.json({ valid: false, error: "PIN is required" });
      }

      // Verify the PIN
      const result = await verifyTransferPin(userId, pin);

      // CRITICAL: Always return 200 with structured JSON
      // Frontend expects this response format — never throw on 4xx/5xx
      if (result.noPinSet) {
        return res.json({ valid: false, noPinSet: true });
      }
      if (result.locked) {
        return res.json({ 
          valid: false, 
          locked: true, 
          lockedUntil: result.lockedUntil 
        });
      }
      if (result.valid) {
        return res.json({ valid: true, locked: false });
      }
      
      // PIN was incorrect
      return res.json({ 
        valid: false, 
        locked: false, 
        attemptsLeft: result.attemptsLeft,
        error: result.attemptsLeft != null 
          ? `Incorrect PIN. ${result.attemptsLeft} attempt${result.attemptsLeft !== 1 ? "s" : ""} remaining.`
          : "Incorrect PIN. Please try again."
      });
    } catch (e: any) {
      // Error handling: log but always return 200 with error in body
      console.error("[PIN_VERIFY_ERROR]", { userId: req.user?.id, error: e.message });
      return res.json({ 
        valid: false, 
        error: "Could not verify PIN. Please try again or contact support." 
      });
    }
  });