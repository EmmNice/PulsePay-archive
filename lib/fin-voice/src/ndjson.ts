/**
 * Reads newline-delimited JSON as it arrives. A line split across two network chunks is held until
 * it is complete; a line that is not valid JSON is skipped rather than ending the conversation.
 */
export class NdjsonDecoder {
  private buffer = "";

  push(chunk: string): unknown[] {
    this.buffer += chunk;
    const out: unknown[] = [];
    let nl = this.buffer.indexOf("\n");
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line) {
        try {
          out.push(JSON.parse(line));
        } catch {
          // A torn or foreign line: ignore it.
        }
      }
      nl = this.buffer.indexOf("\n");
    }
    return out;
  }

  end(): unknown[] {
    const rest = this.buffer.trim();
    this.buffer = "";
    if (!rest) return [];
    try {
      return [JSON.parse(rest)];
    } catch {
      return [];
    }
  }
}
