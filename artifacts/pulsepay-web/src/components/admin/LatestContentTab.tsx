import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ImagePlus, Loader2, Pencil, Plus, Trash2, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { API_BASE, apiRequest, queryClient } from "@/lib/queryClient";

/*
 * "The Latest": the swipeable cards under the promo banner on the customer home screen
 * (api-server/src/content/homeContent.ts). Each card is an image, a headline, one line of text and
 * an optional tap-through, shown in the order set here, between optional start and end times.
 */

export interface LatestItem {
  id: number;
  title: string;
  body: string;
  imageId: string | null;
  imageUrl: string | null;
  bgColor: string;
  textColor: string;
  ctaType: "none" | "screen" | "url";
  ctaText: string | null;
  ctaDestination: string | null;
  ctaUrl: string | null;
  sortOrder: number;
  startsAt: string | null;
  endsAt: string | null;
  isActive: boolean;
  live?: boolean;
  createdBy: string | null;
  updatedBy: string | null;
  updatedAt: string | null;
}

interface Draft {
  id: number | null;
  title: string;
  body: string;
  imageId: string | null;
  imagePreview: string | null;
  bgColor: string;
  textColor: string;
  ctaType: "none" | "screen" | "url";
  ctaText: string;
  ctaDestination: string;
  ctaUrl: string;
  startsAt: string;
  endsAt: string;
  isActive: boolean;
}

const EMPTY: Draft = {
  id: null, title: "", body: "", imageId: null, imagePreview: null, bgColor: "#111827", textColor: "#ffffff",
  ctaType: "none", ctaText: "", ctaDestination: "", ctaUrl: "", startsAt: "", endsAt: "", isActive: true,
};

const toLocalInput = (iso: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export const contentImageSrc = (url: string | null) => (url ? `${API_BASE}${url}` : null);

async function compressImage(file: File, maxWidth = 1200, quality = 0.85): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("That file could not be read as an image."));
      i.src = url;
    });
    const ratio = Math.min(1, maxWidth / img.width);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.width * ratio));
    canvas.height = Math.max(1, Math.round(img.height * ratio));
    canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", quality);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function LatestContentTab() {
  const { toast } = useToast();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [uploading, setUploading] = useState(false);

  const list = useQuery<{ items: LatestItem[]; maxLive: number }>({
    queryKey: ["/api/admin/content/latest"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/content/latest")).json(),
  });
  const destinations = useQuery<{ destinations: Array<{ id: string; label: string; group: string }> }>({
    queryKey: ["/api/admin/banner-destinations"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/banner-destinations")).json(),
    staleTime: 60 * 60 * 1000,
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["/api/admin/content/latest"] });

  const save = useMutation({
    mutationFn: async (d: Draft) => {
      const body = {
        title: d.title, body: d.body, imageId: d.imageId, bgColor: d.bgColor, textColor: d.textColor,
        ctaType: d.ctaType, ctaText: d.ctaText || null,
        ctaDestination: d.ctaType === "screen" ? d.ctaDestination : null,
        ctaUrl: d.ctaType === "url" ? d.ctaUrl : null,
        startsAt: d.startsAt ? new Date(d.startsAt).toISOString() : null,
        endsAt: d.endsAt ? new Date(d.endsAt).toISOString() : null,
        isActive: d.isActive,
      };
      const r = d.id
        ? await apiRequest("PATCH", `/api/admin/content/latest/${d.id}`, body)
        : await apiRequest("POST", "/api/admin/content/latest", body);
      return r.json();
    },
    onSuccess: () => { setDraft(null); refresh(); toast({ title: "Saved", description: "Customers see it within about a minute." }); },
    onError: (e: any) => toast({ title: "Not saved", description: e.message, variant: "destructive" }),
  });

  const remove = useMutation({
    mutationFn: async (id: number) => (await apiRequest("DELETE", `/api/admin/content/latest/${id}`)).json(),
    onSuccess: () => { refresh(); toast({ title: "Deleted" }); },
    onError: (e: any) => toast({ title: "Not deleted", description: e.message, variant: "destructive" }),
  });

  const reorder = useMutation({
    mutationFn: async (ids: number[]) => (await apiRequest("POST", "/api/admin/content/latest/reorder", { ids })).json(),
    onSuccess: () => refresh(),
    onError: (e: any) => toast({ title: "Order not changed", description: e.message, variant: "destructive" }),
  });

  const items = list.data?.items ?? [];
  const move = (idx: number, dir: -1 | 1) => {
    const ids = items.map((i) => i.id);
    const j = idx + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[idx], ids[j]] = [ids[j], ids[idx]];
    reorder.mutate(ids);
  };

  const onFile = async (file: File | undefined) => {
    if (!file || !draft) return;
    setUploading(true);
    try {
      const dataUrl = await compressImage(file);
      const r = await apiRequest("POST", "/api/admin/content/images", { dataUrl });
      const out = await r.json();
      setDraft((d) => (d ? { ...d, imageId: out.id, imagePreview: dataUrl } : d));
    } catch (e: any) {
      toast({ title: "Image not uploaded", description: e.message, variant: "destructive" });
    } finally {
      setUploading(false);
    }
  };

  useEffect(() => {
    if (draft && draft.ctaType === "screen" && !draft.ctaDestination && destinations.data?.destinations[0]) {
      setDraft({ ...draft, ctaDestination: destinations.data.destinations[0].id });
    }
  }, [draft, destinations.data]);

  return (
    <div className="bg-card border border-border/60 rounded-2xl overflow-hidden" data-testid="latest-content-tab">
      <div className="px-5 py-4 border-b border-border/50 flex items-center gap-3">
        <div className="flex-1">
          <h3 className="font-bold">The Latest</h3>
          <p className="text-xs text-muted-foreground">
            Swipeable cards under the promo banner on the customer home screen (app and web). Up to {list.data?.maxLive ?? 12} live at once, in this order.
          </p>
        </div>
        <Button size="sm" onClick={() => setDraft({ ...EMPTY })} className="gap-1.5" data-testid="button-latest-new">
          <Plus className="w-3.5 h-3.5" /> New card
        </Button>
      </div>

      {draft && (
        <div className="p-5 border-b border-border/50 grid gap-5 md:grid-cols-[1fr_280px]" data-testid="latest-editor">
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <p className="font-semibold text-sm">{draft.id ? "Edit card" : "New card"}</p>
              <button onClick={() => setDraft(null)} className="text-muted-foreground hover:text-foreground"><X className="w-4 h-4" /></button>
            </div>
            <Input placeholder="Headline (required)" maxLength={80} value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} data-testid="input-latest-title" />
            <Input placeholder="One line of text" maxLength={200} value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} data-testid="input-latest-body" />
            <label className="flex items-center gap-2 text-xs font-semibold text-primary cursor-pointer">
              {uploading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ImagePlus className="w-3.5 h-3.5" />}
              {draft.imageId ? "Replace image" : "Add image"} (JPEG, PNG or WebP; landscape works best)
              <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(e) => void onFile(e.target.files?.[0])} data-testid="input-latest-image" />
            </label>
            {draft.imageId && (
              <button className="text-micro text-muted-foreground underline" onClick={() => setDraft({ ...draft, imageId: null, imagePreview: null })}>Remove image</button>
            )}
            <div className="flex gap-3 text-xs items-center">
              <label className="flex items-center gap-1.5">Background <input type="color" value={draft.bgColor} onChange={(e) => setDraft({ ...draft, bgColor: e.target.value })} /></label>
              <label className="flex items-center gap-1.5">Text <input type="color" value={draft.textColor} onChange={(e) => setDraft({ ...draft, textColor: e.target.value })} /></label>
            </div>
            <div className="grid grid-cols-3 gap-2">
              {(["none", "screen", "url"] as const).map((t) => (
                <button
                  key={t}
                  onClick={() => setDraft({ ...draft, ctaType: t })}
                  className={`text-xs rounded-lg border px-2 py-1.5 ${draft.ctaType === t ? "border-primary bg-primary/10 font-semibold" : "border-border"}`}
                >
                  {t === "none" ? "No tap action" : t === "screen" ? "Open a screen" : "Open a link"}
                </button>
              ))}
            </div>
            {draft.ctaType === "screen" && (
              <select
                value={draft.ctaDestination}
                onChange={(e) => setDraft({ ...draft, ctaDestination: e.target.value })}
                className="w-full h-9 rounded-lg border border-input bg-background px-3 text-sm"
              >
                {(destinations.data?.destinations ?? []).map((d) => <option key={d.id} value={d.id}>{d.group} · {d.label}</option>)}
              </select>
            )}
            {draft.ctaType === "url" && (
              <Input placeholder="https://…" value={draft.ctaUrl} onChange={(e) => setDraft({ ...draft, ctaUrl: e.target.value })} />
            )}
            {draft.ctaType !== "none" && (
              <Input placeholder="Button text (optional, e.g. Learn more)" maxLength={30} value={draft.ctaText} onChange={(e) => setDraft({ ...draft, ctaText: e.target.value })} />
            )}
            <div className="grid grid-cols-2 gap-2 text-xs">
              <label className="space-y-1"><span className="text-muted-foreground">Show from (optional)</span>
                <Input type="datetime-local" value={draft.startsAt} onChange={(e) => setDraft({ ...draft, startsAt: e.target.value })} />
              </label>
              <label className="space-y-1"><span className="text-muted-foreground">Until (optional)</span>
                <Input type="datetime-local" value={draft.endsAt} onChange={(e) => setDraft({ ...draft, endsAt: e.target.value })} />
              </label>
            </div>
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={draft.isActive} onChange={(e) => setDraft({ ...draft, isActive: e.target.checked })} />
              Published (untick to keep it as a draft)
            </label>
            <Button size="sm" disabled={!draft.title.trim() || save.isPending || uploading} onClick={() => save.mutate(draft)} data-testid="button-latest-save">
              {save.isPending ? "Saving…" : draft.id ? "Save changes" : "Publish"}
            </Button>
          </div>
          <div>
            <p className="text-micro font-bold text-muted-foreground uppercase mb-2">Preview</p>
            <LatestCardPreview
              title={draft.title || "Headline"}
              body={draft.body}
              image={draft.imagePreview}
              bgColor={draft.bgColor}
              textColor={draft.textColor}
              ctaText={draft.ctaType !== "none" ? draft.ctaText || "Learn more" : null}
            />
          </div>
        </div>
      )}

      {list.isLoading ? (
        <div className="p-5"><Skeleton className="h-24 rounded-xl" /></div>
      ) : list.isError ? (
        <p className="p-5 text-sm text-destructive">{(list.error as Error).message}</p>
      ) : items.length === 0 ? (
        <p className="p-8 text-center text-sm text-muted-foreground">Nothing posted yet. Customers see no "The Latest" section until you publish a card.</p>
      ) : (
        <div className="divide-y divide-border/40">
          {items.map((it, idx) => (
            <div key={it.id} className="p-4 flex items-center gap-4" data-testid={`latest-item-${it.id}`}>
              <div className="w-40 shrink-0">
                <LatestCardPreview title={it.title} body={it.body} image={contentImageSrc(it.imageUrl)} bgColor={it.bgColor} textColor={it.textColor} ctaText={null} compact />
              </div>
              <div className="flex-1 min-w-0">
                <p className="font-semibold text-sm truncate">{it.title}</p>
                <p className="text-micro text-muted-foreground">
                  <span className={it.live ? "text-success font-semibold" : "text-warning font-semibold"}>
                    {it.live ? "Live" : !it.isActive ? "Draft" : it.startsAt && new Date(it.startsAt) > new Date() ? "Scheduled" : "Ended"}
                  </span>
                  {it.startsAt ? ` · from ${new Date(it.startsAt).toLocaleString("en-NG")}` : ""}
                  {it.endsAt ? ` · until ${new Date(it.endsAt).toLocaleString("en-NG")}` : ""}
                  {it.updatedBy ? ` · last changed by ${it.updatedBy}` : ""}
                </p>
              </div>
              <div className="flex items-center gap-1">
                <Button size="icon" variant="ghost" disabled={idx === 0 || reorder.isPending} onClick={() => move(idx, -1)} aria-label="Move up"><ArrowUp className="w-3.5 h-3.5" /></Button>
                <Button size="icon" variant="ghost" disabled={idx === items.length - 1 || reorder.isPending} onClick={() => move(idx, 1)} aria-label="Move down"><ArrowDown className="w-3.5 h-3.5" /></Button>
                <Button
                  size="icon" variant="ghost" aria-label="Edit"
                  onClick={() => setDraft({
                    id: it.id, title: it.title, body: it.body, imageId: it.imageId, imagePreview: contentImageSrc(it.imageUrl),
                    bgColor: it.bgColor, textColor: it.textColor, ctaType: it.ctaType, ctaText: it.ctaText ?? "",
                    ctaDestination: it.ctaDestination ?? "", ctaUrl: it.ctaUrl ?? "", startsAt: toLocalInput(it.startsAt),
                    endsAt: toLocalInput(it.endsAt), isActive: it.isActive,
                  })}
                ><Pencil className="w-3.5 h-3.5" /></Button>
                <Button
                  size="icon" variant="ghost" aria-label="Delete"
                  onClick={() => { if (window.confirm(`Delete "${it.title}"? Customers stop seeing it within a minute.`)) remove.mutate(it.id); }}
                ><Trash2 className="w-3.5 h-3.5 text-destructive" /></Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function LatestCardPreview(props: {
  title: string;
  body: string;
  image: string | null;
  bgColor: string;
  textColor: string;
  ctaText: string | null;
  compact?: boolean;
}) {
  return (
    <div className="rounded-2xl overflow-hidden shadow-e1" style={{ background: props.bgColor, color: props.textColor }}>
      {props.image ? (
        <img src={props.image} alt="" className={`w-full object-cover ${props.compact ? "h-16" : "h-36"}`} />
      ) : (
        <div className={props.compact ? "h-16" : "h-36"} />
      )}
      {!props.compact && (
        <div className="p-3">
          <p className="font-bold text-sm leading-tight">{props.title}</p>
          {props.body && <p className="text-xs opacity-80 mt-1">{props.body}</p>}
          {props.ctaText && <p className="text-xs font-semibold mt-2 underline">{props.ctaText}</p>}
        </div>
      )}
    </div>
  );
}
