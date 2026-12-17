import { useEffect, useMemo, useState } from "react";

import { LineChart, type ChartSeries } from "../chart";
import {
  Card,
  EmptyState,
  ErrorBanner,
  MetricTile,
  Spinner,
  StatusBadge,
  formatBytes,
  formatPreciseTimestamp,
  formatTimestamp,
  formatUptime,
  type Tone,
} from "../components";
import { useNixOSControl } from "../store";
import type { MailEvent, MailInsight } from "../types";

const WINDOWS = [
  { value: 6, label: "6 hours" },
  { value: 24, label: "24 hours" },
  { value: 72, label: "3 days" },
  { value: 168, label: "7 days" },
];

type EventFilter = "all" | "sent" | "deferred" | "bounced" | "rejected";

function statusTone(status: string): Tone {
  switch (status) {
    case "sent":
      return "good";
    case "deferred":
      return "warn";
    case "bounced":
      return "bad";
    case "rejected":
      return "accent";
    default:
      return "muted";
  }
}

function insightTone(tone: string): Tone {
  if (
    tone === "good" ||
    tone === "warn" ||
    tone === "bad" ||
    tone === "accent" ||
    tone === "muted"
  ) {
    return tone;
  }
  return "muted";
}

function ageLabel(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "just now";
  }
  return formatUptime(seconds);
}

function eventMatches(event: MailEvent, query: string): boolean {
  if (!query) {
    return true;
  }
  const haystack = [
    event.queue_id,
    event.sender,
    event.recipient,
    event.recipient_domain,
    event.relay,
    event.dsn,
    event.detail,
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(query);
}

export default function MailRelayView() {
  const { mailRelay, loading, error, loadMailRelay } = useNixOSControl();
  const [hours, setHours] = useState(24);
  const [filter, setFilter] = useState<EventFilter>("all");
  const [search, setSearch] = useState("");

  useEffect(() => {
    void loadMailRelay(hours);
  }, [hours, loadMailRelay]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      void loadMailRelay(hours);
    }, 15_000);
    return () => window.clearInterval(interval);
  }, [hours, loadMailRelay]);

  const events = mailRelay?.events ?? [];
  const filteredEvents = useMemo(() => {
    const query = search.trim().toLowerCase();
    return events.filter(
      (event) =>
        (filter === "all" || event.status === filter) &&
        eventMatches(event, query),
    );
  }, [events, filter, search]);

  if (!mailRelay && loading.mail) {
    return <Spinner label="Loading mail relay…" />;
  }

  if (!mailRelay) {
    return (
      <>
        {error ? <ErrorBanner message={error} /> : null}
        <EmptyState
          icon="✉"
          title="No mail relay data yet"
          description="Check the connection and refresh, or enable myMailRelay on the host."
          action={
            <button
              type="button"
              className="button primary"
              onClick={() => void loadMailRelay(hours)}
            >
              Refresh
            </button>
          }
        />
      </>
    );
  }

  const { summary, analysis, queue, service_state: serviceState } = mailRelay;
  const chartSeries: ChartSeries[] = [
    {
      label: "Sent",
      color: "#36d399",
      values: analysis.hourly.map((bucket) => bucket.sent),
    },
    {
      label: "Deferred",
      color: "#fbbf24",
      values: analysis.hourly.map((bucket) => bucket.deferred),
    },
    {
      label: "Bounced",
      color: "#ff6b6b",
      values: analysis.hourly.map((bucket) => bucket.bounced),
    },
    {
      label: "Rejected",
      color: "#c084fc",
      values: analysis.hourly.map((bucket) => bucket.rejected),
    },
  ];
  const chartLabels = analysis.hourly.map((bucket) => bucket.hour);
  const visibleEvents = filteredEvents.slice(0, 300);

  function downloadReport() {
    if (!mailRelay) {
      return;
    }
    const blob = new Blob([JSON.stringify(mailRelay, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `mail-relay-report-${new Date()
      .toISOString()
      .replaceAll(":", "-")}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="view-stack">
      {error ? <ErrorBanner message={error} /> : null}

      <div className="toolbar-row">
        <label className="inline-field">
          Report window
          <select
            className="select"
            value={hours}
            onChange={(event) => setHours(Number(event.target.value))}
          >
            {WINDOWS.map((window) => (
              <option value={window.value} key={window.value}>
                {window.label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="button ghost"
          onClick={downloadReport}
        >
          Export report
        </button>
        <button
          type="button"
          className="button ghost"
          onClick={() => void loadMailRelay(hours)}
        >
          Reload
        </button>
        <span className="toolbar-count">
          Generated {formatTimestamp(mailRelay.generated_at)}
        </span>
      </div>

      {!mailRelay.available ? (
        <Card title="Mail relay unavailable" subtitle="Postfix probe">
          <EmptyState
            icon="✉"
            title="Relay is not available on this host"
            description="Enable myMailRelay and rebuild, or check that postqueue and journalctl are reachable by the API service."
          />
        </Card>
      ) : (
        <>
          <Card className="hero-card">
            <div className="hero">
              <div>
                <div className="eyebrow">Outbound SMTP relay</div>
                <h2>{mailRelay.relayhost || "relayhost not configured"}</h2>
                <p>
                  Strato upstream · sender-limited · window{" "}
                  {mailRelay.window_hours}h
                </p>
              </div>
              <StatusBadge
                text={serviceState}
                tone={serviceState === "active" ? "good" : "bad"}
              />
            </div>
            <div className="hero-meta">
              <span>window {mailRelay.window_hours}h</span>
              <span>queue {summary.queued}</span>
              <span>events {summary.total_events}</span>
              <span>updated {formatTimestamp(mailRelay.generated_at)}</span>
            </div>
          </Card>

          <div className="metric-grid mail-metric-grid">
            <MetricTile
              label="Queued now"
              value={String(summary.queued)}
              caption={`${formatBytes(summary.queue_bytes)} · oldest ${ageLabel(summary.oldest_queue_age_seconds)}`}
              tone={summary.queued > 0 ? "warn" : "good"}
            />
            <MetricTile
              label="Relayed"
              value={String(summary.sent)}
              caption="Successful deliveries to Strato"
              tone="good"
            />
            <MetricTile
              label="Deferred"
              value={String(summary.deferred)}
              caption="Waiting for retry"
              tone={summary.deferred > 0 ? "warn" : "muted"}
            />
            <MetricTile
              label="Bounced"
              value={String(summary.bounced)}
              caption="Permanent failures"
              tone={summary.bounced > 0 ? "bad" : "muted"}
            />
            <MetricTile
              label="Rejected"
              value={String(summary.rejected)}
              caption="Sender policy / access"
              tone={summary.rejected > 0 ? "accent" : "muted"}
            />
            <MetricTile
              label="Success rate"
              value={`${summary.success_rate.toFixed(1)}%`}
              caption={`${summary.total_events} events in window`}
              progress={summary.success_rate / 100}
              tone={
                summary.success_rate >= 95
                  ? "good"
                  : summary.success_rate >= 80
                    ? "warn"
                    : "bad"
              }
            />
          </div>

          <Card
            title="Analysis & reports"
            subtitle={`Generated ${formatTimestamp(mailRelay.generated_at)} · ${mailRelay.window_hours}h window`}
            action={
              <button
                type="button"
                className="button ghost"
                onClick={downloadReport}
              >
                Download JSON
              </button>
            }
          >
            <div className="insight-list">
              {analysis.insights.map((insight, index) => (
                <InsightRow
                  key={`${insight.title}-${index}`}
                  insight={insight}
                />
              ))}
            </div>
            {analysis.status_counts.length > 0 ? (
              <div className="mail-status-breakdown">
                {analysis.status_counts.map((status) => (
                  <span className="firmware-chip" key={status.name}>
                    <span className={`mail-status-dot tone-${statusTone(status.name)}`} />
                    {status.name}
                    <strong>{status.count}</strong>
                  </span>
                ))}
              </div>
            ) : null}
          </Card>

          <Card
            title="Queue"
            subtitle={`${summary.queued} message(s) · ${formatBytes(summary.queue_bytes)}`}
          >
            {queue.length === 0 ? (
              <EmptyState
                icon="✓"
                title="Queue is empty"
                description="Nothing is waiting for delivery to Strato."
              />
            ) : (
              <div className="mail-queue-list">
                {queue.map((item) => (
                  <div className="mail-queue-item" key={item.queue_id}>
                    <div className="mail-queue-head">
                      <div>
                        <span className="mono">{item.queue_id}</span>
                        <strong>{item.sender || "(empty sender)"}</strong>
                      </div>
                      <div className="mail-queue-meta">
                        <StatusBadge
                          text={item.queue_name || "queued"}
                          tone={
                            item.queue_name === "active"
                              ? "accent"
                              : item.queue_name === "deferred"
                                ? "warn"
                                : "muted"
                          }
                        />
                        <span>{formatBytes(item.message_size)}</span>
                        <span title={formatPreciseTimestamp(item.arrival_at)}>
                          {ageLabel(item.age_seconds)} old
                        </span>
                      </div>
                    </div>
                    <div className="mail-recipient-list">
                      {item.recipients.map((recipient, index) => (
                        <div
                          className="mail-recipient-row"
                          key={`${item.queue_id}-${recipient.address}-${index}`}
                        >
                          <span className="mono">{recipient.address}</span>
                          {recipient.delay_reason ? (
                            <span className="mail-delay-reason">
                              {recipient.delay_reason}
                            </span>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>

          <Card
            title="Traffic timeline"
            subtitle={`Hourly relay events · last ${mailRelay.window_hours}h`}
          >
            {chartLabels.length > 0 ? (
              <LineChart
                series={chartSeries}
                labels={chartLabels}
                ariaLabel="Mail relay hourly traffic"
                formatValue={(value) => String(Math.round(value))}
              />
            ) : (
              <EmptyState
                icon="✉"
                title="No traffic buckets"
                description="No relay events were recorded in this window."
              />
            )}
          </Card>

          <div className="two-column">
            <Card title="Top senders" subtitle="Envelope senders in window">
              <RankList
                entries={analysis.top_senders}
                empty="No sender activity yet."
              />
            </Card>
            <Card
              title="Recipient domains"
              subtitle="Where relayed mail is going"
            >
              <RankList
                entries={analysis.top_recipient_domains}
                empty="No recipient domains yet."
              />
            </Card>
          </div>

          <Card
            title="Relayed items"
            subtitle="Delivery events from the Postfix journal"
            action={
              <span className="muted">
                {filteredEvents.length} of {events.length}
              </span>
            }
          >
            <div className="toolbar-row mail-events-toolbar">
              <input
                className="search-input"
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Filter by queue id, sender, recipient, relay or detail"
              />
              <select
                className="select"
                value={filter}
                onChange={(event) => setFilter(event.target.value as EventFilter)}
              >
                <option value="all">All events ({events.length})</option>
                <option value="sent">Sent ({summary.sent})</option>
                <option value="deferred">Deferred ({summary.deferred})</option>
                <option value="bounced">Bounced ({summary.bounced})</option>
                <option value="rejected">Rejected ({summary.rejected})</option>
              </select>
            </div>
            {visibleEvents.length === 0 ? (
              <EmptyState
                icon="≣"
                title="No matching events"
                description="Adjust the filter or select a longer report window."
              />
            ) : (
              <div className="mail-event-list">
                {visibleEvents.map((event, index) => (
                  <div
                    className="mail-event-row"
                    key={`${event.time}-${event.queue_id}-${event.recipient}-${index}`}
                  >
                    <div className="mail-event-time">
                      <time title={formatPreciseTimestamp(event.time)}>
                        {formatTimestamp(event.time)}
                      </time>
                      <span className="mono">{event.queue_id}</span>
                    </div>
                    <div className="mail-event-main">
                      <div className="mail-event-head">
                        <StatusBadge
                          text={event.status}
                          tone={statusTone(event.status)}
                        />
                        <span className="mail-event-route">
                          <span className="mono">
                            {event.sender || "(unknown sender)"}
                          </span>
                          <span aria-hidden="true">→</span>
                          <span className="mono">
                            {event.recipient || "(unknown recipient)"}
                          </span>
                        </span>
                      </div>
                      {event.detail ? (
                        <div className="mail-event-detail">{event.detail}</div>
                      ) : null}
                      <div className="mail-event-meta">
                        {event.relay ? (
                          <span>relay {event.relay}</span>
                        ) : null}
                        {event.dsn ? <span>dsn {event.dsn}</span> : null}
                        {event.delay !== null ? (
                          <span>delay {event.delay.toFixed(1)}s</span>
                        ) : null}
                        {event.recipient_domain ? (
                          <span>domain {event.recipient_domain}</span>
                        ) : null}
                      </div>
                    </div>
                  </div>
                ))}
                {filteredEvents.length > visibleEvents.length ? (
                  <p className="muted">
                    Showing the newest {visibleEvents.length} of{" "}
                    {filteredEvents.length} matching events. Narrow the filter
                    or export the report for the full set.
                  </p>
                ) : null}
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  );
}

function InsightRow({ insight }: { insight: MailInsight }) {
  return (
    <div className={`insight-row tone-border-${insightTone(insight.tone)}`}>
      <StatusBadge text={insight.tone} tone={insightTone(insight.tone)} />
      <div>
        <strong>{insight.title}</strong>
        <span>{insight.detail}</span>
      </div>
    </div>
  );
}

function RankList({
  entries,
  empty,
}: {
  entries: Array<{ name: string; count: number }>;
  empty: string;
}) {
  if (entries.length === 0) {
    return <p className="muted">{empty}</p>;
  }
  const max = Math.max(...entries.map((entry) => entry.count), 1);
  return (
    <div className="mail-rank-list">
      {entries.map((entry) => (
        <div className="mail-rank-row" key={entry.name}>
          <div className="mail-rank-head">
            <span className="mono">{entry.name}</span>
            <strong>{entry.count}</strong>
          </div>
          <div className="usage-bar">
            <div
              className="usage-fill accent"
              style={{ width: `${(entry.count / max) * 100}%` }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}
