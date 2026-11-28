import { useId } from "react";

export const PALETTE = [
  "#ff6b3d",
  "#c7f464",
  "#7aa2ff",
  "#f7c948",
  "#b78cff",
  "#4fd1c5",
  "#ff8fb1",
  "#9aa4b2",
];

export interface BarItem {
  label: string;
  value: number | null;
  hint?: string;
  color?: string;
}

export function BarChart({
  items,
  format = (value) => value.toFixed(2),
  max,
}: {
  items: BarItem[];
  format?: (value: number) => string;
  max?: number;
}) {
  const peak = max ?? Math.max(0.0001, ...items.map((item) => item.value ?? 0));
  return (
    <div className="bar-chart">
      {items.map((item, index) => (
        <div className="bar-row" key={`${item.label}-${index}`}>
          <span className="bar-label" title={item.label}>
            {item.label}
          </span>
          <div className="bar-track">
            <span
              className="bar-fill"
              style={{
                width: `${Math.max(0.5, ((item.value ?? 0) / peak) * 100)}%`,
                background: item.color ?? PALETTE[index % PALETTE.length],
              }}
            />
          </div>
          <span className="bar-value">
            {item.value === null ? "—" : format(item.value)}
          </span>
          {item.hint && <span className="bar-hint">{item.hint}</span>}
        </div>
      ))}
    </div>
  );
}

export interface ScatterPoint {
  label: string;
  x: number;
  y: number | null;
  color?: string;
  detail?: string;
  pareto?: boolean;
}

export function ScatterPlot({
  points,
  xLabel = "latency (log scale)",
  yLabel = "quality",
  height = 320,
}: {
  points: ScatterPoint[];
  xLabel?: string;
  yLabel?: string;
  height?: number;
}) {
  const id = useId().replace(/:/g, "");
  const width = 760;
  const padding = { left: 52, right: 24, top: 24, bottom: 44 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const valid = points.filter(
    (point) => Number.isFinite(point.x) && point.y !== null,
  );
  const xValues = valid.map((point) => Math.max(1, point.x));
  const xMin = Math.min(...xValues, 1);
  const xMax = Math.max(...xValues, 10);
  const logMin = Math.log10(xMin);
  const logMax = Math.log10(xMax);
  const span = Math.max(0.2, logMax - logMin);
  const xScale = (value: number) =>
    padding.left +
    ((Math.log10(Math.max(1, value)) - logMin) / span) * plotWidth;
  const yScale = (value: number) =>
    padding.top + (1 - Math.min(1, Math.max(0, value))) * plotHeight;

  const frontier = valid
    .filter((point) => point.pareto)
    .sort((a, b) => a.x - b.x);

  return (
    <div className="chart-wrap">
      <svg
        className="scatter"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`${yLabel} versus ${xLabel}`}
      >
        <defs>
          <pattern id={`grid-${id}`} width="1" height="1" patternUnits="userSpaceOnUse">
            <path d="M 0 0 L 0 0" />
          </pattern>
        </defs>
        {[0, 0.25, 0.5, 0.75, 1].map((tick) => {
          const y = yScale(tick);
          return (
            <g key={tick}>
              <line
                x1={padding.left}
                x2={width - padding.right}
                y1={y}
                y2={y}
                stroke="#262b32"
                strokeDasharray="3 5"
              />
              <text x={padding.left - 10} y={y + 4} textAnchor="end" className="axis">
                {Math.round(tick * 100)}%
              </text>
            </g>
          );
        })}
        {[0, 0.25, 0.5, 0.75, 1].map((tick) => {
          const x = padding.left + tick * plotWidth;
          const value = 10 ** (logMin + tick * span);
          return (
            <text
              key={tick}
              x={x}
              y={height - padding.bottom + 20}
              textAnchor="middle"
              className="axis"
            >
              {formatLatency(value)}
            </text>
          );
        })}
        <line
          x1={padding.left}
          x2={width - padding.right}
          y1={height - padding.bottom}
          y2={height - padding.bottom}
          stroke="#3a414a"
        />
        <line
          x1={padding.left}
          x2={padding.left}
          y1={padding.top}
          y2={height - padding.bottom}
          stroke="#3a414a"
        />
        {frontier.length > 1 && (
          <polyline
            points={frontier.map((point) => `${xScale(point.x)},${yScale(point.y ?? 0)}`).join(" ")}
            fill="none"
            stroke="#c7f464"
            strokeWidth="1.5"
            strokeDasharray="5 5"
            opacity="0.7"
          />
        )}
        {valid.map((point, index) => (
          <g key={`${point.label}-${index}`}>
            <circle
              cx={xScale(point.x)}
              cy={yScale(point.y ?? 0)}
              r={point.pareto ? 7 : 5.5}
              fill={point.color ?? PALETTE[index % PALETTE.length]}
              stroke={point.pareto ? "#0b0c0e" : "none"}
              strokeWidth="2"
            >
              <title>
                {point.label}: {(point.y ?? 0).toFixed(3)} quality · {formatLatency(point.x)}
                {point.detail ? ` · ${point.detail}` : ""}
              </title>
            </circle>
            <text
              x={xScale(point.x) + 9}
              y={yScale(point.y ?? 0) - 8}
              className="point-label"
            >
              {point.label.replace("combo:", "⌁ ")}
            </text>
          </g>
        ))}
        <text
          x={padding.left + plotWidth / 2}
          y={height - 6}
          textAnchor="middle"
          className="axis-title"
        >
          {xLabel}
        </text>
        <text
          x={14}
          y={padding.top + plotHeight / 2}
          textAnchor="middle"
          transform={`rotate(-90 14 ${padding.top + plotHeight / 2})`}
          className="axis-title"
        >
          {yLabel}
        </text>
      </svg>
    </div>
  );
}

function formatLatency(value: number): string {
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  return `${Math.round(value / 60_000)}m`;
}

export function Donut({
  value,
  label,
  sublabel,
}: {
  value: number | null;
  label: string;
  sublabel?: string;
}) {
  const percent = value === null ? 0 : Math.min(1, Math.max(0, value));
  const style = {
    background: `conic-gradient(#ff6b3d ${percent * 360}deg, #22262c 0deg)`,
  };
  return (
    <div className="donut-wrap">
      <div className="donut" style={style}>
        <div>
          <strong>{value === null ? "—" : `${Math.round(percent * 100)}%`}</strong>
          <span>{label}</span>
        </div>
      </div>
      {sublabel && <p>{sublabel}</p>}
    </div>
  );
}

export function Sparkline({
  values,
  color = "#c7f464",
  height = 36,
}: {
  values: number[];
  color?: string;
  height?: number;
}) {
  const width = 140;
  if (values.length === 0) return <div className="sparkline-empty" />;
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  const range = Math.max(0.0001, max - min);
  const points = values
    .map((value, index) => {
      const x = (index / Math.max(1, values.length - 1)) * width;
      const y = height - ((value - min) / range) * (height - 4) - 2;
      return `${x},${y}`;
    })
    .join(" ");
  return (
    <svg className="sparkline" viewBox={`0 0 ${width} ${height}`} height={height}>
      <polyline points={points} fill="none" stroke={color} strokeWidth="2" />
    </svg>
  );
}
