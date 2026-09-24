const QUOTE_MARKERS: RegExp[] = [
  /^\s*On\s.{0,200}?\bwrote:\s*$/im,
  /^\s*>?\s*On\s.{0,200}?,\s*at\s.{0,80}?\bwrote:\s*$/im,
  /^\s*-{2,}\s*Original Message\s*-{2,}\s*$/im,
  /^\s*_{5,}\s*$/m,
  /^\s*From:\s.+$/im,
  /^\s*Sent from my \w+/im,
  /^\s*#{2,}\s*Reply above this line\s*#{2,}\s*$/im,
];

export function stripQuotedReply(raw: string): string {
  const text = String(raw ?? "").replace(/\r\n/g, "\n");
  if (!text.trim()) return "";

  let cut = text.length;
  for (const marker of QUOTE_MARKERS) {
    const match = marker.exec(text);
    if (match && match.index < cut) cut = match.index;
  }

  let body = text.slice(0, cut);

  const lines = body.split("\n");
  while (lines.length && (lines[lines.length - 1].trim() === "" || /^\s*>/.test(lines[lines.length - 1]))) {
    lines.pop();
  }
  body = lines.join("\n").trim();

  return body || text.trim();
}
