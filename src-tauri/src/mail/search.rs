use super::{MailError, MailHeader, MessageKey};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum GmailCategory {
    Primary,
    Promotions,
    Social,
    Updates,
    Forums,
}

impl GmailCategory {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Primary => "primary",
            Self::Promotions => "promotions",
            Self::Social => "social",
            Self::Updates => "updates",
            Self::Forums => "forums",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchRequest {
    pub(super) query: String,
    pub(super) category: Option<GmailCategory>,
    pub(super) unread_only: bool,
    pub(super) oldest_first: bool,
    pub(super) cursor: Option<MessageKey>,
}

impl SearchRequest {
    pub(super) fn validate(&mut self) -> Result<(), MailError> {
        if self.query.chars().any(char::is_control)
            || self
                .cursor
                .is_some_and(|key| key.uid == 0 || key.uid_validity == 0)
        {
            return Err(MailError::InvalidSettings);
        }
        let query = self.query.trim();
        if (query.is_empty() && self.category.is_none()) || query.len() > 1024 {
            return Err(MailError::InvalidSettings);
        }
        self.query = query.to_owned();
        Ok(())
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    pub(super) headers: Vec<super::MailHeader>,
    pub(super) next_cursor: Option<MessageKey>,
}

pub(super) fn match_cached(
    mut headers: Vec<MailHeader>,
    request: &SearchRequest,
) -> Vec<MailHeader> {
    // Match both common lowercase spellings of dotted and dotless Turkish I.
    fn fold(text: &str) -> String {
        text.chars()
            .flat_map(|letter| match letter {
                'İ' | 'ı' => 'i'.to_lowercase(),
                _ => letter.to_lowercase(),
            })
            .collect()
    }
    let needle = fold(&request.query);
    headers.retain(|header| {
        (!request.unread_only || header.unread)
            && [&header.sender, &header.address, &header.subject]
                .into_iter()
                .any(|field| fold(field).contains(&needle))
    });
    if request.oldest_first {
        headers.reverse();
    }
    headers
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cached_search_matches_all_header_fields_and_respects_unread_and_sort() {
        let header = |uid, sender: &str, address: &str, subject: &str, unread| MailHeader {
            key: MessageKey {
                uid_validity: 20,
                uid,
            },
            sender: sender.into(),
            address: address.into(),
            subject: subject.into(),
            sent_at: None,
            unread,
            starred: false,
            has_attachments: false,
        };
        let headers = vec![
            header(20, "İş Ekibi", "", "", false),
            header(19, "", "is@example.test", "", true),
            header(18, "", "", "İS Toplantısı", true),
            header(17, "", "", "Plan", true),
        ];
        let request = SearchRequest {
            query: "is".into(),
            category: None,
            unread_only: true,
            oldest_first: true,
            cursor: None,
        };
        let results = match_cached(headers, &request);
        assert_eq!(
            results
                .iter()
                .map(|header| header.key.uid)
                .collect::<Vec<_>>(),
            [18, 19]
        );
    }

    #[test]
    fn rejects_multiline_queries_and_invalid_cursors() {
        let mut request = SearchRequest {
            query: "name\r\n".into(),
            category: None,
            unread_only: false,
            oldest_first: false,
            cursor: None,
        };
        assert_eq!(request.validate(), Err(MailError::InvalidSettings));
        request.query = "  name@example.test  ".into();
        request.validate().unwrap();
        assert_eq!(request.query, "name@example.test");
        request.cursor = Some(MessageKey {
            uid_validity: 1,
            uid: 0,
        });
        assert_eq!(request.validate(), Err(MailError::InvalidSettings));
    }
}
