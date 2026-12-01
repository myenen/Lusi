use super::{attachments, html, MailError};
use async_imap::{
    error::Error as ImapError,
    imap_proto::{BodyContentCommon, BodyContentSinglePart, BodyStructure, SectionPath},
    Session,
};
use futures_util::TryStreamExt;
use mail_parser::{decoders::charsets::charset_decoder, Encoding};
use std::{collections::HashMap, fmt::Debug};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    time::Instant,
};

const MAX_INLINE_PARTS: usize = 16;
type DecodedBody = (Option<String>, Option<html::HtmlBody>);

#[derive(Default)]
pub(super) struct ReaderParts {
    plain: Option<TextPart>,
    markup: Option<TextPart>,
    images: Vec<ImagePart>,
    inline_wire_budget: usize,
}

struct TextPart {
    part: Part,
    charset: Option<String>,
}

struct ImagePart {
    part: Part,
    id: String,
    subtype: String,
}

struct Part {
    path: Vec<u32>,
    octets: usize,
    encoding: Encoding,
}

impl Part {
    fn new(path: &[u32], body: &BodyContentSinglePart<'_>) -> Option<Self> {
        Some(Self {
            path: if path.is_empty() {
                vec![1]
            } else {
                path.to_vec()
            },
            octets: body.octets as usize,
            encoding: attachments::transfer_encoding(&body.transfer_encoding)?,
        })
    }
}

fn is_attachment(common: &BodyContentCommon<'_>) -> bool {
    common
        .disposition
        .as_ref()
        .is_some_and(|item| item.ty.eq_ignore_ascii_case("attachment"))
        || attachments::parameter(&common.ty.params, "name").is_some()
        || common
            .disposition
            .as_ref()
            .and_then(|item| attachments::parameter(&item.params, "filename"))
            .is_some()
}

impl ReaderParts {
    pub(super) fn plan(structure: &BodyStructure<'_>, transfer_budget: usize) -> Option<Self> {
        if !matches!(structure, BodyStructure::Multipart { .. }) {
            return None;
        }
        let mut plan = Self::default();
        plan.collect(structure, &mut Vec::new())?;
        let size: usize = plan.text_parts().map(|part| part.part.octets).sum();
        plan.inline_wire_budget = transfer_budget.checked_sub(size)?;
        (size > 0).then_some(plan)
    }

    fn text_parts(&self) -> impl Iterator<Item = &TextPart> {
        self.plain.iter().chain(&self.markup)
    }

    fn collect(&mut self, structure: &BodyStructure<'_>, path: &mut Vec<u32>) -> Option<()> {
        if path.len() > attachments::MAX_PART_DEPTH {
            return None;
        }
        let (common, other) = match structure {
            BodyStructure::Multipart { common, bodies, .. } => {
                if is_attachment(common) {
                    return Some(());
                }
                let subtype = common.ty.subtype.to_ascii_lowercase();
                if !matches!(subtype.as_str(), "mixed" | "alternative" | "related")
                    || (subtype == "related"
                        && attachments::parameter(&common.ty.params, "start").is_some())
                {
                    return None;
                }
                for (index, body) in bodies.iter().enumerate() {
                    path.push(index as u32 + 1);
                    if subtype == "related" && index > 0 {
                        if let BodyStructure::Basic { common, other, .. } = body {
                            self.collect_image(common, other, path);
                        }
                    } else {
                        self.collect(body, path)?;
                    }
                    path.pop();
                }
                return Some(());
            }
            BodyStructure::Text { common, other, .. }
            | BodyStructure::Basic { common, other, .. } => (common, other),
            BodyStructure::Message { .. } => return Some(()),
        };
        if self.collect_image(common, other, path) || is_attachment(common) {
            return Some(());
        }
        if !common.ty.ty.eq_ignore_ascii_case("text") {
            return None;
        }
        let slot = match common.ty.subtype.to_ascii_lowercase().as_str() {
            "plain" => &mut self.plain,
            "html" => &mut self.markup,
            _ => return None,
        };
        if slot.is_some() {
            return None;
        }
        *slot = Some(TextPart {
            part: Part::new(path, other)?,
            charset: attachments::parameter(&common.ty.params, "charset").map(str::to_owned),
        });
        Some(())
    }

    fn collect_image(
        &mut self,
        common: &BodyContentCommon<'_>,
        other: &BodyContentSinglePart<'_>,
        path: &[u32],
    ) -> bool {
        let subtype = common.ty.subtype.to_ascii_lowercase();
        if !common.ty.ty.eq_ignore_ascii_case("image")
            || !matches!(subtype.as_str(), "png" | "jpeg" | "gif" | "webp")
        {
            return false;
        }
        let Some(id) = other
            .id
            .as_deref()
            .map(|id| id.trim_matches(['<', '>']))
            .filter(|id| !id.is_empty() && id.len() <= 512)
        else {
            return false;
        };
        if let Some(part) = Part::new(path, other).filter(|_| self.images.len() < MAX_INLINE_PARTS)
        {
            self.images.push(ImagePart {
                part,
                id: id.into(),
                subtype,
            });
        }
        true
    }

    pub(super) async fn fetch<T: AsyncRead + AsyncWrite + Unpin + Send + Debug>(
        &self,
        session: &mut Session<T>,
        uid: u32,
    ) -> Result<Option<DecodedBody>, MailError> {
        let parts: Vec<_> = self.text_parts().map(|part| &part.part).collect();
        let Some(mut data) = fetch_parts(session, uid, &parts).await? else {
            return Ok(None);
        };
        let started = Instant::now();
        let plain = self.plain.as_ref().and_then(|part| part.decode(&mut data));
        let markup = self.markup.as_ref().and_then(|part| part.decode(&mut data));
        if (self.plain.is_some() && plain.is_none()) || (self.markup.is_some() && markup.is_none())
        {
            return Ok(None);
        }
        let selected = markup
            .as_deref()
            .filter(|_| !self.images.is_empty())
            .map(|raw| {
                let references = html::inline_references(raw);
                let mut budget = self.inline_wire_budget;
                self.images
                    .iter()
                    .filter(|image| {
                        if !references.contains(&image.id) {
                            return false;
                        }
                        let Some(remaining) = budget.checked_sub(image.part.octets) else {
                            return false;
                        };
                        budget = remaining;
                        true
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let preparation = started.elapsed();
        let image_parts: Vec<_> = selected.iter().map(|image| &image.part).collect();
        let mut data = if image_parts.is_empty() {
            HashMap::new()
        } else {
            fetch_parts(session, uid, &image_parts)
                .await?
                .unwrap_or_default()
        };
        let started = Instant::now();
        let mut images = HashMap::new();
        let mut remaining = html::MAX_EMBEDDED_BYTES;
        for image in selected {
            let Some(bytes) = data
                .remove(&image.part.path)
                .and_then(|wire| attachments::decode(&wire, image.part.encoding).ok())
                .filter(|bytes| bytes.len() <= remaining)
            else {
                continue;
            };
            if let Some(inline) = html::inline_data(&image.subtype, &bytes) {
                remaining -= bytes.len();
                images.entry(image.id.clone()).or_insert(inline);
            }
        }
        let body = html::selected_body(plain, markup, images);
        super::setup_diagnostics::reader(format_args!(
            "selected_decode ms={}",
            (preparation + started.elapsed()).as_millis()
        ));
        Ok(Some(body))
    }
}

impl TextPart {
    fn decode(&self, data: &mut HashMap<Vec<u32>, Vec<u8>>) -> Option<String> {
        let wire = data.remove(&self.part.path)?;
        let bytes = attachments::decode(&wire, self.part.encoding).ok()?;
        Some(
            match self
                .charset
                .as_deref()
                .and_then(|charset| charset_decoder(charset.as_bytes()))
            {
                Some(decode) => decode(&bytes),
                None => String::from_utf8_lossy(&bytes).into_owned(),
            },
        )
    }
}

type PartData = HashMap<Vec<u32>, Vec<u8>>;

async fn fetch_parts<T: AsyncRead + AsyncWrite + Unpin + Send + Debug>(
    session: &mut Session<T>,
    uid: u32,
    parts: &[&Part],
) -> Result<Option<PartData>, MailError> {
    let mut query = String::from("(UID");
    for part in parts {
        let path = part
            .path
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(".");
        query.push_str(&format!(" BODY.PEEK[{path}]<0.{}>", part.octets + 1));
    }
    query.push(')');
    let mut data = HashMap::new();
    let started = Instant::now();
    let mut transferred = 0;
    let mut fetches = session
        .uid_fetch(uid.to_string(), query)
        .await
        .map_err(|_| MailError::Inbox)?;
    loop {
        let fetch = match fetches.try_next().await {
            Ok(Some(fetch)) => fetch,
            Ok(None) => break,
            Err(ImapError::No(_) | ImapError::Bad(_)) => return Ok(None),
            Err(_) => return Err(MailError::Inbox),
        };
        if fetch.uid != Some(uid) {
            continue;
        }
        for part in parts {
            if let Some(bytes) = fetch
                .section(&SectionPath::Part(part.path.clone(), None))
                .filter(|bytes| bytes.len() == part.octets)
            {
                transferred += bytes.len();
                data.insert(part.path.clone(), bytes.to_vec());
            }
        }
    }
    super::setup_diagnostics::reader(format_args!(
        "part_fetch ms={} bytes={transferred}",
        started.elapsed().as_millis()
    ));
    Ok(Some(data))
}
