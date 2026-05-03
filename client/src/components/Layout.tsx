import { Link, useLocation } from "wouter";
import { useAuth } from "@/hooks/use-auth";
import {
  LayoutDashboard,
  Receipt,
  CreditCard,
  LogOut,
  UserCircle,
  Menu,
  Smartphone,
  Wifi,
  Zap,
  Tv,
  PlusCircle,
  HeadphonesIcon,
  Bell,
  ChevronDown,
  ShieldCheck,
  Settings,
  Home,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useState } from "react";
import { Sheet, SheetContent, SheetTrigger } from "@/components/ui/sheet";
import { Logo } from "./Logo";
import { ThemeToggle } from "./ThemeToggle";

const navItems = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { href: "/airtime", label: "Airtime", icon: Smartphone },
  { href: "/data", label: "Data Bundles", icon: Wifi },
  { href: "/electricity", label: "Electricity", icon: Zap },
  { href: "/cable", label: "Cable TV", icon: Tv },
  { href: "/transactions", label: "Transactions", icon: Receipt },
  { href: "/subscriptions", label: "Subscriptions", icon: CreditCard },
  { href: "/support", label: "Support", icon: HeadphonesIcon },
  { href: "/profile", label: "Profile", icon: Settings },
];

const publicNavItems = [
  { href: "/", label: "Home", icon: Home },
  { href: "/login", label: "Login", icon: UserCircle },
  { href: "/signup", label: "Create Account", icon: PlusCircle },
  { href: "/privacy", label: "Privacy", icon: ShieldCheck },
  { href: "/terms", label: "Terms", icon: CreditCard },
  { href: "/support", label: "Support", icon: HeadphonesIcon },
];

function NavContent({ onClose }: { onClose?: () => void }) {
  const { user, logout } = useAuth();
  const [location] = useLocation();
  const isAuthed = !!user;
  const items = isAuthed ? navItems : publicNavItems;

  return (
    <div className="flex flex-col h-full bg-card">
      {/* Logo area */}
      <div className="px-6 pt-6 pb-4 border-b border-border/50">
        <Logo />
      </div>

      {/* Nav links */}
      <div className="flex-1 overflow-y-auto px-3 py-4 space-y-1">
        {items.map((item) => {
          const isActive = location === item.href;
          return (
            <Link key={item.href} href={item.href}>
              <div
                onClick={onClose}
                data-testid={`nav-${item.label.toLowerCase().replace(/\s/g, "-")}`}
                className={`
                  flex items-center gap-3 px-4 py-3 rounded-xl cursor-pointer transition-all duration-200 group
                  ${isActive
                    ? "bg-primary text-primary-foreground shadow-lg shadow-primary/20"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground"
                  }
                `}
              >
                <item.icon className={`w-5 h-5 flex-shrink-0 ${isActive ? "text-primary-foreground" : "text-muted-foreground group-hover:text-foreground"}`} />
                <span className="font-medium text-sm">{item.label}</span>
                {isActive && <div className="ml-auto w-1.5 h-1.5 rounded-full bg-primary-foreground/60" />}
              </div>
            </Link>
          );
        })}

        {/* Admin link — only visible to admins */}
        {isAuthed && (user?.isAdmin || user?.isSuperAdmin) && (
          <Link href="/admin">
            <div
              onClick={onClose}
              data-testid="nav-admin"
              className={`
                flex items-center gap-3 px-4 py-3 rounded-xl cursor-pointer transition-all duration-200 group mt-2 border border-dashed
                ${location === "/admin"
                  ? "bg-primary text-primary-foreground shadow-lg shadow-primary/20 border-transparent"
                  : "text-primary border-primary/30 hover:bg-primary/10"
                }
              `}
            >
              <ShieldCheck className="w-5 h-5 flex-shrink-0" />
              <span className="font-semibold text-sm">Admin Panel</span>
            </div>
          </Link>
        )}
      </div>

      {/* User profile + logout */}
      <div className="px-3 py-4 border-t border-border/50 space-y-3">
        <div className="flex items-center justify-between px-2">
          <ThemeToggle />
          {isAuthed ? (
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground hover:text-destructive hover:bg-destructive/10 gap-2 text-xs"
              onClick={() => logout()}
              data-testid="button-logout"
            >
              <LogOut className="w-4 h-4" />
              Sign out
            </Button>
          ) : null}
        </div>

        {isAuthed ? (
          <div className="flex items-center gap-3 p-3 rounded-xl bg-muted/50 border border-border/50">
            {user?.profileImageUrl ? (
              <img src={user.profileImageUrl} alt="Profile" className="w-9 h-9 rounded-full object-cover ring-2 ring-primary/20" />
            ) : (
              <div className="w-9 h-9 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white font-bold text-sm">
                {(user?.firstName?.[0] || "U").toUpperCase()}
              </div>
            )}
            <div className="flex-1 min-w-0">
              <p className="font-semibold text-sm truncate">{user?.firstName || "User"}</p>
              <p className="text-xs text-muted-foreground truncate">{user?.email || "account"}</p>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function Layout({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const [location] = useLocation();
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);

  const currentPage = navItems.find((n) => n.href === location)?.label || publicNavItems.find((n) => n.href === location)?.label || "Dashboard";
  const isAuthed = !!user;

  return (
    <div className="min-h-screen bg-muted/20 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex flex-col w-64 bg-card border-r border-border h-screen sticky top-0 shrink-0">
        <NavContent />
      </aside>

      <div className="flex-1 flex flex-col min-w-0">
        {/* Top bar */}
        <header className="sticky top-0 z-40 bg-card/80 backdrop-blur-md border-b border-border/60 px-4 lg:px-8 h-16 flex items-center justify-between">
          {/* Mobile: logo + hamburger */}
          <div className="flex items-center gap-3 lg:hidden">
            <Sheet open={isMobileMenuOpen} onOpenChange={setIsMobileMenuOpen}>
              <SheetTrigger asChild>
                <Button variant="ghost" size="icon" className="rounded-xl" data-testid="button-mobile-menu">
                  <Menu className="w-5 h-5" />
                </Button>
              </SheetTrigger>
              <SheetContent side="left" className="p-0 w-72 border-r border-border">
                <NavContent onClose={() => setIsMobileMenuOpen(false)} />
              </SheetContent>
            </Sheet>
            <Logo />
          </div>

          {/* Desktop: page title */}
          <div className="hidden lg:block">
            <h2 className="font-bold text-lg text-foreground">{currentPage}</h2>
          </div>

          {/* Right: actions */}
          <div className="flex items-center gap-2">
            <ThemeToggle />
            <Button variant="ghost" size="icon" className="rounded-xl" data-testid="button-notifications">
              <Bell className="w-5 h-5" />
            </Button>
            <div className="hidden lg:flex items-center gap-2 pl-2 border-l border-border/60">
              {user?.profileImageUrl ? (
                <img src={user.profileImageUrl} alt="Profile" className="w-8 h-8 rounded-full object-cover ring-2 ring-primary/20" />
              ) : (
                <div className="w-8 h-8 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white font-bold text-xs">
                  {(user?.firstName?.[0] || "U").toUpperCase()}
                </div>
              )}
              <span className="text-sm font-medium">{user?.firstName || "User"}</span>
            </div>
          </div>
        </header>

        {/* Page content */}
        <main className="flex-1 p-4 lg:p-8">
          {children}
        </main>
      </div>

    </div>
  );
}
