import type { CSSProperties, ReactNode } from "react";
import { navigate } from "../hooks";

export function Card({
  children,
  className = "",
  title,
  action,
}: {
  children: ReactNode;
  className?: string;
  title?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section className={`card ${className}`}>
      {(title || action) && (
        <header className="card-head">
          {title && <h2>{title}</h2>}
          {action && <div className="card-action">{action}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function Stat({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  tone?: string;
}) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <strong className={`stat-value ${tone ?? ""}`}>{value}</strong>
      {hint && <span className="stat-hint">{hint}</span>}
    </div>
  );
}

export function Badge({
  children,
  tone = "neutral",
  title,
}: {
  children: ReactNode;
  tone?: string;
  title?: string;
}) {
  return (
    <span className={`badge badge-${tone}`} title={title}>
      {children}
    </span>
  );
}

export function CpuBadge({ cpu }: { cpu: string }) {
  const label: Record<string, string> = {
    native: "CPU native",
    small: "CPU small",
    experimental: "CPU experimental",
    "not-feasible": "no CPU path",
  };
  const tone: Record<string, string> = {
    native: "good",
    small: "ok",
    experimental: "warn",
    "not-feasible": "bad",
  };
  return <Badge tone={tone[cpu] ?? "neutral"}>{label[cpu] ?? cpu}</Badge>;
}

export function StatusBadge({ status }: { status: string }) {
  const tone: Record<string, string> = {
    done: "good",
    running: "accent",
    queued: "neutral",
    failed: "bad",
    cancelled: "warn",
    ready: "ok",
    pending: "neutral",
  };
  return (
    <span className={`status status-${tone[status] ?? "neutral"}`}>
      <span className="status-dot" />
      {status}
    </span>
  );
}

export function Button({
  children,
  onClick,
  href,
  variant = "default",
  disabled,
  title,
  type = "button",
}: {
  children: ReactNode;
  onClick?: () => void;
  href?: string;
  variant?: "default" | "primary" | "ghost" | "danger";
  disabled?: boolean;
  title?: string;
  type?: "button" | "submit";
}) {
  const className = `button button-${variant}`;
  if (href) {
    return (
      <a className={className} href={href} title={title}>
        {children}
      </a>
    );
  }
  if (href === "" && onClick === undefined) return null;
  return (
    <button
      type={type}
      className={className}
      onClick={onClick}
      disabled={disabled}
      title={title}
    >
      {children}
    </button>
  );
}

export function LinkButton({
  to,
  children,
  variant = "default",
}: {
  to: string;
  children: ReactNode;
  variant?: "default" | "primary" | "ghost" | "danger";
}) {
  return (
    <button
      type="button"
      className={`button button-${variant}`}
      onClick={() => navigate(to)}
    >
      {children}
    </button>
  );
}

export function Progress({
  value,
  max,
  label,
}: {
  value: number;
  max: number;
  label?: string;
}) {
  const ratio = max <= 0 ? 0 : Math.min(1, Math.max(0, value / max));
  return (
    <div className="progress-wrap">
      <div className="progress">
        <span style={{ width: `${ratio * 100}%` }} />
      </div>
      {label && <span className="progress-label">{label}</span>}
    </div>
  );
}

export function Empty({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      <div className="empty-mark">∅</div>
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

export function ErrorBox({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div className="error-box" role="alert">
      <strong>Request failed</strong>
      <span>{message}</span>
    </div>
  );
}

export function Loading({ label = "Loading" }: { label?: string }) {
  return (
    <div className="loading">
      <span className="spinner" />
      {label}
    </div>
  );
}

export function Tabs<T extends string>({
  tabs,
  active,
  onChange,
}: {
  tabs: Array<{ id: T; label: string; count?: number }>;
  active: T;
  onChange: (id: T) => void;
}) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={tab.id === active}
          className={tab.id === active ? "tab active" : "tab"}
          onClick={() => onChange(tab.id)}
        >
          {tab.label}
          {tab.count !== undefined && <span>{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function Meter({
  value,
  label,
  tone = "accent",
}: {
  value: number | null;
  label?: string;
  tone?: string;
}) {
  const width = value === null ? 0 : Math.max(0, Math.min(1, value)) * 100;
  const style: CSSProperties = { width: `${width}%` };
  return (
    <div className={`meter meter-${tone}`}>
      <span style={style} />
      {label && <em>{label}</em>}
    </div>
  );
}

export function KeyValue({
  items,
}: {
  items: Array<{ label: string; value: ReactNode }>;
}) {
  return (
    <dl className="key-value">
      {items.map((item) => (
        <div key={item.label}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}
