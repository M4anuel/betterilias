import {
  CourseMaterialsResponse,
  ExerciseOverviewResponse,
  ExerciseSubmissionsResponse,
  ExerciseInfoResponse,
  StudentAssignmentDetail,
  SemesterScreenResponse,
  BreadcrumbItem,
  RepositoryLocation,
  RepositoryResponse,
  SidebarOrderItem,
  SidebarDefaultNavItem,
  ManagementResponse,
  TAAssignmentListResponse,
  TeamCandidatesResponse,
  TAAssignmentDetailResponse,
  MembershipFormResponse,
  DeleteReview,
  CalendarViewMode,
  CourseScheduleRuleInput,
  SemesterCalendarResponse,
} from '../types';
import { getDefaultCourseIcon } from './courseIcons';
import { getCurrentSemester } from './semesterUtils';
import { t } from './i18n';
import { emitCustomizationChanged } from './syncEvents';

export type ContentSectionId =
  | 'folders'
  | 'files'
  | 'podcasts'
  | 'sessions'
  | 'exercises'
  | 'richtext'
  | 'sections';

export interface CourseBlocksCustomization {
  layoutHash: string;
  blockOrder: string[];
  hiddenBlockIds?: string[];
  showAllFilesBlock?: boolean;
}

export const DEFAULT_SECTION_ORDER: ContentSectionId[] = [
  'folders',
  'files',
  'podcasts',
  'sessions',
  'exercises',
  'richtext',
  'sections',
];

const CONTENT_SECTION_ORDER_KEY = 'ilias_content_section_order';
const NICKNAMES_KEY = 'ilias_course_nicknames';
const COURSE_ICONS_KEY = 'ilias_course_icons';
const SELECTED_SEMESTER_KEY = 'ilias_selected_semester';
const SEMESTER_START_KEY = 'ilias_semester_start';
const LAST_OPENED_KEY = 'ilias_last_opened_course';
const SIDEBAR_COLLAPSED_KEY = 'ilias_sidebar_collapsed';
const SIDEBAR_ORDER_KEY = 'ilias_sidebar_order';
const HIDDEN_SIDEBAR_NAV_KEY = 'ilias_hidden_sidebar_nav';
export const MATERIALS_CACHE_PREFIX = 'ilias_materials_cache_';
export const SEMESTER_CACHE_PREFIX = 'ilias_semester_cache_';
export const EXERCISE_OVERVIEW_PREFIX = 'ilias_exercise_overview_';
export const EXERCISE_SUBMISSIONS_PREFIX = 'ilias_exercise_submissions_';
export const EXERCISE_INFO_PREFIX = 'ilias_exercise_info_';
export const STUDENT_ASSIGNMENT_PREFIX = 'ilias_student_assignment_';
export const CACHE_TS_PREFIX = 'ilias_ts_';
export const MANAGEMENT_CACHE_PREFIX = 'ilias_management_';
export const TA_ASSIGNMENTS_CACHE_PREFIX = 'ilias_ta_assignments_';
export const TEAM_CANDIDATES_CACHE_PREFIX = 'ilias_team_candidates_';
export const TA_ASSIGNMENT_DETAIL_CACHE_PREFIX = 'ilias_ta_assignment_detail_';
export const MEMBERSHIP_FORM_CACHE_PREFIX = 'ilias_membership_form_';
export const DELETE_REVIEW_CACHE_PREFIX = 'ilias_delete_review_';
export const ILIAS_SAVER_ENABLED_KEY = 'betterilias_saver_enabled';
export const ILIAS_SAVER_TTL_KEY = 'betterilias_saver_ttl';
const SESSION_ID_KEY = 'betterilias_session_id';
let inMemorySessionId: string | null = null;
let sessionEpoch = 0;
let sessionRequests = new AbortController();

try {
  localStorage.removeItem(LAST_OPENED_KEY);
} catch {
  // Storage can be disabled in private browsing or iframe environments
}

export const cache = {
  // A logout invalidates outstanding work even though its revoked credential is retained.
  getRequestScope() {
    return { key: `${sessionEpoch}:${cache.getSessionId() || ''}`, signal: sessionRequests.signal };
  },
  invalidateSessionRequests() {
    ++sessionEpoch;
    sessionRequests.abort();
    sessionRequests = new AbortController();
    window.dispatchEvent(new Event('betterilias-session-changed'));
  },
  // --- Multi-Tenant Session ID ---
  getSessionId(): string | null {
    try {
      // Older installed Companions can overwrite the storage key at document
      // startup. Keep the explicit UniBE selection before any cache renders.
      if (localStorage.getItem('betterilias_ilias_source') === 'unisport') {
        const selected = localStorage.getItem('betterilias_unibe_selected_session');
        if (selected && /^[A-Za-z0-9_-]{43}$/.test(selected)) return selected;
        const owner = localStorage.getItem('betterilias_cache_owner');
        if (owner) return owner;
      }
      return localStorage.getItem(SESSION_ID_KEY) || inMemorySessionId;
    } catch {
      return inMemorySessionId;
    }
  },

  acceptSessionSync(sessionId: string, source?: 'unisport') {
    try {
      if(localStorage.getItem('betterilias_logout_paused')==='1')return false;
      if (source !== 'unisport' && localStorage.getItem('betterilias_ilias_source') === 'unisport') {
        const selected = cache.getSessionId();
        if (selected) cache.setSessionId(selected);
        return false;
      }
    } catch { /* Storage may be unavailable. */ }
    cache.setSessionId(sessionId);
    return true;
  },

  setSessionId(sessionId: string | null) {
    const previousSession = inMemorySessionId;
    inMemorySessionId = sessionId?.trim() || null;
    try {
      const previousOwner = localStorage.getItem('betterilias_cache_owner');
      // Only clear cached content if explicitly switching from one authenticated user to another.
      // Do not clear user cache if session is temporarily null (e.g. server restart, offline, initial auth check).
      if (inMemorySessionId && previousOwner && previousOwner !== inMemorySessionId) {
        cache.clearSessionContent();
      }
      if (inMemorySessionId) localStorage.setItem('betterilias_cache_owner', inMemorySessionId);
      else localStorage.removeItem('betterilias_cache_owner');
      if (sessionId && sessionId.trim()) {
        localStorage.setItem(SESSION_ID_KEY, sessionId.trim());
      } else {
        localStorage.removeItem(SESSION_ID_KEY);
      }
      localStorage.removeItem('betterilias_unibe_selected_session');
    } catch (e) {
      console.error('Failed to update session ID');
    }
    if (previousSession !== inMemorySessionId) cache.invalidateSessionRequests();
  },

  clearSessionContent() {
    try {
      const prefixes = ['ilias_materials_cache_', 'ilias_semester_cache_', 'ilias_podcast_cache_', CACHE_TS_PREFIX,
        EXERCISE_OVERVIEW_PREFIX, EXERCISE_SUBMISSIONS_PREFIX, EXERCISE_INFO_PREFIX, STUDENT_ASSIGNMENT_PREFIX, 'ilias_repository_', MANAGEMENT_CACHE_PREFIX, TA_ASSIGNMENTS_CACHE_PREFIX,
        TEAM_CANDIDATES_CACHE_PREFIX, TA_ASSIGNMENT_DETAIL_CACHE_PREFIX, MEMBERSHIP_FORM_CACHE_PREFIX, DELETE_REVIEW_CACHE_PREFIX, 'ilias_calendar_',
        'ilias_my_courses_cache_', 'betterilias_my_courses_', 'betterilias_cal_memberships_', 'ilias_course_tree_', 'ilias_forum_'];
      for (const key of Object.keys(localStorage)) {
        if (prefixes.some((prefix) => key.startsWith(prefix))) localStorage.removeItem(key);
      }
      localStorage.removeItem(LAST_OPENED_KEY);
    } catch { /* Storage can be disabled in private browsers. */ }
  },

  getUnisportAutoSignInEnabled(): boolean {
    try { return localStorage.getItem('betterilias_unisport_auto_sign_in') === 'true'; }
    catch { return false; }
  },

  setUnisportAutoSignInEnabled(enabled: boolean) {
    localStorage.setItem('betterilias_unisport_auto_sign_in', String(enabled));
    emitCustomizationChanged('betterilias_unisport_auto_sign_in', String(enabled));
    window.dispatchEvent(new Event('betterilias-unisport-settings-changed'));
  },

  // --- ILIAS Saver & Cache Timestamping ---
  getIliasSaverEnabled(): boolean {
    try {
      return localStorage.getItem(ILIAS_SAVER_ENABLED_KEY) === 'true';
    } catch {
      return false;
    }
  },

  setIliasSaverEnabled(enabled: boolean) {
    try {
      const val = enabled ? 'true' : 'false';
      localStorage.setItem(ILIAS_SAVER_ENABLED_KEY, val);
      emitCustomizationChanged(ILIAS_SAVER_ENABLED_KEY, val);
      window.dispatchEvent(new CustomEvent('betterilias-saver-changed', { detail: { enabled } }));
    } catch (e) {
      console.error('Failed to save ILIAS Saver setting', e);
    }
  },

  getIliasSaverTtl(): number {
    try {
      const stored = localStorage.getItem(ILIAS_SAVER_TTL_KEY);
      if (stored) {
        const parsed = parseInt(stored, 10);
        if (!isNaN(parsed) && parsed > 0) return parsed;
      }
    } catch {
      // fallback
    }
    return 5; // default 5 minutes
  },

  setIliasSaverTtl(minutes: number) {
    try {
      const val = String(minutes);
      localStorage.setItem(ILIAS_SAVER_TTL_KEY, val);
      emitCustomizationChanged(ILIAS_SAVER_TTL_KEY, val);
      window.dispatchEvent(new CustomEvent('betterilias-saver-changed', { detail: { ttl: minutes } }));
    } catch (e) {
      console.error('Failed to save ILIAS Saver TTL', e);
    }
  },

  setCacheTimestamp(key: string, timestamp: number = Date.now()) {
    try {
      localStorage.setItem(`${CACHE_TS_PREFIX}${key}`, String(timestamp));
    } catch (e) {
      console.warn('Failed to save cache timestamp', e);
    }
  },

  getCacheTimestamp(key: string): number | null {
    try {
      const raw = localStorage.getItem(`${CACHE_TS_PREFIX}${key}`);
      return raw ? parseInt(raw, 10) : null;
    } catch {
      return null;
    }
  },

  isIliasSaverFresh(key: string): boolean {
    if (!this.getIliasSaverEnabled()) return false;
    const ts = this.getCacheTimestamp(key);
    if (!ts) return false;
    const ttlMs = this.getIliasSaverTtl() * 60 * 1000;
    return Date.now() - ts < ttlMs;
  },

  // --- Account-scoped forum reads ---
  forumCacheKey(refId: string, view: string): string | null {
    const session = this.getSessionId();
    return session ? `ilias_forum_${encodeURIComponent(session)}_${refId}_${view}` : null;
  },
  getCachedForum<T>(refId: string, view: string): T | null {
    try {
      const key = this.forumCacheKey(refId, view);
      const parsed = key ? JSON.parse(localStorage.getItem(key) || 'null') : null;
      if (!parsed || typeof parsed !== 'object' || parsed.ref_id !== refId) return null;
      const valid = view.startsWith('overview:') ? Array.isArray(parsed.threads) :
        view.startsWith('thread:') ? Array.isArray(parsed.posts) : view === 'page' && Array.isArray(parsed.blocks) && Array.isArray(parsed.elements);
      return valid ? parsed : null;
    } catch { return null; }
  },
  setCachedForum<T>(refId: string, view: string, data: T) {
    try {
      const key = this.forumCacheKey(refId, view);
      if (key) { localStorage.setItem(key, JSON.stringify(data)); this.setCacheTimestamp(key); }
    } catch { /* Keep the loaded forum usable when browser storage is full. */ }
  },
  isForumSaverFresh(refId: string, view: string): boolean {
    const key = this.forumCacheKey(refId, view);
    return Boolean(key && this.isIliasSaverFresh(key));
  },
  invalidateForum(refId: string) {
    try {
      const prefix = this.forumCacheKey(refId, '');
      if (!prefix) return;
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith(prefix)) { localStorage.removeItem(key); localStorage.removeItem(`${CACHE_TS_PREFIX}${key}`); }
      }
    } catch { /* Storage can be disabled. */ }
  },

  // --- Nicknames ---
  getNicknames(): Record<string, string> {
    try {
      const data = localStorage.getItem(NICKNAMES_KEY);
      return data ? JSON.parse(data) : {};
    } catch {
      return {};
    }
  },

  setNickname(refId: string, nickname: string) {
    try {
      const current = this.getNicknames();
      if (nickname.trim()) {
        current[refId] = nickname.trim();
      } else {
        delete current[refId];
      }
      const serialized = JSON.stringify(current);
      localStorage.setItem(NICKNAMES_KEY, serialized);
      emitCustomizationChanged(NICKNAMES_KEY, serialized);
    } catch (e) {
      console.error('Failed to save nickname', e);
    }
  },

  getCleanCourseTitle(officialTitle: string): string {
    if (!officialTitle) return '';
    // Clean default title by trimming course code if helpful
    // e.g., "2414-HS2026-0: Mensch-Maschine-Schnittstelle" -> "Mensch-Maschine-Schnittstelle"
    const colonIdx = officialTitle.indexOf(': ');
    if (colonIdx > 0 && colonIdx < 30) {
      return officialTitle.slice(colonIdx + 2).trim();
    }
    // E.g., "48592 - Einführung..." or "48592 – Einführung..."
    const dashMatch = officialTitle.match(/^\s*\d+[-A-Za-z0-9_]*\s*[-–]\s*(.+)$/);
    if (dashMatch) {
      return dashMatch[1].trim();
    }
    return officialTitle.trim();
  },

  getDisplayName(refId: string, officialTitle: string): string {
    const nicknames = this.getNicknames();
    if (nicknames[refId]) {
      return nicknames[refId];
    }
    return this.getCleanCourseTitle(officialTitle);
  },

  // --- Course Icons ---
  getCourseIcons(): Record<string, string> {
    try {
      const data = localStorage.getItem(COURSE_ICONS_KEY);
      return data ? JSON.parse(data) : {};
    } catch {
      return {};
    }
  },

  setCourseIcon(refId: string, iconName: string) {
    try {
      const current = this.getCourseIcons();
      if (iconName) {
        current[refId] = iconName;
      } else {
        delete current[refId];
      }
      const serialized = JSON.stringify(current);
      localStorage.setItem(COURSE_ICONS_KEY, serialized);
      emitCustomizationChanged(COURSE_ICONS_KEY, serialized);
    } catch (e) {
      console.error('Failed to save course icon', e);
    }
  },

  getDefaultCourseIcon(refId: string, context?: { subject?: string; faculty?: string; breadcrumbs?: BreadcrumbItem[] }): string {
    const path = context?.breadcrumbs || this.getCachedMaterials(refId)?.breadcrumbs || this.getRepositoryLocation(refId)?.breadcrumbs || [];
    return getDefaultCourseIcon([context?.subject || '', context?.faculty || '', ...path.map((b) => b.title)]);
  },

  getCourseIcon(refId: string, context?: { subject?: string; faculty?: string; breadcrumbs?: BreadcrumbItem[] }): string {
    const icons = this.getCourseIcons();
    return icons[refId] || this.getDefaultCourseIcon(refId, context);
  },

  // --- Selected Semester ---
  getSelectedSemester(): string {
    try {
      const stored = localStorage.getItem(SELECTED_SEMESTER_KEY);
      if (stored) return stored;
    } catch {
      // fallback
    }
    return getCurrentSemester();
  },

  // --- Semester Custom Start (e.g. Studienbeginn) ---
  getSemesterStart(): string | null {
    try {
      return localStorage.getItem(SEMESTER_START_KEY) || null;
    } catch {
      return null;
    }
  },

  setSemesterStart(semesterId: string | null) {
    try {
      if (semesterId) {
        localStorage.setItem(SEMESTER_START_KEY, semesterId);
        emitCustomizationChanged(SEMESTER_START_KEY, semesterId);
      } else {
        localStorage.removeItem(SEMESTER_START_KEY);
        emitCustomizationChanged(SEMESTER_START_KEY, null);
      }
    } catch (e) {
      console.error('Failed to save semester start preference', e);
    }
  },

  setSelectedSemester(semesterId: string) {
    try {
      localStorage.setItem(SELECTED_SEMESTER_KEY, semesterId);
    } catch (e) {
      console.error('Failed to save selected semester', e);
    }
  },

  // --- Semester View Mode (Cards vs Compact List) ---
  getSemesterViewMode(): 'cards' | 'list' {
    try {
      return (localStorage.getItem('ilias_semester_view_mode') as 'cards' | 'list') || 'cards';
    } catch {
      return 'cards';
    }
  },

  setSemesterViewMode(mode: 'cards' | 'list') {
    try {
      localStorage.setItem('ilias_semester_view_mode', mode);
      emitCustomizationChanged('ilias_semester_view_mode', mode);
    } catch (e) {
      console.error('Failed to save semester view mode', e);
    }
  },

  // --- Content Section Order (Customizable Layout) ---
  getContentSectionOrder(): ContentSectionId[] {
    try {
      const raw = localStorage.getItem(CONTENT_SECTION_ORDER_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const set = new Set<ContentSectionId>(parsed);
          const fullOrder = [...parsed];
          for (const s of DEFAULT_SECTION_ORDER) {
            if (!set.has(s)) fullOrder.push(s);
          }
          return fullOrder;
        }
      }
    } catch {
      // fallback
    }
    return DEFAULT_SECTION_ORDER;
  },

  setContentSectionOrder(order: ContentSectionId[]) {
    try {
      const serialized = JSON.stringify(order);
      localStorage.setItem(CONTENT_SECTION_ORDER_KEY, serialized);
      emitCustomizationChanged(CONTENT_SECTION_ORDER_KEY, serialized);
    } catch (e) {
      console.error('Failed to save content section order', e);
    }
  },

  // --- Per-Course Content Blocks Customization & Order ---
  getCourseBlocksCustomization(courseRefId: string): CourseBlocksCustomization | null {
    try {
      const raw = localStorage.getItem(`ilias_course_blocks_order_${courseRefId}`);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setCourseBlocksCustomization(courseRefId: string, custom: CourseBlocksCustomization) {
    try {
      const key = `ilias_course_blocks_order_${courseRefId}`;
      const serialized = JSON.stringify(custom);
      localStorage.setItem(key, serialized);
      emitCustomizationChanged(key, serialized);
    } catch (e) {
      console.error('Failed to save course blocks customization', e);
    }
  },

  clearCourseBlocksCustomization(courseRefId: string) {
    try {
      const key = `ilias_course_blocks_order_${courseRefId}`;
      localStorage.removeItem(key);
      emitCustomizationChanged(key, null);
    } catch (e) {
      console.error('Failed to clear course blocks customization', e);
    }
  },

  // --- Per-Course Drawers Open/Closed State Persistence ---
  getCourseDrawersState(courseRefId: string): Record<string, boolean> {
    try {
      const raw = localStorage.getItem(`ilias_course_drawers_${courseRefId}`);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  },

  setCourseDrawersState(courseRefId: string, state: Record<string, boolean>) {
    try {
      localStorage.setItem(`ilias_course_drawers_${courseRefId}`, JSON.stringify(state));
    } catch (e) {
      console.error('Failed to save course drawers state', e);
    }
  },


  // --- Last Opened Course (Disabled: always land on semester overview) ---
  getLastOpenedCourseId(): string | null {
    return null;
  },

  setLastOpenedCourseId(_refId: string | null) {
    try {
      localStorage.removeItem(LAST_OPENED_KEY);
    } catch {
      // Storage can be disabled in private browsing or iframe environments
    }
  },

  // --- Sidebar State ---
  getSidebarCollapsed(): boolean {
    try {
      return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === 'true';
    } catch {
      return false;
    }
  },

  setSidebarCollapsed(collapsed: boolean) {
    try {
      localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? 'true' : 'false');
    } catch (e) {
      console.error('Failed to save sidebar state', e);
    }
  },

  // --- Sidebar Custom Order & Sections ---
  getSidebarOrder(semester: string): SidebarOrderItem[] | null {
    try {
      const key = `${SIDEBAR_ORDER_KEY}_${semester}`;
      // Claim the old global layout once; never copy its dividers into every semester.
      const legacy = localStorage.getItem(SIDEBAR_ORDER_KEY);
      if (legacy !== null) {
        if (localStorage.getItem(key) === null) localStorage.setItem(key, legacy);
        localStorage.removeItem(SIDEBAR_ORDER_KEY);
      }
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  },

  setSidebarOrder(semester: string, order: SidebarOrderItem[] | null) {
    try {
      const key = `${SIDEBAR_ORDER_KEY}_${semester}`;
      if (order && order.length > 0) {
        const serialized = JSON.stringify(order);
        localStorage.setItem(key, serialized);
        emitCustomizationChanged(key, serialized);
      } else {
        localStorage.removeItem(key);
        emitCustomizationChanged(key, null);
      }
    } catch (e) {
      console.error('Failed to save sidebar order', e);
    }
  },

  clearSidebarOrder(semester: string) {
    try {
      const key = `${SIDEBAR_ORDER_KEY}_${semester}`;
      localStorage.removeItem(key);
      emitCustomizationChanged(key, null);
    } catch (e) {
      console.error('Failed to clear sidebar order', e);
    }
  },

  getHiddenSidebarNavItems(semester?: string): SidebarDefaultNavItem[] {
    try {
      const key = semester ? `${HIDDEN_SIDEBAR_NAV_KEY}_${semester}` : HIDDEN_SIDEBAR_NAV_KEY;
      let raw = localStorage.getItem(key);
      if (!raw && semester) {
        raw = localStorage.getItem(HIDDEN_SIDEBAR_NAV_KEY);
      }
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const valid = new Set<SidebarDefaultNavItem>(['semester', 'calendar', 'my_courses', 'repository', 'feature_requests', 'unisport']);
        return parsed.filter((item): item is SidebarDefaultNavItem => valid.has(item));
      }
      return [];
    } catch {
      return [];
    }
  },

  setHiddenSidebarNavItems(items: SidebarDefaultNavItem[], semester?: string) {
    try {
      const valid = new Set<SidebarDefaultNavItem>(['semester', 'calendar', 'my_courses', 'repository', 'feature_requests', 'unisport']);
      const filtered = items.filter(item => valid.has(item));
      const key = semester ? `${HIDDEN_SIDEBAR_NAV_KEY}_${semester}` : HIDDEN_SIDEBAR_NAV_KEY;
      if (filtered.length > 0) {
        const serialized = JSON.stringify(filtered);
        localStorage.setItem(key, serialized);
        localStorage.setItem(HIDDEN_SIDEBAR_NAV_KEY, serialized);
        emitCustomizationChanged(key, serialized);
      } else {
        localStorage.removeItem(key);
        localStorage.removeItem(HIDDEN_SIDEBAR_NAV_KEY);
        emitCustomizationChanged(key, null);
      }
    } catch (e) {
      console.error('Failed to save hidden sidebar nav items', e);
    }
  },

  getNavNickname(id: SidebarDefaultNavItem): string {
    return this.getNicknames()[`nav_${id}`] || '';
  },

  setNavNickname(id: SidebarDefaultNavItem, nickname: string) {
    this.setNickname(`nav_${id}`, nickname);
  },

  getDefaultNavIcon(id: SidebarDefaultNavItem): string {
    switch (id) {
      case 'semester': return 'LayoutGrid';
      case 'calendar': return 'Calendar';
      case 'my_courses': return 'Users';
      case 'repository': return 'Library';
      case 'unisport': return 'Dumbbell';
      case 'feature_requests': return 'Megaphone';
      default: return 'LayoutGrid';
    }
  },

  getNavIcon(id: SidebarDefaultNavItem): string {
    return this.getCourseIcons()[`nav_${id}`] || this.getDefaultNavIcon(id);
  },

  setNavIcon(id: SidebarDefaultNavItem, iconName: string) {
    this.setCourseIcon(`nav_${id}`, iconName);
  },

  getDefaultNavTitle(id: SidebarDefaultNavItem): string {
    switch (id) {
      case 'semester': return t('Semester-Übersicht');
      case 'calendar': return t('calendar.sidebar_nav');
      case 'my_courses': return t('my_courses.title');
      case 'repository': return t('Magazin');
      case 'unisport': return t('unisport.title');
      case 'feature_requests': return t('requests.title');
      default: return id;
    }
  },

  getNavDisplayName(id: SidebarDefaultNavItem): string {
    return this.getNavNickname(id) || this.getDefaultNavTitle(id);
  },

  // --- Semester Courses Cache ---
  hasCachedSemesterData(): boolean {
    try {
      if (localStorage.getItem('betterilias_visited') === 'true') {
        return true;
      }
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith('ilias_semester_cache_')) {
          const raw = localStorage.getItem(key);
          if (raw) {
            const data = JSON.parse(raw);
            if (data?.courses && Array.isArray(data.courses) && data.courses.length > 0) {
              return true;
            }
          }
        }
      }
    } catch {
      // ignore
    }
    return false;
  },

  markVisited() {
    try {
      localStorage.setItem('betterilias_visited', 'true');
    } catch {
      // ignore
    }
  },

  getCachedSemester(semId: string): SemesterScreenResponse | null {
    try {
      const raw = localStorage.getItem(`ilias_semester_cache_${semId}`);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setCachedSemester(semId: string, data: SemesterScreenResponse) {
    try {
      const existing = this.getCachedSemester(semId);
      const existingCount = existing?.courses?.length || 0;
      const incomingCount = data?.courses?.length || 0;

      // GUARD: Never overwrite populated cache with empty response!
      if (existingCount > 0 && incomingCount === 0) {
        console.warn(`Prevented overwriting populated semester cache for ${semId} with empty data`);
        return;
      }

      localStorage.setItem(`ilias_semester_cache_${semId}`, JSON.stringify(data));
      this.setCacheTimestamp(`ilias_semester_cache_${semId}`);
    } catch (e) {
      console.warn('Storage quota exceeded for semester cache', e);
    }
  },

  // --- Repository pages and paths known before their contents are loaded ---
  getCachedRepository(refId: string): RepositoryResponse | null {
    try {
      const raw = localStorage.getItem(`ilias_repository_${this.getSessionId() || 'default'}_${refId}`);
      const data = raw ? JSON.parse(raw) : null;
      return data?.container_ref_id === refId && Array.isArray(data.items) ? data : null;
    } catch {
      return null;
    }
  },

  getRepositoryLocation(refId: string): RepositoryLocation | null {
    const page = this.getCachedRepository(refId);
    if (page) return page;
    try {
      const raw = localStorage.getItem(`ilias_repository_path_${this.getSessionId() || 'default'}_${refId}`);
      const location = raw ? JSON.parse(raw) : null;
      if (location?.container_ref_id === refId && Array.isArray(location.breadcrumbs)) return location;
    } catch { /* Navigation also works when storage is unavailable. */ }
    return refId === '1' ? { container_ref_id: '1', title: t('Magazin'), breadcrumbs: [] } : null;
  },

  rememberRepositoryPath(breadcrumbs: BreadcrumbItem[]) {
    try {
      const scope = this.getSessionId() || 'default';
      breadcrumbs.forEach((crumb, index) => {
        if (!crumb.ref_id) return;
        const location: RepositoryLocation = {
          container_ref_id: crumb.ref_id, title: crumb.title,
          breadcrumbs: breadcrumbs.slice(0, index + 1),
        };
        localStorage.setItem(`ilias_repository_path_${scope}_${crumb.ref_id}`, JSON.stringify(location));
      });
    } catch (e) {
      console.warn('Could not cache repository path', e);
    }
  },

  setCachedRepository(data: RepositoryResponse) {
    // Some ILIAS pages include the current node in the path; others omit it.
    const currentIndex = data.breadcrumbs.findIndex((b) => b.ref_id === data.container_ref_id);
    const ancestors = currentIndex < 0 ? data.breadcrumbs : data.breadcrumbs.slice(0, currentIndex);
    const path = [...ancestors, { ref_id: data.container_ref_id, title: data.title }];
    this.rememberRepositoryPath(path);
    data.items.filter((item) => ['cat', 'fold', 'grp', 'crs'].includes(item.item_type)).forEach((item) => {
      this.rememberRepositoryPath([...path, { ref_id: item.ref_id, title: item.title }]);
    });
    try {
      localStorage.setItem(`ilias_repository_${this.getSessionId() || 'default'}_${data.container_ref_id}`, JSON.stringify(data));
      this.setCacheTimestamp(`ilias_repository_${this.getSessionId() || 'default'}_${data.container_ref_id}`);
    } catch (e) {
      console.warn('Could not cache repository page', e);
    }
  },

  invalidateCourseMembership(refId: string) {
    try {
      this.invalidateMyCourses();
      const repositoryPrefix = `ilias_repository_${this.getSessionId() || 'default'}_`;
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith('ilias_semester_cache_')) localStorage.removeItem(key);
        if (key.startsWith(MATERIALS_CACHE_PREFIX)) {
          const page = JSON.parse(localStorage.getItem(key) || 'null');
          if (page?.container_ref_id === refId || page?.breadcrumbs?.some((b: BreadcrumbItem) => b.ref_id === refId)) localStorage.removeItem(key);
        }
        if (key.startsWith(repositoryPrefix)) {
          const page = JSON.parse(localStorage.getItem(key) || 'null');
          if (page?.items?.some((item: { ref_id: string }) => item.ref_id === refId)) localStorage.removeItem(key);
        }
      }
    } catch (e) {
      console.warn('Could not invalidate course membership caches', e);
    }
  },

  // --- Course Materials Cache (Instant Serving) ---
  invalidateManagedMaterials(refIds: string[]) {
    for (const refId of new Set(refIds)) {
      try {
        localStorage.removeItem(MATERIALS_CACHE_PREFIX + refId);
        localStorage.removeItem(CACHE_TS_PREFIX + MATERIALS_CACHE_PREFIX + refId);
      } catch { /* A fresh request still updates the visible page when storage is unavailable. */ }
    }
  },

  getCachedMaterials(refId: string): CourseMaterialsResponse | null {
    try {
      const raw = localStorage.getItem(MATERIALS_CACHE_PREFIX + refId);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setCachedMaterials(refId: string, data: CourseMaterialsResponse) {
    try {
      const existing = this.getCachedMaterials(refId);
      const incomingCount =
        (data?.items?.length || 0) +
        (data?.sections?.length || 0) +
        (data?.sessions?.length || 0) +
        (data?.blocks?.length || 0);
      const existingCount =
        (existing?.items?.length || 0) +
        (existing?.sections?.length || 0) +
        (existing?.sessions?.length || 0) +
        (existing?.blocks?.length || 0);

      // An empty scrape preserves content; an explicit loss of membership replaces it.
      if (existingCount > 0 && incomingCount === 0 && data.is_enrolled !== false) {
        console.warn(
          `Prevented overwriting populated course materials cache for ${refId} with empty data`
        );
        return;
      }

      localStorage.setItem(MATERIALS_CACHE_PREFIX + refId, JSON.stringify(data));
      this.setCacheTimestamp(MATERIALS_CACHE_PREFIX + refId);
    } catch (e) {
      console.warn('Storage quota exceeded for course materials cache', e);
    }
  },

  // --- Podcast Series Cache ---
  getCachedPodcasts(refId: string): any | null {
    try {
      const raw = localStorage.getItem('ilias_podcast_cache_' + refId);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setCachedPodcasts(refId: string, data: any) {
    try {
      const existing = this.getCachedPodcasts(refId);
      const incomingCount = (data?.episodes?.length || 0) + (data?.clips?.length || 0);
      const existingCount = (existing?.episodes?.length || 0) + (existing?.clips?.length || 0);

      // A confirmed unavailable series supersedes stale recordings.
      if (existingCount > 0 && incomingCount === 0 && !data?.unavailable) {
        console.warn(
          `Prevented overwriting populated podcast cache for ${refId} with empty data`
        );
        return;
      }

      localStorage.setItem('ilias_podcast_cache_' + refId, JSON.stringify(data));
      this.setCacheTimestamp('ilias_podcast_cache_' + refId);
    } catch (e) {
      console.warn('Storage quota exceeded for podcast cache', e);
    }
  },

  // --- Accumulated Course Logs Cache ---
  getAccumulatedLogs(courseId: string): any[] {
    try {
      const raw = localStorage.getItem('ilias_course_logs_' + courseId);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  },

  mergeAccumulatedLogs(courseId: string, newLogs: any[]): any[] {
    try {
      const existing = this.getAccumulatedLogs(courseId);
      const seen = new Set<string>();
      const merged: any[] = [];

      // Add new logs first (newest first)
      for (const item of newLogs || []) {
        const key = `${item.title}_${item.target || ''}_${item.date || ''}`;
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(item);
        }
      }

      // Add existing older logs
      for (const item of existing || []) {
        const key = `${item.title}_${item.target || ''}_${item.date || ''}`;
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(item);
        }
      }

      localStorage.setItem('ilias_course_logs_' + courseId, JSON.stringify(merged));
      return merged;
    } catch (e) {
      console.warn('Failed to merge logs', e);
      return newLogs || [];
    }
  },

  // --- Stale-While-Revalidate Helper ---
  async fetchWithSWR<T>(
    cacheKey: string,
    fetcher: () => Promise<T>,
    onCached: (cached: T) => void,
    onFresh: (fresh: T, hasChanged: boolean) => void,
    onError?: (err: any) => void
  ) {
    // 1. Immediately return cached if exists
    let cachedData: T | null = null;
    try {
      const raw = localStorage.getItem(cacheKey);
      if (raw) {
        cachedData = JSON.parse(raw);
        if (cachedData) onCached(cachedData);
      }
    } catch (e) {
      console.warn('Error reading cache for', cacheKey, e);
    }

    // 2. Fetch fresh data in background
    try {
      const freshData = await fetcher();

      // Guard against overwriting populated cache with empty data
      const isIncomingEmpty =
        Array.isArray(freshData)
          ? freshData.length === 0
          : freshData && typeof freshData === 'object'
          ? (Array.isArray((freshData as any).courses) && (freshData as any).courses.length === 0) ||
            (Array.isArray((freshData as any).items) && (freshData as any).items.length === 0)
          : false;

      const isCachedEmpty =
        !cachedData ||
        (Array.isArray(cachedData)
          ? cachedData.length === 0
          : cachedData && typeof cachedData === 'object'
          ? (Array.isArray((cachedData as any).courses) && (cachedData as any).courses.length === 0) ||
            (Array.isArray((cachedData as any).items) && (cachedData as any).items.length === 0)
          : false);

      if (isIncomingEmpty && !isCachedEmpty) {
        console.warn(`fetchWithSWR: Ignored empty fresh data for ${cacheKey} to preserve cache`);
        onFresh(cachedData!, false);
        return;
      }

      const freshJson = JSON.stringify(freshData);
      const cachedJson = cachedData ? JSON.stringify(cachedData) : null;
      const hasChanged = freshJson !== cachedJson;

      if (hasChanged) {
        try {
          localStorage.setItem(cacheKey, freshJson);
        } catch (e) {
          console.warn('Error updating cache for', cacheKey, e);
        }
      }

      onFresh(freshData, hasChanged);
    } catch (err) {
      if (onError) onError(err);
    }
  },

  // --- Exercise Overview Cache ---
  getCachedExerciseOverview(refId: string): ExerciseOverviewResponse | null {
    try {
      const raw = localStorage.getItem(EXERCISE_OVERVIEW_PREFIX + refId);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setCachedExerciseOverview(refId: string, data: ExerciseOverviewResponse) {
    try {
      localStorage.setItem(EXERCISE_OVERVIEW_PREFIX + refId, JSON.stringify(data));
      this.setCacheTimestamp(EXERCISE_OVERVIEW_PREFIX + refId);
    } catch (e) {
      console.warn('Storage quota exceeded for exercise overview cache', e);
    }
  },

  // --- Exercise Submissions Cache ---
  getCachedExerciseSubmissions(refId: string, assId?: string): ExerciseSubmissionsResponse | null {
    try {
      const key = `${EXERCISE_SUBMISSIONS_PREFIX}${refId}_${assId || 'default'}`;
      const raw = localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw) as ExerciseSubmissionsResponse;
        // Old caches may contain only the native filtered page, even in Saver mode.
        if (parsed?.listing_complete === true) return parsed;
      }
      if (assId) {
        // Also check default key in case it was loaded initially as the active assignment
        const defRaw = localStorage.getItem(`${EXERCISE_SUBMISSIONS_PREFIX}${refId}_default`);
        if (defRaw) {
          const parsed = JSON.parse(defRaw) as ExerciseSubmissionsResponse;
          if (parsed?.listing_complete === true && parsed.active_assignment_id === assId) {
            return parsed;
          }
        }
      }
      return null;
    } catch {
      return null;
    }
  },

  setCachedExerciseSubmissions(refId: string, assId: string | undefined, data: ExerciseSubmissionsResponse) {
    try {
      const key = `${EXERCISE_SUBMISSIONS_PREFIX}${refId}_${assId || 'default'}`;
      localStorage.setItem(key, JSON.stringify(data));
      this.setCacheTimestamp(key);
      if (data.active_assignment_id && data.active_assignment_id !== assId) {
        const activeKey = `${EXERCISE_SUBMISSIONS_PREFIX}${refId}_${data.active_assignment_id}`;
        localStorage.setItem(activeKey, JSON.stringify(data));
        this.setCacheTimestamp(activeKey);
      }
    } catch (e) {
      console.warn('Storage quota exceeded for exercise submissions cache', e);
    }
  },

  // --- Exercise Info Cache ---
  getCachedExerciseInfo(refId: string): ExerciseInfoResponse | null {
    try {
      const raw = localStorage.getItem(EXERCISE_INFO_PREFIX + refId);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setCachedExerciseInfo(refId: string, data: ExerciseInfoResponse) {
    try {
      localStorage.setItem(EXERCISE_INFO_PREFIX + refId, JSON.stringify(data));
      this.setCacheTimestamp(EXERCISE_INFO_PREFIX + refId);
    } catch (e) {
      console.warn('Storage quota exceeded for exercise info cache', e);
    }
  },

  // --- Student Assignment Detail Cache ---
  getCachedStudentAssignment(refId: string, assId: string): StudentAssignmentDetail | null {
    try {
      const raw = localStorage.getItem(`${STUDENT_ASSIGNMENT_PREFIX}${refId}_${assId}`);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setCachedStudentAssignment(refId: string, assId: string, data: StudentAssignmentDetail) {
    try {
      localStorage.setItem(`${STUDENT_ASSIGNMENT_PREFIX}${refId}_${assId}`, JSON.stringify(data));
      this.setCacheTimestamp(`${STUDENT_ASSIGNMENT_PREFIX}${refId}_${assId}`);
    } catch (e) {
      console.warn('Storage quota exceeded for student assignment cache', e);
    }
  },

  // --- Course Management Cache ---
  getCachedManagement(refId: string): ManagementResponse | null {
    try {
      const raw = localStorage.getItem(`${MANAGEMENT_CACHE_PREFIX}${refId}`);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setCachedManagement(refId: string, data: ManagementResponse) {
    try {
      const key = `${MANAGEMENT_CACHE_PREFIX}${refId}`;
      localStorage.setItem(key, JSON.stringify(data));
      this.setCacheTimestamp(key);
    } catch (e) {
      console.warn('Storage quota exceeded for management cache', e);
    }
  },

  invalidateCachedManagement(refId: string) {
    try {
      localStorage.removeItem(`${MANAGEMENT_CACHE_PREFIX}${refId}`);
      localStorage.removeItem(`${CACHE_TS_PREFIX}${MANAGEMENT_CACHE_PREFIX}${refId}`);
    } catch {}
  },

  // --- TA Assignments List Cache ---
  getCachedTAAssignments(exerciseRefId: string): TAAssignmentListResponse | null {
    try {
      const raw = localStorage.getItem(`${TA_ASSIGNMENTS_CACHE_PREFIX}${exerciseRefId}`);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setCachedTAAssignments(exerciseRefId: string, data: TAAssignmentListResponse) {
    try {
      const key = `${TA_ASSIGNMENTS_CACHE_PREFIX}${exerciseRefId}`;
      localStorage.setItem(key, JSON.stringify(data));
      this.setCacheTimestamp(key);
    } catch (e) {
      console.warn('Storage quota exceeded for TA assignments cache', e);
    }
  },

  invalidateCachedTAAssignments(exerciseRefId: string) {
    try {
      localStorage.removeItem(`${TA_ASSIGNMENTS_CACHE_PREFIX}${exerciseRefId}`);
      localStorage.removeItem(`${CACHE_TS_PREFIX}${TA_ASSIGNMENTS_CACHE_PREFIX}${exerciseRefId}`);
    } catch {}
  },

  // --- Team Candidates Cache ---
  getCachedTeamCandidates(exerciseRefId: string, assId: string): TeamCandidatesResponse | null {
    try {
      const raw = localStorage.getItem(`${TEAM_CANDIDATES_CACHE_PREFIX}${exerciseRefId}_${assId}`);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setCachedTeamCandidates(exerciseRefId: string, assId: string, data: TeamCandidatesResponse) {
    try {
      const key = `${TEAM_CANDIDATES_CACHE_PREFIX}${exerciseRefId}_${assId}`;
      localStorage.setItem(key, JSON.stringify(data));
      this.setCacheTimestamp(key);
    } catch (e) {
      console.warn('Storage quota exceeded for team candidates cache', e);
    }
  },

  invalidateCachedTeamCandidates(exerciseRefId: string, assId?: string) {
    try {
      if (assId) {
        localStorage.removeItem(`${TEAM_CANDIDATES_CACHE_PREFIX}${exerciseRefId}_${assId}`);
        localStorage.removeItem(`${CACHE_TS_PREFIX}${TEAM_CANDIDATES_CACHE_PREFIX}${exerciseRefId}_${assId}`);
      } else {
        const prefix = `${TEAM_CANDIDATES_CACHE_PREFIX}${exerciseRefId}_`;
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const k = localStorage.key(i);
          if (k && k.startsWith(prefix)) localStorage.removeItem(k);
        }
      }
    } catch {}
  },

  // --- TA Assignment Detail Cache ---
  getCachedTAAssignmentDetail(exerciseRefId: string, assId: string): TAAssignmentDetailResponse | null {
    try {
      const raw = localStorage.getItem(`${TA_ASSIGNMENT_DETAIL_CACHE_PREFIX}${exerciseRefId}_${assId}`);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setCachedTAAssignmentDetail(exerciseRefId: string, assId: string, data: TAAssignmentDetailResponse) {
    try {
      const key = `${TA_ASSIGNMENT_DETAIL_CACHE_PREFIX}${exerciseRefId}_${assId}`;
      localStorage.setItem(key, JSON.stringify(data));
      this.setCacheTimestamp(key);
    } catch (e) {
      console.warn('Storage quota exceeded for TA assignment detail cache', e);
    }
  },

  invalidateCachedTAAssignmentDetail(exerciseRefId: string, assId: string) {
    try {
      const key = `${TA_ASSIGNMENT_DETAIL_CACHE_PREFIX}${exerciseRefId}_${assId}`;
      localStorage.removeItem(key);
      localStorage.removeItem(`${CACHE_TS_PREFIX}${key}`);
    } catch {}
  },

  // --- Membership Form Cache ---
  getCachedMembershipForm(refId: string, action: string): MembershipFormResponse | null {
    try {
      const raw = localStorage.getItem(`${MEMBERSHIP_FORM_CACHE_PREFIX}${refId}_${action}`);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setCachedMembershipForm(refId: string, action: string, data: MembershipFormResponse) {
    try {
      const key = `${MEMBERSHIP_FORM_CACHE_PREFIX}${refId}_${action}`;
      localStorage.setItem(key, JSON.stringify(data));
      this.setCacheTimestamp(key);
    } catch (e) {
      console.warn('Storage quota exceeded for membership form cache', e);
    }
  },

  invalidateCachedMembershipForm(refId: string, action?: string) {
    try {
      if (action) {
        const key = `${MEMBERSHIP_FORM_CACHE_PREFIX}${refId}_${action}`;
        localStorage.removeItem(key);
        localStorage.removeItem(`${CACHE_TS_PREFIX}${key}`);
      } else {
        const prefix = `${MEMBERSHIP_FORM_CACHE_PREFIX}${refId}_`;
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const k = localStorage.key(i);
          if (k && k.startsWith(prefix)) localStorage.removeItem(k);
        }
      }
    } catch {}
  },

  // --- Delete Review Cache ---
  getCachedDeleteReview(refId: string, itemIds: string[]): DeleteReview | null {
    try {
      const sortedIds = [...itemIds].sort().join('_');
      const raw = localStorage.getItem(`${DELETE_REVIEW_CACHE_PREFIX}${refId}_${sortedIds}`);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setCachedDeleteReview(refId: string, itemIds: string[], data: DeleteReview) {
    try {
      const sortedIds = [...itemIds].sort().join('_');
      const key = `${DELETE_REVIEW_CACHE_PREFIX}${refId}_${sortedIds}`;
      localStorage.setItem(key, JSON.stringify(data));
      this.setCacheTimestamp(key);
    } catch (e) {
      console.warn('Storage quota exceeded for delete review cache', e);
    }
  },

  invalidateCachedDeleteReview(refId: string) {
    try {
      const prefix = `${DELETE_REVIEW_CACHE_PREFIX}${refId}_`;
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith(prefix)) localStorage.removeItem(k);
      }
    } catch {}
  },

  // --- Calendar & Timetable Cache & Drafts ---
  getCalendarViewMode(): CalendarViewMode {
    try {
      const raw = localStorage.getItem('betterilias_calendar_view_mode');
      if (raw === 'timetable' || raw === 'week' || raw === 'month' || raw === 'agenda') {
        return raw;
      }
    } catch {}
    return 'timetable';
  },

  setCalendarViewMode(mode: CalendarViewMode) {
    try {
      localStorage.setItem('betterilias_calendar_view_mode', mode);
    } catch {}
  },

  getHiddenCalendarCourses(semester: string = 'ALL'): string[] {
    try {
      const scope = this.getSessionId() || 'default';
      const raw = localStorage.getItem(`betterilias_cal_hidden_${scope}_${semester}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
      // Fallback to global ALL key
      const globalRaw = localStorage.getItem(`betterilias_cal_hidden_${scope}_ALL`);
      const globalParsed = globalRaw ? JSON.parse(globalRaw) : [];
      return Array.isArray(globalParsed) ? globalParsed : [];
    } catch {
      return [];
    }
  },

  setHiddenCalendarCourses(semester: string = 'ALL', courseRefIds: string[]) {
    try {
      const scope = this.getSessionId() || 'default';
      localStorage.setItem(`betterilias_cal_hidden_${scope}_${semester}`, JSON.stringify(courseRefIds));
      localStorage.setItem(`betterilias_cal_hidden_${scope}_ALL`, JSON.stringify(courseRefIds));
    } catch {}
  },

  getIgnoredCalendarCourses(): string[] {
    try {
      const scope = this.getSessionId() || 'default';
      const raw = localStorage.getItem(`betterilias_cal_ignored_${scope}`);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  },

  setIgnoredCalendarCourses(courseRefIds: string[]) {
    try {
      const scope = this.getSessionId() || 'default';
      localStorage.setItem(`betterilias_cal_ignored_${scope}`, JSON.stringify(courseRefIds));
    } catch {}
  },

  getScheduleRuleDraft(courseRefId: string, ruleId?: string | null): Partial<CourseScheduleRuleInput> | null {
    try {
      const scope = this.getSessionId() || 'default';
      const key = `betterilias_cal_rule_draft_${scope}_${courseRefId}_${ruleId || 'new'}`;
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setScheduleRuleDraft(courseRefId: string, ruleId: string | null | undefined, draft: Partial<CourseScheduleRuleInput>) {
    try {
      const scope = this.getSessionId() || 'default';
      const key = `betterilias_cal_rule_draft_${scope}_${courseRefId}_${ruleId || 'new'}`;
      localStorage.setItem(key, JSON.stringify(draft));
    } catch {}
  },

  clearScheduleRuleDraft(courseRefId: string, ruleId?: string | null) {
    try {
      const scope = this.getSessionId() || 'default';
      const key = `betterilias_cal_rule_draft_${scope}_${courseRefId}_${ruleId || 'new'}`;
      localStorage.removeItem(key);
    } catch {}
  },

  getCachedCalendar(semester: string = 'ALL'): SemesterCalendarResponse | null {
    try {
      const scope = this.getSessionId() || 'default';
      const raw =
        localStorage.getItem(`betterilias_cal_cache_${scope}_${semester}`) ||
        localStorage.getItem(`betterilias_cal_cache_${scope}_ALL`);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setCachedCalendar(semester: string = 'ALL', data: SemesterCalendarResponse) {
    try {
      const scope = this.getSessionId() || 'default';
      const key = `betterilias_cal_cache_${scope}_${semester}`;
      const globalKey = `betterilias_cal_cache_${scope}_ALL`;
      const serialized = JSON.stringify(data);
      localStorage.setItem(key, serialized);
      localStorage.setItem(globalKey, serialized);
      this.setCacheTimestamp(key);
      this.setCacheTimestamp(globalKey);
    } catch {}
  },

  getCalendarCacheTimestamp(semester: string = 'ALL'): number | null {
    const scope = this.getSessionId() || 'default';
    return (
      this.getCacheTimestamp(`betterilias_cal_cache_${scope}_${semester}`) ||
      this.getCacheTimestamp(`betterilias_cal_cache_${scope}_ALL`)
    );
  },

  getCachedAllMemberships(): { courses: any[]; fetchedAt: number } | null {
    try {
      const scope = this.getSessionId() || 'default';
      const key = `betterilias_cal_memberships_${scope}`;
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const courses = JSON.parse(raw);
      const ts = this.getCacheTimestamp(key) || Date.now();
      return Array.isArray(courses) ? { courses, fetchedAt: ts } : null;
    } catch {
      return null;
    }
  },

  getCalendarCoursesPanelCollapsed(): boolean {
    try {
      return localStorage.getItem('betterilias_calendar_panel_collapsed') === 'true';
    } catch {
      return false;
    }
  },

  setCalendarCoursesPanelCollapsed(collapsed: boolean) {
    try {
      localStorage.setItem('betterilias_calendar_panel_collapsed', collapsed ? 'true' : 'false');
    } catch {}
  },

  setCachedAllMemberships(courses: any[]) {
    try {
      const scope = this.getSessionId() || 'default';
      const key = `betterilias_cal_memberships_${scope}`;
      localStorage.setItem(key, JSON.stringify(courses));
      this.setCacheTimestamp(key);
    } catch {}
  },

  // --- My Courses and Groups Cache ---
  getCachedMyCourses(): any[] | null {
    try {
      const scope = this.getSessionId() || 'default';
      const key = `ilias_my_courses_cache_${scope}`;
      const raw = localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
      const allMem = this.getCachedAllMemberships();
      if (allMem?.courses && Array.isArray(allMem.courses) && allMem.courses.length > 0) {
        return allMem.courses;
      }
      return null;
    } catch {
      return null;
    }
  },

  setCachedMyCourses(courses: any[], force: boolean = false) {
    try {
      const scope = this.getSessionId() || 'default';
      const key = `ilias_my_courses_cache_${scope}`;
      const existing = this.getCachedMyCourses();
      const existingCount = existing?.length || 0;
      const incomingCount = courses?.length || 0;

      if (!force && existingCount > 0 && incomingCount === 0) {
        console.warn('Prevented overwriting populated my_courses cache with empty data');
        return;
      }

      localStorage.setItem(key, JSON.stringify(courses));
      this.setCacheTimestamp(key);
      this.setCachedAllMemberships(courses);
    } catch (e) {
      console.warn('Storage quota exceeded for my_courses cache', e);
    }
  },

  isMyCoursesSaverFresh(): boolean {
    const scope = this.getSessionId() || 'default';
    return this.isIliasSaverFresh(`ilias_my_courses_cache_${scope}`);
  },

  invalidateMyCourses() {
    try {
      const scope = this.getSessionId() || 'default';
      const key = `ilias_my_courses_cache_${scope}`;
      localStorage.removeItem(key);
      localStorage.removeItem(`${CACHE_TS_PREFIX}${key}`);
      localStorage.removeItem(`betterilias_cal_memberships_${scope}`);
    } catch (e) {
      console.warn('Could not invalidate my courses cache', e);
    }
  },
};

// Clear cached content before any component renders after an extension account change.
cache.setSessionId(cache.getSessionId());
window.addEventListener('storage', event => {
  if (event.key === SESSION_ID_KEY) {
    const selected = cache.getSessionId();
    if (selected === inMemorySessionId) return;
    inMemorySessionId = selected;
    cache.invalidateSessionRequests();
  }
});
