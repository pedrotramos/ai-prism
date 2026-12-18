// smooth-stream: splits a streaming markdown text into finished blocks and a live tail (STUB for the RED commit: everything is the tail).
export function splitStableMarkdown(text: string): { frozen: string[]; tail: string } {
  return { frozen: [], tail: text }
}
