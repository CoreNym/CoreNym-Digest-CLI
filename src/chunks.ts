import { clean, signal } from './runtime.ts';
import type { Source } from './types.ts';

interface Fragment {
  id: number;
  date: string | null;
  offset: number;
  text: string;
}

// Measure the contents of a JSON string without repeatedly encoding a large note.
// clean() leaves only tab and LF among the ASCII controls.
function fit(text: string, start: number, space: number) {
  let end = start, lineBreak = start;
  while (end < text.length) {
    const cp = text.codePointAt(end)!;
    const width = cp > 0xffff ? 2 : 1;
    if (cp === 34 || cp === 92 || cp === 9 || cp === 10) space -= 2;
    else if (cp >= 0xd800 && cp <= 0xdfff) space -= 6; // escaped lone surrogate
    else space -= width;
    if (space < 0) break;
    end += width;
    if (cp === 10) lineBreak = end;
  }
  // Prefer complete lines unless doing so would waste over a quarter of the fragment.
  if (end < text.length && lineBreak - start >= (end - start) * 0.75) end = lineBreak;
  return { end, space };
}

// Budget excludes the instructions and the JSON envelope with an empty sources array.
export function chunks(sources: Source[], budget: number) {
  const batches: Fragment[][] = [];
  let batch: Fragment[] = [];
  let remaining = budget, filtered = false;
  for (const [index, source] of sources.entries()) {
    signal.throwIfAborted();
    const text = clean(source.text.replace(/\r\n?/g, '\n'));
    if (text !== source.text) filtered = true;
    let offset = 0;
    // Include even a zero-length note with its original ID and date.
    while (true) {
      const fragment = { id: index + 1, date: source.date, offset, text: '' };
      const overhead = JSON.stringify(fragment).length;
      if (budget < overhead + 128) throw new Error('上下文不足，请缩短模板或增大 maxChars。');
      const { end, space } = fit(text, offset, remaining - overhead - (batch.length ? 1 : 0));
      // Keep whole notes together and limit how many distinct IDs one summary must track.
      if (!batch.length || (end === text.length && space >= 0 && batch.length < 64)) {
        fragment.text = text.slice(offset, end);
        batch.push(fragment);
        if (end === text.length) {
          remaining = space;
          break;
        }
        offset = end;
      }
      batches.push(batch);
      batch = [];
      remaining = budget;
    }
  }
  if (batch.length) batches.push(batch);
  return { batches, filtered };
}
