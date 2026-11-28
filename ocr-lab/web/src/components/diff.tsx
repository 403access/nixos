import { useMemo } from "react";

type Op = "same" | "add" | "del";

interface DiffLine {
  op: Op;
  text: string;
  left?: number;
  right?: number;
}

function lcsDiff(reference: string[], hypothesis: string[]): DiffLine[] {
  const n = reference.length;
  const m = hypothesis.length;
  if (n * m > 250_000) {
    return [
      ...reference.map((text, index) => ({ op: "del" as const, text, left: index + 1 })),
      ...hypothesis.map((text, index) => ({ op: "add" as const, text, right: index + 1 })),
    ];
  }
  const table = Array.from({ length: n + 1 }, () =>
    new Uint16Array(m + 1),
  );
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const row = table[i];
      const below = table[i + 1];
      if (!row || !below) continue;
      row[j] =
        reference[i] === hypothesis[j]
          ? (below[j + 1] ?? 0) + 1
          : Math.max(below[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  const output: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (reference[i] === hypothesis[j]) {
      output.push({
        op: "same",
        text: reference[i] ?? "",
        left: i + 1,
        right: j + 1,
      });
      i += 1;
      j += 1;
    } else if ((table[i + 1]?.[j] ?? 0) >= (table[i]?.[j + 1] ?? 0)) {
      output.push({ op: "del", text: reference[i] ?? "", left: i + 1 });
      i += 1;
    } else {
      output.push({ op: "add", text: hypothesis[j] ?? "", right: j + 1 });
      j += 1;
    }
  }
  while (i < n) {
    output.push({ op: "del", text: reference[i] ?? "", left: i + 1 });
    i += 1;
  }
  while (j < m) {
    output.push({ op: "add", text: hypothesis[j] ?? "", right: j + 1 });
    j += 1;
  }
  return output;
}

export function DiffView({
  reference,
  hypothesis,
}: {
  reference: string | null;
  hypothesis: string;
}) {
  const lines = useMemo(() => {
    const left = (reference ?? "").replace(/\r\n?/g, "\n").split("\n").slice(0, 500);
    const right = hypothesis.replace(/\r\n?/g, "\n").split("\n").slice(0, 500);
    return lcsDiff(left, right);
  }, [reference, hypothesis]);

  if (reference === null) {
    return (
      <div className="diff-empty">
        No reference for this page. The output is shown without a diff.
      </div>
    );
  }

  return (
    <div className="diff" role="table" aria-label="Reference and output diff">
      {lines.map((line, index) => (
        <div className={`diff-line diff-${line.op}`} key={index}>
          <span className="diff-gutter">{line.left ?? ""}</span>
          <span className="diff-gutter">{line.right ?? ""}</span>
          <span className="diff-sign">
            {line.op === "add" ? "+" : line.op === "del" ? "−" : " "}
          </span>
          <code>{line.text.length === 0 ? " " : line.text}</code>
        </div>
      ))}
      {(reference.split("\n").length > 500 || hypothesis.split("\n").length > 500) && (
        <div className="diff-truncated">Diff truncated at 500 lines.</div>
      )}
    </div>
  );
}
