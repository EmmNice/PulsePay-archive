export function toPlainText(reply: string): string {
  return (
    reply
      .replace(/```[a-zA-Z0-9]*\n?([\s\S]*?)```/g, "$1")
      .replace(/\*\*\*(.+?)\*\*\*/g, "$1")
      .replace(/\*\*(.+?)\*\*/g, "$1")
      .replace(/___(.+?)___/g, "$1")
      .replace(/__(.+?)__/g, "$1")
      .replace(/(^|[\s(])\*(?!\s)(.+?)\*(?=$|[\s.,;:!?)])/g, "$1$2")
      .replace(/(^|[\s(])_(?!\s)(.+?)_(?=$|[\s.,;:!?)])/g, "$1$2")
      .replace(/`([^`\n]+)`/g, "$1")
      .replace(/^\s{0,3}#{1,6}\s+/gm, "")
      .replace(/^(\s*)[-*+]\s+/gm, "$1• ")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, label: string, url: string) =>
        label.includes(url) ? label : `${label} (${url})`,
      )
      .replace(/^\s*\|?[\s:|-]{6,}\|?\s*$/gm, "")
      .replace(/\*/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}
