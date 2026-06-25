import { useState } from "react";
import {
  Smartphone, Wifi, Zap, Tv, PlusCircle, CreditCard,
  Receipt, ArrowDownLeft, ChevronRight, Eye, EyeOff,
  ArrowUpRight, ArrowLeftRight, PiggyBank, Wallet,
  Copy, Check, Bell, Settings
} from "lucide-react";

const BRAND = {
  primary: "#2563eb",
  accent: "#7c3aed",
  success: "#16a34a",
  bg: "#f0f4ff",
};

const quickActions = [
  { label: "Airtime", icon: Smartphone, bg: "#fff3e8", color: "#f97316" },
  { label: "Data", icon: Wifi, bg: "#eff6ff", color: "#3b82f6" },
  { label: "Transfer", icon: ArrowLeftRight, bg: "#eef2ff", color: "#6366f1" },
  { label: "Add Funds", icon: Wallet, bg: "#f0fdf4", color: "#16a34a" },
  { label: "Electricity", icon: Zap, bg: "#fefce8", color: "#ca8a04" },
  { label: "Cable TV", icon: Tv, bg: "#faf5ff", color: "#9333ea" },
  { label: "Vault", icon: PiggyBank, bg: "#f0fdfa", color: "#0d9488" },
  { label: "Cards", icon: CreditCard, bg: "#fff1f2", color: "#e11d48" },
];

const txs = [
  { id: 1, label: "Transfer to Chukwuma K.", type: "debit", amount: 15000, time: "Today, 2:14 PM", icon: ArrowUpRight },
  { id: 2, label: "Airtime – 07012345678", type: "debit", amount: 500, time: "Today, 11:30 AM", icon: Smartphone },
  { id: 3, label: "Bank Transfer Received", type: "credit", amount: 80000, time: "Yesterday, 6:05 PM", icon: ArrowDownLeft },
  { id: 4, label: "Electricity – Ibadan DISCO", type: "debit", amount: 5000, time: "Mon, 9:00 AM", icon: Zap },
  { id: 5, label: "MTN Data – 5GB", type: "debit", amount: 2500, time: "Sun, 3:45 PM", icon: Wifi },
];

function fmt(n: number) {
  return "₦" + n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function Professional() {
  const [show, setShow] = useState(true);
  const [copied, setCopied] = useState(false);
  const balance = 40000;

  function copy() {
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  return (
    <div
      style={{
        background: BRAND.bg,
        minHeight: "100vh",
        fontFamily: "'Plus Jakarta Sans', sans-serif",
        maxWidth: 430,
        margin: "0 auto",
        paddingBottom: 96,
      }}
    >
      {/* ── Top bar ── */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "52px 20px 12px",
        }}
      >
        <div>
          <p style={{ fontSize: 12, color: "#6b7280", fontWeight: 500, margin: 0 }}>Good afternoon,</p>
          <p style={{ fontSize: 18, fontWeight: 700, color: "#111827", margin: 0 }}>Adewale 👋</p>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button
            style={{
              width: 38, height: 38, borderRadius: "50%",
              background: "#fff", border: "1.5px solid #e5e7eb",
              display: "flex", alignItems: "center", justifyContent: "center",
              cursor: "pointer", boxShadow: "0 1px 3px rgba(0,0,0,.06)",
            }}
          >
            <Bell size={17} color="#374151" />
          </button>
          <button
            style={{
              width: 38, height: 38, borderRadius: "50%",
              background: "#fff", border: "1.5px solid #e5e7eb",
              display: "flex", alignItems: "center", justifyContent: "center",
              cursor: "pointer", boxShadow: "0 1px 3px rgba(0,0,0,.06)",
            }}
          >
            <Settings size={16} color="#374151" />
          </button>
        </div>
      </div>

      {/* ── Balance card ── */}
      <div style={{ padding: "0 16px 20px" }}>
        <div
          style={{
            borderRadius: 24,
            background: "linear-gradient(135deg, #1d4ed8 0%, #4f46e5 60%, #7c3aed 100%)",
            padding: "28px 24px 24px",
            boxShadow: "0 12px 40px rgba(37,99,235,.30)",
            position: "relative",
            overflow: "hidden",
          }}
        >
          {/* decorative rings */}
          <div style={{
            position: "absolute", top: -60, right: -60, width: 200, height: 200,
            borderRadius: "50%", background: "rgba(255,255,255,.07)", pointerEvents: "none",
          }} />
          <div style={{
            position: "absolute", bottom: -40, left: -40, width: 150, height: 150,
            borderRadius: "50%", background: "rgba(255,255,255,.05)", pointerEvents: "none",
          }} />

          <div style={{ position: "relative" }}>
            {/* header row */}
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 20 }}>
              <div>
                <p style={{ color: "rgba(255,255,255,.6)", fontSize: 11, fontWeight: 600, letterSpacing: ".08em", textTransform: "uppercase", margin: 0 }}>
                  Total Balance
                </p>
                <p style={{ color: "rgba(255,255,255,.45)", fontSize: 11, margin: "2px 0 0", fontFamily: "monospace" }}>
                  NGN Wallet
                </p>
              </div>
              <button
                onClick={() => setShow(!show)}
                style={{
                  background: "rgba(255,255,255,.15)", border: "none", borderRadius: "50%",
                  width: 34, height: 34, display: "flex", alignItems: "center", justifyContent: "center",
                  cursor: "pointer", backdropFilter: "blur(4px)",
                }}
              >
                {show ? <EyeOff size={15} color="#fff" /> : <Eye size={15} color="#fff" />}
              </button>
            </div>

            {/* balance */}
            <p style={{
              fontSize: show ? 30 : 24,
              fontWeight: 800,
              color: "#fff",
              margin: "0 0 4px",
              letterSpacing: "-.5px",
              fontFamily: "'Plus Jakarta Sans', sans-serif",
              lineHeight: 1.15,
              transition: "font-size .2s",
            }}>
              {show ? fmt(balance) : "₦ ••••••"}
            </p>

            {/* account chip */}
            <button
              onClick={copy}
              style={{
                display: "inline-flex", alignItems: "center", gap: 5,
                background: "rgba(255,255,255,.12)", border: "1px solid rgba(255,255,255,.2)",
                borderRadius: 20, padding: "4px 10px 4px 10px",
                fontSize: 11, color: "rgba(255,255,255,.75)", cursor: "pointer",
                marginBottom: 24, fontFamily: "monospace", backdropFilter: "blur(4px)",
              }}
            >
              Sterling Bank · 7008172424
              {copied
                ? <Check size={11} color="#86efac" />
                : <Copy size={10} color="rgba(255,255,255,.6)" />}
            </button>

            {/* action buttons */}
            <div style={{ display: "flex", gap: 12 }}>
              <button
                style={{
                  flex: 1,
                  display: "flex", alignItems: "center", justifyContent: "center", gap: 7,
                  background: "rgba(255,255,255,.15)", border: "1.5px solid rgba(255,255,255,.25)",
                  borderRadius: 14, padding: "12px 0",
                  color: "#fff", fontWeight: 600, fontSize: 14,
                  cursor: "pointer", backdropFilter: "blur(4px)",
                  letterSpacing: "-.01em",
                }}
              >
                <PlusCircle size={16} />
                Add Money
              </button>
              <button
                style={{
                  flex: 1,
                  display: "flex", alignItems: "center", justifyContent: "center", gap: 7,
                  background: "#fff", border: "none",
                  borderRadius: 14, padding: "12px 0",
                  color: "#1d4ed8", fontWeight: 700, fontSize: 14,
                  cursor: "pointer",
                  boxShadow: "0 2px 12px rgba(0,0,0,.15)",
                  letterSpacing: "-.01em",
                }}
              >
                <ArrowUpRight size={16} />
                Send Money
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* ── Quick Actions ── */}
      <div style={{ padding: "0 16px 20px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
          <p style={{ fontSize: 13, fontWeight: 700, color: "#111827", margin: 0 }}>Quick Actions</p>
          <button style={{ fontSize: 12, color: BRAND.primary, fontWeight: 600, background: "none", border: "none", cursor: "pointer", display: "flex", alignItems: "center", gap: 2 }}>
            See all <ChevronRight size={13} />
          </button>
        </div>
        <div
          style={{
            display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 10,
          }}
        >
          {quickActions.map((a) => (
            <button
              key={a.label}
              style={{
                display: "flex", flexDirection: "column", alignItems: "center", gap: 7,
                background: "#fff", border: "1.5px solid #f3f4f6",
                borderRadius: 16, padding: "14px 4px",
                cursor: "pointer",
                boxShadow: "0 1px 4px rgba(0,0,0,.05)",
                transition: "transform .15s",
              }}
            >
              <div
                style={{
                  width: 42, height: 42, borderRadius: 14,
                  background: a.bg,
                  display: "flex", alignItems: "center", justifyContent: "center",
                }}
              >
                <a.icon size={19} color={a.color} strokeWidth={1.8} />
              </div>
              <span style={{ fontSize: 10, fontWeight: 600, color: "#374151", textAlign: "center", lineHeight: 1.3 }}>
                {a.label}
              </span>
            </button>
          ))}
        </div>
      </div>

      {/* ── Recent Transactions ── */}
      <div style={{ padding: "0 16px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
          <p style={{ fontSize: 13, fontWeight: 700, color: "#111827", margin: 0 }}>Recent Activity</p>
          <button style={{ fontSize: 12, color: BRAND.primary, fontWeight: 600, background: "none", border: "none", cursor: "pointer", display: "flex", alignItems: "center", gap: 2 }}>
            View all <ChevronRight size={13} />
          </button>
        </div>

        <div style={{ background: "#fff", borderRadius: 20, border: "1.5px solid #f3f4f6", overflow: "hidden", boxShadow: "0 2px 8px rgba(0,0,0,.04)" }}>
          {txs.map((t, i) => {
            const isCredit = t.type === "credit";
            return (
              <div
                key={t.id}
                style={{
                  display: "flex", alignItems: "center", gap: 12,
                  padding: "14px 16px",
                  borderBottom: i < txs.length - 1 ? "1px solid #f3f4f6" : "none",
                }}
              >
                <div
                  style={{
                    width: 42, height: 42, borderRadius: 13, flexShrink: 0,
                    background: isCredit ? "#f0fdf4" : "#f8fafc",
                    display: "flex", alignItems: "center", justifyContent: "center",
                  }}
                >
                  <t.icon size={18} color={isCredit ? BRAND.success : "#64748b"} strokeWidth={1.8} />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <p style={{ fontSize: 13, fontWeight: 600, color: "#111827", margin: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                    {t.label}
                  </p>
                  <p style={{ fontSize: 11, color: "#9ca3af", margin: "2px 0 0", fontWeight: 500 }}>
                    {t.time}
                  </p>
                </div>
                <div style={{ textAlign: "right", flexShrink: 0 }}>
                  <p style={{
                    fontSize: 13, fontWeight: 700, margin: 0,
                    color: isCredit ? BRAND.success : "#111827",
                  }}>
                    {isCredit ? "+" : "−"}{fmt(t.amount)}
                  </p>
                  <span style={{
                    fontSize: 10, fontWeight: 600, padding: "2px 7px", borderRadius: 20,
                    background: isCredit ? "#dcfce7" : "#f1f5f9",
                    color: isCredit ? "#16a34a" : "#64748b",
                  }}>
                    {isCredit ? "Credit" : "Debit"}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* ── Bottom nav (visual) ── */}
      <div style={{
        position: "fixed", bottom: 0, left: "50%", transform: "translateX(-50%)",
        width: "100%", maxWidth: 430,
        background: "#fff", borderTop: "1.5px solid #f3f4f6",
        display: "flex", padding: "10px 0 20px",
        boxShadow: "0 -4px 20px rgba(0,0,0,.06)",
      }}>
        {[
          { icon: "🏠", label: "Home", active: true },
          { icon: "📊", label: "History", active: false },
          { icon: "💸", label: "Transfer", active: false },
          { icon: "💳", label: "Cards", active: false },
          { icon: "⋯", label: "More", active: false },
        ].map((n) => (
          <button
            key={n.label}
            style={{
              flex: 1, display: "flex", flexDirection: "column", alignItems: "center", gap: 3,
              background: "none", border: "none", cursor: "pointer",
              padding: "4px 0",
            }}
          >
            <span style={{ fontSize: 18 }}>{n.icon}</span>
            <span style={{
              fontSize: 10, fontWeight: n.active ? 700 : 500,
              color: n.active ? BRAND.primary : "#9ca3af",
            }}>
              {n.label}
            </span>
            {n.active && (
              <div style={{ width: 4, height: 4, borderRadius: "50%", background: BRAND.primary, marginTop: 1 }} />
            )}
          </button>
        ))}
      </div>
    </div>
  );
}
