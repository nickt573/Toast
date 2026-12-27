pub use crate::app_utils::card_media::CardMedia;
use serde::{Deserialize, Serialize};

/// What one rating changed, held by the study screen so it can be taken back
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct RatingUndo {
    pub card_id: i64,
    pub date: String,
    pub tier: i32,
    pub ease: f64,
    pub sequence: i32,
    pub is_due: bool,
    pub is_cram: bool,
    pub last_seen: Option<String>,
    pub log_id: Option<i64>,
    pub stat_id: Option<i64>,
    pub opened_stat: bool,
    pub promoted: bool,
    pub demoted: bool,
    pub learned: bool,
}

/// What one swap changed, held by the study screen so it can be taken back
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SwapUndo {
    pub card_id: i64,
    pub date: String,
    pub was_due: bool,
    // The cards that came into the queue for it, empty when none were ready
    pub pulled: Vec<i64>,
}

#[derive(Serialize, Deserialize)]
pub struct Plan {
    pub id: i64,
    pub name: String,
    pub is_disabled: bool,
}

#[derive(Serialize, Deserialize)]
pub struct NewTodo {
    pub plan_id: i64,
    pub text: String,
    pub frequency: i64,
    pub category: i64,
    #[serde(default)]
    pub variant_id: Option<i64>,
    /// None puts it last
    #[serde(default)]
    pub position: Option<i64>,
    #[serde(default)]
    pub group_ids: Vec<i64>,
    #[serde(default)]
    pub resource_ids: Vec<i64>,
}

#[derive(Serialize, Deserialize)]
pub struct Todo {
    pub id: i64,
    pub plan_id: i64,
    pub text: String,
    pub frequency: i64,
    pub category: i64,
    pub is_done: bool,
    pub is_disabled: bool,
    // Skipped for today, set via set_todo_skipped and never through update_todo
    #[serde(default)]
    pub is_skipped: bool,
    // Manual order, set via set_todo_position and never through update_todo
    #[serde(default)]
    pub position: i64,
    #[serde(default)]
    pub variant_id: Option<i64>,
    #[serde(default)]
    pub unit_label: Option<String>,
    #[serde(default)]
    pub unit_plural: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub enum GroupType {
    #[serde(rename = "deck")]
    Deck,

    #[serde(rename = "notebook")]
    Notebook,
}

#[derive(Serialize, Deserialize)]
pub struct Group {
    pub id: i64,
    pub plan_id: Option<i64>,

    pub name: String,
    pub group_type: GroupType,
} // New Group would just be the name, as the Tauri call would separate the type

#[derive(Serialize, Deserialize, Clone)]
pub struct Card {
    pub id: i64,
    pub group_id: i64,

    pub front: String,
    pub back: String,

    pub tier: i32,
    pub ease: f32,
    pub sequence: i32,

    pub support: Option<String>,
    #[serde(default)]
    pub media: Vec<CardMedia>,

    pub show_similar: bool,
    pub is_uploaded: bool,
    #[serde(default)]
    pub import_source: Option<String>,

    pub is_due: bool,
    pub is_paused: bool,
    pub is_cram: bool,

    pub position: Option<i64>,
    #[serde(default)]
    pub last_seen: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct NewCard {
    pub group_id: i64,

    pub front: String,
    pub back: String,

    pub show_similar: bool,
    pub is_uploaded: bool,
    #[serde(default)]
    pub import_source: Option<String>,

    pub support: Option<String>,
    #[serde(default)]
    pub media: Vec<CardMedia>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Page {
    pub id: i64,
    pub group_id: i64,
    pub title: String,
    pub description: Option<String>,
    pub content: String,
    pub audio_file: Option<String>,
    pub created_date: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct NewPage {
    pub group_id: i64,
    pub title: String,
    pub description: Option<String>,
    pub content: String,
    pub audio_file: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct Scheduler {
    pub group_id: i64,
    pub max_new: i32,
    pub max_review: i32,
    pub can_overflow: bool,
    // Read only, set through skip_deck and unskip_deck, never through update_scheduler
    #[serde(default)]
    pub is_skipped: bool,
    // First skipped day, later than today while the skip is only scheduled
    #[serde(default)]
    pub skip_from: Option<String>,
    // The day the deck comes back, None when the skip has no end
    #[serde(default)]
    pub skip_until: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct NewScheduler {
    pub group_id: i64,
    pub max_new: i32,
    pub max_review: i32,
    pub can_overflow: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Resource {
    pub id: i64,
    pub plan_id: i64,
    pub name: String,
    pub resource_type: Option<String>,
    pub url: Option<String>,
    pub notes: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct NewResource {
    pub plan_id: i64,
    pub name: String,
    pub resource_type: Option<String>,
    pub url: Option<String>,
    pub notes: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct GroupStat {
    pub id: i64,
    pub group_id: Option<i64>,
    pub origin_group_id: Option<i64>,
    pub plan_id: i64,
    pub plan_name: String,
    pub group_name: String,
    pub date: String,
    pub num_promote: i64,
    pub num_demote: i64,
    pub num_new: i64,
    pub time_spent_minutes: f64,
    pub retention_rate: f64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CardGradeLog {
    pub id: i64,
    pub card_id: i64,
    pub grade: i64,
    pub graded_at: String,
    pub old_tier: i64,
    pub new_tier: i64,
}

#[derive(Serialize, Deserialize)]
pub struct StatResource {
    /// todo_stat_resource's rowid, the only stable way to point at one line since the
    /// snapshot outlives the resource
    pub row_id: i64,
    pub resource_id: Option<i64>,
    /// The resource's id even after it's deleted, None on entries from before this was kept
    pub origin_id: Option<i64>,
    pub name: String,
    pub url: Option<String>,
    pub resource_type: Option<String>,
    pub notes: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct TodoStatGroup {
    /// todo_stat_group's rowid, the same idea as StatResource row_id
    pub row_id: i64,
    pub group_id: Option<i64>,
    /// The same idea as StatResource origin_id
    pub origin_id: Option<i64>,
    pub name: String,
    pub group_type: Option<String>,
    /// A tagged page inside a notebook link, still present only while the page exists
    pub page_id: Option<i64>,
    /// The tagged page's 1-based position in the notebook, recomputed live so an earlier
    /// deletion renumbers it, None once the page or notebook is gone
    pub page_number: Option<i64>,
}

#[derive(Serialize, Deserialize)]
pub struct TodoStat {
    pub id: i64,
    pub todo_id: Option<i64>,
    pub plan_id: i64,
    pub plan_name: String,
    pub date: String,
    pub text: String,
    pub category: String,
    // The stored bits, so forms never rebuild them from labels
    pub category_mask: i64,
    pub details: Option<String>,
    pub time_spent_minutes: f64,
    // How much got done and which unit variant it counts in, both set or both None, where
    // unit_label is the variant this entry chose and unit_name its group's main label
    pub num_value: Option<f64>,
    // The amount as typed when it was a fraction, shown in place of num_value
    pub num_fraction: Option<String>,
    pub variant_id: Option<i64>,
    pub unit_group_id: Option<i64>,
    pub unit_label: Option<String>,
    pub unit_plural: Option<String>,
    pub unit_name: Option<String>,
    pub unit_name_plural: Option<String>,
    pub todo_position: Option<i64>,
    pub groups: Vec<TodoStatGroup>,
    pub resources: Vec<StatResource>,
}

/// A unit name as it was typed, with its plural when that differs
#[derive(Deserialize)]
pub struct UnitWords {
    pub name: String,
    #[serde(default)]
    pub plural: Option<String>,
}

impl UnitWords {
    /// Trims both, and drops a plural that is blank or no different from the name
    pub fn cleaned(self) -> UnitWords {
        let name = self.name.trim().to_string();
        let plural = self.plural.map(|p| p.trim().to_string()).filter(|p| !p.is_empty() && *p != name);
        UnitWords { name, plural }
    }
}

impl From<&str> for UnitWords {
    fn from(name: &str) -> Self {
        UnitWords { name: name.into(), plural: None }
    }
}

#[derive(Serialize, Deserialize)]
pub struct UnitVariant {
    pub id: i64,
    pub name: String,
    // Shown for amounts over 1, None when the name reads the same for every amount
    pub plural: Option<String>,
    // How many logged entries chose this name, so the picker can warn before a delete clears
    // it from them
    pub uses: i64,
}

// A unit is a group of accepted spellings, id being the group and variants ordered with the
// first as the main it shows by, and the graph and totals treat every variant as one
#[derive(Serialize, Deserialize)]
pub struct Unit {
    pub id: i64,
    pub variants: Vec<UnitVariant>,
}
