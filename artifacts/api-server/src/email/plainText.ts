const BLOCK_TAGS =
  "address|article|aside|blockquote|div|dl|dd|dt|fieldset|figcaption|figure|footer|form|h1|h2|h3|h4|h5|h6|header|hr|li|main|nav|ol|p|pre|section|table|tfoot|ul";

function decodeEntities(value: string): string {
  return value
    .replace(/&#8204;/g, "")
    .replace(/&zwnj;/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&middot;/g, "\u00b7")
    .replace(/&ndash;/g, "\u2013")
    .replace(/&mdash;/g, "\u2014")
    .replace(/&bull;/g, "\u2022")
    .replace(/&hellip;/g, "\u2026")
    .replace(/&copy;/g, "\u00a9")
    .replace(/&rsquo;/g, "\u2019")
    .replace(/&lsquo;/g, "\u2018")
    .replace(/&ldquo;/g, "\u201c")
    .replace(/&rdquo;/g, "\u201d")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, "&");
}

function safeCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return "";
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

function inlineCellText(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function flattenRows(html: string): string {
  let out = html;
  for (let pass = 0; pass < 40; pass++) {
    const before = out;
    out = out.replace(/<tr\b[^>]*>((?:(?!<tr\b)[\s\S])*?)<\/tr>/gi, (_m, body: string) => {
      const raw = [...String(body).matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => m[1] ?? "");
      const cells = raw.map(inlineCellText).filter((c) => c.length > 0);
      if (cells.length === 0) return "\n";
      if (raw.length === 1) return `\n${raw[0]}\n`;
      if (cells.length === 1) return `\n${cells[0]}\n`;
      if (cells.length === 2) return `\n${cells[0]}: ${cells[1]}\n`;
      return `\n${cells.join(" \u00b7 ")}\n`;
    });
    if (out === before) break;
  }
  return out;
}

export function htmlToPlainText(html: string): string {
  let text = String(html ?? "");

  text = text.replace(/<div[^>]*display:none[^>]*>[\s\S]*?<\/div>/gi, "");

  text = text.replace(/<!--\[if[\s\S]*?<!\[endif\]-->/gi, "");
  text = text.replace(/<!--[\s\S]*?-->/g, "");

  text = text.replace(/<head\b[\s\S]*?<\/head>/gi, "");
  text = text.replace(/<style\b[\s\S]*?<\/style>/gi, "");
  text = text.replace(/<script\b[\s\S]*?<\/script>/gi, "");

  text = text.replace(
    /<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href: string, label: string) => {
      const shown = inlineCellText(label);
      const target = String(href).trim();
      if (!target || target.startsWith("#")) return shown;
      const bare = target.replace(/^mailto:/i, "");
      if (shown.toLowerCase() === bare.toLowerCase()) return shown;
      if (/^mailto:/i.test(target)) return `${shown} (${bare})`;
      return `${shown}: ${target}`;
    },
  );

  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = flattenRows(text);

  text = text.replace(new RegExp(`</?(?:${BLOCK_TAGS})\\b[^>]*>`, "gi"), "\n");
  text = text.replace(/<[^>]+>/g, "");

  text = decodeEntities(text);

  text = text
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return text;
}
