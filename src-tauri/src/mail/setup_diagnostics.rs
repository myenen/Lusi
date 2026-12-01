use std::{
    fmt::Arguments,
    time::{SystemTime, UNIX_EPOCH},
};

pub(super) fn record(event: Arguments<'_>) {
    if std::env::var("LUSI_SETUP_DIAGNOSTICS").as_deref() == Ok("1") {
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        eprintln!(
            "lusi-setup {}.{:03} {event}",
            timestamp.as_secs(),
            timestamp.subsec_millis()
        );
    }
}

pub(super) fn reader(event: Arguments<'_>) {
    if std::env::var("LUSI_READER_DIAGNOSTICS").as_deref() == Ok("1") {
        eprintln!("lusi-reader {event}");
    }
}

pub(super) fn delivery(stage: &'static str, started_at: tokio::time::Instant) {
    if std::env::var("LUSI_DELIVERY_DIAGNOSTICS").as_deref() == Ok("1") {
        eprintln!(
            "lusi-delivery stage={stage} elapsed_ms={}",
            started_at.elapsed().as_millis()
        );
    }
}
