// A label as wide as its longest word: the others lie hidden in the same cell, so a new choice never moves the row
// (the transport's menu buttons: safe zones, the phone view, the playback quality).
export function Stack({ words, word }: { words: string[]; word: string }) {
  return (
    <span className="lbl tr-stack">
      {[...new Set(words)].map((w) => (
        <span key={w} className={w === word ? undefined : 'ghost'} aria-hidden={w === word ? undefined : true}>
          {w}
        </span>
      ))}
    </span>
  );
}
