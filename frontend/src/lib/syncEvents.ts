export const CUSTOMIZATION_CHANGED_EVENT = 'betterilias:customization-changed';
export const CUSTOMIZATIONS_SYNCED_EVENT = 'betterilias:customizations-synced';

const EXACT_SYNC_KEYS = new Set<string>([
  'ilias_content_section_order',
  'ilias_course_nicknames',
  'ilias_course_icons',
  'ilias_semester_start',
  'ilias_semester_view_mode',
  'ilias_hidden_sidebar_nav',
  'betterilias_theme_mode',
  'betterilias_accent_color',
  'betterilias_language',
  'betterilias_saver_enabled',
  'betterilias_saver_ttl',
  'ilias_calendar_dismiss_schedule_warning',
  'ilias_ta_filter_submission',
  'ilias_ta_filter_grade',
  'ilias_ta_quick_filters',
  'ilias_ta_show_extra_cols',
  'betterilias_unisport_auto_sign_in',
  'betterilias_unisport_preferences_sync',
]);

const PREFIX_SYNC_KEYS = [
  'ilias_sidebar_order_',
  'ilias_hidden_sidebar_nav_',
  'ilias_course_blocks_order_',
  'ilias_ta_show_marks_',
  'ilias_ta_eval_mode_',
  'betterilias_video_progress_sync_',
];

export function isSyncableCustomizationKey(key: string): boolean {
  return EXACT_SYNC_KEYS.has(key) || PREFIX_SYNC_KEYS.some((prefix) => key.startsWith(prefix));
}

export function emitCustomizationChanged(key: string, value: string | null): void {
  if (!isSyncableCustomizationKey(key)) return;
  try {
    window.dispatchEvent(new CustomEvent(CUSTOMIZATION_CHANGED_EVENT, { detail: { key, value } }));
  } catch {
    // Ignore in non-DOM environments
  }
}
