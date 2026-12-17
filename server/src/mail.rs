use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, SecondsFormat, TimeZone, Timelike, Utc};
use serde::{Deserialize, Serialize};

use crate::commands::{CommandRunner, RealCommandRunner};
use crate::util::split_lines;

const COMMAND_TIMEOUT: Duration = Duration::from_secs(15);
const JOURNAL_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct MailQueueRecipient {
    pub address: String,
    #[serde(default)]
    pub delay_reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct MailQueueItem {
    pub queue_id: String,
    pub queue_name: String,
    pub arrival_time: i64,
    pub arrival_at: String,
    pub age_seconds: i64,
    pub message_size: u64,
    pub sender: String,
    pub forced_expire: bool,
    pub recipients: Vec<MailQueueRecipient>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct MailEvent {
    pub time: String,
    pub queue_id: String,
    pub sender: String,
    pub recipient: String,
    pub recipient_domain: String,
    pub relay: String,
    pub status: String,
    pub dsn: String,
    pub delay: Option<f64>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct MailRelaySummary {
    pub queued: usize,
    pub queue_bytes: u64,
    pub oldest_queue_age_seconds: i64,
    pub sent: usize,
    pub deferred: usize,
    pub bounced: usize,
    pub rejected: usize,
    pub other: usize,
    pub total_events: usize,
    pub success_rate: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct MailCount {
    pub name: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct MailHourBucket {
    pub hour: String,
    pub sent: usize,
    pub deferred: usize,
    pub bounced: usize,
    pub rejected: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct MailInsight {
    pub tone: String,
    pub title: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct MailAnalysis {
    pub status_counts: Vec<MailCount>,
    pub top_senders: Vec<MailCount>,
    pub top_recipient_domains: Vec<MailCount>,
    pub hourly: Vec<MailHourBucket>,
    pub insights: Vec<MailInsight>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct MailRelaySnapshot {
    pub available: bool,
    pub generated_at: String,
    pub window_hours: u32,
    pub service_state: String,
    pub relayhost: String,
    pub summary: MailRelaySummary,
    pub queue: Vec<MailQueueItem>,
    pub events: Vec<MailEvent>,
    pub analysis: MailAnalysis,
}

pub trait MailRelayProbe: Send + Sync {
    fn snapshot(&self, hours: u32) -> MailRelaySnapshot;
}

pub struct LocalMailRelay {
    runner: Arc<dyn CommandRunner>,
}

impl LocalMailRelay {
    pub fn new() -> Self {
        Self::with_runner(Arc::new(RealCommandRunner))
    }

    pub fn with_runner(runner: Arc<dyn CommandRunner>) -> Self {
        Self { runner }
    }
}

impl Default for LocalMailRelay {
    fn default() -> Self {
        Self::new()
    }
}

impl MailRelayProbe for LocalMailRelay {
    fn snapshot(&self, hours: u32) -> MailRelaySnapshot {
        let window_hours = hours.clamp(1, 168);
        let now = Utc::now();

        let queue_result = self.runner.run("postqueue", &["-j"], COMMAND_TIMEOUT);
        let available = self.runner.exists("postqueue")
            || self.runner.exists("postconf")
            || queue_result.is_ok();
        if !available {
            return MailRelaySnapshot {
                available: false,
                generated_at: now.to_rfc3339_opts(SecondsFormat::Secs, true),
                window_hours,
                service_state: "not installed".to_string(),
                relayhost: String::new(),
                analysis: MailAnalysis {
                    insights: vec![MailInsight {
                        tone: "bad".to_string(),
                        title: "Mail relay is not installed".to_string(),
                        detail: "The Postfix commands were not found on the host. Enable myMailRelay and rebuild."
                            .to_string(),
                    }],
                    ..MailAnalysis::default()
                },
                ..MailRelaySnapshot::default()
            };
        }

        let service_state = self
            .runner
            .run(
                "systemctl",
                &["is-active", "postfix"],
                Duration::from_secs(5),
            )
            .output
            .trim()
            .lines()
            .last()
            .filter(|value| !value.is_empty())
            .unwrap_or("unknown")
            .to_string();
        let relayhost = {
            let result = self
                .runner
                .run("postconf", &["-h", "relayhost"], Duration::from_secs(5));
            result
                .output
                .trim()
                .lines()
                .last()
                .unwrap_or("")
                .to_string()
        };

        let queue = parse_postqueue_json(&queue_result.output, now);
        let since = format!("{window_hours} hours ago");
        let journal = self.runner.run(
            "journalctl",
            &[
                "--since",
                &since,
                "--no-pager",
                "-o",
                "short-iso",
                "-n",
                "10000",
                "-t",
                "postfix",
                "-t",
                "postfix/smtp",
                "-t",
                "postfix/qmgr",
                "-t",
                "postfix/smtpd",
                "-t",
                "postfix/cleanup",
                "-t",
                "postfix/bounce",
                "-t",
                "postfix/error",
                "-t",
                "postfix/local",
                "-t",
                "postfix/pipe",
                "-t",
                "postfix/virtual",
                "-t",
                "postfix/trivial-rewrite",
            ],
            JOURNAL_TIMEOUT,
        );
        let mut events = parse_journal_events(&journal.output);
        events.sort_by(|left, right| right.time.cmp(&left.time));

        let analysis = analyze_events(&events, window_hours, now);
        let summary = summarize(&queue, &events);
        let mut analysis = analysis;
        analysis.insights =
            build_insights(&service_state, &summary, &analysis, &events, window_hours);

        MailRelaySnapshot {
            available: true,
            generated_at: now.to_rfc3339_opts(SecondsFormat::Secs, true),
            window_hours,
            service_state,
            relayhost,
            summary,
            queue,
            events,
            analysis,
        }
    }
}

#[derive(Debug, Deserialize)]
struct RawQueueItem {
    #[serde(default)]
    queue_name: String,
    #[serde(default)]
    queue_id: String,
    #[serde(default)]
    arrival_time: i64,
    #[serde(default)]
    message_size: u64,
    #[serde(default)]
    forced_expire: bool,
    #[serde(default)]
    sender: String,
    #[serde(default)]
    recipients: Vec<RawQueueRecipient>,
}

#[derive(Debug, Deserialize)]
struct RawQueueRecipient {
    #[serde(default)]
    address: String,
    #[serde(default)]
    delay_reason: String,
}

pub fn parse_postqueue_json(output: &str, now: DateTime<Utc>) -> Vec<MailQueueItem> {
    let mut items = Vec::new();
    for line in split_lines(output) {
        let line = line.trim();
        if !line.starts_with('{') {
            continue;
        }
        let Ok(raw) = serde_json::from_str::<RawQueueItem>(line) else {
            continue;
        };
        let arrival_at = if raw.arrival_time > 0 {
            Utc.timestamp_opt(raw.arrival_time, 0)
                .single()
                .map(|value| value.to_rfc3339_opts(SecondsFormat::Secs, true))
                .unwrap_or_default()
        } else {
            String::new()
        };
        let age_seconds = if raw.arrival_time > 0 {
            (now.timestamp() - raw.arrival_time).max(0)
        } else {
            0
        };
        items.push(MailQueueItem {
            queue_id: raw.queue_id,
            queue_name: raw.queue_name,
            arrival_time: raw.arrival_time,
            arrival_at,
            age_seconds,
            message_size: raw.message_size,
            sender: raw.sender,
            forced_expire: raw.forced_expire,
            recipients: raw
                .recipients
                .into_iter()
                .map(|recipient| MailQueueRecipient {
                    address: recipient.address,
                    delay_reason: recipient.delay_reason,
                })
                .collect(),
        });
    }
    items.sort_by_key(|left| left.arrival_time);
    items
}

fn field_value<'a>(body: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("{key}=");
    let mut search = body;
    let mut offset = 0usize;
    while let Some(found) = search.find(&needle) {
        let absolute = offset + found;
        let at_start = absolute == 0
            || body[..absolute]
                .chars()
                .last()
                .is_some_and(|ch| ch.is_whitespace() || ch == ',' || ch == ';');
        if at_start {
            let start = absolute + needle.len();
            let rest = &body[start..];
            if let Some(stripped) = rest.strip_prefix('<') {
                if let Some(end) = stripped.find('>') {
                    return Some(&stripped[..end]);
                }
            }
            let end = rest
                .find(|ch: char| ch.is_whitespace() || ch == ',' || ch == ';')
                .unwrap_or(rest.len());
            if end > 0 {
                return Some(&rest[..end]);
            }
        }
        offset = absolute + needle.len();
        search = &body[offset..];
    }
    None
}

fn raw_field<'a>(body: &'a str, key: &str, terminators: &[char]) -> Option<&'a str> {
    let needle = format!("{key}=");
    let found = body.find(&needle)?;
    let rest = &body[found + needle.len()..];
    let end = rest
        .find(|ch: char| terminators.contains(&ch))
        .unwrap_or(rest.len());
    if end == 0 {
        None
    } else {
        Some(&rest[..end])
    }
}

fn status_detail(body: &str) -> (Option<String>, String) {
    let Some(found) = body.find("status=") else {
        return (None, String::new());
    };
    let rest = &body[found + "status=".len()..];
    let end = rest
        .find(|ch: char| ch.is_whitespace() || ch == ',')
        .unwrap_or(rest.len());
    let status = rest[..end].trim().to_ascii_lowercase();
    if status.is_empty() {
        return (None, String::new());
    }
    let mut detail = rest[end..].trim().to_string();
    if detail.starts_with('(') {
        detail = detail[1..].to_string();
    }
    if detail.ends_with(')') {
        detail.pop();
    }
    (Some(status), detail.trim().to_string())
}

fn parse_timestamp(value: &str) -> Option<DateTime<Utc>> {
    if let Ok(parsed) = DateTime::parse_from_rfc3339(value) {
        return Some(parsed.with_timezone(&Utc));
    }
    for format in ["%Y-%m-%dT%H:%M:%S%z", "%Y-%m-%dT%H:%M:%S%.f%z"] {
        if let Ok(parsed) = DateTime::parse_from_str(value, format) {
            return Some(parsed.with_timezone(&Utc));
        }
    }
    None
}

fn normalize_status(status: &str) -> String {
    match status {
        "sent" => "sent".to_string(),
        "deferred" => "deferred".to_string(),
        "bounced" => "bounced".to_string(),
        "rejected" => "rejected".to_string(),
        "expired" => "bounced".to_string(),
        other => {
            let cleaned = other.trim_matches(|ch: char| !ch.is_ascii_alphanumeric());
            if cleaned.is_empty() {
                "other".to_string()
            } else {
                cleaned.to_string()
            }
        }
    }
}

fn recipient_domain(address: &str) -> String {
    address
        .rsplit_once('@')
        .map(|(_, domain)| domain.trim().to_ascii_lowercase())
        .unwrap_or_default()
}

/// Parse journalctl `short-iso` Postfix lines into delivery events. Queue
/// manager lines supply the sender for delivery events that only name the
/// recipient.
pub fn parse_journal_events(output: &str) -> Vec<MailEvent> {
    let mut senders: HashMap<String, String> = HashMap::new();
    let mut events: Vec<MailEvent> = Vec::new();

    for line in split_lines(output) {
        let line = line.trim();
        let Some((timestamp, rest)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        let rest = rest.trim_start();
        let Some(colon) = rest.find(": ") else {
            continue;
        };
        let prefix = &rest[..colon];
        let message = rest[colon + 2..].trim();
        let Some(identifier) = prefix.split_whitespace().last() else {
            continue;
        };
        if !identifier.starts_with("postfix") {
            continue;
        }

        let (queue_token, body) = match message.split_once(": ") {
            Some((first, remainder)) => {
                let first = first.trim();
                if first == "NOQUEUE"
                    || (!first.is_empty() && first.chars().all(|ch| ch.is_ascii_alphanumeric()))
                {
                    (first, remainder.trim())
                } else {
                    ("", message)
                }
            }
            None => ("", message),
        };

        let (status, detail) = if let Some(status) = field_value(body, "status") {
            let detail = status_detail(body).1;
            (Some(normalize_status(status)), detail)
        } else if body.contains("reject:") {
            (Some("rejected".to_string()), body.to_string())
        } else {
            (None, String::new())
        };

        if !queue_token.is_empty() && queue_token != "NOQUEUE" {
            if let Some(sender) = field_value(body, "from") {
                senders
                    .entry(queue_token.to_string())
                    .or_insert_with(|| sender.to_string());
            }
        }
        let Some(status) = status else {
            continue;
        };

        let recipient = field_value(body, "to")
            .or_else(|| field_value(body, "orig_to"))
            .unwrap_or("");
        if recipient.is_empty() && queue_token != "NOQUEUE" {
            continue;
        }
        let sender = field_value(body, "from")
            .map(str::to_string)
            .or_else(|| senders.get(queue_token).cloned())
            .unwrap_or_default();
        let relay = raw_field(body, "relay", &[',', ' ', ';'])
            .unwrap_or("")
            .to_string();
        let dsn = raw_field(body, "dsn", &[',', ' ', ';'])
            .unwrap_or("")
            .to_string();
        let delay =
            raw_field(body, "delay", &[',', ' ', ';']).and_then(|value| value.parse::<f64>().ok());
        let time = parse_timestamp(timestamp)
            .map(|value| value.to_rfc3339_opts(SecondsFormat::Secs, true))
            .unwrap_or_else(|| timestamp.to_string());
        let queue_id = if queue_token.is_empty() {
            "unknown".to_string()
        } else {
            queue_token.to_string()
        };
        let domain = recipient_domain(recipient);

        events.push(MailEvent {
            time,
            queue_id,
            sender,
            recipient: recipient.to_string(),
            recipient_domain: domain,
            relay,
            status,
            dsn,
            delay,
            detail,
        });
    }
    events
}

fn summarize(queue: &[MailQueueItem], events: &[MailEvent]) -> MailRelaySummary {
    let mut summary = MailRelaySummary {
        queued: queue.len(),
        queue_bytes: queue.iter().map(|item| item.message_size).sum(),
        oldest_queue_age_seconds: queue.iter().map(|item| item.age_seconds).max().unwrap_or(0),
        ..MailRelaySummary::default()
    };
    for event in events {
        summary.total_events += 1;
        match event.status.as_str() {
            "sent" => summary.sent += 1,
            "deferred" => summary.deferred += 1,
            "bounced" => summary.bounced += 1,
            "rejected" => summary.rejected += 1,
            _ => summary.other += 1,
        }
    }
    if summary.total_events > 0 {
        summary.success_rate =
            (summary.sent as f64 / summary.total_events as f64 * 1000.0).round() / 10.0;
    }
    summary
}

fn top_counts(counts: BTreeMap<String, usize>, limit: usize) -> Vec<MailCount> {
    let mut items: Vec<MailCount> = counts
        .into_iter()
        .filter(|(name, _)| !name.is_empty())
        .map(|(name, count)| MailCount { name, count })
        .collect();
    items.sort_by(|left, right| {
        right
            .count
            .cmp(&left.count)
            .then_with(|| left.name.cmp(&right.name))
    });
    items.truncate(limit);
    items
}

fn analyze_events(events: &[MailEvent], window_hours: u32, now: DateTime<Utc>) -> MailAnalysis {
    let mut statuses: BTreeMap<String, usize> = BTreeMap::new();
    let mut senders: BTreeMap<String, usize> = BTreeMap::new();
    let mut domains: BTreeMap<String, usize> = BTreeMap::new();

    let current_hour = now
        .with_minute(0)
        .and_then(|value| value.with_second(0))
        .and_then(|value| value.with_nanosecond(0))
        .unwrap_or(now);
    let start_hour =
        current_hour - chrono::Duration::hours(i64::from(window_hours.saturating_sub(1)));
    let mut hourly: BTreeMap<String, MailHourBucket> = BTreeMap::new();
    let mut cursor = start_hour;
    while cursor <= current_hour {
        let key = cursor.to_rfc3339_opts(SecondsFormat::Secs, true);
        hourly.insert(
            key.clone(),
            MailHourBucket {
                hour: key,
                ..MailHourBucket::default()
            },
        );
        cursor += chrono::Duration::hours(1);
    }

    for event in events {
        *statuses.entry(event.status.clone()).or_default() += 1;
        if !event.sender.is_empty() {
            *senders.entry(event.sender.clone()).or_default() += 1;
        }
        if !event.recipient_domain.is_empty() {
            *domains.entry(event.recipient_domain.clone()).or_default() += 1;
        }
        if let Some(at) = parse_timestamp(&event.time) {
            let key = at
                .with_minute(0)
                .and_then(|value| value.with_second(0))
                .and_then(|value| value.with_nanosecond(0))
                .unwrap_or(at)
                .to_rfc3339_opts(SecondsFormat::Secs, true);
            if let Some(bucket) = hourly.get_mut(&key) {
                bucket.total += 1;
                match event.status.as_str() {
                    "sent" => bucket.sent += 1,
                    "deferred" => bucket.deferred += 1,
                    "bounced" => bucket.bounced += 1,
                    "rejected" => bucket.rejected += 1,
                    _ => {}
                }
            }
        }
    }

    MailAnalysis {
        status_counts: top_counts(statuses, 20),
        top_senders: top_counts(senders, 10),
        top_recipient_domains: top_counts(domains, 10),
        hourly: hourly.into_values().collect(),
        insights: Vec::new(),
    }
}

fn build_insights(
    service_state: &str,
    summary: &MailRelaySummary,
    analysis: &MailAnalysis,
    events: &[MailEvent],
    window_hours: u32,
) -> Vec<MailInsight> {
    let mut insights = Vec::new();
    if service_state != "active" {
        insights.push(MailInsight {
            tone: "bad".to_string(),
            title: format!("Postfix is {service_state}"),
            detail: "The relay service is not active. Check mail-relay-auth.service and postfix.service."
                .to_string(),
        });
    } else {
        insights.push(MailInsight {
            tone: "good".to_string(),
            title: "Postfix is active".to_string(),
            detail: "The relay is accepting submissions from trusted networks.".to_string(),
        });
    }

    if summary.queued == 0 {
        insights.push(MailInsight {
            tone: "good".to_string(),
            title: "Queue is empty".to_string(),
            detail: "No messages are waiting for delivery to Strato.".to_string(),
        });
    } else {
        insights.push(MailInsight {
            tone: "warn".to_string(),
            title: format!("{} message(s) queued", summary.queued),
            detail: format!(
                "{} waiting in the Postfix queue; oldest item is {}s old.",
                format_bytes(summary.queue_bytes),
                summary.oldest_queue_age_seconds
            ),
        });
    }

    let auth_failures = events
        .iter()
        .filter(|event| {
            let detail = event.detail.to_ascii_lowercase();
            detail.contains("sasl authentication failed")
                || detail.contains("authentication failed")
                || detail.contains("authentication failure")
        })
        .count();
    if auth_failures > 0 {
        insights.push(MailInsight {
            tone: "bad".to_string(),
            title: format!("{} upstream authentication failure(s)", auth_failures),
            detail: "Check myMailRelay.username and /var/lib/mail-relay/secrets/upstream_password, then restart mail-relay-auth.service and postfix.service."
                .to_string(),
        });
    }

    if summary.deferred > 0 {
        insights.push(MailInsight {
            tone: "warn".to_string(),
            title: format!("{} deferred delivery event(s)", summary.deferred),
            detail: "Postfix will retry deferred messages. Inspect the queue delay reasons and Postfix journal."
                .to_string(),
        });
    }
    if summary.bounced > 0 {
        let rate = if summary.total_events > 0 {
            summary.bounced as f64 / summary.total_events as f64 * 100.0
        } else {
            0.0
        };
        insights.push(MailInsight {
            tone: if rate >= 20.0 { "bad" } else { "warn" }.to_string(),
            title: format!("{} bounced message event(s)", summary.bounced),
            detail: format!("Bounce rate is {rate:.1}% of events in the selected window."),
        });
    }
    if summary.rejected > 0 {
        insights.push(MailInsight {
            tone: "accent".to_string(),
            title: format!("{} sender policy rejection(s)", summary.rejected),
            detail: "Rejected submissions did not enter the queue. Confirm the sender domain is allowed and the client is on a trusted network."
                .to_string(),
        });
    }
    if summary.total_events > 0 {
        let top_domain = analysis
            .top_recipient_domains
            .first()
            .map(|entry| format!("{} ({})", entry.name, entry.count))
            .unwrap_or_else(|| "none".to_string());
        insights.push(MailInsight {
            tone: "accent".to_string(),
            title: format!(
                "{} relayed event(s) in the last {}h",
                summary.total_events, window_hours
            ),
            detail: format!(
                "{} sent ({:.1}% success), top recipient domain: {}.",
                summary.sent, summary.success_rate, top_domain
            ),
        });
    } else if summary.queued == 0 {
        insights.push(MailInsight {
            tone: "muted".to_string(),
            title: "No relay activity in this window".to_string(),
            detail: "Send a test message or select a longer reporting window.".to_string(),
        });
    }

    insights
}

fn format_bytes(value: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut size = value as f64;
    let mut index = 0usize;
    while size >= 1024.0 && index < UNITS.len() - 1 {
        size /= 1024.0;
        index += 1;
    }
    if index == 0 {
        format!("{} {}", value, UNITS[index])
    } else {
        format!("{:.1} {}", size, UNITS[index])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(seconds: i64) -> DateTime<Utc> {
        Utc.timestamp_opt(seconds, 0).single().expect("valid time")
    }

    #[test]
    fn parses_postqueue_json_lines() {
        let now = at(1_700_000_100);
        let output = concat!(
            r#"{"queue_name":"deferred","queue_id":"A1B2C3D4E5F6","arrival_time":1700000000,"message_size":2048,"forced_expire":false,"sender":"alerts@olimo.me","recipients":[{"address":"user@example.org","delay_reason":"connect to smtp.strato.de:587: Connection timed out"}]}"#,
            "\n",
            "not json\n",
        );
        let items = parse_postqueue_json(output, now);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].queue_id, "A1B2C3D4E5F6");
        assert_eq!(items[0].queue_name, "deferred");
        assert_eq!(items[0].age_seconds, 100);
        assert_eq!(items[0].message_size, 2048);
        assert_eq!(items[0].recipients[0].address, "user@example.org");
        assert!(items[0].recipients[0].delay_reason.contains("timed out"));
    }

    #[test]
    fn parses_journal_events_and_enriches_sender() {
        let output = concat!(
            "2026-12-17T10:00:00+0000 host postfix/qmgr[100]: ABC123DEF456: from=<alerts@olimo.me>, size=1234, nrcpt=2 (queue active)\n",
            "2026-12-17T10:00:05+0000 host postfix/smtp[101]: ABC123DEF456: to=<one@example.org>, relay=smtp.strato.de[1.2.3.4]:587, delay=1.2, delays=0.2/0/0.3/0.7, dsn=2.0.0, status=sent (250 2.0.0 Ok: queued)\n",
            "2026-12-17T10:00:06+0000 host postfix/smtp[101]: ABC123DEF456: to=<two@example.net>, relay=smtp.strato.de[1.2.3.4]:587, delay=1.3, dsn=4.0.0, status=deferred (connect to smtp.strato.de: Connection timed out)\n",
            "2026-12-17T10:00:07+0000 host postfix/smtp[102]: XYZ987: to=<ghost@example.com>, relay=smtp.strato.de:587, delay=0.5, dsn=5.0.0, status=bounced (SASL authentication failed)\n",
            "2026-12-17T10:00:08+0000 host postfix/smtpd[103]: NOQUEUE: reject: RCPT from unknown[172.17.0.1]: 554 5.7.1 <bad@spam.example>: Sender address rejected: Access denied; from=<bad@spam.example> to=<victim@example.org> proto=ESMTP helo=<x>\n",
        );
        let events = parse_journal_events(output);
        assert_eq!(events.len(), 4);
        assert_eq!(events[0].status, "sent");
        assert_eq!(events[0].sender, "alerts@olimo.me");
        assert_eq!(events[0].recipient_domain, "example.org");
        assert_eq!(events[1].status, "deferred");
        assert_eq!(events[1].sender, "alerts@olimo.me");
        assert_eq!(events[1].delay, Some(1.3));
        assert!(events[1].detail.contains("Connection timed out"));
        assert_eq!(events[2].status, "bounced");
        assert_eq!(events[3].status, "rejected");
        assert_eq!(events[3].sender, "bad@spam.example");
        assert_eq!(events[3].recipient, "victim@example.org");
    }

    #[test]
    fn summarizes_and_analyzes_events() {
        let now = at(1_700_000_000);
        let queue = vec![MailQueueItem {
            queue_id: "Q1".to_string(),
            queue_name: "deferred".to_string(),
            message_size: 1024,
            age_seconds: 30,
            ..MailQueueItem::default()
        }];
        let events = vec![
            MailEvent {
                time: "2023-11-14T22:13:20Z".to_string(),
                sender: "alerts@olimo.me".to_string(),
                recipient: "one@example.org".to_string(),
                recipient_domain: "example.org".to_string(),
                status: "sent".to_string(),
                ..MailEvent::default()
            },
            MailEvent {
                time: "2023-11-14T22:13:21Z".to_string(),
                sender: "alerts@olimo.me".to_string(),
                recipient: "two@example.org".to_string(),
                recipient_domain: "example.org".to_string(),
                status: "bounced".to_string(),
                detail: "SASL authentication failed".to_string(),
                ..MailEvent::default()
            },
        ];
        let summary = summarize(&queue, &events);
        assert_eq!(summary.queued, 1);
        assert_eq!(summary.sent, 1);
        assert_eq!(summary.bounced, 1);
        assert_eq!(summary.total_events, 2);
        assert_eq!(summary.success_rate, 50.0);
        let analysis = analyze_events(&events, 24, now);
        assert_eq!(analysis.top_senders[0].name, "alerts@olimo.me");
        assert_eq!(analysis.top_senders[0].count, 2);
        assert_eq!(analysis.top_recipient_domains[0].name, "example.org");
        let insights = build_insights("active", &summary, &analysis, &events, 24);
        assert!(insights
            .iter()
            .any(|insight| insight.title.contains("authentication failure")));
        assert!(insights
            .iter()
            .any(|insight| insight.title.contains("queued")));
    }

    #[test]
    fn hourly_buckets_cover_the_requested_window() {
        let now = at(1_700_000_000);
        let events = vec![MailEvent {
            time: "2023-11-14T22:13:20Z".to_string(),
            status: "sent".to_string(),
            ..MailEvent::default()
        }];
        let analysis = analyze_events(&events, 6, now);
        assert_eq!(analysis.hourly.len(), 6);
        assert_eq!(
            analysis
                .hourly
                .iter()
                .map(|bucket| bucket.total)
                .sum::<usize>(),
            1
        );
    }
}
